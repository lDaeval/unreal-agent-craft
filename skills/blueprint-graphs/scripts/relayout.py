# SPDX-License-Identifier: MIT
"""Re-lays out Blueprint graphs from measured geometry.

Usage (engine Python, editor running and idle):
    python relayout.py <Blueprint asset path> <graph name> [<graph name> ...] [--shot <dir>]

Example:
    python relayout.py /Game/Folder/BP_Name UpdateView HandleClicked

For every graph it spreads the nodes so their texts do not overlap, measures the real node sizes and pin heights in the
editor, computes the layout of graph_layout2.py, moves the nodes and optionally saves a screenshot.
The assets are not saved; save them afterwards (AssetTools.save_assets).
"""
import json
import os
import sys
import time

import bp_mcp
import editor_ui as UI
import graph_geom as GM
import graph_layout as L
import graph_layout2 as L2
import knots

BT = bp_mcp.BT


def move(nodes, positions, sid):
    for i, (x, y) in positions.items():
        bp_mcp.call(BT, "set_node_position", {"node": nodes[i].ref, "pos": {"x": x, "y": y}}, sid)
        nodes[i].pos = (x, y)


def spread(nodes, sid, columns=5, dx=420, dy=260):
    positions = {}
    for k, i in enumerate(nodes):
        positions[i] = ((k % columns) * dx, (k // columns) * dy)
    move(nodes, positions, sid)


def relayout(asset, graph_name, window, shot_dir=None):
    short = asset.split("/")[-1]
    graph = "%s.%s:%s" % (asset, short, graph_name)
    sid = bp_mcp.session()
    nodes = L.load(graph, sid)
    if len(nodes) < 2:
        return None
    if knots.strip(graph, nodes, sid):
        nodes = L.load(graph, sid)
    original = {i: n.pos for i, n in nodes.items()}
    spread(nodes, sid)
    UI.show_graph(window, graph_name)
    geom = GM.measure(nodes, UI.snapshot(window, 16), UI.panel_rect(window))
    matched = geom.pop("_matched", 0)
    geom.pop("_scale", None)
    if matched < len(nodes):
        move(nodes, original, sid)
        raise RuntimeError("measured only %d of %d nodes in %s: positions restored" % (matched, len(nodes), graph_name))
    positions = L2.layout(nodes, geom)
    move(nodes, positions, sid)
    laid = L.load(graph, sid)
    made = knots.add(graph, laid, L2.Geometry(laid, geom), sid)
    if made:
        print("  reroute tracks:", made)
    UI.show_graph(window, graph_name)
    if shot_dir:
        os.makedirs(shot_dir, exist_ok=True)
        UI.screenshot(window, os.path.join(shot_dir, "%s_%s.png" % (short, graph_name)))
    return geom


def main(args):
    shot_dir = None
    if "--shot" in args:
        k = args.index("--shot")
        shot_dir = args[k + 1]
        args = args[:k] + args[k + 2:]
    asset, names = args[0], args[1:]
    window = UI.open_blueprint(asset)
    for n in names:
        print("relayout", n)
        relayout(asset, n, window, shot_dir)


if __name__ == "__main__":
    main(sys.argv[1:])
