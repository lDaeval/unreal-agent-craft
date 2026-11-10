# SPDX-License-Identifier: MIT
import json, re, sys
import bp_mcp as g
import bp_mcp as ue_mcp
BT=g.BT
def sp(s): return re.sub(r'(?<=[a-z0-9])(?=[A-Z])',' ',s.replace('_',' '))
class N: pass
def load(graph, sid=None):
    sid=sid or ue_mcp.session()
    ns=json.loads(g.txt(ue_mcp.call(BT,"find_nodes",{"graph":graph,"title":""},sid)))["returnValue"]
    t=json.loads(g.txt(ue_mcp.call(BT,"get_node_infos",{"nodes":ns},sid)))["returnValue"]
    nodes={}
    for n in t:
        o=N(); o.ref=n["node"]["refPath"]; o.id=o.ref.split(".")[-1]; o.type=n["type_id"]
        o.ins=n["input_pins"]; o.outs=n["output_pins"]; o.pos=(n["position"]["x"],n["position"]["y"])
        nodes[o.id]=o
    return nodes
def kind(n):
    i=n.id
    if i.startswith(("K2Node_VariableGet","K2Node_Self")): return "pill"
    if i.startswith(("K2Node_CommutativeAssociativeBinaryOperator","K2Node_PromotableOperator")) or "Math|Boolean|NOT" in n.type: return "op"
    return "func"
def isexec(p): return p["type_id"]=="Exec"
def has_exec(n): return any(isexec(p) for p in n.ins+n.outs)
def title(n):
    t=n.type.split("|")[-1]
    t=re.sub(r"\(.*\)","",t)
    return sp(t)
def hidden(p):
    t=p["type_id"]; return t.startswith("Self Object") and not p["connected_pins"] or p["name"]=="OutputDelegate"
def vis(pins): return [i for i,p in enumerate(pins) if not hidden(p)]
def row(pins,i):
    v=vis(pins); return v.index(i) if i in v else 0
def pin_in(n,i):
    r=row(n.ins,i); k=kind(n); return (20+30*r) if k=="op" else (18 if k=="pill" else 40+30*r)
def pin_out(n,i):
    r=row(n.outs,i); k=kind(n); return (20+30*r) if k=="op" else (18 if k=="pill" else 40+30*r)
def width(n):
    k=kind(n)
    if k=="pill": return 40+8.6*len(sp(n.type.split("|")[-1].replace("Get","",1))) if n.id.startswith("K2Node_VariableGet") else 120
    if k=="op": return 180
    w=34+8.0*len(title(n)); rows=max(len(vis(n.ins)),len(vis(n.outs)))
    vi=vis(n.ins); vo=vis(n.outs)
    for r in range(rows):
        a=0;b=0
        if r<len(vi):
            p=n.ins[vi[r]]; a=7.7*len(sp(p["name"]))
            if not isexec(p) and not p["connected_pins"] and p["name"]!="self": a+=8*len(str(p["value"]))+26
        if r<len(vo): b=7.7*len(sp(n.outs[vo[r]]["name"]))
        w=max(w,a+b+60)
    return max(w,150)
def height(n):
    k=kind(n)
    if k=="pill": return 36
    if k=="op": return 30+30*max(len(n.ins),len(n.outs))-10
    rows=max(len(vis(n.ins)),len(vis(n.outs))); h=30+30*rows
    if "FormatText" in n.type: h+=50
    return h
def layout(nodes, gapx=30, gapy=40):
    W={i:width(n) for i,n in nodes.items()}; H={i:height(n) for i,n in nodes.items()}
    exec_ids=[i for i,n in nodes.items() if has_exec(n)]
    # exec edges
    def exec_children(n):
        res=[]
        for p in n.outs:
            if isexec(p):
                for c in p["connected_pins"]:
                    res.append(c["node"]["refPath"].split(".")[-1])
        return res
    has_exec_in={}
    for i in exec_ids:
        for c in exec_children(nodes[i]): has_exec_in[c]=True
    entries=[i for i in exec_ids if i not in has_exec_in]
    order=[]; seen=set()
    def walk(i):
        if i in seen: return
        seen.add(i); order.append(i)
        for c in exec_children(nodes[i]): walk(c)
    # order: entries by original position then declaration
    for e in sorted(entries,key=lambda i:(nodes[i].pos[1],nodes[i].pos[0])): walk(e)
    for i in exec_ids:
        if i not in seen: entries.append(i); walk(i)
    # pure ownership
    owner={}
    def src_nodes(n):
        res=[]
        for idx,p in enumerate(n.ins):
            if isexec(p): continue
            for c in p["connected_pins"]:
                s=c["node"]["refPath"].split(".")[-1]
                if s in nodes and not has_exec(nodes[s]): res.append((idx,s,c["index_id"]))
        return res
    kids={}
    def collect(i):
        if i in kids: return
        kids[i]=[]
        for idx,s,oi in src_nodes(nodes[i]):
            if s in owner or s==i: continue
            owner[s]=i; kids[i].append((idx,s,oi)); 
        for idx,s,oi in list(kids[i]): collect(s)
    for i in order: collect(i)
    for i in nodes:
        if not has_exec(nodes[i]) and i not in owner: pass  # orphan pure
    def depthw(s):
        c=kids.get(s,[])
        return W[s]+(gapx+max(depthw(x[1]) for x in c) if c else 0)
    pos={}
    chain_y=[0]
    def place_chain(entry, top, x0):
        # returns bottom y
        main=[]; sides=[]
        cur=entry; px=None
        rows_h=0
        # walk main path
        path=[]; vis=set()
        c=entry
        while c and c not in vis and c not in pos:
            vis.add(c); path.append(c)
            ch=[x for x in exec_children(nodes[c]) if x not in pos and x not in vis]
            if not ch: break
            for s in ch[1:]: sides.append((c,s))
            c=ch[0]
        rowH=max(H[i] for i in path)
        bandTop=top+rowH+gapy
        x=x0; prev=None; bottom=top+rowH
        rects=[]
        for i in path:
            R=0
            cs=kids.get(i,[])
            if cs: R=gapx+max(depthw(s) for _,s,_ in cs)
            minleft=x0; hasprod=False
            def producers(s):
                nonlocal minleft, hasprod
                for p in nodes[s].ins:
                    for c in p["connected_pins"]:
                        q=c["node"]["refPath"].split(".")[-1]
                        if q in pos and has_exec(nodes[q]): minleft=max(minleft,pos[q][0]+W[q]+gapx); hasprod=True
                for _,t,_ in kids.get(s,[]): producers(t)
            for _,s,_ in cs: producers(s)
            for p in nodes[i].ins:
                for c in p["connected_pins"]:
                    q=c["node"]["refPath"].split(".")[-1]
            if prev is None:
                xi=x0+R
            else:
                xi=max(pos[prev][0]+W[prev]+50, pos[prev][0]+30+R) if cs else pos[prev][0]+W[prev]+50
            if cs: xi=max(xi,minleft+R)
            pos[i]=(xi,top)
            def put(s,parent,pidx,oi,xr):
                nonlocal bottom
                xs=xr-gapx-W[s]
                if parent==i: y=bandTop
                else: y=pos[parent][1]+pin_in(nodes[parent],pidx)-pin_out(nodes[s],oi)
                y=max(y,bandTop)
                while any(not(xs+W[s]+10<=rx or rx+rw+10<=xs or y+H[s]+10<=ry or ry+rh+10<=y) for rx,ry,rw,rh in rects):
                    y+=20
                pos[s]=(xs,y); rects.append((xs,y,W[s],H[s])); bottom=max(bottom,y+H[s])
                for pi,ss,ooi in kids.get(s,[]): put(ss,s,pi,ooi,xs)
            xr=(minleft+R) if (cs and hasprod) else xi
            for pi,s,oi in cs: put(s,i,pi,oi,xr)
            prev=i
        for i in path: pass
        bottom=max(bottom,top+rowH)
        # side lanes
        for parent,s in sides:
            if s in pos: continue
            bottom=place_chain(s,bottom+50,pos[parent][0]+W[parent]+50)
        return bottom
    top=0
    for e in entries:
        if e in pos: continue
        top=place_chain(e,top,0)+90
    # orphan pure nodes
    for i,n in nodes.items():
        if i not in pos:
            pos[i]=(0,top); top+=H[i]+20
    return {i:(int(round(x)),int(round(y))) for i,(x,y) in pos.items()}
def graphs_of(path):
    if ":" in path:
        return [path]
    o=ue_mcp.call(BT,"list_graphs",{"blueprint":path})
    return [x["refPath"] if isinstance(x,dict) else x for x in json.loads(g.txt(o))["returnValue"]]
def main(args):
    """python graph_layout.py [--apply] <graph path or Blueprint object path> ...
    Prints the planned positions, or moves the nodes with --apply (not saved; save the asset afterwards)."""
    apply="--apply" in args
    sid=ue_mcp.session()
    for a in [x for x in args if x!="--apply"]:
        for gr in graphs_of(a):
            try: nodes=load(gr,sid)
            except Exception: continue
            if len(nodes)<2: continue
            res=layout(nodes)
            print("==",gr.split(":")[-1],len(nodes))
            for i,p in sorted(res.items(),key=lambda kv:kv[1]):
                if apply: ue_mcp.call(BT,"set_node_position",{"node":nodes[i].ref,"pos":{"x":p[0],"y":p[1]}},sid)
                else: print("  ",i,nodes[i].type[:40],p)
if __name__=="__main__":
    main(sys.argv[1:])
