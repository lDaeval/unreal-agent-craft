# SPDX-License-Identifier: MIT
"""Measures the real geometry of the nodes of the graph that is open in the Blueprint editor.

The Slate inspector reports every node as a body image plus a header image and one text widget per pin row, so
the real width, height and pin row heights of each node can be read from the editor. Graph units are recovered
by fitting screen = offset + scale * graph position over the nodes (the positions come from the MCP node info).

measure(nodes, snapshot_lines) -> {node id: {"w", "h", "rows": [pin row centre offsets], "hdr"}}
"""
import re

# Slate reports widget positions in screen pixels (graph units * zoom * DPI) but widget sizes in graph units.

BODY = re.compile(r"image \[pos=(-?\d+),(-?\d+) size=(\d+),(\d+)\]")
MIN_ROW = 22
TEXT = re.compile(r"text (?:\"[^\"]*\" )?\[pos=(-?\d+),(-?\d+) size=(\d+),(\d+)\]")


def parse_nodes(lines, panel):
    """Returns the node bodies found in the panel (x0, y0, x1, y1) as dicts with header height and text rows."""
    imgs = []
    texts = []
    for l in lines:
        s = l.strip()
        m = BODY.match(s)
        if m and s.startswith("image"):
            x, y, w, h = map(int, m.groups())
            imgs.append((x, y, w, h))
            continue
        m = TEXT.match(s)
        if m and s.startswith("text"):
            x, y, w, h = map(int, m.groups())
            texts.append((x, y, w, h, s))
    px0, py0, px1, py1 = panel
    bodies = []
    seen = set()
    for i in range(len(imgs) - 1):
        x, y, w, h = imgs[i]
        x2, y2, w2, h2 = imgs[i + 1]
        if (x, y, w) != (x2, y2, w2) or not (px0 <= x <= px1 and py0 <= y <= py1) or w <= 40 or h <= 20:
            continue
        if (x, y, w, h) in seen:
            continue
        if h2 < h:
            seen.add((x, y, w, h))
            bodies.append({"x": x, "y": y, "w": w, "h": h, "hdr": h2, "compact": False})
        elif h2 == h:
            # compact operator nodes (MIN, NOT, AND, ...) have two equal images and no header
            nxt = imgs[i + 2] if i + 2 < len(imgs) else None
            if nxt and nxt[:3] == (x, y, w) and nxt[3] < h:
                continue
            seen.add((x, y, w, h))
            bodies.append({"x": x, "y": y, "w": w, "h": h, "hdr": 0, "compact": True})
    for b in bodies:
        b["all_texts"] = texts
    return bodies


def texts_in(b, s):
    """Texts inside the body; sizes are graph units, positions screen pixels, so the body spans w * s pixels."""
    out = []
    for tx, ty, tw, th, line in b["all_texts"]:
        if b["x"] <= tx < b["x"] + b["w"] * s and b["y"] <= ty < b["y"] + b["h"] * s:
            out.append((ty + th / 2.0, line, th))
    return out


def fit(nodes, bodies):
    """Fits screen = a + s * graph over the nodes and matches every node to a body."""
    ids = list(nodes)
    gx = {i: nodes[i].pos[0] for i in ids}
    gy = {i: nodes[i].pos[1] for i in ids}

    def assign(s, ax, ay):
        match = {}
        used = set()
        err = 0.0
        for i in sorted(ids, key=lambda k: (gx[k], gy[k])):
            px = ax + s * gx[i]
            py = ay + s * gy[i]
            best = None
            for j, b in enumerate(bodies):
                if j in used:
                    continue
                d = abs(b["x"] - px) + abs(b["y"] - py)
                if best is None or d < best[0]:
                    best = (d, j)
            if best and best[0] < 6 + 3 * s:
                match[i] = best[1]
                used.add(best[1])
                err += best[0]
        return match, err

    best = (0, 0.0, 1.0, {})
    for a in range(len(bodies)):
        for b in range(len(bodies)):
            if bodies[b]["x"] <= bodies[a]["x"]:
                continue
            for i in ids:
                for j in ids:
                    if gx[j] <= gx[i]:
                        continue
                    s = (bodies[b]["x"] - bodies[a]["x"]) / float(gx[j] - gx[i])
                    if not 0.1 < s < 3.0:
                        continue
                    ax = bodies[a]["x"] - s * gx[i]
                    ay = bodies[a]["y"] - s * gy[i]
                    match, err = assign(s, ax, ay)
                    if len(match) > best[0] or (len(match) == best[0] and err < best[1]):
                        best = (len(match), err, s, match)
    return best[2], best[3]


def measure(nodes, lines, panel=(520, 200, 1915, 715)):
    bodies = parse_nodes(lines, panel)
    if len(bodies) < 2:
        return {}
    s, match = fit(nodes, bodies)
    out = {}
    for i, j in match.items():
        b = bodies[j]
        # pin rows: every text of the node except its title (the first text) and the "Target is ..." subtitle;
        # text heights and the header image do not tell titles apart reliably at every zoom
        texts = texts_in(b, s)[1:]
        raw = sorted((cy - b["y"]) / s for cy, line, th in texts if '"Target is ' not in line)
        rows = []
        for v in raw:
            if rows and v - rows[-1][-1] <= 4:
                rows[-1].append(v)
            else:
                rows.append([v])
        rows = [sum(r) / len(r) for r in rows]
        # a default-value widget (class picker, enum box) adds a text line under its pin label: pin rows are at
        # least MIN_ROW apart, so a closer line belongs to the row above
        kept = []
        for v in rows:
            if not kept or v - kept[-1] >= MIN_ROW:
                kept.append(v)
        rows = kept
        out[i] = {"w": b["w"], "h": b["h"], "hdr": b["hdr"], "rows": rows, "compact": b["compact"]}
    out["_scale"] = s
    out["_matched"] = len(match)
    return out
