"""Small, fixed desktop operations. Runs inside the ordinary orbit graphical session."""
import asyncio
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unicodedata
from urllib.parse import urlsplit

SHARING = Path('/run/orbit-seat/task-active')
SOCKET = Path('/run/orbit-seat/actions.sock')
WORK = Path('/srv/orbit/Workspace')
APPS = {
    'Browser': ('firefox', ['/usr/bin/firefox-esr']),
    'Notes': ('mousepad', ['/usr/bin/mousepad', str(WORK / 'Scratchpad.txt')]),
    'Files': ('pcmanfm', ['/usr/bin/pcmanfm', str(WORK)]),
}


def launch(argv):
    subprocess.Popen(argv, cwd=WORK, start_new_session=True, stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def create_note(body):
    if not isinstance(body, str) or not body.strip() or len(body.encode('utf-16-le')) > 8000:
        raise ValueError()
    if any(char != '\n' and unicodedata.category(char)[0] == 'C' for char in body):
        raise ValueError()
    # The model never supplies a path, file type, command or overwrite flag.
    data = (body.rstrip('\n') + '\n').encode()
    words = re.findall('[A-Za-z0-9]+', body.splitlines()[0])
    title = '-'.join(words[:5])[:44].strip('-') or 'Orbit'
    with tempfile.NamedTemporaryFile(dir=WORK, prefix=title+'-', suffix='.txt', delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
        f.seek(0)
        if f.read() != data:
            raise OSError()
        os.fchmod(f.fileno(), 0o660)
        return Path(f.name)


def act(step):
    kind = step.get('action')
    if kind == 'open':
        key, argv = APPS[step['app']]
        listed = subprocess.check_output(['/usr/bin/wmctrl', '-lx'], timeout=2).decode(errors='replace')
        for row in reversed(listed.splitlines()):
            parts = row.split()
            if len(parts) >= 3 and key in parts[2].lower() and re.fullmatch('0x[0-9a-f]+', parts[0]):
                subprocess.run(['/usr/bin/wmctrl', '-ia', parts[0]], check=True, timeout=2)
                return 'Focused ' + step['app']
        launch(argv)
        return 'Launched ' + step['app']
    if kind == 'note':
        path = create_note(step['text'])
        try:
            launch(['/usr/bin/mousepad', str(path)])
        except OSError:
            return 'Saved and verified Workspace/' + path.name + ' (open it in Files)'
        return 'Saved and verified Workspace/' + path.name
    if kind == 'visit':
        url = step['url']
        if not re.fullmatch(r'https://[A-Za-z0-9.-]+(?:[/?#][!-~]*)?', url) or len(url) > 1200:
            raise ValueError()
        if not urlsplit(url).hostname or chr(92) in url:
            raise ValueError()
        subprocess.run(['/usr/bin/wmctrl', '-xa', 'Navigator.firefox-esr'], timeout=2,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        launch(['/usr/bin/firefox-esr', '--new-tab', url])
        return 'Opened browser tab for ' + urlsplit(url).hostname
    raise ValueError()


async def client(reader, writer):
    try:
        SHARING.touch()
        while data := await reader.readline():
            if not data.endswith(b'\n'):
                return
            try:
                step = json.loads(data)
                if not isinstance(step, dict):
                    raise ValueError()
                reply = act(step)
            except (KeyError, TypeError, ValueError, subprocess.SubprocessError):
                reply = 'REJECTED'
            except OSError:
                reply = 'CHECK_FILES'
            writer.write(reply.encode() + b'\n')
            await writer.drain()
    except (OSError, ValueError):
        pass
    finally:
        SHARING.unlink(missing_ok=True)
        writer.close()


async def main():
    SHARING.unlink(missing_ok=True)
    SOCKET.unlink(missing_ok=True)
    async with await asyncio.start_unix_server(client, path=SOCKET, limit=32768) as server:
        SOCKET.chmod(0o660)
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main())
