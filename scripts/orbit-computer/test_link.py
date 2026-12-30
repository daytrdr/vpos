"""Offline tests. No VM, credentials, network or third-party packages required."""
import asyncio
import json
import runpy
import struct
import threading
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import AsyncMock, MagicMock, Mock, call, patch

relay = runpy.run_path(str(Path(__file__).with_name("guest") / "link.py"))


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

    def session(self, **desktop):
        """A link with one open session on a scripted desktop."""
        link = relay["Link"]()
        guest = Mock(**desktop)
        link.session = Mock(id="session", used=100, desktop=guest)
        return link, link.session, guest

    def test_a_session_ends_with_the_guest_or_when_idle_and_only_answers_its_own_id(self):
        with patch("time.monotonic", return_value=150):
            link, session, guest = self.session()
            self.assertEqual(link.answer({"id": 1, "op": "check", "session": "other"}), {"id": 1, "error": "ended"})
            self.assertEqual(link.answer({"id": 2, "op": "close", "session": "other"}), {"id": 2})
            guest.capture.assert_not_called()
            session.close.assert_not_called()
            self.assertEqual(link.answer({"id": 3, "op": "check", "session": "session"}), {"id": 3})
            guest.capture.assert_called_once_with(1, 1)
            self.assertEqual(session.used, 150)
            guest.capture.side_effect = EOFError()
            self.assertEqual(link.answer({"id": 4, "op": "check", "session": "session"}), {"id": 4, "error": "ended"})
            session.close.assert_called_once()
            self.assertIsNone(link.session)

            link, session, _ = self.session()
            link.end(60)
            session.close.assert_not_called()
            link.end(50)
            session.close.assert_called_once()
            self.assertIsNone(link.session)

    def test_a_new_session_waits_for_the_last_to_end_but_not_past_take_control(self):
        link, last, _ = self.session()
        opened = Mock(id="next")
        # EOFError is a session the viewer granted, then ended before the desktop answered.
        start = Mock(side_effect=[relay["Busy"](), opened, EOFError()])
        with patch.dict(relay["Link"].perform.__globals__, Session=start), patch("time.sleep"):
            self.assertEqual(link.answer({"id": 1, "op": "open"}), {"id": 1, "session": "next", "takeControl": True, "workspaceActions": True})
            last.close.assert_called_once()
            self.assertIs(link.session, opened)
            self.assertEqual(link.answer({"id": 2, "op": "open"}), {"id": 2, "error": "ended"})
        self.assertEqual(start.call_count, 3)

    def test_a_request_never_reaches_the_desktop_after_the_connection_ends(self):
        async def scenario():
            link = Mock()
            started, finish = asyncio.Event(), threading.Event()
            loop = asyncio.get_running_loop()
            order = []

            def answer(request):
                order.append(request["op"])
                loop.call_soon_threadsafe(started.set)
                finish.wait(5)
                return {}
            link.answer = answer
            link.end = lambda *idle: order.append("end")

            class Stream:
                send_str = AsyncMock()

                async def __aiter__(self):
                    for op in ("apply", "second"):
                        yield Mock(data=json.dumps({"id": 1, "op": op}))
                    await started.wait()
            serving = asyncio.create_task(relay["serve"](Stream(), link))
            await started.wait()
            finish.set()
            await serving
            return order
        self.assertEqual(asyncio.run(scenario()), ["apply", "end"])

    def test_watching_reports_every_change_once_and_never_leaves_an_old_answer_for_a_capture(self):
        width, height = 1440, 900
        guest = object.__new__(relay["Desktop"])
        answers, requests = bytearray(), []
        guest.process = Mock()
        guest.write = lambda data: requests.append(struct.unpack(">BBHHHH", data))

        def read(count):
            data = answers[:count]
            del answers[:count]
            return data
        guest.read = read

        def answer(value, *areas):
            answers.extend(struct.pack(">BxH", 0, len(areas)))
            for x, y, w, h in areas:
                answers.extend(struct.pack(">HHHHi", x, y, w, h, 0) + bytes([value]) * (w * h * 4))
        whole, corner = (0, 0, width, height), (0, 0, 1, 1)
        with patch("select.select", side_effect=lambda *_: ([1] if answers else [], [], [])):
            answer(1, whole)
            self.assertEqual(guest.watch(), whole)
            self.assertIsNone(guest.watch())  # Asks for the next change, which has not come yet.
            self.assertIsNone(guest.watch())
            self.assertEqual(requests, [(3, 0) + whole, (3, 1, 0, 1, width, height - 1)])
            answers.extend(b"\x02")  # A bell is no change.
            self.assertIsNone(guest.watch())
            answers.extend(b"\x02")
            answer(2, (10, 20, 5, 5), (30, 40, 10, 10))
            self.assertEqual(guest.watch(), (10, 20, 30, 30))
            self.assertEqual(guest.shown[(20 * width + 10) * 3], 2)

            # The awaited change was already on its way when something else needed an answer.
            self.assertIsNone(guest.watch())
            answer(3, (50, 60, 2, 2))
            answer(4, corner)
            answer(4, corner)
            guest.capture(1, 1)
            self.assertFalse(guest.asked)
            self.assertEqual(guest.watch(), (50, 60, 2, 2))
            # Or both come together.
            self.assertIsNone(guest.watch())
            answer(5, (0, 0, 1, 9), (70, 80, 2, 2))
            answer(5, corner)
            guest.capture(1, 1)
            self.assertEqual(guest.watch(), (0, 0, 72, 82))
            answer(6, whole)
            self.assertEqual(guest.capture(), bytes([6]) * (width * height * 3))
            self.assertEqual(answers, b"")
            # A capture for Orbit is followed by the whole display.
            answer(7, whole)
            self.assertEqual(guest.watch(), whole)

    def test_the_owners_input_passes_a_waiting_watch_and_voids_what_was_proposed(self):
        link, _, guest = self.session()
        events = [{"x": 1439, "y": 899, "buttons": 1}, {"key": 0xffe3, "down": True}, {"key": 0x0101f600, "down": False}]
        ask = {"id": 1, "op": "input", "session": "session", "events": events}
        with link.lock:  # As while a watch waits.
            self.assertEqual(link.input(ask), {"id": 1})
            guest.write.assert_called_once_with(struct.pack(">BBHHBBHIBBHI", 5, 1, 1439, 899, 4, 1, 0, 0xffe3, 4, 0, 0, 0x0101f600))
            self.assertIsNone(guest.version)
            for bad in [{"x": 1440, "y": 0, "buttons": 0}, {"x": 0, "y": 0, "buttons": 128}, {"x": True, "y": 0, "buttons": 0},
                        {"key": 0, "down": True}, {"key": 97, "down": 1}, {"key": 97}, {}, 5]:
                with self.subTest(bad=bad):
                    self.assertEqual(link.input({**ask, "events": [events[0], bad]}), {"id": 1, "error": "ended"})
            self.assertEqual(link.input({**ask, "session": "other"}), {"id": 1, "error": "ended"})
            guest.write.assert_called_once()

    def test_pairing_accepts_only_the_address_orbit_shows(self):
        good = "https://ai.example/api/orbit-computer/" + "a" * 64 + "#" + "b" * 64
        with patch("urllib.request.build_opener") as build:
            for address in [good[:-1], good.replace("https", "http"), good.replace("#", "?"), good + "\n",
                            good.replace("ai.example", "user@ai.example"), good.replace("orbit-computer", "x/../y")]:
                with self.subTest(address=address), self.assertRaises(SystemExit):
                    relay["pair"](address)
            build.assert_not_called()
            build.return_value.open.side_effect = OSError()
            with self.assertRaises(SystemExit):
                relay["pair"](good)
            request = build.return_value.open.call_args.args[0]
        self.assertEqual(request.full_url, good.split("#")[0])
        self.assertEqual(request.get_header("Authorization"), "Bearer " + "b" * 64)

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

    def test_workspace_rejection_does_not_end_the_session(self):
        link, session, guest = self.session()
        guest.approve.side_effect = ["REJECTED", "CHECK_FILES", "Focused Files", True, False]
        step = {"action": "open", "app": "Files"}
        for result in [{"status": "rejected"}, {"status": "unverified"}, {"status": "applied", "receipt": "Focused Files"},
                       {"status": "applied", "receipt": ""}, {"status": "stale"}]:
            answer = link.answer({"id": 1, "op": "apply", "session": "session", "frame": "f", "step": step, "guided": False})
            self.assertEqual(answer, {"id": 1, "result": result})
        guest.approve.assert_called_with("f", step, False)
        session.close.assert_not_called()

    def test_wheel_only_sends_the_requested_direction_and_releases_each_tick(self):
        import struct
        for action, bit in [("scrollUp", 8), ("scrollDown", 16)]:
            data = relay["packet"]({"action": action, "x": 51, "y": 32})
            self.assertEqual(list(struct.iter_unpack(">BBHH", data)), [(5, m, 51, 32) for m in (0, bit, 0)] * 4)


if __name__ == "__main__":
    main()
