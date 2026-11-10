# SPDX-License-Identifier: MIT
"""Reroute (knot) tracks for wires that pass through nodes, in the manner of Blueprint Assist.

strip(graph, nodes, sid): removes every reroute node and links its source straight to its targets.
add(graph, nodes, geometry, sid): for every wire whose spline crosses another node, adds two reroute nodes on a track
below the crossed nodes (TRACK_SPACING apart per wire), so the wire bends around the nodes from below.
"""
import json

import bp_mcp
import graph_layout as L
import graph_lint as LINT

BT = bp_mcp.BT
KNOT_TYPE = "||AddRerouteNode..."
TRACK_SPACING = 26
# Blueprint Assist KnotNodeDistanceThreshold: shorter data wires get no reroute nodes (exec wires always do)
KNOT_DISTANCE = 250
KNOT_HALF = 8
# a reroute node draws its pin this far below its position
KNOT_PIN_Y = 17
# distance from the source pin to the reroute node a branch-lane exec wire drops through
LANE_DROP = 25


def short(ref):
    return ref["refPath"].split(".")[-1]


def pin(ref, idx, direction):
    return {"direction": direction, "index_id": idx, "node": ref}


def strip(graph, nodes, sid):
    knots = [i for i in nodes if i.startswith("K2Node_Knot")]
    if not knots:
        return False

    def source(k):
        c = nodes[k].ins[0]["connected_pins"]
        if not c:
            return None
        s = short(c[0]["node"])
        return source(s) if s.startswith("K2Node_Knot") else (c[0]["node"], c[0]["index_id"])

    def targets(k):
        res = []
        for c in nodes[k].outs[0]["connected_pins"]:
            t = short(c["node"])
            res += targets(t) if t.startswith("K2Node_Knot") else [(c["node"], c["index_id"])]
        return res

    links = []
    for k in knots:
        src_in = nodes[k].ins[0]["connected_pins"]
        if src_in and short(src_in[0]["node"]).startswith("K2Node_Knot"):
            continue
        src = source(k)
        if src:
            links += [(src, t) for t in targets(k)]
    for k in knots:
        bp_mcp.call(BT, "delete_node", {"node": {"refPath": nodes[k].ref}}, sid)
    for (sref, sidx), (tref, tidx) in links:
        bp_mcp.call(BT, "connect_pins", {"output_pin": pin(sref, sidx, "EGPD_Output"), "input_pin": pin(tref, tidx, "EGPD_Input")}, sid)
    return True


def add(graph, nodes, G, sid):
    rects = {i: (n.pos[0], n.pos[1], n.pos[0] + G.w(i), n.pos[1] + G.h(i)) for i, n in nodes.items()}
    track_count = {}
    made = 0
    for i, n in nodes.items():
        for oi, p in enumerate(n.outs):
            if "Delegate" in p["type_id"] or p["name"] == "OutputDelegate":
                # a Create Event node resolves its signature through the wire: a reroute in between unbinds it
                continue
            for c in list(p["connected_pins"]):
                j = short(c["node"])
                if j not in nodes:
                    continue
                p0 = (rects[i][2], n.pos[1] + G.row(i, "out", oi))
                p1 = (rects[j][0], nodes[j].pos[1] + G.row(j, "in", c["index_id"]))
                if L.isexec(p) and p1[1] - p0[1] > 40 and p1[0] - p0[0] > 2 * LANE_DROP:
                    # into a lower branch lane: drop right after the source pin through one reroute at the
                    # target's exec height, then run straight into the target
                    kx, ky = p0[0] + LANE_DROP, p1[1]
                    clear = not any(k not in (i, j) and rects[k][0] - 10 < p1[0] and rects[k][2] + 10 > kx
                                    and rects[k][1] - 6 < ky < rects[k][3] + 6 for k in nodes)
                    if clear:
                        k1 = json.loads(bp_mcp.txt(bp_mcp.call(BT, "create_node", {"graph": graph, "type_id": KNOT_TYPE, "pos": {"x": int(kx - KNOT_HALF), "y": int(ky - KNOT_PIN_Y)}}, sid)))["returnValue"]
                        src = pin({"refPath": n.ref}, oi, "EGPD_Output")
                        dst = pin(c["node"], c["index_id"], "EGPD_Input")
                        bp_mcp.call(BT, "break_pins", {"output_pin": src, "input_pin": dst}, sid)
                        bp_mcp.call(BT, "connect_pins", {"output_pin": src, "input_pin": pin(k1, 0, "EGPD_Input")}, sid)
                        bp_mcp.call(BT, "connect_pins", {"output_pin": pin(k1, 0, "EGPD_Output"), "input_pin": dst}, sid)
                        made += 1
                        continue
                hit = [k for k in nodes if k not in (i, j) and LINT.segment_hits(rects[k], p0, p1)]
                if not hit or p1[0] - p0[0] < (60 if L.isexec(p) else KNOT_DISTANCE):
                    continue
                # the track runs just below the crossed nodes; it moves further down only while it would cut
                # through another node between the two reroute nodes
                k1x, k2x = p0[0] + 40, p1[0] - 40
                base = max(rects[k][3] for k in hit)
                key = round(base)
                track = base + TRACK_SPACING * (1 + track_count.get(key, 0))
                for _ in range(20):
                    block = [k for k in nodes if k not in (i, j) and rects[k][0] - 10 < k2x and rects[k][2] + 10 > k1x
                             and rects[k][1] - 6 < track < rects[k][3] + 6]
                    if not block:
                        break
                    track = max(rects[k][3] for k in block) + TRACK_SPACING
                track_count[key] = track_count.get(key, 0) + 1
                k1 = json.loads(bp_mcp.txt(bp_mcp.call(BT, "create_node", {"graph": graph, "type_id": KNOT_TYPE, "pos": {"x": int(p0[0] + 40 - KNOT_HALF), "y": int(track - KNOT_PIN_Y)}}, sid)))["returnValue"]
                k2 = json.loads(bp_mcp.txt(bp_mcp.call(BT, "create_node", {"graph": graph, "type_id": KNOT_TYPE, "pos": {"x": int(p1[0] - 40 - KNOT_HALF), "y": int(track - KNOT_PIN_Y)}}, sid)))["returnValue"]
                src = pin({"refPath": n.ref}, oi, "EGPD_Output")
                dst = pin(c["node"], c["index_id"], "EGPD_Input")
                bp_mcp.call(BT, "break_pins", {"output_pin": src, "input_pin": dst}, sid)
                bp_mcp.call(BT, "connect_pins", {"output_pin": src, "input_pin": pin(k1, 0, "EGPD_Input")}, sid)
                bp_mcp.call(BT, "connect_pins", {"output_pin": pin(k1, 0, "EGPD_Output"), "input_pin": pin(k2, 0, "EGPD_Input")}, sid)
                bp_mcp.call(BT, "connect_pins", {"output_pin": pin(k2, 0, "EGPD_Output"), "input_pin": dst}, sid)
                made += 1
    return made
