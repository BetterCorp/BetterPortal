"""Python outbound streaming regression gate using real policy and a controlled transport."""
import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from pathlib import Path
import sys
import os
import subprocess
import tempfile
import json
import base64
from dataclasses import FrozenInstanceError
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import anyvali as av
import httpx
from betterportal.clients import ClientContract, ClientError, ClientLimits
from betterportal.clientgen import generate_client
from betterportal.context import ScopedConfig
from betterportal.contracts import export
from betterportal.service import Service
from hosting_cases import fixture
from security_cases import TARGET
from python_registry import build_registry


class Wire(httpx.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks, self.closed = chunks, False
    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk
    async def aclose(self): self.closed = True


@asynccontextmanager
async def peer(chunks, *, raw=False, status=200, headers=None, use_generated=False, limits=None, json_mode=False):
    source = fixture()
    operation = source['routes'][0]['operations'][1 if json_mode else 0]
    if raw: operation['raw'] = True
    elif not json_mode: operation['finite'] = {'itemSchema': export(av.string()), 'summarySchema': export(av.int_())}
    if json_mode:
        operation['schemas'] = {'request': export(av.object_({'text': av.string()}))}
        source['snapshot']['apps'][0]['routes'][0]['operations'].append('check.post')
    registry = build_registry(source)
    service = Service(registry, source['declaration'], ScopedConfig(source['snapshot']), client_limits=limits)
    wire = Wire(chunks)
    requests = []
    def respond(request):
        requests.append(request)
        return httpx.Response(status, headers=headers or {'content-type': 'application/octet-stream' if raw else 'application/x-ndjson'}, stream=wire)
    service.clients._http = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    context, *_ = await service.prepare(registry.routes[0], 'GET', '/check/item', {'origin': 'https://app.test'})
    contract = registry.schema(source['declaration'])
    client = context.clients.user(ClientContract(contract), TARGET)
    namespace = {}
    exec(compile(generate_client(contract, 'Peer'), '<generated-client>', 'exec'), namespace)
    generated = namespace['Peer'](context.clients, service_id=TARGET)
    assert callable(generated.check_post if json_mode else generated.check_get if raw else generated.check_get_stream)
    try: yield generated if use_generated else client, service, wire, requests, source
    finally: await service.aclose()


async def limit_cases():
    defaults = ClientLimits()
    assert defaults.max_request_bytes == defaults.max_json_response_bytes == 16 * 1024 * 1024
    for field in ('max_request_bytes', 'max_json_response_bytes'):
        for value in (True, False, 0, -1, 1.0, float('inf'), float('nan'), '10', None):
            try: ClientLimits(**{field: value})
            except ValueError: pass
            else: raise AssertionError((field, value))
    try: defaults.max_request_bytes = 1
    except FrozenInstanceError: pass
    else: raise AssertionError('Client limits were mutable')
    values = {'params': {'key': 'item'}, 'body': {'text': 'é' + base64.b64encode(b'fictional').decode()}}
    size = len(json.dumps(values['body'], ensure_ascii=False, separators=(',', ':')).encode())
    response = b'"reply"'
    for bound, accepted in ((size, True), (size - 1, False)):
        async with peer([response], json_mode=True, headers={'content-type': 'application/json'},
                        limits=ClientLimits(max_request_bytes=bound)) as (client, _, wire, requests, _):
            try: result = await client.request('check.post', values)
            except ValueError:
                assert not accepted and not requests
            else:
                assert accepted and result == 'reply' and len(requests[0].content) == size and wire.closed
    for length in (None, '1', str(len(response))):
        for bound, accepted in ((len(response), True), (len(response) - 1, False)):
            headers = {'content-type': 'application/json', **({'content-length': length} if length else {})}
            async with peer([response[:2], response[2:]], json_mode=True, headers=headers,
                            limits=ClientLimits(max_json_response_bytes=bound)) as (client, _, wire, _, _):
                try: result = await client.request('check.post', values)
                except ClientError as error: assert not accepted and error.status == 502
                else: assert accepted and result == 'reply'
                assert wire.closed
    # Core's supported 40 MiB retained package and 50 MiB source use base64 JSON.
    ten = base64.b64encode(b'x' * (10 * 1024 * 1024)).decode()
    package = {'text': json.dumps({'evidence': [{'contentBase64': ten}] * 4}, separators=(',', ':'))}
    source = base64.b64encode(b'y' * (50 * 1024 * 1024)).decode()
    payload = json.dumps(source).encode()
    configured = ClientLimits(max_request_bytes=64 * 1024 * 1024, max_json_response_bytes=80 * 1024 * 1024)
    async with peer([response], json_mode=True, headers={'content-type':'application/json'},
                    limits=configured, use_generated=True) as (client, service, wire, _, _):
        assert await client.check_post(values) == 'reply' and wire.closed
        assert service.client_limits is configured
    async with peer([payload], json_mode=True, headers={'content-type': 'application/json'}, limits=configured) as (client, service, wire, requests, _):
        assert service.client_limits is configured
        assert await client.request('check.post', {'params': {'key': 'item'}, 'body': package}) == source
        assert 16 * 1024 * 1024 < len(requests[0].content) < configured.max_request_bytes and wire.closed
    async with peer([payload], json_mode=True, headers={'content-type': 'application/json'}) as (client, service, wire, requests, _):
        assert service.client_limits == defaults
        try: await client.request('check.post', {'params': {'key': 'item'}, 'body': package})
        except ValueError: assert not requests
        else: raise AssertionError('Default request bound was widened')
        try: await client.request('check.post', values)
        except ClientError as error: assert error.status == 502 and wire.closed
        else: raise AssertionError('Default response bound was widened')
    for action in ('cancel', 'retire', 'close'):
        async with peer([], json_mode=True, limits=configured) as (client, service, _, _, snapshot):
            entered, closed = asyncio.Event(), asyncio.Event()
            class PendingJson(httpx.AsyncByteStream):
                async def __aiter__(self):
                    yield b'"' + b'x' * (17 * 1024 * 1024)
                    entered.set()
                    await asyncio.Event().wait()
                async def aclose(self): closed.set()
            async def respond(request):
                return httpx.Response(200, headers={'content-type': 'application/json'}, stream=PendingJson())
            await service.clients._http.aclose()
            service.clients._http = httpx.AsyncClient(transport=httpx.MockTransport(respond))
            task = asyncio.create_task(client.request('check.post', values))
            try:
                await asyncio.wait_for(entered.wait(), 3)
                if action == 'cancel': task.cancel()
                elif action == 'retire': await service.apply_snapshot(deepcopy(snapshot['snapshot']))
                else: await service.aclose()
                done, _ = await asyncio.wait([task], timeout=1)
                assert task in done and closed.is_set() and not service.clients._pending
                if action == 'retire':
                    assert isinstance(task.exception(), ClientError) and task.exception().status == 503
                else: assert task.cancelled()
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


async def main():
    await limit_cases()
    values = {'params': {'key': 'item'}}
    valid = b'{"kind":"item","data":"hello"}\n{"kind":"summary","data":1}\n{"kind":"end","count":1}\n'
    for chunks in ([valid], [bytes([value]) for value in valid]):
        async with peer(chunks) as (client, _, wire, requests, _):
            async with client.stream('check.get', values) as frames:
                result = [frame async for frame in frames]
            assert [frame['kind'] for frame in result] == ['item', 'summary', 'end']
            assert wire.closed and requests[0].headers['accept'] == 'application/x-ndjson'
    async with peer([valid], use_generated=True) as (client, _, wire, _, _):
        async with client.check_get_stream(values) as frames:
            assert len([frame async for frame in frames]) == 3
        assert wire.closed
    async with peer([b'download'], raw=True, use_generated=True) as (client, _, wire, _, _):
        async with client.check_get(values) as response:
            assert b''.join([chunk async for chunk in response.body]) == b'download'
        assert wire.closed
    sse = b'event: item\r\ndata: {"kind":"item","data":"hello"}\r\n\r\nevent: end\r\ndata: {"kind":"end","count":1}\r\n\r\n'
    async with peer([bytes([byte]) for byte in sse], headers={'content-type': 'text/event-stream'}) as (client, _, wire, requests, _):
        async with client.stream('check.get', values, transport='sse') as frames:
            assert len([frame async for frame in frames]) == 2
        assert requests[0].url.path.endswith('/item/__sse') and wire.closed
    async with peer([b': heartbeat\n\ndata: "hello"\n\n'], headers={'content-type': 'text/event-stream'}) as (client, _, wire, _, _):
        async with client.subscribe('check.get', av.string(), values) as events:
            assert [event async for event in events] == ['hello']
        assert wire.closed
    async with peer([b'data: plain text\n\n'], headers={'content-type': 'text/event-stream'}) as (client, _, wire, _, _):
        async with client.subscribe('check.get', av.string(), values, text=True) as events:
            assert [event async for event in events] == ['plain text']
        assert wire.closed
    failures = [b'',  b'{"kind":"item","data":"hello"}\n', b'{"kind":"item","data":1}\n',
        b'{"kind":"end","count":1}\n', b'{"kind":"end","count":0}', b'not json\n',
        b'{"kind":"error","error":"secret","message":"secret"}\n',
        b'{"kind":"summary","data":1}\n{"kind":"item","data":"bad"}\n',
        b'{"kind":"end","count":0}\n{"kind":"end","count":0}\n',
        b'{"kind":"item","data":"' + b'x' * 200 + b'"}\n']
    for payload in failures:
        async with peer([payload]) as (client, _, wire, _, _):
            try:
                async with client.stream('check.get', values, max_frame_bytes=100) as frames:
                    [frame async for frame in frames]
            except ClientError as error:
                assert error.status == 502 and 'secret' not in str(error)
            else: raise AssertionError(payload)
            assert wire.closed
    async with peer([b'download'], raw=True) as (client, _, wire, _, _):
        async with client.raw('check.get', values) as response:
            assert response.status == 200
            assert b''.join([chunk async for chunk in response.body]) == b'download'
        assert wire.closed
    async with peer([b'too large'], raw=True) as (client, _, wire, _, _):
        try:
            async with client.raw('check.get', values, max_bytes=2) as response:
                [chunk async for chunk in response.body]
        except ClientError: pass
        else: raise AssertionError('Unbounded raw response')
        assert wire.closed
    for status, headers in [(302, None), (200, {'content-type': 'application/json'}), (200, {'content-encoding': 'gzip'})]:
        async with peer([], status=status, headers=headers) as (client, _, wire, _, _):
            try:
                async with client.stream('check.get', values): pass
            except ClientError: pass
            else: raise AssertionError('Invalid upstream accepted')
            assert wire.closed
    async with peer([valid]) as (client, _, wire, _, _):
        async with client.stream('check.get', values) as frames:
            assert (await anext(frames))['kind'] == 'item'
        assert wire.closed
    async with peer([valid]) as (client, service, wire, _, source):
        entered = asyncio.Event()
        async def consume():
            async with client.stream('check.get', values):
                entered.set()
                await asyncio.Event().wait()
        task = asyncio.create_task(consume())
        await entered.wait()
        await service.apply_snapshot(deepcopy(source['snapshot']))
        try: await asyncio.wait_for(task, 1)
        except asyncio.CancelledError: pass
        else: raise AssertionError('Retired stream was not cancelled')
        assert wire.closed
    # JSON calls must retire promptly both before headers and during the body.
    for phase in ('headers', 'body'):
        async with peer([valid]) as (client, service, _, _, source):
            entered, stopped, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()
            async def block():
                entered.set()
                try: await asyncio.Event().wait()
                finally: stopped.set()
            class PendingBody(httpx.AsyncByteStream):
                async def __aiter__(self):
                    yield b'{'
                    await block()
                async def aclose(self): closed.set()
            async def pending(request):
                if phase == 'headers': await block()
                return httpx.Response(200, headers={'content-type': 'application/json'}, stream=PendingBody())
            await service.clients._http.aclose()
            service.clients._http = httpx.AsyncClient(transport=httpx.MockTransport(pending))
            task = asyncio.create_task(client.request('check.get', values))
            try:
                await asyncio.wait_for(entered.wait(), 1)
                await service.apply_snapshot(deepcopy(source['snapshot']))
                done, _ = await asyncio.wait([task], timeout=1)
                assert task in done and not task.cancelled() and stopped.is_set(), 'Retired JSON request kept using its old policy'
                assert isinstance(task.exception(), ClientError) and task.exception().status == 503, 'Retirement lost its configuration-unavailable result'
                assert phase != 'body' or closed.is_set(), 'Retired JSON response was not closed'
                assert not service.clients._pending, 'Retired JSON request leaked task ownership'
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
    source = fixture()
    source['routes'][0]['operations'][0]['finite'] = {'itemSchema': export(av.string()), 'summarySchema': export(av.int_())}
    with tempfile.TemporaryDirectory(prefix='bp-stream-types-') as directory:
        path = Path(directory)
        (path / 'peer.py').write_text(generate_client(build_registry(source).schema(source['declaration']), 'Peer'))
        positive = "from peer import Peer\nasync def read(client: Peer) -> str:\n    async with client.check_get_stream({'params': {'key': 'one'}}) as frames:\n        async for frame in frames:\n            if frame['kind'] == 'item':\n                return frame['data']\n    return ''\n"
        (path / 'positive.py').write_text(positive)
        (path / 'negative.py').write_text(positive.replace('-> str:', '-> int:').replace("return ''", 'return 0'))
        command = [sys.executable, '-m', 'mypy', '--follow-imports=silent', '--follow-untyped-imports', '--cache-dir', str(path / 'cache')]
        environment = {**os.environ, 'MYPYPATH': str(Path(__file__).resolve().parents[1] / 'python')}
        accepted = subprocess.run([*command, str(path / 'peer.py'), str(path / 'positive.py')], env=environment, text=True, capture_output=True)
        assert accepted.returncode == 0, accepted.stdout + accepted.stderr
        rejected = subprocess.run([*command, str(path / 'negative.py')], env=environment, text=True, capture_output=True)
        assert rejected.returncode != 0 and '[return-value]' in rejected.stdout, rejected.stdout + rejected.stderr
    print('Python raw/stream clients: framing, validation, bounds, cleanup and snapshot retirement passed')

asyncio.run(main())
