// Reroute (knot) lanes for long data wires, in the manner of Blueprint Assist.
//
// strip(nodes): removes every reroute node and links its source straight to its targets. The new links are made first
// and the reroute nodes are deleted last, so no pin is ever left without its source.
// bypass(nodes): the same on a copy of the node map, without touching the graph (dry runs).
// connectionSet(nodes, ...): the set of (source node, output index, target node, input index) of a graph with the
// reroute nodes collapsed; the pipeline compares it before and after to prove that no connection changed.
// planLanes(nodes, G): plans the lanes without writing anything.
// add(graph, nodes, G, dry): routes every data wire that is long, passes behind a node or crosses another wire along a
// horizontal lane: a net (one output pin and its targets) runs straight from its pin when that line is free, else
// through a reroute node next to the pin, along a free line, and down to each target through one reroute node. The
// nodes must have no reroute nodes (run strip first). Exec wires into a lower branch lane drop through one reroute
// node. A lane sits at most one band (two track spacings) below the lowest node of its x range; a wire with no lane
// within that limit stays direct and is reported.

import { McpError } from '../../../mcp/ue_mcp.mjs';
import { isExec, pinRef, shortOf, write } from './graph_model.mjs';
import {
	KNOT_DISTANCE, KNOT_HALF, KNOT_PIN_Y, curve, isKnot, polylinesCross, segmentHits, wiresCross,
} from './graph_lint.mjs';
import { compare, fmtInt, pyRound, sortedBy } from './graph_util.mjs';

export { McpError, write };

const KNOT_TYPE = 'AddRerouteNode...';
const knotIds = [];
const TRACK_SPACING = 26;
// Distance from the source pin to the reroute node a branch-lane exec wire drops through.
const LANE_DROP = 25;
const GRID = 16;
// A lane keeps this far from the straight exec wires.
const EXEC_MARGIN = 12;
const CROSSING_COST = 40;
const INVERSION_COST = 60;
const HIT_COST = 200;
const MAX_LANES_UP = 12;
const MAX_LANES_DOWN = 60;

export async function strip(nodes)
{
	const knots = [...nodes.keys()].filter((id) => id.startsWith('K2Node_Knot'));
	if (knots.length === 0)
	{
		return false;
	}

	const targets = (knot) =>
	{
		const result = [];
		for (const connected of nodes.get(knot).outs[0].connected_pins)
		{
			const target = shortOf(connected.node);
			if (target.startsWith('K2Node_Knot'))
			{
				result.push(...targets(target));
			}
			else
			{
				result.push([connected.node, connected.index_id]);
			}
		}
		return result;
	};

	const links = [];
	for (const [id, node] of nodes)
	{
		if (id.startsWith('K2Node_Knot'))
		{
			continue;
		}
		node.outs.forEach((pin, outIndex) =>
		{
			for (const connected of pin.connected_pins)
			{
				if (shortOf(connected.node).startsWith('K2Node_Knot'))
				{
					for (const target of targets(shortOf(connected.node)))
					{
						links.push([[{ refPath: node.ref }, outIndex], target]);
					}
				}
			}
		});
	}
	const done = new Set();
	for (const [[sourceRef, sourceIndex], [targetRef, targetIndex]] of links)
	{
		const key = [sourceRef.refPath, sourceIndex, targetRef.refPath, targetIndex].join('\u0001');
		if (done.has(key))
		{
			continue;
		}
		done.add(key);
		await write('connect_pins', {
			output_pin: pinRef(sourceRef, sourceIndex, 'EGPD_Output'),
			input_pin: pinRef(targetRef, targetIndex, 'EGPD_Input'),
		});
	}
	for (const knot of knots)
	{
		await write('delete_node', { node: { refPath: nodes.get(knot).ref } });
	}
	return true;
}

export function bypass(nodes)
{
	const knots = new Set([...nodes.keys()].filter(isKnot));

	const ends = (connected, side) =>
	{
		const id = shortOf(connected.node);
		if (!knots.has(id))
		{
			return [connected];
		}
		const pins = side === 'out' ? nodes.get(id).outs[0] : nodes.get(id).ins[0];
		return pins.connected_pins.flatMap((next) => ends(next, side));
	};

	const result = new Map();
	for (const [id, node] of nodes)
	{
		if (knots.has(id))
		{
			continue;
		}
		const copy = { ...node, ins: structuredClone(node.ins), outs: structuredClone(node.outs) };
		for (const pin of copy.outs)
		{
			pin.connected_pins = pin.connected_pins.flatMap((connected) => ends(connected, 'out'));
		}
		for (const pin of copy.ins)
		{
			pin.connected_pins = pin.connected_pins.flatMap((connected) => ends(connected, 'in'));
		}
		result.set(id, copy);
	}
	return result;
}

// Every connection as [source id, output index, target id, input index], reroute nodes collapsed, as a Map from a key
// to the tuple. A copy counts as its original (copies: Map copy id -> original id); a getter of a local variable or
// function input counts as the output it stands for (getters: Map getter id -> [node id, output index], also through
// a copy of the getter); a Set node of a local variable (setters: Map Set id -> [node id, output index]) is passed
// through on its exec pins and its value wire is left out: checkSetters proves that wire.
export function connectionSet(nodes, copies = new Map(), getters = new Map(), setters = new Map())
{
	const targets = (connected) =>
	{
		const id = shortOf(connected.node);
		if (setters.has(id))
		{
			if (connected.index_id !== 0)
			{
				return [];
			}
			return nodes.get(id).outs[0].connected_pins.flatMap(targets);
		}
		if (isKnot(id))
		{
			return nodes.get(id).outs[0].connected_pins.flatMap(targets);
		}
		return [[copies.get(id) ?? id, connected.index_id]];
	};

	const found = new Map();
	for (const [id, node] of nodes)
	{
		if (isKnot(id) || setters.has(id))
		{
			continue;
		}
		node.outs.forEach((pin, outIndex) =>
		{
			const source = getters.get(copies.get(id) ?? id) ?? [copies.get(id) ?? id, outIndex];
			for (const connected of pin.connected_pins)
			{
				for (const [target, inIndex] of targets(connected))
				{
					found.set(`${source[0]}\u0001${source[1]}\u0001${target}\u0001${inIndex}`,
						[source[0], source[1], target, inIndex]);
				}
			}
		});
	}
	return found;
}

// [node id, output index] that feeds input inIndex of node id, followed back through reroute nodes, or null.
export function dataSource(nodes, id, inIndex)
{
	let connected = nodes.get(id).ins[inIndex].connected_pins;
	while (connected.length > 0)
	{
		const upstream = shortOf(connected[0].node);
		if (!isKnot(upstream))
		{
			return connected.length === 1 ? [upstream, connected[0].index_id] : null;
		}
		connected = nodes.get(upstream).ins[0].connected_pins;
	}
	return null;
}

// Raises McpError unless the value input of every Set node of a local variable is fed by exactly the output that the
// Set was made for.
export function checkSetters(nodes, setters, copies = new Map())
{
	for (const [setter, want] of setters)
	{
		if (!nodes.has(setter))
		{
			throw new McpError(`the Set node ${setter} is gone`, 'tool');
		}
		const got = dataSource(nodes, setter, nodes.get(setter).ins.findIndex((pin) => !isExec(pin)));
		if (got === null || (copies.get(got[0]) ?? got[0]) !== want[0] || got[1] !== want[1])
		{
			const found = got === null ? 'nothing' : `${got[0]}.${got[1]}`;
			throw new McpError(`the Set node ${setter} stores ${found}, wanted ${want[0]}.${want[1]}`, 'tool');
		}
	}
}

// Raises McpError that lists every connection that is missing or new.
export function compareConnections(before, after)
{
	const missing = [...before].filter(([key]) => !after.has(key)).map(([, tuple]) => tuple);
	const added = [...after].filter(([key]) => !before.has(key)).map(([, tuple]) => tuple);
	if (missing.length === 0 && added.length === 0)
	{
		return;
	}
	const text = (tuple) => `${tuple[0]}.${tuple[1]} -> ${tuple[2]}.${tuple[3]}`;
	const lines = [
		...missing.sort(compare).map((tuple) => `missing: ${text(tuple)}`),
		...added.sort(compare).map((tuple) => `new: ${text(tuple)}`),
	];
	throw new McpError(`the connections changed (${before.size} before, ${after.size} after):\n  ${lines.join('\n  ')}`,
		'tool');
}

function snapDown(value)
{
	return Math.trunc(Math.floor(value / GRID) * GRID);
}

function snapUp(value)
{
	return -snapDown(-value);
}

function sameSource(a, b)
{
	return a[0] === b[0] && a[1] === b[1];
}

function sourceKey(source)
{
	return `${source[0]}\u0001${source[1]}`;
}

class Wire
{
	constructor(i, oi, j, idx, p0, p1, exec)
	{
		this.src = [i, oi];
		this.i = i;
		this.oi = oi;
		this.j = j;
		this.idx = idx;
		this.p0 = p0;
		this.p1 = p1;
		this.exec = exec;
		this.poly = curve(p0, p1);
	}
}

// An exec wire that drops into a lower branch lane through one reroute node at (x, y).
class Drop
{
	constructor(wire, x, y)
	{
		this.wire = wire;
		this.x = x;
		this.y = y;
		this.src = wire.src;
		this.poly = [...curve(wire.p0, [x, y]), wire.p1];
	}
}

// The plan of one net. Positions are the pin centres of the reroute nodes.
class Lane
{
	constructor(src, wires)
	{
		this.src = src;
		this.wires = wires;
		this.y = 0;
		this.straight = false;
		this.sourceKnot = null;
		this.knots = [];
		this.legs = [];
		this.x0 = 0;
		this.x1 = 0;
		this.hits = 0;
		this.cost = 0.0;
	}

	meanTargetY()
	{
		return this.wires.reduce((sum, wire) => sum + wire.p1[1], 0) / this.wires.length;
	}
}

class Leg
{
	constructor(src, poly)
	{
		this.src = src;
		this.poly = poly;
	}
}

class Planner
{
	constructor(nodes, G, drops = [])
	{
		this.nodes = nodes;
		this.G = G;
		this.rects = new Map();
		for (const [id, node] of nodes)
		{
			if (!isKnot(id))
			{
				const [x, y] = node.pos;
				this.rects.set(id, [x, y, x + G.w(id), y + G.h(id)]);
			}
		}
		this.extra = drops.map((d) => [d.x - KNOT_HALF, d.y - KNOT_HALF, d.x + KNOT_HALF, d.y + KNOT_HALF]);
		const dropped = new Set(drops.map((d) => `${d.wire.i}\u0001${d.wire.oi}\u0001${d.wire.j}\u0001${d.wire.idx}`));
		this.wires = this.collectWires().filter((w) => !dropped.has(`${w.i}\u0001${w.oi}\u0001${w.j}\u0001${w.idx}`));
		this.fixedExtra = [...drops];
		const execYs = [];
		for (const [id, node] of nodes)
		{
			for (const [side, pins] of [['in', node.ins], ['out', node.outs]])
			{
				pins.forEach((pin, k) =>
				{
					if (isExec(pin))
					{
						execYs.push(node.pos[1] + G.row(id, side, k));
					}
				});
			}
		}
		this.top = execYs.length > 0 ? Math.min(...execYs) : null;
		this.occupied = this.wires
			.filter((w) => w.exec && Math.abs(w.p0[1] - w.p1[1]) < 2)
			.map((w) => [Math.min(w.p0[0], w.p1[0]), Math.max(w.p0[0], w.p1[0]), w.p0[1], EXEC_MARGIN]);
		for (const d of drops)
		{
			this.occupied.push([d.x, d.wire.p1[0], d.y, EXEC_MARGIN]);
		}
		this.func = [...nodes.keys()].some((id) => id.startsWith('K2Node_FunctionEntry'));
		this.report = [];
	}

	collectWires()
	{
		const wires = [];
		for (const [i, node] of this.nodes)
		{
			if (isKnot(i))
			{
				continue;
			}
			node.outs.forEach((pin, oi) =>
			{
				for (const connected of pin.connected_pins)
				{
					const j = shortOf(connected.node);
					if (!this.nodes.has(j) || isKnot(j))
					{
						continue;
					}
					const p0 = [this.rects.get(i)[2], node.pos[1] + this.G.row(i, 'out', oi)];
					const targetY = this.nodes.get(j).pos[1] + this.G.row(j, 'in', connected.index_id);
					const p1 = [this.rects.get(j)[0], targetY];
					wires.push(new Wire(i, oi, j, connected.index_id, p0, p1, isExec(pin)));
				}
			});
		}
		return wires;
	}

	blocked(xa, xb, y, skip = [])
	{
		const all = [...this.rects].concat(this.extra.map((extra) => [null, extra]));
		for (const [k, r] of all)
		{
			if (skip.includes(k))
			{
				continue;
			}
			if (r[0] - 10 < xb && r[2] + 10 > xa && r[1] - 6 < y && y < r[3] + 6)
			{
				return true;
			}
		}
		for (const [x0, x1, laneY, margin] of this.occupied)
		{
			if (x0 < xb && x1 > xa && Math.abs(laneY - y) < margin)
			{
				return true;
			}
		}
		return false;
	}

	hitsNode(p, q, skip)
	{
		for (const [k, r] of this.rects)
		{
			if (!skip.includes(k) && segmentHits(r, p, q))
			{
				return true;
			}
		}
		return false;
	}

	needsLane(w)
	{
		if (w.exec || this.nodes.get(w.i).outs[w.oi].type_id.includes('Delegate') || w.i === w.j)
		{
			return false;
		}
		if (w.p1[0] - w.p0[0] > KNOT_DISTANCE || this.hitsNode(w.p0, w.p1, [w.i, w.j]))
		{
			return true;
		}
		const others = [...this.wires, ...this.fixedExtra];
		return others.some((v) => !sameSource(v.src, w.src) && wiresCross(w.poly, v.poly));
	}

	// Places the reroute nodes of the lane at height y. Returns false when the line is blocked, or, when strict, when a
	// leg down to a target passes behind a node.
	place(lane, y, strict = true)
	{
		const [xs, ys] = lane.wires[0].p0;
		const src = lane.src[0];
		lane.straight = y === pyRound(ys);
		lane.y = y;
		lane.sourceKnot = null;
		lane.knots = [];
		lane.legs = [];
		lane.hits = 0;
		let prev = xs;
		if (!lane.straight)
		{
			const kx = snapUp(xs + Math.max(40, Math.abs(y - ys)) - KNOT_HALF) + KNOT_HALF;
			if (this.hitsNode([xs, ys], [kx, y], [src]) || this.blocked(kx - KNOT_HALF, kx + KNOT_HALF, y, [src]))
			{
				return false;
			}
			lane.sourceKnot = [kx, y];
			lane.legs.push(curve([xs, ys], [kx, y]));
			prev = kx;
		}
		lane.x0 = prev;
		for (const w of sortedBy(lane.wires, (v) => v.p1[0]))
		{
			const [tx, ty] = w.p1;
			let kx = snapDown(tx - Math.max(40, Math.abs(ty - y)) - KNOT_HALF) + KNOT_HALF;
			const first = prev === xs;
			let found = false;
			while (kx - prev >= GRID)
			{
				if (!this.blocked(first ? prev : prev - KNOT_HALF, kx + KNOT_HALF, y, [src]))
				{
					const behind = this.hitsNode([kx, y], [tx, ty], [src, w.j]);
					if (!behind || !strict)
					{
						lane.hits += behind ? 1 : 0;
						found = true;
						break;
					}
				}
				kx -= GRID;
			}
			if (!found)
			{
				return false;
			}
			lane.knots.push([w, kx]);
			lane.legs.push([[prev, y], [kx, y]]);
			lane.legs.push(curve([kx, y], [tx, ty]));
			prev = kx;
		}
		lane.x1 = prev;
		return true;
	}

	laneCost(lane, fixed, assigned)
	{
		let travel = lane.straight ? 0 : Math.abs(lane.y - lane.wires[0].p0[1]);
		travel += lane.knots.reduce((sum, [w]) => sum + Math.abs(w.p1[1] - lane.y), 0);
		const crossings = fixed.filter((f) => !sameSource(f.src, lane.src) &&
			lane.legs.some((leg) => polylinesCross(leg, f.poly))).length;
		const mean = lane.meanTargetY();
		const inversions = assigned.filter((other) => other.x0 < lane.x1 && other.x1 > lane.x0 &&
			Math.abs(other.y - lane.y) > 1 && (other.meanTargetY() < mean) !== (other.y < lane.y)).length;
		return travel + CROSSING_COST * crossings + INVERSION_COST * inversions + HIT_COST * lane.hits;
	}

	candidates(ys)
	{
		const found = [pyRound(ys)];
		for (let k = -MAX_LANES_UP; k < MAX_LANES_DOWN; k++)
		{
			const y = snapDown(ys + k * TRACK_SPACING - KNOT_PIN_Y + GRID / 2) + KNOT_PIN_Y;
			if ((this.top === null || y >= this.top) && !found.includes(y))
			{
				found.push(y);
			}
		}
		return found;
	}

	// A lane sits at most one band below the nodes of its x range.
	lowestLane(net)
	{
		const xa = net[0].p0[0];
		const xb = Math.max(...net.map((w) => w.p1[0]));
		const bottoms = [...this.rects.values()].filter((r) => r[0] <= xb && r[2] >= xa).map((r) => r[3]);
		return (bottoms.length > 0 ? Math.max(...bottoms) : net[0].p0[1]) + 2 * TRACK_SPACING;
	}

	route(src, net, fixed, assigned, strict = true)
	{
		let best = null;
		const ys = net[0].p0[1];
		const limit = this.lowestLane(net);
		for (const y of this.candidates(ys))
		{
			if (y > limit && y !== pyRound(ys))
			{
				continue;
			}
			const trial = new Lane(src, net);
			if (!this.place(trial, y, strict))
			{
				continue;
			}
			if (trial.straight && !trial.hits)
			{
				return trial;
			}
			trial.cost = this.laneCost(trial, fixed, assigned);
			if (best === null || compare([trial.cost, Math.abs(trial.y - ys)], [best.cost, Math.abs(best.y - ys)]) < 0)
			{
				best = trial;
			}
		}
		return best;
	}

	plan()
	{
		const wanted = this.wires.filter((w) => this.needsLane(w));
		const nets = new Map();
		for (const w of wanted)
		{
			const key = sourceKey(w.src);
			if (!nets.has(key))
			{
				nets.set(key, []);
			}
			nets.get(key).push(w);
		}
		const order = sortedBy([...nets.keys()], (key) => [
			nets.get(key)[0].p0[0],
			nets.get(key).reduce((sum, w) => sum + w.p1[1], 0) / nets.get(key).length,
		]);
		const wantedSet = new Set(wanted);
		const fixed = [...this.wires.filter((w) => !wantedSet.has(w)), ...this.fixedExtra];
		const assigned = [];
		const direct = [];
		let queue = order.map((key) => [nets.get(key)[0].src, nets.get(key)]);
		while (queue.length > 0)
		{
			const [src, net] = queue.shift();
			let lane = this.route(src, net, fixed, assigned);
			if (lane === null && net.length > 1)
			{
				queue = [...net.map((w) => [src, [w]]), ...queue];
				continue;
			}
			if (lane === null)
			{
				lane = this.route(src, net, fixed, assigned, false);
				if (lane)
				{
					const w = net[0];
					this.report.push(`lane for ${w.i}.${this.nodes.get(w.i).outs[w.oi].name} -> ${w.j}.` +
						`${this.nodes.get(w.j).ins[w.idx].name}: the last leg passes behind a node, no free way`);
				}
			}
			if (lane === null)
			{
				const w = net[0];
				direct.push(w);
				fixed.push(w);
				const advice = this.func ? 'with 2 or more consumers --locals keeps it in a variable'
					: 'move this part into a function';
				this.report.push(`no lane within one band below for ${w.i}.${this.nodes.get(w.i).outs[w.oi].name} -> ` +
					`${w.j}.${this.nodes.get(w.j).ins[w.idx].name}: kept direct, ${advice}`);
				continue;
			}
			assigned.push(lane);
			this.occupied.push([lane.x0, lane.x1 + KNOT_HALF, lane.y, TRACK_SPACING]);
			for (const leg of lane.legs)
			{
				fixed.push(new Leg(src, leg));
			}
		}
		return [assigned, direct];
	}
}

// Plans the lanes without writing: [[Lane], [Wire kept direct], report lines].
export function planLanes(nodes, G, drops = [])
{
	const planner = new Planner(nodes, G, drops);
	const [lanes, direct] = planner.plan();
	return [lanes, direct, planner.report];
}

function describe(nodes, lane)
{
	const [sourceId, sourceOut] = lane.src;
	const head = `${sourceId}.${nodes.get(sourceId).outs[sourceOut].name} lane y=${fmtInt(lane.y)}` +
		`${lane.straight ? ' (straight from the pin)' : ''}`;
	const knots = [];
	if (lane.sourceKnot)
	{
		knots.push(`src(${fmtInt(lane.sourceKnot[0])},${fmtInt(lane.sourceKnot[1])})`);
	}
	for (const [w, kx] of lane.knots)
	{
		knots.push(`${w.j}.${nodes.get(w.j).ins[w.idx].name}(${fmtInt(kx)},${fmtInt(lane.y)})`);
	}
	return `${head}: ${knots.join(', ')}`;
}

// Exec wires into a lower branch lane: drop right after the source pin through one reroute node at the target's exec
// height, then run straight into the target. Returns the drops that were made (or planned when dry).
async function execDrops(graph, nodes, G, dry, quiet = false)
{
	const rects = new Map();
	for (const [id, node] of nodes)
	{
		rects.set(id, [node.pos[0], node.pos[1], node.pos[0] + G.w(id), node.pos[1] + G.h(id)]);
	}
	const drops = [];
	for (const [i, node] of nodes)
	{
		for (let oi = 0; oi < node.outs.length; oi++)
		{
			const pin = node.outs[oi];
			if (!isExec(pin))
			{
				continue;
			}
			for (const connected of [...pin.connected_pins])
			{
				const j = shortOf(connected.node);
				if (!nodes.has(j))
				{
					continue;
				}
				const p0 = [rects.get(i)[2], node.pos[1] + G.row(i, 'out', oi)];
				const p1 = [rects.get(j)[0], nodes.get(j).pos[1] + G.row(j, 'in', connected.index_id)];
				if (!(p1[1] - p0[1] > 40 && p1[0] - p0[0] > 2 * LANE_DROP))
				{
					continue;
				}
				const kx = p0[0] + LANE_DROP;
				const ky = p1[1];
				let clear = true;
				for (const [k, r] of rects)
				{
					const inTheWay = r[0] - 10 < p1[0] && r[2] + 10 > kx && r[1] - 6 < ky && ky < r[3] + 6;
					if (k !== i && k !== j && (inTheWay || segmentHits(r, p0, [kx, ky])))
					{
						clear = false;
						break;
					}
				}
				if (!clear)
				{
					continue;
				}
				drops.push(new Drop(new Wire(i, oi, j, connected.index_id, p0, p1, true), kx, ky));
				if (!quiet)
				{
					console.log(`  exec drop ${i}.${pin.name} -> ${j} through (${fmtInt(kx)},${fmtInt(ky)})`);
				}
				if (dry)
				{
					continue;
				}
				const knot = await makeKnot(graph, kx, ky);
				const from = pinRef({ refPath: node.ref }, oi, 'EGPD_Output');
				const to = pinRef(connected.node, connected.index_id, 'EGPD_Input');
				await write('connect_pins', { output_pin: pinRef(knot, 0, 'EGPD_Output'), input_pin: to });
				await write('connect_pins', { output_pin: from, input_pin: pinRef(knot, 0, 'EGPD_Input') });
			}
		}
	}
	return drops;
}

async function makeKnot(graph, x, y)
{
	const pos = { x: Math.trunc(x - KNOT_HALF), y: Math.trunc(y - KNOT_PIN_Y) };
	return write('create_node', { graph, type_id: await knotType(graph), pos });
}

// The type id that creates a reroute node: the editor lists it as '|AddRerouteNode...' (the prefix has changed between
// builds), so it is looked up once.
async function knotType(graph)
{
	if (knotIds.length === 0)
	{
		const found = await write('find_node_types', { graph, type_id_filter: KNOT_TYPE, context_pins: [] });
		knotIds.push(found.find((id) => id.endsWith(KNOT_TYPE)) ?? `|${KNOT_TYPE}`);
	}
	return knotIds[0];
}

// The [node id, output index] of every data wire that finds no lane within the limit. Nothing is written.
export async function failedSources(nodes, G)
{
	const planner = new Planner(nodes, G, await execDrops(null, nodes, G, true, true));
	const [, direct] = planner.plan();
	const unique = new Map(direct.map((w) => [sourceKey(w.src), w.src]));
	return sortedBy(unique.values(), (src) => src);
}

export async function add(graph, nodes, G, dry = false)
{
	const drops = await execDrops(graph, nodes, G, dry);
	let made = drops.length;
	const [lanes, , report] = planLanes(nodes, G, drops);
	for (const lane of lanes)
	{
		console.log(`  lane ${describe(nodes, lane)}`);
	}
	for (const line of report)
	{
		console.log(`  ${line}`);
	}
	if (dry)
	{
		return made + lanes.length;
	}
	for (const lane of lanes)
	{
		const src = pinRef({ refPath: nodes.get(lane.src[0]).ref }, lane.src[1], 'EGPD_Output');
		let last = src;
		if (lane.sourceKnot)
		{
			const first = await makeKnot(graph, lane.sourceKnot[0], lane.y);
			await write('connect_pins', { output_pin: src, input_pin: pinRef(first, 0, 'EGPD_Input') });
			last = pinRef(first, 0, 'EGPD_Output');
		}
		for (const [w, kx] of lane.knots)
		{
			const knot = await makeKnot(graph, kx, lane.y);
			await write('connect_pins', { output_pin: last, input_pin: pinRef(knot, 0, 'EGPD_Input') });
			last = pinRef(knot, 0, 'EGPD_Output');
			const destination = pinRef({ refPath: nodes.get(w.j).ref }, w.idx, 'EGPD_Input');
			await write('connect_pins', { output_pin: last, input_pin: destination });
		}
		made++;
	}
	return made;
}
