"""Serve the owner over SSH stream forwarding and gate a single local RFB peer.

The peer is let in by the owner's timed share from the viewer, or by the paired link (link.py) for
the length of one Orbit session. Either way the viewer's Take control ends it."""
import asyncio
import contextlib
import grp
import math
import os
from pathlib import Path
import re
import time
import socket

from aiohttp import web, WSMsgType

ROOT = Path(__file__).resolve().parent
SEAT = "/run/orbit-seat/rfb.sock"
BRIDGE = Path("/run/orbit-bridge/assistant.sock")
TASKS = BRIDGE.with_name("tasks.sock")
HOSTED = BRIDGE.with_name("hosted.sock")
NAME = Path("/etc/orbit/name")
LEASE = 600


async def paired(*coroutines):
    jobs = [asyncio.create_task(c) for c in coroutines]
    try:
        await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)


async def copy(reader, send):
    while data := await reader.read(65536):
        await send(data)


def stream_sink(writer):
    async def send(data):
        writer.write(data)
        await writer.drain()
    return send


class Seat:
    def __init__(self):
        self.owner = None
        self.commands = None
        self.peer = None
        self.hosted = None
        self.expires = 0
        self.timer = None

    def shared(self):
        return bool(self.hosted or (self.owner and time.monotonic() < self.expires))

    def revoke(self):
        self.expires = 0
        if self.timer:
            self.timer.cancel()
            self.timer = None
        if self.commands:
            self.commands.cancel()
        if self.peer:
            self.peer.cancel()
        if self.hosted:
            self.hosted.cancel()

    async def session(self, reader, writer):
        """The paired link holds this open for one Orbit session."""
        if self.hosted or self.peer or self.expires:
            writer.close()
            return
        self.hosted = asyncio.current_task()
        try:
            writer.write(b"Orbit/1\n")
            await writer.drain()
            await reader.read(1)
        except OSError:
            pass
        finally:
            self.hosted = None
            self.revoke()
            writer.close()

    async def bridge(self, reader, writer):
        """Only a local, explicitly enrolled bridge may use this Unix socket."""
        task = asyncio.current_task()
        upstream = None
        try:
            if self.peer or not self.shared():
                return
            self.peer = task
            source, upstream = await asyncio.open_unix_connection(SEAT)
            await paired(copy(source, stream_sink(writer)), copy(reader, stream_sink(upstream)))
        except OSError:
            pass
        finally:
            writer.close()
            if upstream:
                upstream.close()
            if self.peer is task:
                self.peer = None
                self.revoke()

    async def tasks(self, reader, writer):
        """Bind this command stream to exactly the currently granted RFB connection."""
        peer = self.peer

        def active():
            return peer and self.peer is peer and self.shared()

        target = None
        try:
            if not active() or self.commands:
                return
            self.commands = asyncio.current_task()
            source, target = await asyncio.open_unix_connection("/run/orbit-seat/actions.sock")
            if not active():
                return
            writer.write(b"Orbit/1\n")
            await writer.drain()
            while active():
                data = await reader.readline()
                if not data.endswith(b"\n") or not active():
                    return
                target.write(data)
                await target.drain()
                reply = await asyncio.wait_for(source.readline(), 6)
                if not reply.endswith(b"\n"):
                    return
                writer.write(reply)
                await writer.drain()
        except (OSError, ValueError, asyncio.TimeoutError):
            pass
        finally:
            if self.commands is asyncio.current_task():
                self.commands = None
            if target:
                target.close()
            writer.close()

    async def screen(self, request):
        if self.owner:
            raise web.HTTPConflict(text="Already open. Disconnect the other viewer first.")
        self.owner = asyncio.current_task()
        ws = web.WebSocketResponse(protocols=("binary",), heartbeat=15, compress=False)
        writer = None
        try:
            source, writer = await asyncio.open_unix_connection(SEAT)
            await ws.prepare(request)

            async def receive():
                async for msg in ws:
                    if msg.type != WSMsgType.BINARY:
                        break
                    writer.write(msg.data)
                    await writer.drain()

            await paired(copy(source, ws.send_bytes), receive())
            await ws.close()
            return ws
        except OSError:
            raise web.HTTPServiceUnavailable(text="Desktop is starting.")
        finally:
            if not self.hosted:  # An Orbit session does not depend on this page being open.
                self.revoke()
            self.owner = None
            if writer:
                writer.close()

    async def status(self, request):
        if request.method == "POST":
            if request.path == "/allow" and self.owner:
                if self.expires or self.hosted:
                    raise web.HTTPConflict()
                self.expires = time.monotonic() + LEASE
                self.timer = asyncio.get_running_loop().call_later(LEASE, self.revoke)
            else:
                self.revoke()
        return web.json_response({
            "name": NAME.read_text().strip()[:48],
            # An Orbit session has no set end. The viewer shows it as a full share.
            "remaining": LEASE if self.hosted else max(0, math.ceil(self.expires - time.monotonic())),
            "attached": self.peer is not None,
        }, headers={"Cache-Control": "no-store"})


@web.middleware
async def local_only(request, handler):
    host = request.headers.get("Host", "")
    if not re.fullmatch(r"(127\.0\.0\.1|localhost):[1-9][0-9]{0,4}", host):
        raise web.HTTPForbidden()
    if request.method == "POST" or request.path == "/screen":
        if request.headers.get("Origin") != "http://" + host:
            raise web.HTTPForbidden()
    return await handler(request)


async def headers(request, response):
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; connect-src 'self' ws://" + request.host +
        "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"


async def index(request):
    return web.FileResponse(ROOT / "web/index.html", headers={"Cache-Control": "no-store"})


async def main():
    seat = Seat()
    app = web.Application(middlewares=[local_only])
    app.on_response_prepare.append(headers)
    app.add_routes([web.get("/", index), web.get("/screen", seat.screen),
                    web.get("/status", seat.status), web.post("/allow", seat.status),
                    web.post("/revoke", seat.status), web.static("/ui/", ROOT / "web"),
                    web.static("/novnc/", "/usr/share/novnc")])
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    # systemd owns the loopback listener. The viewer has no external network.
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise RuntimeError("Expected the orbit-viewer.socket listener")
    listener = socket.socket(fileno=3)
    if listener.getsockname() != ("127.0.0.1", 6080):
        raise RuntimeError("Expected a private loopback listener")
    BRIDGE.unlink(missing_ok=True)
    TASKS.unlink(missing_ok=True)
    HOSTED.unlink(missing_ok=True)
    async with (await asyncio.start_unix_server(seat.bridge, path=BRIDGE) as server,
                await asyncio.start_unix_server(seat.session, path=HOSTED),
                await asyncio.start_unix_server(seat.tasks, path=TASKS, limit=32768)):
        for path in (BRIDGE, TASKS, HOSTED):
            os.chown(path, -1, grp.getgrnam("orbit-bridge").gr_gid)
            path.chmod(0o660)
        await web.SockSite(runner, listener).start()
        try:
            await server.serve_forever()
        finally:
            seat.revoke()
            await runner.cleanup()


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(main())
