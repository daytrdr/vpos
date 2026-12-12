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

    def test_one_line_unicode_matches_the_model_schema(self):
        encode = relay["packet"]
        for text in ["Hello\u00a0there", "😀" * 250, "a" * 498 + "😀"]:
            self.assertEqual(len(encode({"action": "type", "text": text})), len(text) * 16)
        for text in ["line\u2028break", "hidden\u200bformat", "x\t", "\x00", "😀" * 251, "a" * 499 + "😀"]:
            with self.assertRaises(ValueError):
                encode({"action": "type", "text": text})

    def test_status_does_not_renew_an_ended_or_expired_guest(self):
        for state in ("exited", "expired", "stream closed", "connected"):
            with self.subTest(state=state), patch("time.monotonic", return_value=100), patch("builtins.print"):
                handler = object.__new__(relay["Handler"])
                link = handler.server = object.__new__(relay["Link"])
                guest = link.desktop = Mock()
                guest.process.poll.return_value = 0 if state == "exited" else None
                if state == "stream closed":
                    guest.capture.side_effect = EOFError()
                link.session = "session"
                previous = link.last = 80 if state == "expired" else 99
                handler.headers = {"Origin": relay["ORIGIN"], "Host": "127.0.0.1:6081",
                                   "Content-Type": "application/json", "Authorization": "Bearer session"}
                handler.path = "/status"
                handler.rfile = Mock()
                handler.reply = Mock()
                handler.do_POST()
                if state == "connected":
                    handler.reply.assert_called_once_with(204)
                    self.assertEqual(link.last, 100)
                    self.assertEqual(link.session, "session")
                else:
                    handler.reply.assert_called_once_with(410)
                    self.assertIsNone(link.session)
                    self.assertEqual(link.last, previous)
                    guest.close.assert_called_once()
                if state in ("expired", "exited"):
                    guest.capture.assert_not_called()
                else:
                    guest.capture.assert_called_once_with(1, 1)

    def test_changed_top_right_target_requires_new_approval(self):
        desktop = object.__new__(relay["Desktop"])
        desktop.version = "shown"
        desktop.frame = bytearray(1440 * 900 * 3)
        changed = desktop.frame.copy()
        changed[(10 * 1440 + 1200) * 3] = 1
        desktop.capture = Mock(return_value=changed)
        desktop.write = Mock()
        action = {"action": "click", "x": 1200, "y": 10}
        with patch("time.sleep"):
            self.assertFalse(desktop.approve("shown", action))
        desktop.capture.return_value = desktop.frame
        self.assertFalse(desktop.approve("shown", action))
        desktop.write.assert_not_called()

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
