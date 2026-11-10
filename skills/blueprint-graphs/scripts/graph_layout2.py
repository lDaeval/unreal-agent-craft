# SPDX-License-Identifier: MIT
"""Lays out a Blueprint graph from measured node geometry (see graph_geom.py).

Rules (blueprint-graphs): the exec nodes of a chain share one straight exec line, every pure node stands left of its
consumer with its output pin level with the consumer's input pin (straight wire), pure nodes feeding several consumers
must be copies (see dedupe), side branches go to lanes below.

layout(nodes, geom) -> {node id: (x, y)} in graph units.
"""
import re

import graph_layout as L

GAP = 30
EXEC_GAP = 50
LANE_GAP = 70
CLEAR = 8
# vertical gap between stacked parameter subtrees
VGAP = 12


def vis_in(n):
    return L.vis(n.ins)


def vis_out(n):
    return L.vis(n.outs)


class Geometry:
    def __init__(self, nodes, geom):
        self.nodes = nodes
        self.geom = geom

    def w(self, i):
        g = self.geom.get(i)
        return g["w"] if g else L.width(self.nodes[i])

    def h(self, i):
        g = self.geom.get(i)
        return g["h"] if g else L.height(self.nodes[i])

    def row(self, i, side, idx):
        """Centre height of pin idx (index into n.ins / n.outs) relative to the node top."""
        n = self.nodes[i]
        pins = n.ins if side == "in" else n.outs
        v = L.vis(pins)
        g = self.geom.get(i)
        if g and g["rows"] and side == "in":
            # a Target (self) pin is shown on calls of the Blueprint's own functions; the measured rows tell
            with_self = [k for k, p in enumerate(pins) if p["name"] != "OutputDelegate"]
            if len(g["rows"]) > max(len(v), len(L.vis(n.outs))) and len(with_self) > len(v):
                v = with_self
        k = v.index(idx) if idx in v else 0
        if g and (g.get("compact") or L.kind(n) == "pill"):
            ins = len(L.vis(n.ins))
            if L.kind(n) == "pill" or ins <= 1:
                return g["h"] / 2.0
            if side == "out":
                return 20.0
            return 17.5 + 29.5 * k
        if g and g["rows"]:
            rows = g["rows"]
            if len(rows) >= len(v) and k < len(rows):
                return rows[k]
        return L.pin_in(n, idx) if side == "in" else L.pin_out(n, idx)


def layout(nodes, geom):
    G = Geometry(nodes, geom)
    exec_ids = [i for i, n in nodes.items() if L.has_exec(n)]

    def exec_children(i):
        res = []
        for p in nodes[i].outs:
            if L.isexec(p):
                for c in p["connected_pins"]:
                    res.append(c["node"]["refPath"].split(".")[-1])
        return res

    def exec_off(i):
        n = nodes[i]
        for k, p in enumerate(n.ins):
            if L.isexec(p):
                return G.row(i, "in", k)
        for k, p in enumerate(n.outs):
            if L.isexec(p):
                return G.row(i, "out", k)
        return 0

    has_in = set()
    for i in exec_ids:
        has_in.update(exec_children(i))
    entries = [i for i in exec_ids if i not in has_in]
    order = []
    seen = set()

    def walk(i):
        if i in seen:
            return
        seen.add(i)
        order.append(i)
        for c in exec_children(i):
            walk(c)

    for e in sorted(entries, key=lambda k: (nodes[k].pos[1], nodes[k].pos[0])):
        walk(e)
    for i in exec_ids:
        if i not in seen:
            entries.append(i)
            walk(i)

    owner = {}
    kids = {}

    def sources(i):
        res = []
        for idx, p in enumerate(nodes[i].ins):
            if L.isexec(p):
                continue
            for c in p["connected_pins"]:
                s = c["node"]["refPath"].split(".")[-1]
                if s in nodes and not L.has_exec(nodes[s]):
                    res.append((idx, s, c["index_id"]))
        return res

    def collect(i):
        if i in kids:
            return
        kids[i] = []
        for idx, s, oi in sources(i):
            if s in owner or s == i:
                continue
            owner[s] = i
            kids[i].append((idx, s, oi))
        for _, s, _ in list(kids[i]):
            collect(s)

    for i in order:
        collect(i)

    def depth_w(s):
        c = kids.get(s, [])
        return G.w(s) + (GAP + max(depth_w(x[1]) for x in c) if c else 0)

    pos = {}
    rects = {}

    def free(x, y, w, h, skip=()):
        for k, (rx, ry, rw, rh) in rects.items():
            if k in skip:
                continue
            if not (x + w + 8 <= rx or rx + rw + 8 <= x or y + h + 8 <= ry or ry + rh + 8 <= y):
                return False
        return True

    def exec_source(s):
        """The first input of s fed by an exec node that is already placed: (input index, producer, output index)."""
        for idx, p in enumerate(nodes[s].ins):
            for c in p["connected_pins"]:
                q = c["node"]["refPath"].split(".")[-1]
                if q in pos and L.has_exec(nodes[q]):
                    return idx, q, c["index_id"]
        return None

    def compact(s):
        g = geom.get(s)
        return L.kind(nodes[s]) == "pill" or bool(g and g.get("compact"))

    def subtree(s, oidx):
        """Lays out the parameter tree of s relative to its output pin (s's right edge at x = 0, the pin at y = 0).

        Blueprint Assist LeftSide for a whole tree: every input source stands left of s with its output pin level
        with the input pin it feeds; the subtrees of the inputs are stacked top to bottom in pin order, and a
        subtree that would overlap the one above moves down. Returns ([(node, x, y)], (x0, y0, x1, y1))."""
        w, h = G.w(s), G.h(s)
        ro = G.row(s, "out", oidx)
        items = [(s, -w, -ro)]
        box = [-w, -ro, 0.0, h - ro]
        below = None
        for pi, c, co in kids.get(s, []):
            sub, cb = subtree(c, co)
            dx = -w - GAP
            dy = G.row(s, "in", pi) - ro
            if below is not None and cb[1] + dy < below + VGAP:
                dy = below + VGAP - cb[1]
            items += [(n, x + dx, y + dy) for n, x, y in sub]
            below = cb[3] + dy
            box = [min(box[0], cb[0] + dx), min(box[1], cb[1] + dy), max(box[2], cb[2] + dx), max(box[3], cb[3] + dy)]
        return items, box

    def overlaps(items, skip):
        for n, x, y in items:
            w, h = G.w(n), G.h(n)
            for k, (rx, ry, rw, rh) in rects.items():
                if k in skip:
                    continue
                if not (x + w + 8 <= rx or rx + rw + 8 <= x or y + h + 8 <= ry or ry + rh + 8 <= y):
                    return rx + rw
        return None

    def place_params(i, floor_y):
        """Places the parameter trees of exec node i (already in pos). Returns the absolute items."""
        x, y = pos[i]
        placed = []
        below = floor_y - VGAP
        cs = kids.get(i, [])
        for pi, c, co in cs:
            sub, cb = subtree(c, co)
            pin_y = y + G.row(i, "in", pi)
            right = x - GAP
            root_top = pin_y + cb[1]
            if not compact(c) and len(sub) == 1 and (root_top < floor_y or len(cs) == 1):
                # Helixing: a lone tall node goes below its consumer, under every other wire entering it
                linked = [G.row(i, "in", k) for k, p in enumerate(nodes[i].ins)
                          if k != pi and p["connected_pins"] and not L.isexec(p)]
                under = y + max(linked) + 14 if linked else floor_y
                top = max(floor_y, y + G.h(i) - G.h(c), under)
                pin_y += top - root_top
            shift = max(0.0, floor_y - (pin_y + cb[1]), below + VGAP - (pin_y + cb[1]))
            pin_y += shift
            items = [(n, right + nx, pin_y + ny) for n, nx, ny in sub]
            placed += items
            below = pin_y + cb[3]
        return placed

    def put_group(i, placed):
        for n, x, y in placed:
            pos[n] = (x, y)
            rects[n] = (x, y, G.w(n), G.h(n))

    def place_chain(first, line_y, x0):
        path = []
        sides = []
        seen_local = set()
        c = first
        while c and c not in pos and c not in seen_local:
            seen_local.add(c)
            path.append(c)
            ch = [x for x in exec_children(c) if x not in pos and x not in seen_local]
            if not ch:
                break
            for s in ch[1:]:
                sides.append((c, s))
            c = ch[0]
        bottom = line_y
        chain_nodes = []
        prev = None
        for i in path:
            y = line_y - exec_off(i)
            cs = kids.get(i, [])
            bound = x0 if prev is None else pos[prev][0] + G.w(prev) + GAP
            region = (GAP + max(depth_w(s) for _, s, _ in cs)) if cs else 0
            x = x0 if prev is None else pos[prev][0] + G.w(prev) + EXEC_GAP
            pos[i] = (x, y)
            items = place_params(i, line_y + CLEAR)
            # expand the node ahead of its parameters (Blueprint Assist: bExpandNodesAheadOfParameters): the whole
            # group moves right until its trees clear everything placed before
            if items:
                delta = max(0.0, bound - min(ix for _, ix, _ in items))
                for _ in range(40):
                    moved = [(n, ix + delta, iy) for n, ix, iy in items] + [(i, x + delta, y)]
                    edge = overlaps(moved, set())
                    if edge is None:
                        break
                    delta += 10
                x += delta
                pos[i] = (x, y)
                items = [(n, ix + delta, iy) for n, ix, iy in items]
            rects[i] = (x, y, G.w(i), G.h(i))
            put_group(i, items)
            chain_nodes += [i] + [n for n, _, _ in items]
            prev = i
        for k in chain_nodes:
            r = rects[k]
            bottom = max(bottom, r[1] + r[3])
        for parent, s in sides:
            if s in pos:
                continue
            bottom = place_chain(s, bottom + LANE_GAP + exec_off(s), pos[parent][0] + G.w(parent) + EXEC_GAP)
        return bottom

    top = 0.0
    for e in entries:
        if e in pos:
            continue
        top = place_chain(e, top + exec_off(e), 0) + LANE_GAP
    for i in nodes:
        if i not in pos:
            pos[i] = (0, top)
            top += G.h(i) + 20
    mx = min(x for x, _ in pos.values())
    return {i: (int(round(x - mx)), int(round(y))) for i, (x, y) in pos.items()}
