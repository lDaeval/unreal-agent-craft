# SPDX-License-Identifier: MIT
"""Minimal client for the Unreal Editor MCP endpoint plus graph helpers.

Run the scripts of this folder with any Python 3, for example the one that ships with the engine:
<UE>/Engine/Binaries/ThirdParty/Python3/Win64/python.exe
The editor must be running with the MCP plugin enabled.

Environment variables: UE_MCP_HOST (default 127.0.0.1) and UE_MCP_PORT (default 8000).
"""
import http.client, json, os, sys
H = os.environ.get("UE_MCP_HOST", "127.0.0.1"); P = int(os.environ.get("UE_MCP_PORT", "8000"))
def _post(body, sid=None):
    c = http.client.HTTPConnection(H, P, timeout=120)
    hd = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if sid: hd["Mcp-Session-Id"] = sid
    c.request("POST", "/mcp", json.dumps(body), hd)
    r = c.getresponse()
    s = r.getheader("Mcp-Session-Id") or r.getheader("mcp-session-id")
    data = r.read().decode("utf-8", "replace")
    c.close()
    out = None
    for line in data.splitlines():
        if line.startswith("data:"):
            out = json.loads(line[5:].strip()); break
    if out is None and data.strip().startswith("{"):
        out = json.loads(data)
    return s, out
def session():
    s, _ = _post({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"c","version":"1"}}})
    _post({"jsonrpc":"2.0","method":"notifications/initialized"}, s)
    return s
def call(toolset, tool, args=None, sid=None):
    sid = sid or session()
    _, o = _post({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"call_tool","arguments":{"toolset_name":toolset,"tool_name":tool,"arguments":args or {}}}}, sid)
    return o
    print(json.dumps(call(sys.argv[1], sys.argv[2], json.loads(sys.argv[3]) if len(sys.argv)>3 else {}), indent=1)[:6000])

BT = "editor_toolset.toolsets.blueprint.BlueprintTools"


def txt(o):
    return o["result"]["content"][0]["text"]


def graph_nodes(graph, sid=None):
    o = call(BT, "find_nodes", {"graph": graph, "title": ""}, sid)
    return json.loads(txt(o))["returnValue"]
