"""Offline tests. No VM, credentials, HTTP server or third-party packages required."""
import runpy
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import Mock, patch

relay = runpy.run_path(str(Path(__file__).with_name("connect-orbit")))


class TestLink(TestCase):
    def test_inputs_are_bounded(self):
        encode = relay["packet"]
        for action in ({"action": "key", "key": "Ctrl+Alt+t"}, {"action": "type", "text": "x\n"},
                       {"action": "click", "x": 1440, "y": 1}, {"action": "done"},
                       {"action": "type", "text": "x"*501}, {"action": "click", "x": True, "y": 1}):
            with self.assertRaises(ValueError):
                encode(action)
        self.assertEqual(len(encode({"action": "click", "x": 1439, "y": 899})), 18)
        self.assertEqual(len(encode({"action": "key", "key": "Ctrl+s"})), 32)

    def test_review_is_bound_to_one_frame_and_consumed_before_output(self):
        desktop = object.__new__(relay["Desktop"])
        desktop.write = Mock()
        desktop.version = "shown"
        desktop.frame = bytearray(1440*900*3)
        changed = desktop.frame.copy()
        changed[-1] = 1
        desktop.capture = Mock(return_value=changed)
        action = {"action": "type", "text": "guide"}
        self.assertFalse(desktop.approve("old", action))
        desktop.capture.assert_not_called()
        with patch("time.sleep"):
            self.assertFalse(desktop.approve("shown", action))
        desktop.write.assert_not_called()
        desktop.capture.return_value = desktop.frame.copy()
        self.assertFalse(desktop.approve("shown", action))
        desktop.version = "new"
        self.assertTrue(desktop.approve("new", action))
        self.assertFalse(desktop.approve("new", action))
        desktop.write.assert_called_once()

    def test_only_exact_origin_and_host(self):
        handler = object.__new__(relay["Handler"])
        handler.headers = {"Origin": relay["ORIGIN"], "Host": "127.0.0.1:6081"}
        self.assertTrue(handler.permitted())
        handler.headers["Origin"] += ".example.org"
        self.assertFalse(handler.permitted())
        handler.headers = {"Origin": relay["ORIGIN"], "Host": "example.org:6081"}
        self.assertFalse(handler.permitted())


if __name__ == "__main__":
    main()
