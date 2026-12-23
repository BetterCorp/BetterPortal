"""Per-target POSIX file queues. Jitter-free retry gaps and bounded sanitized history."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import sys
import time
from typing import NamedTuple

from .storage import FileStateStore

_DELAYS = (1, 5, 10, 15, 30, 60, 360, 720, 1440)
MAX_ATTEMPTS = len(_DELAYS) + 1
_WEEK = 7 * 86400


class DeliveryAttempt(NamedTuple):
    http_status: int
    limit: int


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def fingerprint(target):
    return sha256(encode([target.get(name) for name in (
        "tenantId", "appId", "serviceId", "eventId", "url", "secret", "revision", "ownerId", "ownerAuthServiceId", "permissions"
    )])).hexdigest()


@contextmanager
def _lock(path):
    # Hold the OS lock only during local synchronous index changes, never during HTTP.
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with path.with_suffix(".lock").open("a+b") as lock:
        if sys.platform == "win32":
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield


def _read(path):
    try: return json.loads(path.read_bytes())
    except FileNotFoundError: return {"pending": [], "history": [], "done": [], "next": 0}


def _change(path, fn, now):
    with _lock(path):
        state = _read(path)
        before = len(state["history"]) + len(state["done"])
        for field in ("history", "done"):
            state[field] = [row for row in state[field] if row["ts"] > now - _WEEK]
        changed, result = fn(state)
        if changed or before != len(state["history"]) + len(state["done"]):
            data = encode(state)
            if len(data) > 17 * 1024 * 1024: raise ValueError("Webhook queue at capacity")
            prepared = FileStateStore(path)._prepare(data)
            try:
                os.replace(prepared, path)
                if os.name != "nt":
                    fd = os.open(path.parent, os.O_RDONLY)
                    try: os.fsync(fd)
                    finally: os.close(fd)
            finally: prepared.unlink(missing_ok=True)
        return result


async def _commit(path, fn, now):
    # Cancelling to_thread cannot stop a file mutation. Keep the queue alive
    # through atomic replacement and lock release, even on repeated cancellation.
    write = asyncio.create_task(asyncio.to_thread(_change, path, fn, now))
    try:
        return await asyncio.shield(write)
    except asyncio.CancelledError:
        while not write.done():
            try: await asyncio.shield(write)
            except asyncio.CancelledError: continue
            except Exception: break
        if not write.cancelled():
            write.exception()
        raise


class DeliveryQueue:
    def __init__(self, directory: Path, send):
        self.directory, self._send = directory, send
        self.now = time.time

    def _path(self, target_id):
        return self.directory / (sha256(target_id.encode()).hexdigest() + ".json")

    async def enqueue(self, target, scope, payload, key):
        identifier = sha256(encode([target["id"], scope["tenantId"], scope["appId"], scope["serviceId"], scope["eventId"], key])).hexdigest()
        now = self.now()
        def add(state):
            if any(row["id"] == identifier for field in ("pending", "done") for row in state[field]):
                return False, identifier
            if len(state["pending"]) >= 512: raise ValueError("Webhook queue at capacity")
            if not state["pending"]: state["next"] = now
            state["pending"].append({"id": identifier, "targetId": target["id"], "fingerprint": fingerprint(target),
                                     "scope": scope, "payload": payload, "attempts": 0, "ts": now})
            if len(encode(state["pending"])) > 16 * 1024 * 1024: raise ValueError("Webhook queue at capacity")
            return True, identifier
        return await _commit(self._path(target["id"]), add, now)

    async def status(self, target_id):
        state = await asyncio.to_thread(_read, self._path(target_id))
        history = [{key: value for key, value in item.items() if key != "ts"} for item in state["history"] if item["ts"] > self.now() - _WEEK]
        return {"pending": len(state["pending"]), "history": history, "lastAttempt": history[0] if history else None,
                "nextAttemptAt": iso(state["next"]) if state["pending"] else None}

    async def drain(self):
        for path in await asyncio.to_thread(lambda: list(self.directory.glob("*.json"))):
            try:
                for _ in range(16):
                    if not await self._process(path): break
            except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError):
                # Isolate a malformed/unavailable target from the other registrations.
                continue

    async def _process(self, path):
        now, claim = self.now(), secrets.token_hex(16)
        def take(state):
            if not state["pending"] or state["next"] > now: return False, None
            state.update(claim=claim, next=now + 60)
            return True, state["pending"][0]
        record = await _commit(path, take, now)
        if not record: return False
        if record["ts"] <= now - _WEEK: status = "cancelled"
        else:
            try: status = await asyncio.wait_for(self._send(record), 30)
            except Exception: status = "paused"
        finished = self.now()
        def complete(state):
            if state.get("claim") != claim: return False, False
            del state["claim"]
            head = state["pending"][0]
            attempt = {"id": head["id"], "ts": finished, "at": iso(finished), "durationMs": int((finished - now) * 1000)}
            if isinstance(status, DeliveryAttempt):
                head["attempts"] += 1
                if status.http_status: attempt["httpStatus"] = status.http_status
                if 200 <= status.http_status < 300: outcome = "delivered"
                elif head["attempts"] >= status.limit: outcome = "failed"
                else: outcome = "retrying"
            else: outcome = status
            attempt.update(state=outcome, attempt=head["attempts"])
            if outcome == "paused" and state["history"] and state["history"][0]["state"] == "paused":
                state["history"].pop(0)
            state["history"] = [attempt, *state["history"][:99]]
            if outcome in ("paused", "retrying"):
                state["next"] = finished + (1 if outcome == "paused" else _DELAYS[head["attempts"] - 1]) * 60
                return True, False
            state["pending"].pop(0)
            state["done"] = [{"id": head["id"], "ts": finished}, *state["done"][:1023]]
            state["next"] = finished
            return True, bool(state["pending"])
        return await _commit(path, complete, finished)
