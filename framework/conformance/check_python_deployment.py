"""Deployment trust boundary and public discovery data projection."""
import asyncio
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import httpx
from betterportal.asgi import create_app
from betterportal.bootstrap import BootstrapCipher
from betterportal.context import ScopedConfig
from betterportal.hosting import DeploymentConfig, TrustedProxyMiddleware
from betterportal.environment import read_environment
from betterportal.service import Service
from betterportal.clients import ClientLimits
from hosting_cases import fixture
from python_registry import build_registry
from security_cases import TARGET

async def main():
    key = BootstrapCipher.generate_key()
    config = DeploymentConfig.from_env({'BP_CP_URL': 'https://cp.test', 'BP_PUBLIC_ORIGIN': 'https://service.test', 'BP_BOOTSTRAP_MASTER_KEY': key})
    assert key not in repr(config)
    unpaired = DeploymentConfig.from_env({'BP_PUBLIC_ORIGIN': 'https://service.test', 'BP_BOOTSTRAP_MASTER_KEY': key})
    assert unpaired.cp_url is None
    source = fixture()
    limits = ClientLimits(max_request_bytes=64 * 1024 * 1024, max_json_response_bytes=80 * 1024 * 1024)
    with tempfile.TemporaryDirectory() as state:
        managed = DeploymentConfig(None, 'https://service.test', Path(state), key)
        with patch('betterportal.asgi.create_app', wraps=create_app) as factory:
            managed.create_app(build_registry(source), source['declaration'], client_limits=limits, max_body_bytes=12345)
        instance = factory.call_args.args[0]
        assert instance.client_limits is limits
        assert factory.call_args.kwargs['max_body_bytes'] == 12345
        assert 'client_limits' not in factory.call_args.kwargs
        await instance.aclose()
    assert DeploymentConfig.from_env({'BP_CP_URL': '', 'BP_PUBLIC_ORIGIN': 'https://service.test',
        'BP_BOOTSTRAP_MASTER_KEY': key, 'BP_BOOTSTRAP_MASTER_KEY_FILE': ''}).cp_url is None
    with tempfile.TemporaryDirectory() as key_directory:
        key_file = Path(key_directory) / 'bootstrap-key'
        key_file.write_text(key)
        file_config = DeploymentConfig.from_env({'BP_PUBLIC_ORIGIN': 'https://service.test',
            'BP_BOOTSTRAP_MASTER_KEY': '', 'BP_BOOTSTRAP_MASTER_KEY_FILE': str(key_file)})
        assert file_config.bootstrap_master_key == key
    assert read_environment({'BP_REGISTRY_TOKEN': ''})['BP_REGISTRY_TOKEN'] == ''
    assert DeploymentConfig.from_env({'BP_PUBLIC_ORIGIN': 'https://service.test', 'BP_BOOTSTRAP_MASTER_KEY': key, 'BP_STATE_DIRECTORY': ''}).state_directory == Path('.')
    assert read_environment({"UNRELATED_SECRET": "ignored"}) == {}
    for name, value in (("BP_CP_URL", "http://remote.test"), ("BP_REGISTRY_URL", "not-a-url"),
                        ("BP_BOOTSTRAP_MASTER_KEY", "secret-invalid-key"), ("BP_REGISTRY_TOKEN", "secret\ntoken"),
                        ("BP_TRUSTED_PROXIES", "not-a-network"), ("BP_STATE_DIRECTORY", "bad\x00path")):
        try: read_environment({name: value})
        except ValueError as error:
            assert value not in str(error)
            assert name in str(error)
        else: raise AssertionError("Invalid environment setting was accepted: " + name)
    assert read_environment({"BP_REGISTRY_TOKEN": "publisher-token"})["BP_REGISTRY_TOKEN"] == "publisher-token"
    observed = []
    async def app(scope, receive, send):
        observed.append(scope)
        await send({'type': 'http.response.start', 'status': 200, 'headers': []})
        await send({'type': 'http.response.body', 'body': b'ok'})
    for peer, trusted in [('10.2.0.4', True), ('10.3.0.4', False)]:
        transport = httpx.ASGITransport(app=TrustedProxyMiddleware(app, ['10.2.0.0/24']), client=(peer, 1234))
        async with httpx.AsyncClient(transport=transport, base_url='http://internal.test') as client:
            headers = {'x-forwarded-host': 'app.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.2.0.5'}
            assert (await client.get('/', headers=headers)).status_code == 200
            scope = observed[-1]
            assert scope['scheme'] == ('https' if trusted else 'http')
            assert dict(scope['headers'])[b'host'] == (b'app.test' if trusted else b'internal.test')
            assert not any(key.startswith(b'x-forwarded') for key, _ in scope['headers'])
            headers['x-forwarded-host'] = 'app.test,evil.test'
            assert (await client.get('/', headers=headers)).status_code == (400 if trusted else 200)
    source = fixture()
    source['declaration']['shell'] = {'service': 'example', 'renderer': 'bootstrap5'}
    source['declaration']['developerResources'] = [{'id': 'ui.guide', 'kind': 'guide', 'title': 'UI', 'description': '', 'mediaType': 'text/markdown', 'content': '```markdown\n```python\nFULL RESOURCE\n```\n```'}]
    source['snapshot']['apps'][0]['shell'] = {'serviceId': TARGET, 'service': 'example', 'renderer': 'bootstrap5'}
    source['snapshot']['m2m'] = {'localServiceIds': [TARGET], 'services': [], 'bindings': [], 'grants': []}
    source['snapshot']['tenants'][0]['services'][0]['config'] = {'secret': 'PRIVATE-SENTINEL'}
    async with Service(build_registry(source), source['declaration'], ScopedConfig(source['snapshot'])) as service:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(service, mode='theme')), base_url='https://app.test') as client:
            response = await client.get('/.well-known/bp/ai.json')
            assert response.status_code == 200, response.text
            graph = response.json()
            assert graph['documents']['drop'] == 'https://app.test/llms-drop.txt'
            drop = await client.get('/llms-drop.txt')
            assert drop.status_code == 200 and drop.headers['cache-control'] == 'no-store', drop.text
            assert 'PRIVATE-SENTINEL' not in drop.text and 'FULL RESOURCE' in drop.text and 'betterportal-llms-drop.v1' in drop.text
            assert source['declaration']['developerResources'][0]['content'] in drop.text
            assert 'https://app.test/.well-known/bp/schema.json' in drop.text
            assert ':key' not in (await client.get('/sitemap.xml')).text
            changed = deepcopy(source['snapshot']); changed['apps'][0]['seo'] = {'visibility': 'private'}
            await service.apply_snapshot(changed)
            assert 'Disallow: /' in (await client.get('/robots.txt')).text
            assert '<url>' not in (await client.get('/sitemap.xml')).text
            assert (await client.get('/llms.txt', headers={'host': 'evil.test'})).status_code == 400
    from types import SimpleNamespace
    from betterportal.seo import documents
    def route(path, **kwargs):
        return {'path': path, 'enabled': True, 'serviceId': 'active', 'authRequired': False, **kwargs}
    seo_scope = SimpleNamespace(
        tenant={'services': [{'id': 'active', 'enabled': True}, {'id': 'disabled', 'enabled': False}]},
        app={'routes': [route('/'), route('/administrator'), route('/:id', authRequired=True),
            route('/admin', authRequired=True), route('/nested/:id', authRequired=True),
            route('/disabled', serviceId='disabled'), route('/bot', robots=[{'userAgent': 'Googlebot', 'access': 'disallow'}])]})
    docs = documents(seo_scope, 'https://app.test')
    groups = {}
    for line in docs['/robots.txt'].splitlines():
        if line.startswith('User-agent: '): current = groups.setdefault(line[12:], [])
        elif line.startswith(('Allow: ', 'Disallow: ')): current.append(tuple(line.split(': ', 1)))
    # Independent RFC 9309 matcher: anchored glob, longest rule, allow on ties.
    import re
    def allowed(agent, path):
        matches = []
        for access, pattern in groups[agent]:
            expression = re.escape(pattern).replace(r'\*', '.*').replace(r'\$', '$')
            if re.match(expression, path): matches.append((len(pattern.encode()), access == 'Allow'))
        return max(matches, default=(0, True))[1]
    for agent in ('*', 'Googlebot'):
        assert allowed(agent, '/') and allowed(agent, '/administrator')
        assert not allowed(agent, '/admin') and not allowed(agent, '/someone')
        assert not allowed(agent, '/nested/item') and not allowed(agent, '/disabled')
    assert not allowed('Googlebot', '/bot')
    assert '<loc>https://app.test/</loc>' in docs['/sitemap.xml']
    assert '<loc>https://app.test/admin</loc>' not in docs['/sitemap.xml']
    print('Python deployment: explicit proxy trust, secret configuration and public shell discovery passed')

asyncio.run(main())
