# SPDX-License-Identifier: MIT
"""Drives the Blueprint editor window through the Slate inspector MCP toolset (clicks are simulated Slate events).

The Blueprint editor must be open and maximised as the only asset-editor window ("w4" is the window ref of the
first asset editor; look it up with windows() when it differs). Never run it while the user is working in that editor.
"""
import base64
import json
import re
import time

import bp_mcp

TOOLSET = "SlateInspectorToolset.SlateInspectorToolset"
_session = None


def call(toolset, tool, args=None):
    global _session
    if _session is None:
        _session = bp_mcp.session()
    o = bp_mcp.call(toolset, tool, args or {}, _session)
    return o["result"]["content"][0]["text"]


def slate(tool, args=None):
    return call(TOOLSET, tool, args)


def snapshot(ref, depth=5):
    return json.loads(slate("Snapshot", {"ref": ref, "maxDepth": depth}))["returnValue"].splitlines()


def screenshot(ref, path):
    data = json.loads(slate("Screenshot", {"ref": ref}))["returnValue"]["data"]
    with open(path, "wb") as f:
        f.write(base64.b64decode(data))


def ref_of(line):
    return re.search(r"ref=(\w+)", line).group(1)


def window_ref():
    for l in snapshot("", 1):
        if l.startswith("window") and "Unreal Editor" not in l:
            return ref_of(l)
    raise RuntimeError("no asset editor window")


def open_blueprint(asset_path):
    call("EditorToolset.EditorAppToolset", "OpenEditorForAsset", {"assetPath": asset_path})
    time.sleep(5)
    w = window_ref()
    name = asset_path.split("/")[-1]
    slate("Observe", {"ref": w, "maxDepth": 60})
    for l in snapshot(w, 3):
        if l.strip().startswith('tab "%s"' % name):
            slate("Click", {"ref": ref_of(l)})
            time.sleep(1)
            break
    return w


def panel_refs(w):
    tree = search = blank = None
    for l in snapshot(w, 14):
        m = re.search(r"pos=(\d+),(\d+) size=(\d+),(\d+)", l)
        if not m:
            continue
        x, y, wd, h = map(int, m.groups())
        t = l.strip()
        if t.startswith('treeview "List"') and x < 20 and y > 600:
            tree = ref_of(l)
        if t.startswith('textbox "Search"') and x < 300 and 640 < y < 700:
            search = ref_of(l)
        if t.startswith("text [") and wd == 1 and h == 32 and 208 < y < 710:
            blank = ref_of(l)
    return tree, search, blank


def show_graph(w, name):
    """Opens the graph (function, event graph) in the editor and fits it into the view."""
    tree, search, blank = panel_refs(w)
    if name == "EventGraph":
        for l in snapshot(w, 14):
            if l.strip().startswith('tab "EventGraph"'):
                slate("Click", {"ref": ref_of(l)})
                break
    else:
        slate("Click", {"ref": search})
        slate("PressKey", {"key": "Ctrl+A"})
        slate("Type", {"ref": search, "text": name})
        time.sleep(1.0)
        tree, _, blank = panel_refs(w)
        items = [l for l in snapshot(tree, 4) if l.strip().startswith('listitem "%s' % name)]
        if not items:
            raise RuntimeError("graph not found: " + name)
        slate("Click", {"ref": ref_of(items[0]), "doubleClick": True})
    time.sleep(1.2)
    fit_all(w)


PANEL = (520, 200, 1915, 715)


def panel_rect(w):
    """The graph panel in screen pixels: from the graph toolbar's first button to the Zoom label, down to the
    results tabs below the graph (the editor's side panels differ per Blueprint, so this is looked up)."""
    x0, x1, y1 = None, None, None
    for l in snapshot(w, 16):
        t = l.strip()
        m = re.search(r"pos=(-?\d+),(-?\d+) size=(\d+),(\d+)", t)
        if not m:
            continue
        x, y, wd, h = map(int, m.groups())
        if t.startswith("button [") and (wd, h) == (44, 34) and 150 < y < 180 and x0 is None:
            x0 = x
        if t.startswith('text "Zoom') and 150 < y < 200:
            x1 = x + wd + 30
        if t.startswith(('tab "Find Results"', 'tab "Compiler Results"')) and y > 300:
            y1 = y if y1 is None else min(y1, y)
    return (x0 if x0 is not None else PANEL[0], 205, x1 if x1 is not None else PANEL[2], y1 if y1 is not None else 960)


def node_title_in_panel(w):
    p = panel_rect(w)
    for l in snapshot(w, 16):
        t = l.strip()
        m = re.search(r"pos=(-?\d+),(-?\d+) size=(\d+),(\d+)", t)
        if t.startswith('text "') and m:
            x, y, wd, h = map(int, m.groups())
            if p[0] < x < p[2] - 40 and p[1] < y < p[3] - 40 and h >= 15 and wd > 20:
                return ref_of(t)
    return None


def fit_all(w):
    """Selects every node and zooms to them: Home alone zooms to the current selection, not to the graph."""
    slate("PressKey", {"key": "Home"})
    time.sleep(0.8)
    # focus the graph by clicking its empty background widget, never a node text: a click on a node's text can
    # land on a button ("Add pin" adds a pin, changing the logic)
    _, _, blank = panel_refs(w)
    if blank:
        slate("Click", {"ref": blank})
        time.sleep(0.3)
        slate("PressKey", {"key": "Ctrl+A"})
        time.sleep(0.3)
    slate("PressKey", {"key": "Home"})
    time.sleep(1.0)
    settle(w)


def settle(w, tries=8):
    """Waits until the zoom animation ends: two snapshots in a row report the same widget positions."""
    last = None
    for _ in range(tries):
        cur = [l for l in snapshot(w, 16) if l.strip().startswith("image [")]
        if cur == last:
            return
        last = cur
        time.sleep(0.6)
