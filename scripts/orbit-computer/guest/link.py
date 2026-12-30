"""Keep this computer connected to its owner's Orbit, and carry out one session at a time.

The connection is outbound only. Everything that decides whether an input may still be applied is
here, beside the screen: a session on the desktop, the frame an input names, and the screen now.
"""
import asyncio
import base64
import contextlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import select
import socket
import struct
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

WIDTH, HEIGHT = 1440, 900
KEYS = {"Enter": 0xff0d, "Escape": 0xff1b, "Tab": 0xff09, "Backspace": 0xff08,
        "Up": 0xff52, "Down": 0xff54, "Left": 0xff51, "Right": 0xff53,
        "Ctrl+a": 97, "Ctrl+l": 108, "Ctrl+s": 115}
CONFIG = Path("/etc/orbit/link.json")
BRIDGE = "/run/orbit-bridge/"
IDLE = 90
WATCH = .5
AGENT = "Orbit-Computer/1"


def company_name(value):
    if not isinstance(value, str):
        return ""
    words = re.findall(r"[a-z0-9]+", value.casefold())
    if words[:1] == ["the"]:
        words.pop(0)
    while words and words[-1] in {"inc", "pbc", "ltd", "plc", "corp", "co", "company", "corporation", "limited", "the"}:
        words.pop()
    if words[-1:] == ["com"] and ".com" in value.casefold():
        words.pop()
    return " ".join(words)


def equity_symbol(query, quotes):
    """Prefer an exact company match. Never choose a leveraged product by substring."""
    symbols = set()
    companies = set()
    us_listings = set()
    target = company_name(query)
    for item in quotes:
        if not isinstance(item, dict) or item.get("quoteType") != "EQUITY":
            continue
        symbol = item.get("symbol")
        if not isinstance(symbol, str) or not re.fullmatch(r"[A-Z0-9][A-Z0-9.-]{0,14}", symbol):
            continue
        if symbol == query.strip().upper():
            symbols.add(symbol)
        if target and target in [company_name(item.get(field, "")) for field in ("shortname", "longname")]:
            companies.add(symbol)
            if item.get("exchange") in ("NMS", "NGM", "NCM", "NYQ", "ASE"):
                us_listings.add(symbol)
    # Honor a literal symbol. For company names use the US site's US listing
    # when it is unique. Multiple share classes stay in the lookup view.
    matches = symbols or us_listings or companies
    return next(iter(matches)) if len(matches) == 1 else None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def public_lookup(action):
    """Send the term to the specified public search service. Never return a price or a trade action."""
    query = action.get("query")
    if not isinstance(query, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9 .&'-]{0,79}", query):
        raise ValueError()
    term = urllib.parse.quote_plus(query.strip())
    source = action.get("source")
    if source == "Web":
        return "https://duckduckgo.com/?q=" + term
    if source == "Wikipedia":
        return "https://en.wikipedia.org/wiki/Special:Search?search=" + term
    if source != "Yahoo Finance":
        raise ValueError()
    endpoint = "https://query1.finance.yahoo.com/v1/finance/search?quotesCount=8&newsCount=0&q=" + term
    try:
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        request = urllib.request.Request(endpoint, headers={"User-Agent": "Orbit Computer research preview"})
        with client.open(request, timeout=4) as response:
            result = json.loads(response.read(262144))
        if isinstance(result, dict) and isinstance(result.get("quotes"), list):
            symbol = equity_symbol(query, result["quotes"])
            if symbol:
                return "https://finance.yahoo.com/quote/" + symbol + "/"
    except (OSError, ValueError, http.client.HTTPException, RecursionError):
        pass
    # A network problem or ambiguous result still leaves the actual lookup visible.
    return "https://finance.yahoo.com/lookup/?s=" + term


def same_scroll_context(before, after, x, y):
    """Wheel movement is relative. Preserve its surroundings while allowing independent animation."""
    if len(before) != WIDTH * HEIGHT * 3 or len(after) != len(before):
        return False
    if before == after:
        return True
    # Never allow a new control beneath the pointer to hide inside the grid's
    # tolerance. Compare every pixel around the actual target, even at the edges.
    left, right = max(0, x - 48), min(WIDTH, x + 49)
    for row in range(max(0, y - 24), min(HEIGHT, y + 25)):
        start, end = (row * WIDTH + left) * 3, (row * WIDTH + right) * 3
        if before[start:end] != after[start:end]:
            return False

    # Compare the application chrome and a grid of small patches around the pointer.
    # A video, ticker or clock elsewhere should not freeze scrolling. Never use this
    # comparison for a click, keyboard operation, or a manually reviewed wheel event.
    def unchanged(cx, cy):
        start = ((cy - 3) * WIDTH + cx - 4) * 3
        return all(before[i:i+24] == after[i:i+24] for i in range(start, start + WIDTH * 18, WIDTH * 3))

    def matches(points, fraction):
        available = [(cx, cy) for cx, cy in points if 4 <= cx < WIDTH - 4 and 3 <= cy < HEIGHT - 3]
        return bool(available) and sum(unchanged(cx, cy) for cx, cy in available) >= len(available) * fraction

    return (matches(((x + dx, y + dy) for dx in range(-144, 145, 24) for dy in range(-96, 97, 24)), .8)
            and matches(((cx, cy) for cx in range(16, WIDTH, 48) for cy in range(16, HEIGHT, 48)), .8))


def packet(action, *, short_scroll=False):
    """Encode exactly one visible, bounded operation. No scripts or shell transport."""
    if not isinstance(action, dict):
        raise ValueError()
    kind = action.get("action")
    if kind in ("click", "doubleClick", "scrollUp", "scrollDown"):
        x, y = action.get("x"), action.get("y")
        if type(x) is not int or type(y) is not int or not (0 <= x < WIDTH and 0 <= y < HEIGHT):
            raise ValueError()
        mask = {"scrollUp": 8, "scrollDown": 16}.get(kind, 1)
        # One scroll traverses a useful part of the page while leaving context in view.
        count = 2 if kind == "doubleClick" else 1
        if kind in ("scrollUp", "scrollDown"):
            count = 2 if short_scroll else 4
        return b"".join(struct.pack(">BBHH", 5, m, x, y) for m in (0, mask, 0)) * count

    def key(code, down):
        return struct.pack(">BBHI", 4, down, 0, code)

    def press(code):
        return key(code, 1) + key(code, 0)

    if kind == "key" and isinstance(action.get("key"), str) and action["key"] in KEYS:
        name = action["key"]
        stroke = press(KEYS[name])
        return key(0xffe3, 1) + stroke + key(0xffe3, 0) if name.startswith("Ctrl+") else stroke
    text = action.get("text")
    # Match the model schema: at most 500 UTF-16 units, including spacing
    # characters (Zs), excluding controls, formats and line/paragraph breaks.
    if (kind == "type" and isinstance(text, str) and 0 < len(text.encode("utf-16-le")) <= 1000
            and all(unicodedata.category(c)[0] in "LMNPS" or unicodedata.category(c) == "Zs" for c in text)):
        return b"".join(press(ord(c) if ord(c) <= 255 else ord(c) | 0x01000000) for c in text)
    raise ValueError()


def owner_input(events):
    """Encode the owner's own pointer and keys, which name no frame: they are watching the screen."""
    data = bytearray()
    for event in events:
        if "key" in event:
            key, down = event["key"], event["down"]
            if type(key) is not int or type(down) is not bool or not 0 < key < 1 << 29:
                raise ValueError()
            data += struct.pack(">BBHI", 4, down, 0, key)
        else:
            x, y, buttons = event["x"], event["y"], event["buttons"]
            if (any(type(n) is not int for n in (x, y, buttons))
                    or not (0 <= x < WIDTH and 0 <= y < HEIGHT and 0 <= buttons < 128)):
                raise ValueError()
            data += struct.pack(">BBHH", 5, buttons, x, y)
    return bytes(data)


def jpeg(rgb, area=(0, 0, WIDTH, HEIGHT), qualities=("90", "70", "50", "25")):
    """The exact image the owner reviews and the model reads, within Orbit's limit for one."""
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf, GLib
    frame = GdkPixbuf.Pixbuf.new_from_bytes(GLib.Bytes.new(bytes(rgb)), GdkPixbuf.Colorspace.RGB,
                                            False, 8, WIDTH, HEIGHT, WIDTH * 3).new_subpixbuf(*area)
    for quality in qualities:
        encoded = base64.b64encode(frame.save_to_bufferv("jpeg", ["quality"], [quality])[1]).decode()
        if len(encoded) <= 900000:
            return encoded
    raise ValueError()


class Workspace:
    """Optional second stream. The guest ties it to the lifetime of its active RFB peer."""
    def __init__(self, command):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, bufsize=0)
        try:
            if self.receive() != "Orbit/1":
                raise ValueError()
        except BaseException:
            self.close()
            raise

    def receive(self):
        line = bytearray()
        expires = time.monotonic() + 8
        stream = self.process.stdout
        while len(line) < 512 and select.select([stream], [], [], max(0, expires - time.monotonic()))[0]:
            data = os.read(stream.fileno(), 512)
            if not data:
                break
            line.extend(data)
            if line.endswith(b"\n"):
                return line[:-1].decode("ascii")
        raise EOFError()

    def apply(self, action):
        data = memoryview(json.dumps(action).encode() + b"\n")
        while data:
            data = data[os.write(self.process.stdin.fileno(), data):]
        return self.receive()

    def close(self):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process.stdout.close()


class Desktop:
    """One shared RFB 3.8 client. Only this computer can grant access."""
    workspace = None
    first_scroll = False
    shown = None  # The display as watch() last read it.
    unseen = ()  # The areas of it that changed since watch() last answered.
    asked = False  # watch() has asked for the next change, and the answer is still to be read.

    def __init__(self, command, operations=None):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.frame = self.version = None
        try:
            self.deadline = time.monotonic() + 10
            if self.read(12) != b"RFB 003.008\n":
                raise ValueError()
            self.write(b"RFB 003.008\n")
            if self.read(2) != b"\x01\x01":
                raise ValueError()
            self.write(b"\x01")
            if self.read(4) != bytes(4):
                raise ValueError()
            self.write(b"\x01")  # Always share the display with its owner.
            info = self.read(24)
            if struct.unpack(">HH", info[:4]) != (WIDTH, HEIGHT):
                raise ValueError()
            self.read(int.from_bytes(info[20:], "big"))
            # Raw RGBX rectangles only. No file, clipboard, resize or extension negotiation.
            self.write(struct.pack(">B3xBBBBHHHBBB3x", 0, 32, 24, 0, 1, 255, 255, 255, 0, 8, 16)
                       + struct.pack(">BBHi", 2, 0, 1, 0))
            if operations:
                try:
                    self.workspace = Workspace(operations)
                except (ValueError, EOFError, OSError):
                    pass  # Earlier Debian images only support reviewed RFB inputs.
        except BaseException:
            self.close()
            raise

    def read(self, count):
        if count > WIDTH * HEIGHT * 4:
            raise ValueError()
        data = bytearray()
        while len(data) < count:
            stream = self.process.stdout
            if not select.select([stream], [], [], max(0, self.deadline - time.monotonic()))[0]:
                raise TimeoutError()
            block = os.read(stream.fileno(), min(262144, count - len(data)))
            if not block:
                raise EOFError()
            data.extend(block)
        return data

    def write(self, data):
        self.process.stdin.write(data)
        self.process.stdin.flush()

    def request(self, incremental, x, y, width, height):
        self.write(struct.pack(">BBHHHH", 3, incremental, x, y, width, height))

    def update(self, rgb, width=WIDTH, height=HEIGHT, wait=None):
        """Read one update into `rgb`, and return the areas it covered. None if `wait` ran out first."""
        self.deadline = time.monotonic() + 12
        until = self.deadline if wait is None else time.monotonic() + wait
        kind = 2
        while kind == 2:  # A bell.
            if not select.select([self.process.stdout], [], [], max(0, until - time.monotonic()))[0]:
                if wait is None:
                    raise TimeoutError()
                return None
            kind = self.read(1)[0]
        if kind != 0:
            raise ValueError()
        areas = []
        pixels = 0
        for _ in range(int.from_bytes(self.read(3)[1:], "big")):
            x, y, w, h, encoding = struct.unpack(">HHHHi", self.read(12))
            pixels += w * h
            if encoding or x + w > width or y + h > height or pixels > width * height:
                raise ValueError()
            areas.append((x, y, w, h))
            raw = self.read(w * h * 4)
            for row in range(h):
                start = ((y + row) * width + x) * 3
                for channel in range(3):
                    rgb[start+channel:start+w*3:3] = raw[row*w*4+channel:(row+1)*w*4:4]
        return areas

    def capture(self, width=WIDTH, height=HEIGHT):
        if self.asked:
            # The answer to watch() may be on its way already, or come together with this one's.
            # watch() never asks for the top row, so only an answer to this can hold the first pixel.
            self.request(0, 0, 0, 1, 1)
            while self.asked:
                areas = self.update(self.shown)
                self.asked = all(y for _, y, _, _ in areas)
                self.unseen += tuple(area for area in areas if area != (0, 0, 1, 1))
        self.request(0, 0, 0, width, height)
        rgb = bytearray(width * height * 3)
        if sum(w * h for _, _, w, h in self.update(rgb, width, height)) != width * height:
            raise ValueError()
        if (width, height) == (WIDTH, HEIGHT):
            self.shown = None  # The changes this read are not reported again.
        return rgb

    def watch(self):
        """The area that changed since the last call, waiting a moment for one. At first, all of it."""
        if self.shown is None:
            self.shown = self.capture()
            self.unseen = ((0, 0, WIDTH, HEIGHT),)
        elif not self.unseen:
            if not self.asked:
                self.request(1, 0, 1, WIDTH, HEIGHT - 1)
                self.asked = True
            areas = self.update(self.shown, wait=WATCH)
            if areas is not None:
                self.unseen = tuple(areas)
                self.asked = False
        areas, self.unseen = self.unseen, ()
        if not areas:
            return None
        left, top = min(x for x, _, _, _ in areas), min(y for _, y, _, _ in areas)
        return (left, top, max(x + w for x, _, w, _ in areas) - left, max(y + h for _, y, _, h in areas) - top)

    def approve(self, version, action, guided=False):
        if not self.version or version != self.version:
            return False
        self.version = None  # Consume before doing I/O, even on a failed write.
        if self.workspace and isinstance(action, dict) and action.get("action") == "lookup":
            self.capture(1, 1)
            try:
                url = public_lookup(action)
            except ValueError:
                return "REJECTED"
            self.capture(1, 1)
            receipt = self.workspace.apply({"action": "visit", "url": url})
            if receipt in ("CHECK_FILES", "REJECTED"):
                return receipt
            self.first_scroll = True
            return "Opened " + url
        if self.workspace and isinstance(action, dict) and action.get("action") in ("open", "note", "visit"):
            # These address a fixed application or a fresh file, never a pixel or a focused field.
            self.capture(1, 1)
            return self.workspace.apply(action)
        try:
            # Preserve context around the top result on a newly opened page.
            data = packet(action, short_scroll=guided is True and self.first_scroll)
        except ValueError:
            return False  # Unsupported input has not touched the guest.
        # A fixed interval plus transport latency can sample the same phase of a
        # blinking caret repeatedly. Vary the cadence, require a full exact match
        # every time, and give up quickly if the reviewed image does not return.
        until = time.monotonic() + 3
        for delay in (0, .15, .22, .29, .36):
            if delay:
                if time.monotonic() + delay >= until:
                    return False
                time.sleep(delay)
            latest = self.capture()
            if latest == self.frame:
                break
            if (guided is True and action["action"] in ("scrollUp", "scrollDown")
                    and same_scroll_context(self.frame, latest, action["x"], action["y"])):
                break
        else:
            return False
        self.write(data)
        self.first_scroll = False
        return True

    def close(self):
        if self.workspace:
            self.workspace.close()
        try:
            self.process.stdin.close()
        except BrokenPipeError:
            pass
        try:
            self.process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process.stdout.close()


def relay(name):
    return ["/usr/bin/socat", "STDIO", "UNIX-CONNECT:" + BRIDGE + name]


class Busy(EOFError):
    """The viewer has not granted a session."""


class Session:
    """One Orbit session on the desktop. The viewer on this computer can end it at any time."""
    def __init__(self):
        self.id = secrets.token_urlsafe(32)
        self.used = time.monotonic()
        self.grant = socket.socket(socket.AF_UNIX)
        try:
            self.grant.settimeout(5)
            try:
                self.grant.connect(BRIDGE + "hosted.sock")
                granted = self.grant.recv(16)
            except OSError:
                granted = b""
            if granted != b"Orbit/1\n":
                raise Busy()
            self.desktop = Desktop(relay("assistant.sock"), relay("tasks.sock"))
        except BaseException:
            self.grant.close()
            raise

    def close(self):
        self.desktop.close()
        self.grant.close()


class Link:
    """Answers Orbit's requests, one at a time, but for the owner's own input."""
    def __init__(self):
        self.lock = threading.Lock()
        self.applying = threading.Lock()  # So that no step of Orbit's is under way when input() answers.
        self.session = None

    def end(self, idle=0):
        with self.lock:
            if self.session and time.monotonic() - self.session.used >= idle:
                self.finish()

    def finish(self):
        session, self.session = self.session, None
        if session:
            session.close()

    def answer(self, request):
        with self.lock:
            try:
                return {"id": request["id"], **self.perform(request)}
            except (OSError, EOFError, ValueError, KeyError, TypeError):
                self.finish()
                return {"id": request["id"], "error": "ended"}

    def input(self, request):
        """Apply the owner's own input at once. A watch holds the lock while it waits for the screen."""
        session = self.session
        try:
            if session and request.get("session") == session.id:
                data = owner_input(request["events"])
                session.used = time.monotonic()
                with self.applying:
                    session.desktop.version = None  # Whatever was proposed for the last frame is void.
                    session.desktop.write(data)
                return {"id": request["id"]}
        except (OSError, ValueError, KeyError, TypeError):
            pass  # The next request finds out whether the session is still there.
        return {"id": request["id"], "error": "ended"}

    def perform(self, request):
        op = request["op"]
        if op == "open":
            self.finish()
            until = time.monotonic() + 3
            while True:
                try:
                    self.session = Session()
                    break
                except Busy:
                    # The viewer may still be ending the session this one replaces. A session it
                    # granted and then ended is the owner taking control, and is not asked for again.
                    if time.monotonic() >= until:
                        raise
                    time.sleep(.2)
            return {"session": self.session.id, "takeControl": True,
                    "workspaceActions": bool(self.session.desktop.workspace)}
        session = self.session
        if not session or request.get("session") != session.id:
            return {} if op == "close" else {"error": "ended"}
        session.used = time.monotonic()
        desktop = session.desktop
        if op == "close":
            self.finish()
        elif op == "check":
            desktop.capture(1, 1)
        elif op == "preview":
            return {"jpeg": jpeg(desktop.capture())}
        elif op == "capture":
            desktop.frame = desktop.capture()
            desktop.version = secrets.token_urlsafe(16)
            return {"frame": desktop.version, "jpeg": jpeg(desktop.frame)}
        elif op == "watch":
            area = desktop.watch()
            return {"change": area and {"x": area[0], "y": area[1],
                                        "jpeg": jpeg(desktop.shown, area, ("80", "50", "25"))}}
        elif op == "apply":
            with self.applying:
                receipt = desktop.approve(request.get("frame"), request.get("step"), request.get("guided"))
            if receipt in ("REJECTED", "CHECK_FILES"):
                return {"result": {"status": "rejected" if receipt == "REJECTED" else "unverified"}}
            if not receipt:
                return {"result": {"status": "stale"}}
            return {"result": {"status": "applied", "receipt": receipt if isinstance(receipt, str) else ""}}
        else:
            raise ValueError()
        return {}


async def serve(stream, link):
    """Answer until the connection ends. The session never outlives it."""
    requests, inputs = asyncio.Queue(), asyncio.Queue()

    async def work():
        while True:
            with contextlib.suppress(asyncio.TimeoutError):
                request = await asyncio.wait_for(requests.get(), 10)
                reply = await asyncio.to_thread(link.answer, request)
                await stream.send_str(json.dumps(reply))
            await asyncio.to_thread(link.end, IDLE)

    async def control():
        while True:
            reply = await asyncio.to_thread(link.input, await inputs.get())
            await stream.send_str(json.dumps(reply))

    async def receive():
        # Read while a request is being answered, so that a lost connection is noticed at once.
        async for message in stream:
            request = json.loads(message.data)
            (inputs if request["op"] == "input" else requests).put_nowait(request)

    jobs = [asyncio.create_task(job()) for job in (work, control, receive)]
    try:
        await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        await asyncio.to_thread(link.end)


async def run():
    import aiohttp
    config = json.loads(CONFIG.read_text())
    headers = {"Authorization": "Bearer " + config["key"], "User-Agent": AGENT}
    link = Link()
    wait = 1
    async with aiohttp.ClientSession(headers=headers) as client:
        while True:
            started = time.monotonic()
            try:
                async with client.ws_connect(config["url"], heartbeat=30, max_msg_size=65536) as stream:
                    print("Connected to Orbit", flush=True)
                    await serve(stream, link)
                    print("Disconnected from Orbit", flush=True)
            except aiohttp.WSServerHandshakeError as error:
                print("Orbit refused the connection:", error.status, flush=True)
                if error.status in (403, 404):
                    wait = 300  # Unpaired. `orbit-pair` restarts this service.
            except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as error:
                print("Cannot reach Orbit:", type(error).__name__, flush=True)
            if time.monotonic() - started > 60:
                wait = 1
            await asyncio.sleep(wait + secrets.randbelow(1000) / 1000)
            wait = max(wait, min(wait * 2, 60))


def pair(address):
    """Exchange the single-use address Orbit shows its owner for this computer's own key."""
    found = re.fullmatch(r"(https://[A-Za-z0-9.-]+(?::[0-9]+)?|http://(?:localhost|127\.0\.0\.1|10\.0\.2\.2):[0-9]+)"
                         r"(/api/orbit-computer/[0-9a-f]{64})#([0-9a-f]{64})", address)
    if not found:
        raise SystemExit("Copy the whole command that Orbit shows under Computer.")
    url = found[1] + found[2]
    request = urllib.request.Request(url, method="POST", data=b"", headers={
        "Authorization": "Bearer " + found[3], "User-Agent": AGENT})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=20) as response:
            key = json.loads(response.read(4096))["key"]
    except urllib.error.HTTPError as error:
        raise SystemExit("This address was used or has expired. Create another in Orbit."
                         if error.code == 403 else "Orbit answered %d. Try again." % error.code)
    except OSError:
        raise SystemExit("Cannot reach Orbit. Check this computer's internet connection.")
    draft = CONFIG.with_suffix(".new")
    draft.unlink(missing_ok=True)
    with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        json.dump({"url": url, "key": key}, file)
    subprocess.run(["chown", "root:orbit-bridge", draft], check=True)
    draft.chmod(0o640)
    draft.replace(CONFIG)
    subprocess.run(["systemctl", "restart", "--no-block", "orbit-link.service"], check=True)
    print("Paired. This computer now connects to Orbit by itself.")


if __name__ == "__main__":
    if sys.argv[1:2] == ["pair"]:
        if len(sys.argv) != 3 or os.geteuid():
            raise SystemExit("Usage: sudo orbit-pair 'ADDRESS'")
        pair(sys.argv[2])
    else:
        asyncio.run(run())
