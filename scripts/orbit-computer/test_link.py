"""Offline tests. No VM, credentials, HTTP server or third-party packages required."""
import json
import runpy
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import MagicMock, Mock, call, patch

relay = runpy.run_path(str(Path(__file__).with_name("connect-orbit")))


class TestLink(TestCase):
    def test_equity_lookup_requires_specific_company_or_ticker(self):
        match = relay["equity_symbol"]
        company = dict(quoteType="EQUITY", symbol="MAP", longname="The Map.com, Inc.", exchange="NMS")
        foreign = dict(company, symbol="MAP.TO", exchange="TOR")
        product = dict(company, symbol="MM", longname="Map leveraged bull ETF")
        other = dict(company, symbol="MAPB", exchange="NYQ")
        pool = [None, {}, product, dict(company, quoteType="FUTURE"), foreign, company]
        self.assertEqual(match("Map", pool), "MAP")
        self.assertEqual(match("MAP.TO", pool), "MAP.TO")
        self.assertEqual(match("The Map.com", pool), "MAP")
        self.assertIsNone(match("Map.com", pool + [other]))
        self.assertIsNone(match("Ma", pool))
        self.assertIsNone(match("Map", [product, dict(company, symbol="X/../trade"), dict(company, quoteType="ETF")]))

    @patch("urllib.request.build_opener")
    def test_public_requests_stay_at_the_selected_source_and_fail_to_the_lookup_page(self, build):
        lookup = relay["public_lookup"]
        item = dict(query="One & Two", source="Yahoo Finance")
        self.assertEqual(lookup(dict(item, source="Wikipedia")), "https://en.wikipedia.org/wiki/Special:Search?search=One+%26+Two")
        self.assertEqual(lookup(dict(item, source="Web")), "https://duckduckgo.com/?q=One+%26+Two")
        for invalid in [dict(item, source="other"), dict(item, query="x\n"), dict(item, query="x" * 81)]:
            with self.assertRaises(ValueError):
                lookup(invalid)
        build.assert_not_called()
        response = MagicMock()
        read = response.__enter__.return_value.read
        client = build.return_value
        client.open.return_value = response
        read.return_value = json.dumps({"quotes": [dict(quoteType="EQUITY", shortname="One & Two", symbol="OTT")]})
        self.assertEqual(lookup(item), "https://finance.yahoo.com/quote/OTT/")
        self.assertEqual(client.open.call_args.args[0].full_url,
                         "https://query1.finance.yahoo.com/v1/finance/search?quotesCount=8&newsCount=0&q=One+%26+Two")
        read.assert_called_once_with(262144)
        read.side_effect = [b"{}", b"invalid", TimeoutError()]
        for _ in range(3):
            self.assertEqual(lookup(item), "https://finance.yahoo.com/lookup/?s=One+%26+Two")

    def test_research_rechecks_lease_and_preserves_the_heading_on_first_scroll(self):
        guest = object.__new__(relay["Desktop"])
        guest.frame = bytes(1440 * 900 * 3)
        guest.workspace = Mock()
        guest.write = Mock()
        guest.version = "page"
        guest.capture = Mock(side_effect=[b"ok", EOFError()])
        lookup = dict(action="lookup", source="Wikipedia", query="Map")
        with self.assertRaises(EOFError):
            guest.approve("page", lookup)
        guest.workspace.apply.assert_not_called()
        self.assertFalse(guest.approve("page", lookup))
        guest.version = "next"
        guest.capture = Mock(return_value=guest.frame)
        url = "https://en.wikipedia.org/wiki/Special:Search?search=Map"
        self.assertEqual(guest.approve("next", lookup), "Opened " + url)
        self.assertEqual(guest.capture.call_args_list, [call(1, 1), call(1, 1)])
        guest.workspace.apply.assert_called_once_with(dict(action="visit", url=url))
        for key, ticks in [("a", 2), ("b", 4)]:
            guest.version = key
            self.assertTrue(guest.approve(key, dict(action="scrollDown", x=480, y=500), True))
            self.assertEqual(len(guest.write.call_args.args[0]), ticks * 18)

    @patch("time.sleep")
    def test_only_guided_scroll_tolerates_unrelated_animation(self, _sleep):
        guest = object.__new__(relay["Desktop"])
        guest.frame = bytes(1440 * 900 * 3)
        guest.write = Mock()
        ticker = bytearray(guest.frame)
        ticker[:1440*3*32] = b"\xff" * (1440*3*32)
        guest.capture = Mock(return_value=ticker)
        wheel = dict(action="scrollDown", x=640, y=520)
        for action in [wheel, dict(wheel, action="click"), dict(action="type", text="text"), dict(action="key", key="Tab")]:
            guest.version = "v"
            self.assertFalse(guest.approve("v", action, action != wheel))
        guest.write.assert_not_called()
        guest.version = "v"
        self.assertTrue(guest.approve("v", wheel, True))
        self.assertFalse(guest.approve("v", wheel, True))
        for start, end in [(475, 565), (0, 380)]:
            changed = bytearray(guest.frame)
            changed[1440*3*start:1440*3*end] = b"\xff" * (1440*3*(end-start))
            guest.capture.return_value = changed
            guest.version = "new"
            self.assertFalse(guest.approve("new", wheel, True))
        guest.write.assert_called_once()

    @patch("time.sleep")
    def test_guided_scroll_requires_unchanged_target_even_with_a_stable_surrounding_page(self, _sleep):
        guest = object.__new__(relay["Desktop"])
        guest.frame = bytes(1440 * 900 * 3)
        guest.write = Mock()
        for x, y, width, height in [(640, 520, 96, 24), (640, 520, 1, 1), (0, 0, 1, 1), (1439, 899, 1, 1)]:
            with self.subTest(x=x, y=y, width=width):
                changed = bytearray(guest.frame)
                for row in range(y - height // 2, y - height // 2 + height):
                    start = (row * 1440 + x - width // 2) * 3
                    changed[start:start + width * 3] = b"\xff" * (width * 3)
                guest.capture = Mock(return_value=changed)
                guest.version = "shown"
                wheel = dict(action="scrollDown", x=x, y=y)
                self.assertFalse(guest.approve("shown", wheel, True))
                guest.capture.return_value = guest.frame
                self.assertFalse(guest.approve("shown", wheel, True))
        guest.write.assert_not_called()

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

    def test_blinking_caret_requires_the_exact_reviewed_image_to_return(self):
        guest = object.__new__(relay["Desktop"])
        guest.frame = bytes(51)
        guest.version = "shown"
        guest.capture = Mock(side_effect=[bytes([1]) * 51] * 3 + [guest.frame])
        guest.write = Mock()
        with patch("time.sleep"):
            self.assertTrue(guest.approve("shown", {"action": "type", "text": "handbook"}))
        self.assertEqual(guest.capture.call_count, 4)
        guest.write.assert_called_once()
        self.assertIsNone(guest.version)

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

    def test_native_receipts_require_a_live_frame_and_cannot_be_replayed(self):
        guest = object.__new__(relay["Desktop"])
        guest.version = "f"
        guest.capture = Mock()
        guest.write = Mock()
        guest.workspace = Mock()
        guest.workspace.apply.return_value = "Saved and verified Workspace/note.txt"
        action = {"action": "note", "text": "Checklist"}
        self.assertFalse(guest.approve("old", action))
        self.assertEqual(guest.approve("f", action), "Saved and verified Workspace/note.txt")
        self.assertFalse(guest.approve("f", action))
        guest.capture.assert_called_once_with(1, 1)
        guest.workspace.apply.assert_called_once_with(action)
        guest.version = "second"
        guest.capture.side_effect = EOFError()
        with self.assertRaises(EOFError):
            guest.approve("second", action)
        self.assertFalse(guest.approve("second", action))
        guest.workspace.apply.assert_called_once()
        guest.write.assert_not_called()

    def test_workspace_rejection_does_not_consume_the_connection(self):
        handler = object.__new__(relay["Handler"])
        link = handler.server = object.__new__(relay["Link"])
        link.session = "session"
        link.expired = Mock(return_value=False)
        guest = link.desktop = Mock()
        guest.approve.side_effect = ["REJECTED", "CHECK_FILES", "Focused Files"]
        handler.headers = {"Origin": relay["ORIGIN"], "Host": "127.0.0.1:6081",
                           "Content-Type": "application/json", "Authorization": "Bearer session"}
        handler.path = "/apply"
        handler.rfile = Mock()
        handler.reply = Mock()
        for index, status in enumerate([422, 422, 200]):
            handler.rfile.read.return_value = json.dumps({"frame": str(index), "step": {"action": "open", "app": "Files"}})
            handler.do_POST()
            self.assertEqual(handler.reply.call_args.args[0], status)
            self.assertIs(link.desktop, guest)
        guest.close.assert_not_called()

    def test_wheel_only_sends_the_requested_direction_and_releases_each_tick(self):
        import struct
        for action, bit in [("scrollUp", 8), ("scrollDown", 16)]:
            data = relay["packet"]({"action": action, "x": 51, "y": 32})
            self.assertEqual(list(struct.iter_unpack(">BBHH", data)), [(5, m, 51, 32) for m in (0, bit, 0)] * 4)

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
