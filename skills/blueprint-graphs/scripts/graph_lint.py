# SPDX-License-Identifier: MIT
"""Lints the layout of Blueprint graphs through the editor MCP endpoint.

Usage (engine Python, editor running):
    python graph_lint.py <graph path> [<graph path> ...]
    python graph_lint.py <blueprint object path>            # every graph of the Blueprint

A graph path looks like /Game/Folder/BP_Name.BP_Name:FunctionName. Exit code 1 when anything is found.
The sizes of the nodes are estimates, so overlap findings can be off by a few units; always confirm
the result with a screenshot as well.
"""
import json
import sys

import bp_mcp
import graph_layout as L

MAX_DATA_WIRE = 600
MAX_EXEC_NODES = 5


def rect(n, pos):
    x, y = pos[n.id]
    return x, y, x + L.width(n), y + L.height(n)


def overlaps(a, b):
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    if w <= 8 or h <= 8:
        return False
    smaller = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return w * h > 0.15 * smaller


def segment_hits(r, p, q):
    """True when the wire p-q (a spline leaving p to the right and entering q from the left) passes through r."""
    x0, y0, x1, y1 = r[0] + 6, r[1] + 6, r[2] - 6, r[3] - 6
    c = max(abs(q[0] - p[0]) * 0.5, 40.0)
    c1 = (p[0] + c, p[1])
    c2 = (q[0] - c, q[1])
    steps = 40
    for i in range(1, steps):
        t = i / steps
        u = 1 - t
        x = u ** 3 * p[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t ** 3 * q[0]
        y = u ** 3 * p[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t ** 3 * q[1]
        if x0 < x < x1 and y0 < y < y1:
            return True
    return False


def lint(graph, nodes):
    out = []
    pos = {i: n.pos for i, n in nodes.items()}
    rects = {i: rect(n, pos) for i, n in nodes.items()}
    ids = list(nodes)
    short = lambda i: "%s (%s)" % (i, nodes[i].type.split("|")[-1][:28])

    for a in range(len(ids)):
        for b in range(a + 1, len(ids)):
            if overlaps(rects[ids[a]], rects[ids[b]]):
                out.append("overlap: %s and %s" % (short(ids[a]), short(ids[b])))

    exec_nodes = [i for i, n in nodes.items() if L.has_exec(n)]
    for i in exec_nodes:
        exec_ins = [p for p in nodes[i].ins if L.isexec(p)]
        if exec_ins and not any(p["connected_pins"] for p in exec_ins):
            out.append("exec node is never called (execute pin not wired): %s" % short(i))
    results = [i for i in exec_nodes if "ReturnNode" in nodes[i].type]
    for r in results:
        rx = pos[r][0]
        for i in nodes:
            if i != r and pos[i][0] > rx:
                out.append("right of Return: %s" % short(i))

    for i in nodes:
        n = nodes[i]
        for oi, p in enumerate(n.outs):
            for c in p["connected_pins"]:
                j = c["node"]["refPath"].split(".")[-1]
                if j not in nodes:
                    continue
                m = nodes[j]
                ex = L.isexec(p)
                p0 = (pos[i][0] + L.width(n), pos[i][1] + L.pin_out(n, oi))
                p1 = (pos[j][0], pos[j][1] + L.pin_in(m, c["index_id"]))
                if p["name"] == "OutputDelegate" and i.startswith(("K2Node_CustomEvent", "K2Node_ComponentBoundEvent")):
                    out.append("delegate wire (use Create Event): %s -> %s" % (short(i), short(j)))
                if not ex and abs(p1[0] - p0[0]) > MAX_DATA_WIRE:
                    out.append("long data wire (%d): %s -> %s" % (abs(p1[0] - p0[0]), short(i), short(j)))
                if p1[0] < p0[0] - 10 and not ex:
                    out.append("wire runs backwards: %s -> %s" % (short(i), short(j)))
                for k in ids:
                    if k in (i, j):
                        continue
                    if segment_hits(rects[k], p0, p1):
                        out.append("wire %s -> %s passes through %s" % (short(i), short(j), short(k)))
                        break

    def chain_size(entry):
        seen = set()
        todo = [entry]
        while todo:
            c = todo.pop()
            if c in seen:
                continue
            seen.add(c)
            for p in nodes[c].outs:
                if L.isexec(p):
                    todo += [x["node"]["refPath"].split(".")[-1] for x in p["connected_pins"]]
        return len([x for x in seen if not nodes[x].id.startswith("K2Node_FunctionEntry") and "ReturnNode" not in nodes[x].type and not nodes[x].id.startswith(("K2Node_CustomEvent", "K2Node_ComponentBoundEvent", "K2Node_Event"))])

    has_exec_in = set()
    for i in exec_nodes:
        for p in nodes[i].outs:
            if L.isexec(p):
                has_exec_in.update(x["node"]["refPath"].split(".")[-1] for x in p["connected_pins"])
    for e in exec_nodes:
        if e not in has_exec_in and chain_size(e) >= MAX_EXEC_NODES:
            out.append("%d exec nodes after %s: split into functions where the steps form units" % (chain_size(e), short(e)))
    return out


def graphs_of(path):
    if ":" in path:
        return [path]
    o = bp_mcp.call(bp_mcp.BT, "list_graphs", {"blueprint": path})
    return [g["refPath"] if isinstance(g, dict) else g for g in json.loads(bp_mcp.txt(o))["returnValue"]]


def main(args):
    sid = bp_mcp.session()
    total = 0
    for a in args:
        for gr in graphs_of(a):
            try:
                nodes = L.load(gr, sid)
            except Exception as e:
                print("%s: cannot read (%s)" % (gr.split(":")[-1], str(e)[:60]))
                continue
            if len(nodes) < 2:
                continue
            found = lint(gr, nodes)
            print("%s: %s" % (gr.split(":")[-1], "ok" if not found else "%d finding(s)" % len(found)))
            for f in found:
                print("   " + f)
            total += len(found)
    return 1 if total else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
