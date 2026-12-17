"""Desktop service tests using temporary files, no X session or real applications."""
import asyncio
from pathlib import Path
import json
import runpy
import tempfile
import unittest
from unittest.mock import Mock, AsyncMock, patch

actions = runpy.run_path(str(Path(__file__).resolve().parents[1] / "guest/desktop/actions.py"))
scope = actions["act"].__globals__


class Actions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.launch = Mock()
        override = patch.dict(scope, WORK=self.root, SHARING=self.root / "lease", launch=self.launch)
        override.start()
        self.addCleanup(override.stop)

    def test_new_text_files_only(self):
        original = self.root / "Scratchpad.txt"
        original.write_text("unchanged")
        for _ in range(2):
            receipt = actions["act"]({"action": "note", "text": "../../Scratchpad.txt\n🌎", "path": str(original)})
            self.assertIn("Saved and verified Workspace/", receipt)
            created = Path(self.launch.call_args.args[0][1])
            self.assertEqual(created.parent, self.root)
            self.assertEqual(created.suffix, ".txt")
            self.assertEqual(created.read_text(), "../../Scratchpad.txt\n🌎\n")
        self.assertEqual(len(list(self.root.glob("*.txt"))), 3)
        self.assertEqual(original.read_text(), "unchanged")

    def test_malformed_operations_never_launch(self):
        for body in ["", "  ", "unsafe\x00", "a"*4001, "🌎"*2001]:
            with self.assertRaises(ValueError):
                actions["act"]({"action": "note", "text": body})
        for url in ["http://example.org", "file:///etc/passwd", "https://user@example.org", "https://test/a b"]:
            with self.assertRaises(ValueError):
                actions["act"]({"action": "visit", "url": url})
        with self.assertRaises(KeyError):
            actions["act"]({"action": "open", "app": "Shell"})
        self.launch.assert_not_called()
        self.assertFalse(list(self.root.iterdir()))

    def test_rejection_and_retry_on_the_same_stream(self):
        reader, writer = Mock(), Mock()
        writer.drain = AsyncMock()
        reader.readline = AsyncMock(side_effect=[
            b'{"action":"open","app":"Shell"}\n', b'{"action":"bad"}\n',
            json.dumps({"action": "note", "text": "Pilot"}).encode()+b"\n", b""])
        asyncio.run(actions["client"](reader, writer))
        replies = [call.args[0] for call in writer.write.call_args_list]
        self.assertEqual(replies[:2], [b"REJECTED\n", b"REJECTED\n"])
        self.assertTrue(replies[2].startswith(b"Saved and verified Workspace/Pilot-"))
        self.assertFalse((self.root / "lease").exists())
        self.launch.assert_called_once()
        writer.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
