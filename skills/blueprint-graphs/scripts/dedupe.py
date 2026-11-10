# SPDX-License-Identifier: MIT
"""Gives every consumer of a cheap pure node (variable getter, Self, literal) its own copy of the node.

Usage: python dedupe.py <graph path> [<graph path> ...] [--dry]
A graph path looks like /Game/Folder/BP_Name.BP_Name:FunctionName. Run relayout.py afterwards.
"""
import json
import sys

import bp_mcp
import graph_layout as L

BT = bp_mcp.BT
CHEAP_PREFIXES = ("K2Node_VariableGet", "K2Node_Self")


def type_id_for(graph, node, sid):
    t = node.type
    last = t.split("|")[-1]
    found = json.loads(bp_mcp.txt(bp_mcp.call(BT, "find_node_types", {"graph": graph, "type_id_filter": last, "context_pins": []}, sid)))["returnValue"]
    exact = [f for f in found if f.split("|")[-1] == last]
    if node.id.startswith("K2Node_VariableGet"):
        exact = [f for f in exact if f.startswith("Variables|")]
    if t in found:
        return t
    if len(exact) > 1:
        # a static library function and a member function can share a name: the original's Target pin tells
        has_self = any(p["name"] == "self" for p in node.ins)
        exact = [f for f in exact if ("Library" in f) != has_self] or exact
    return exact[0] if len(exact) == 1 else None


def eligible(n):
    if n.id.startswith(CHEAP_PREFIXES):
        return True
    if L.has_exec(n) or len(n.outs) != 1:
        return False
    return all(not p["connected_pins"] for p in n.ins) and n.id.startswith("K2Node_CallFunction")


def dedupe(graph, dry=False):
    sid = bp_mcp.session()
    nodes = L.load(graph, sid)
    made = 0
    for i, n in list(nodes.items()):
        if not eligible(n) or not n.outs:
            continue
        links = n.outs[0]["connected_pins"]
        if len(links) < 2:
            continue
        tid = type_id_for(graph, n, sid)
        if not tid:
            print("  cannot find the node type of", n.type)
            continue
        print("  %s feeds %d consumers" % (i, len(links)))
        for c in links[1:]:
            if dry:
                continue
            new = json.loads(bp_mcp.txt(bp_mcp.call(BT, "create_node", {"graph": graph, "type_id": tid, "pos": {"x": n.pos[0], "y": n.pos[1] + 60}}, sid)))["returnValue"]
            old_out = {"direction": "EGPD_Output", "index_id": 0, "node": {"refPath": n.ref}}
            target = {"direction": "EGPD_Input", "index_id": c["index_id"], "node": c["node"]}
            bp_mcp.call(BT, "break_pins", {"output_pin": old_out, "input_pin": target}, sid)
            new_out = {"direction": "EGPD_Output", "index_id": 0, "node": new}
            bp_mcp.call(BT, "connect_pins", {"output_pin": new_out, "input_pin": target}, sid)
            made += 1
    made += param_getters(graph, nodes, sid, dry)
    return made


def param_getters(graph, nodes, sid, dry=False):
    """A function input used beyond the first step after the entry is read with a getter next to its consumer
    (Get <Param>) instead of a long wire from the entry node."""
    entry = next((i for i in nodes if i.startswith("K2Node_FunctionEntry")), None)
    if not entry:
        return 0
    n = nodes[entry]
    first = None
    for p in n.outs:
        if L.isexec(p) and p["connected_pins"]:
            first = p["connected_pins"][0]["node"]["refPath"].split(".")[-1]
    made = 0
    for oi, p in enumerate(n.outs):
        if L.isexec(p):
            continue
        far = [c for c in p["connected_pins"] if c["node"]["refPath"].split(".")[-1] != first]
        if not far:
            continue
        found = json.loads(bp_mcp.txt(bp_mcp.call(BT, "find_node_types", {"graph": graph, "type_id_filter": "Get" + p["name"], "context_pins": []}, sid)))["returnValue"]
        tid = next((f for f in found if f == "Variables|Get" + p["name"]), None)
        if not tid:
            print("  no getter for input", p["name"])
            continue
        print("  input %s: getter for %d far consumer(s)" % (p["name"], len(far)))
        for c in far:
            if dry:
                continue
            new = json.loads(bp_mcp.txt(bp_mcp.call(BT, "create_node", {"graph": graph, "type_id": tid, "pos": {"x": n.pos[0], "y": n.pos[1] + 120}}, sid)))["returnValue"]
            src = {"direction": "EGPD_Output", "index_id": oi, "node": {"refPath": n.ref}}
            target = {"direction": "EGPD_Input", "index_id": c["index_id"], "node": c["node"]}
            bp_mcp.call(BT, "break_pins", {"output_pin": src, "input_pin": target}, sid)
            bp_mcp.call(BT, "connect_pins", {"output_pin": {"direction": "EGPD_Output", "index_id": 0, "node": new}, "input_pin": target}, sid)
            made += 1
    return made


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if a != "--dry"]
    for g in args:
        print(g.split(":")[-1])
        dedupe(g, "--dry" in sys.argv)
