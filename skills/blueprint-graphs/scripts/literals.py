# SPDX-License-Identifier: MIT
"""Replaces Make Literal nodes with default values on the pins they feed (same result, fewer nodes and wires).

Usage: python literals.py <graph path> [...]
"""
import sys

import bp_mcp
import graph_layout as L

BT = bp_mcp.BT
TYPES = ("Math|Integer|MakeLiteralInt", "Math|Float|MakeLiteralFloat", "Math|Boolean|MakeLiteralBool")


def inline(graph):
    sid = bp_mcp.session()
    nodes = L.load(graph, sid)
    done = 0
    for i, n in nodes.items():
        if n.type not in TYPES or not n.outs or n.ins[0]["connected_pins"]:
            continue
        value = n.ins[0]["value"]
        if any(c["node"]["refPath"].split(".")[-1].startswith("K2Node_Knot") for c in n.outs[0]["connected_pins"]):
            print("  %s feeds a reroute node: run relayout (it strips reroutes) first" % i)
            continue
        for c in n.outs[0]["connected_pins"]:
            target = {"direction": "EGPD_Input", "index_id": c["index_id"], "node": c["node"]}
            bp_mcp.call(BT, "break_pins", {"output_pin": {"direction": "EGPD_Output", "index_id": 0, "node": {"refPath": n.ref}}, "input_pin": target}, sid)
            bp_mcp.call(BT, "set_pin_value", {"pin": target, "value": value}, sid)
        bp_mcp.call(BT, "delete_node", {"node": {"refPath": n.ref}}, sid)
        print("  %s = %s inlined" % (i, value))
        done += 1
    return done


if __name__ == "__main__":
    for g in sys.argv[1:]:
        print(g.split(":")[-1])
        inline(g)
