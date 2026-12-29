"""The viewer's consent gate over real sockets, with no desktop, aiohttp or systemd."""
import asyncio
from pathlib import Path
import runpy
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

web = types.SimpleNamespace(middleware=lambda handler: handler, HTTPConflict=type("Conflict", (Exception,), {}))
with patch.dict(sys.modules, aiohttp=types.SimpleNamespace(web=web, WSMsgType=None)):
    viewer = runpy.run_path(str(Path(__file__).resolve().parents[1] / "guest/viewer.py"))


class Consent(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = tmp.name + "/"
        self.seat = viewer["Seat"]()

        async def display(reader, writer):
            writer.write(b"RFB 003.008\n")
            await reader.read()
            writer.close()
        override = patch.dict(viewer["Seat"].bridge.__globals__, SEAT=self.path + "seat")
        override.start()
        self.addCleanup(override.stop)
        for name, handler in [("seat", display), ("hosted", self.seat.session), ("bridge", self.seat.bridge)]:
            server = await asyncio.start_unix_server(handler, path=self.path + name)
            self.addCleanup(server.close)

    async def open(self, name):
        reader, writer = await asyncio.open_unix_connection(self.path + name)
        self.addCleanup(writer.close)
        return reader, writer

    async def read(self, reader):
        return await asyncio.wait_for(reader.read(64), 3)

    async def test_a_hosted_session_admits_one_peer_until_it_closes(self):
        self.assertEqual(await self.read((await self.open("bridge"))[0]), b"")
        grant, holder = await self.open("hosted")
        self.assertEqual(await self.read(grant), b"Orbit/1\n")
        self.assertEqual(await self.read((await self.open("hosted"))[0]), b"")
        peer, _ = await self.open("bridge")
        self.assertEqual(await self.read(peer), b"RFB 003.008\n")
        self.assertEqual(await self.read((await self.open("bridge"))[0]), b"")
        with self.assertRaises(web.HTTPConflict):
            self.seat.owner = Mock()
            await self.seat.status(types.SimpleNamespace(method="POST", path="/allow"))
        self.seat.owner = None
        holder.close()
        self.assertEqual(await self.read(peer), b"")
        self.assertEqual(await self.read((await self.open("bridge"))[0]), b"")

    async def test_take_control_ends_a_hosted_session_and_the_next_can_start(self):
        for _ in range(2):
            grant, _writer = await self.open("hosted")
            self.assertEqual(await self.read(grant), b"Orbit/1\n")
            peer, _writer = await self.open("bridge")
            await self.read(peer)
            self.seat.revoke()
            self.assertEqual(await self.read(peer), b"")
            self.assertEqual(await self.read(grant), b"")

    async def test_a_hosted_session_never_joins_a_share_from_the_viewer(self):
        self.seat.owner, self.seat.expires = Mock(), float("inf")
        self.assertEqual(await self.read((await self.open("hosted"))[0]), b"")


if __name__ == "__main__":
    unittest.main()
