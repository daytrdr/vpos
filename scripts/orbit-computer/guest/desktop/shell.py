"""Small desktop shell. Openbox manages ordinary, independently running apps."""
import datetime
from pathlib import Path
import subprocess

import gi
gi.require_version("Gdk", "3.0")
gi.require_version("Gtk", "3.0")
gi.require_version("Wnck", "3.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk, Wnck

ROOT = Path(__file__).resolve().parent
WORK = Path.home() / "Workspace"
NAME = Path("/etc/orbit/name").read_text().strip()[:48]
APPS = [
    ("Browser", "web-browser", "firefox", ["firefox-esr"]),
    ("Notes", "accessories-text-editor", "mousepad", ["mousepad", str(WORK / "Scratchpad.txt")]),
    ("Files", "folder", "pcmanfm", ["pcmanfm", str(WORK)]),
]
css = Gtk.CssProvider()
css.load_from_data(b"""
window { background: #f4f7fe; color: #152443; }
#heading {font: bold 14px 'DejaVu Sans';}
#time {font: 13px 'DejaVu Sans'; color:#344568;}
#mark {color:#365fcd;font: bold 14px 'DejaVu Sans';}
#dock { background:#101c34; }
#dock button { min-width:80px; color:#f2f6ff; background:transparent; border:none;
  box-shadow:none; text-shadow:none; padding:4px 11px; margin:5px 1px;
  font: 12px 'DejaVu Sans';border-radius:12px; }
#dock button:hover, #dock button:focus {background:#304260;}
#dock button.running { background:#223352; box-shadow:inset 0 -3px #86bfff; }
#dock button.running:hover {background:#3a5074;}
""")
Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), css,
                                          Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
windows = []
screen = Wnck.Screen.get_default()
screen.force_update()


def surface(name, x, y, width, height, desktop=False):
    win = Gtk.Window()
    win.set_name(name)
    win.set_title("Orbit " + name)
    win.set_decorated(False)
    win.set_accept_focus(False)
    win.set_type_hint(Gdk.WindowTypeHint.DESKTOP if desktop else Gdk.WindowTypeHint.DOCK)
    win.set_skip_taskbar_hint(True)
    win.set_skip_pager_hint(True)
    win.set_keep_above(not desktop)
    win.stick()
    win.set_size_request(width, height)
    win.move(x, y)
    windows.append(win)
    return win


def matching(key):
    return [w for w in screen.get_windows_stacked()
            if key in (w.get_class_group_name() or "").lower() and not w.is_skip_tasklist()]


def launch(button, key, cmd):
    found = matching(key)
    if not found:
        subprocess.Popen(cmd, cwd=WORK, start_new_session=True)
    else:
        stamp = Gtk.get_current_event_time()
        win = found[-1]
        if win.is_active() and not win.is_minimized():
            win.minimize()
        else:
            win.unminimize(stamp)
            win.activate(stamp)
    return False


def update():
    # Keep the full screen stable while reviewing an input, including at minute rollover.
    sharing = Path("/run/orbit-seat/task-active").exists()
    clock.set_text("Orbit  •  Connected" if sharing else datetime.datetime.now().astimezone().strftime("%a  %d %b    %H:%M  %Z"))
    for key, btn in buttons.items():
        context = btn.get_style_context()
        if matching(key):
            context.add_class("running")
        else:
            context.remove_class("running")
    return True


wall = surface("wallpaper", 0, 0, 1440, 900, True)
picture = GdkPixbuf.Pixbuf.new_from_file(str(ROOT / "coast.svg"))
wall.add(Gtk.Image.new_from_pixbuf(picture))
wall.show_all()

bar = surface("bar", 0, 0, 1440, 40)
line = Gtk.Box(spacing=13)
line.set_margin_start(20)
line.set_margin_end(20)
brand = Gtk.Label(label="ORBIT")
brand.set_name("mark")
title = Gtk.Label(label=NAME + "’s computer")
title.set_name("heading")
clock = Gtk.Label()
clock.set_name("time")
line.pack_start(brand, False, False, 0)
line.pack_start(Gtk.Separator(orientation=Gtk.Orientation.VERTICAL), False, False, 0)
line.pack_start(title, False, False, 0)
line.pack_end(clock, False, False, 0)
bar.add(line)
bar.show_all()

dock = surface("dock", 552, 816, 336, 75)
rail = Gtk.Box(spacing=4, homogeneous=True)
rail.set_margin_start(6)
rail.set_margin_end(6)
buttons = {}
for index, (label, icon, key, cmd) in enumerate(APPS, start=1):
    btn = Gtk.Button()
    btn.set_tooltip_text(label + "    Alt+" + str(index))
    face = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=1)
    glyph = Gtk.Image.new_from_icon_name(icon, Gtk.IconSize.DND)
    glyph.set_pixel_size(34)
    face.pack_start(glyph, True, True, 0)
    face.pack_start(Gtk.Label(label=label), False, False, 0)
    btn.add(face)
    btn.connect("clicked", launch, key, cmd)
    buttons[key] = btn
    rail.pack_start(btn, True, True, 0)
dock.add(rail)
dock.show_all()
update()
GLib.timeout_add_seconds(1, update)
GLib.timeout_add(700, launch, None, "firefox", APPS[0][3])
Gtk.main()
