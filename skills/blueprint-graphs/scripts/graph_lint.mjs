// Lints the layout of Blueprint graphs through the editor MCP endpoint.
//
// Usage (editor running):
//   node graph_lint.mjs <graph path> [<graph path> ...] [--geom <geometry json>]
//   node graph_lint.mjs <blueprint object path>            # every graph of the Blueprint
//
// A graph path looks like /Game/Folder/BP_Name.BP_Name:FunctionName. Exit code 1 when anything is found.
// Without --geom the sizes of the nodes are estimates, so overlap and gap findings can be off by a few units.
// --geom takes a JSON file { node id: { w, h, hdr, rows, compact } } of measured geometry (graph_geom.measure); nodes
// missing from it fall back to the estimate.
// --geom-cache <file> adds the geometry of a GeomCache (graph_geom.mjs) for the nodes the geometry file lacks. A node
// with neither is estimated: exec wires that touch one are not checked for level; the notes (estimated geometry, exec
// wires unchecked) are printed but are not findings. An exec wire between two nodes (reroute nodes excluded) whose pin
// rows differ by more than 2 units is "not level".
// Empty space and empty links: an empty gap (no node, reroute nodes included) wider than twice the layout's gap between
// exec nodes, along X over the whole graph, along Y inside a stack of nodes that overlap in X (a reroute node on an
// exec wire is left out: it sits in the Return lane by design), and along a row (a node and the nearest node right of
// it at the same height); a reroute node without input or output, a reroute chain that reaches no node, a pure node
// whose outputs feed nothing, an exec node that nothing calls, and a local variable of the function that no getter
// reads.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpError } from '../../../mcp/ue_mcp.mjs';
import { EXEC_GAP, Geometry, KNOT_HALF } from './graph_layout2.mjs';
import {
	graphsOf, hasExec, height, idOf, isExec, load, pinIn, pinOut, shortOf, width, write,
} from './graph_model.mjs';
import { GeomCache, resolveGeometry } from './graph_geom.mjs';
import { fmtInt, readJson, sortedBy, startsWithAny, takeValue } from './graph_util.mjs';

export const MAX_DATA_WIRE = 600;
export const MAX_EXEC_NODES = 5;
// Blueprint Assist KnotNodeDistanceThreshold: shorter data wires get no reroute nodes (exec wires always do).
export const KNOT_DISTANCE = 250;
// An empty strip between nodes wider than this is a hole: twice the gap that the layout leaves between exec nodes.
export const EMPTY_GAP = 2 * EXEC_GAP;
// Two nodes are in one row when their Y ranges overlap, give or take this much.
const ROW_TOLERANCE = 8;
// Exec pins of one wire may differ by this much in height.
const LEVEL_TOLERANCE = 2;
export { KNOT_HALF };
// A reroute node draws its pin this far below its position.
export const KNOT_PIN_Y = 17;
const CHEAP_NODES = ['K2Node_VariableGet', 'K2Node_Self', 'K2Node_GetArrayItem', 'K2Node_PromotableOperator',
	'K2Node_CommutativeAssociativeBinaryOperator'];
const DELEGATE_EVENT_NODES = ['K2Node_CustomEvent', 'K2Node_ComponentBoundEvent'];
const EVENT_NODES = [...DELEGATE_EVENT_NODES, 'K2Node_Event'];
const CHEAP_LIBRARIES = ['Math|', 'Utilities|String|', 'Utilities|Array|'];
export const CURVE_STEPS = 16;
const STATEFUL = /Random|Stream|^(Utc)?Now$|^Today$|^Get(Utc)?(Date|Time)/;

export function isKnot(id)
{
	return id.startsWith('K2Node_Knot');
}

// A pure node that is as cheap to run again as to wire: getters, operators, literals, conversions, the math, string
// and array libraries. Every consumer of a pure node runs it again, so a copy per consumer costs nothing. A node that
// reads a clock or a random stream, or takes an input by reference, is not cheap: a copy would change the result.
export function isCheap(node)
{
	if (hasExec(node))
	{
		return false;
	}
	if (startsWithAny(node.id, CHEAP_NODES))
	{
		return true;
	}
	if (!startsWithAny(node.id, ['K2Node_CallFunction', 'K2Node_CallArrayFunction']))
	{
		return false;
	}
	const last = node.type.split('|').at(-1);
	if (STATEFUL.test(last) || node.ins.some((pin) => pin.type_id.includes('by ref')))
	{
		return false;
	}
	return startsWithAny(node.type, CHEAP_LIBRARIES) || startsWithAny(last, ['MakeLiteral', 'Conv_']) ||
		node.type.includes('Conversion');
}

// Sizes and pin positions of the nodes: measured geometry when given, estimates otherwise. A reroute node is a small
// square whose single pin sits in its middle.
export class Metrics
{
	constructor(nodes, geometry)
	{
		this.nodes = nodes;
		if (geometry && !(geometry instanceof Geometry))
		{
			const entries = geometry instanceof Map ? geometry : new Map(Object.entries(geometry));
			const measured = new Map();
			for (const [id, value] of entries)
			{
				if (value && typeof value === 'object')
				{
					measured.set(id, value.geom ?? value);
				}
			}
			geometry = new Geometry(nodes, measured);
		}
		this.geometry = geometry;
	}

	isEstimated(id)
	{
		return !isKnot(id) && !(this.geometry && this.geometry.geom.has(id));
	}

	w(id)
	{
		if (isKnot(id))
		{
			return 2 * KNOT_HALF;
		}
		return this.geometry ? this.geometry.w(id) : width(this.nodes.get(id));
	}

	h(id)
	{
		if (isKnot(id))
		{
			return 2 * KNOT_HALF;
		}
		return this.geometry ? this.geometry.h(id) : height(this.nodes.get(id));
	}

	row(id, side, index)
	{
		if (isKnot(id))
		{
			return KNOT_PIN_Y;
		}
		if (this.geometry)
		{
			return this.geometry.row(id, side, index);
		}
		return side === 'in' ? pinIn(this.nodes.get(id), index) : pinOut(this.nodes.get(id), index);
	}

	rect(id, pos)
	{
		const [x, y] = pos.get(id);
		if (isKnot(id))
		{
			return [x, y + KNOT_PIN_Y - KNOT_HALF, x + 2 * KNOT_HALF, y + KNOT_PIN_Y + KNOT_HALF];
		}
		return [x, y, x + this.w(id), y + this.h(id)];
	}

	outXY(id, outIndex, pos)
	{
		const [x, y] = pos.get(id);
		return [x + (isKnot(id) ? KNOT_HALF : this.w(id)), y + this.row(id, 'out', outIndex)];
	}

	inXY(id, index, pos)
	{
		const [x, y] = pos.get(id);
		return [x + (isKnot(id) ? KNOT_HALF : 0), y + this.row(id, 'in', index)];
	}
}

export function overlaps(a, b)
{
	const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
	const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
	if (w <= 8 || h <= 8)
	{
		return false;
	}
	const smaller = Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
	return w * h > 0.15 * smaller;
}

function bezier(p, q, c1, c2, t)
{
	const u = 1 - t;
	return [
		u ** 3 * p[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t ** 3 * q[0],
		u ** 3 * p[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t ** 3 * q[1],
	];
}

function controls(p, q)
{
	const c = Math.max(Math.abs(q[0] - p[0]) * 0.5, 40.0);
	return [[p[0] + c, p[1]], [q[0] - c, q[1]]];
}

// The points of the spline that leaves p to the right and enters q from the left.
export function curve(p, q, steps = CURVE_STEPS)
{
	const [c1, c2] = controls(p, q);
	const points = [];
	for (let i = 0; i <= steps; i++)
	{
		points.push(bezier(p, q, c1, c2, i / steps));
	}
	return points;
}

// True when the wire p-q (a spline leaving p to the right and entering q from the left) passes through r.
export function segmentHits(r, p, q)
{
	const [x0, y0, x1, y1] = [r[0] + 6, r[1] + 6, r[2] - 6, r[3] - 6];
	const [c1, c2] = controls(p, q);
	const steps = 40;
	for (let i = 1; i < steps; i++)
	{
		const [x, y] = bezier(p, q, c1, c2, i / steps);
		if (x0 < x && x < x1 && y0 < y && y < y1)
		{
			return true;
		}
	}
	return false;
}

function ccw(a, b, c)
{
	return (c[1] - a[1]) * (b[0] - a[0]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsCross(p, q, r, s)
{
	const d = [ccw(p, q, r), ccw(p, q, s), ccw(r, s, p), ccw(r, s, q)].map((v) => (Math.abs(v) < 1e-6 ? 0.0 : v));
	if (!d.some((v) => v !== 0))
	{
		return false;
	}
	return d[0] * d[1] <= 0 && d[2] * d[3] <= 0;
}

export function polylinesCross(a, b)
{
	for (let k = 0; k < a.length - 1; k++)
	{
		for (let m = 0; m < b.length - 1; m++)
		{
			if (Math.max(a[k][0], a[k + 1][0]) < Math.min(b[m][0], b[m + 1][0]) ||
				Math.max(b[m][0], b[m + 1][0]) < Math.min(a[k][0], a[k + 1][0]))
			{
				continue;
			}
			if (Math.max(a[k][1], a[k + 1][1]) < Math.min(b[m][1], b[m + 1][1]) ||
				Math.max(b[m][1], b[m + 1][1]) < Math.min(a[k][1], a[k + 1][1]))
			{
				continue;
			}
			if (segmentsCross(a[k], a[k + 1], b[m], b[m + 1]))
			{
				return true;
			}
		}
	}
	return false;
}

// polylinesCross, except for two direct wires that start at the same x, end at the same x and keep their vertical
// order: they run side by side (the approximated splines of very short wires fold and would touch).
export function wiresCross(a, b)
{
	if (a.length === CURVE_STEPS + 1 && b.length === CURVE_STEPS + 1 && Math.abs(a[0][0] - b[0][0]) < 1 &&
		Math.abs(a.at(-1)[0] - b.at(-1)[0]) < 1 && (a[0][1] - b[0][1]) * (a.at(-1)[1] - b.at(-1)[1]) > 0)
	{
		return false;
	}
	return polylinesCross(a, b);
}

// Every wire that leaves output outIndex of node id, followed through reroute nodes: [[[target, pin], points]].
function wirePaths(nodes, metrics, pos, id, outIndex)
{
	const start = metrics.outXY(id, outIndex, pos);
	const result = [];
	for (const connected of nodes.get(id).outs[outIndex].connected_pins)
	{
		const target = shortOf(connected.node);
		if (!nodes.has(target))
		{
			continue;
		}
		const segment = curve(start, metrics.inXY(target, connected.index_id, pos));
		if (isKnot(target))
		{
			for (const [destination, rest] of wirePaths(nodes, metrics, pos, target, 0))
			{
				result.push([destination, [...segment, ...rest]]);
			}
		}
		else
		{
			result.push([[target, connected.index_id], segment]);
		}
	}
	return result;
}

// The nodes and input pins fed by output outIndex of node id, followed through reroute nodes.
function finalConsumers(nodes, id, outIndex)
{
	const result = [];
	for (const connected of nodes.get(id).outs[outIndex].connected_pins)
	{
		const target = shortOf(connected.node);
		if (!nodes.has(target))
		{
			continue;
		}
		if (isKnot(target))
		{
			result.push(...finalConsumers(nodes, target, 0));
		}
		else
		{
			result.push([target, connected.index_id]);
		}
	}
	return result;
}

// [first id, second id, gap] of every empty strip wider than EMPTY_GAP between rectangles, along X (axis 0) or Y
// (axis 1).
function emptyStrips(rects, ids, axis)
{
	const found = [];
	let reach = null;
	for (const id of sortedBy(ids, (key) => rects.get(key)[axis]))
	{
		const rect = rects.get(id);
		if (reach !== null && rect[axis] - rects.get(reach)[axis + 2] > EMPTY_GAP)
		{
			found.push([reach, id, rect[axis] - rects.get(reach)[axis + 2]]);
		}
		if (reach === null || rect[axis + 2] > rects.get(reach)[axis + 2])
		{
			reach = id;
		}
	}
	return found;
}

// The nodes grouped into stacks: nodes whose X ranges overlap, directly or through other nodes.
function stacksOf(rects, ids)
{
	const stacks = [];
	let right = -Infinity;
	for (const id of sortedBy(ids, (key) => rects.get(key)[0]))
	{
		const rect = rects.get(id);
		if (stacks.length === 0 || rect[0] >= right)
		{
			stacks.push([]);
			right = -Infinity;
		}
		stacks.at(-1).push(id);
		right = Math.max(right, rect[2]);
	}
	return stacks;
}

function reachesNode(nodes, id, seen = new Set())
{
	if (seen.has(id))
	{
		return false;
	}
	seen.add(id);
	return nodes.get(id).outs[0].connected_pins.some((connected) =>
	{
		const target = idOf(connected.node.refPath);
		return nodes.has(target) && (!isKnot(target) || reachesNode(nodes, target, seen));
	});
}

// Findings about the graph as a whole. locals: the names of the local variables of the function, when known.
export function lint(graph, nodes, geometry, locals = undefined)
{
	const out = [];
	const metrics = new Metrics(nodes, geometry);
	const pos = new Map([...nodes].map(([id, node]) => [id, node.pos]));
	const rects = new Map([...nodes.keys()].map((id) => [id, metrics.rect(id, pos)]));
	const ids = [...nodes.keys()];
	const shortName = (id) => `${id} (${nodes.get(id).type.split('|').at(-1).slice(0, 28)})`;

	for (let a = 0; a < ids.length; a++)
	{
		for (let b = a + 1; b < ids.length; b++)
		{
			if (overlaps(rects.get(ids[a]), rects.get(ids[b])))
			{
				out.push(`overlap: ${shortName(ids[a])} and ${shortName(ids[b])}`);
			}
		}
	}

	const estimated = new Set(ids.filter((id) => metrics.isEstimated(id)));
	let unchecked = 0;
	for (const id of ids.filter((key) => !isKnot(key)))
	{
		nodes.get(id).outs.forEach((pin, outIndex) =>
		{
			if (!isExec(pin))
			{
				return;
			}
			for (const connected of pin.connected_pins)
			{
				const target = idOf(connected.node.refPath);
				if (!nodes.has(target) || isKnot(target))
				{
					continue;
				}
				if (estimated.has(id) || estimated.has(target))
				{
					unchecked++;
					continue;
				}
				const dy = Math.round((pos.get(id)[1] + metrics.geometry.execRow(id, 'out', outIndex)) -
					(pos.get(target)[1] + metrics.geometry.execRow(target, 'in', connected.index_id)));
				if (Math.abs(dy) > LEVEL_TOLERANCE)
				{
					out.push(`exec wire not level: ${id}.${pin.name} -> ${target} dy ${dy}`);
				}
			}
		});
	}
	out.notes = [];
	if (estimated.size > 0)
	{
		out.notes.push(`estimated geometry: ${estimated.size} nodes (${[...estimated].join(', ')})`);
	}
	if (unchecked > 0)
	{
		out.notes.push(`exec wires unchecked: ${unchecked}`);
	}

	const reported = new Set();
	for (const [left, right, gap] of emptyStrips(rects, ids, 0))
	{
		reported.add(`${left}\u0001${right}`);
		out.push(`empty gap of ${fmtInt(gap)} units between ${shortName(left)} and ${shortName(right)}`);
	}
	for (const id of ids.filter((key) => !isKnot(key)))
	{
		const rect = rects.get(id);
		const inRow = ids.filter((other) =>
		{
			const next = rects.get(other);
			return other !== id && next[0] >= rect[2] && next[1] < rect[3] + ROW_TOLERANCE &&
				next[3] > rect[1] - ROW_TOLERANCE;
		});
		const nearest = sortedBy(inRow, (other) => rects.get(other)[0])[0];
		if (nearest === undefined || reported.has(`${id}\u0001${nearest}`))
		{
			continue;
		}
		const gap = rects.get(nearest)[0] - rect[2];
		if (gap > EMPTY_GAP)
		{
			out.push(`empty row gap of ${fmtInt(gap)} units right of ${shortName(id)} before ${shortName(nearest)}`);
		}
	}
	const execKnot = (id) => isKnot(id) && (isExec(nodes.get(id).ins[0]) || isExec(nodes.get(id).outs[0]));
	for (const stack of stacksOf(rects, ids.filter((id) => !execKnot(id))))
	{
		for (const [upper, lower, gap] of emptyStrips(rects, stack, 1))
		{
			out.push(`empty vertical gap of ${fmtInt(gap)} units between ${shortName(upper)} and ${shortName(lower)}`);
		}
	}

	for (const id of ids)
	{
		const node = nodes.get(id);
		if (isKnot(id))
		{
			if (node.ins[0].connected_pins.length === 0)
			{
				out.push(`reroute node has no input: ${id}`);
			}
			if (node.outs[0].connected_pins.length === 0)
			{
				out.push(`reroute node has no output: ${id}`);
			}
			else if (!reachesNode(nodes, id))
			{
				out.push(`reroute chain ends nowhere: ${id}`);
			}
		}
		else if (!hasExec(node) && node.outs.length > 0 && !id.startsWith('K2Node_Comment') &&
			node.outs.every((pin) => pin.connected_pins.length === 0))
		{
			out.push(`pure node feeds nothing: ${shortName(id)}`);
		}
	}
	if (locals)
	{
		const read = new Set();
		for (const [id, node] of nodes)
		{
			if (id.startsWith('K2Node_VariableGet'))
			{
				node.outs.forEach((pin) => read.add(pin.name));
			}
		}
		for (const name of locals.filter((local) => !read.has(local)))
		{
			out.push(`unused local variable ${name}: no getter in the graph`);
		}
	}

	const execNodes = ids.filter((id) => hasExec(nodes.get(id)));
	for (const id of execNodes)
	{
		const execIns = nodes.get(id).ins.filter(isExec);
		if (execIns.length > 0 && !execIns.some((pin) => pin.connected_pins.length > 0))
		{
			out.push(`exec node is never called, dead code (execute pin not wired): ${shortName(id)}`);
		}
	}
	const results = execNodes.filter((id) => nodes.get(id).type.includes('ReturnNode'));
	for (const result of results)
	{
		const resultX = pos.get(result)[0];
		for (const id of ids)
		{
			if (id !== result && pos.get(id)[0] > resultX && rects.get(id)[3] > rects.get(result)[1])
			{
				out.push(`right of Return: ${shortName(id)}`);
			}
		}
	}

	for (const id of ids)
	{
		const node = nodes.get(id);
		node.outs.forEach((pin, outIndex) =>
		{
			for (const connected of pin.connected_pins)
			{
				const target = idOf(connected.node.refPath);
				if (!nodes.has(target))
				{
					continue;
				}
				const exec = isExec(pin);
				const p0 = metrics.outXY(id, outIndex, pos);
				const p1 = metrics.inXY(target, connected.index_id, pos);
				if (pin.name === 'OutputDelegate' && startsWithAny(id, DELEGATE_EVENT_NODES))
				{
					out.push(`delegate wire (use Create Event): ${shortName(id)} -> ${shortName(target)}`);
				}
				if (!exec && Math.abs(p1[0] - p0[0]) > MAX_DATA_WIRE && !isKnot(id) && !isKnot(target))
				{
					const length = fmtInt(Math.abs(p1[0] - p0[0]));
					out.push(`long data wire (${length}): ${shortName(id)} -> ${shortName(target)}`);
				}
				if (p1[0] < p0[0] - 10 && !exec)
				{
					out.push(`wire runs backwards: ${shortName(id)} -> ${shortName(target)}`);
				}
				for (const other of ids)
				{
					if (other === id || other === target || isKnot(other))
					{
						continue;
					}
					if (segmentHits(rects.get(other), p0, p1))
					{
						out.push(`wire ${shortName(id)} -> ${shortName(target)} passes through ${shortName(other)}`);
						break;
					}
				}
			}
		});
	}

	const wires = [];
	for (const [id, node] of nodes)
	{
		if (isKnot(id))
		{
			continue;
		}
		for (let outIndex = 0; outIndex < node.outs.length; outIndex++)
		{
			for (const [destination, points] of wirePaths(nodes, metrics, pos, id, outIndex))
			{
				wires.push([[id, outIndex], destination, points]);
			}
		}
	}
	for (let a = 0; a < wires.length; a++)
	{
		for (let b = a + 1; b < wires.length; b++)
		{
			const [source, destination] = wires[a];
			const [source2, destination2] = wires[b];
			if ((source[0] !== source2[0] || source[1] !== source2[1]) && wiresCross(wires[a][2], wires[b][2]))
			{
				const [si, so] = source;
				const [di, dp] = destination;
				const [si2, so2] = source2;
				const [di2, dp2] = destination2;
				const first = `${si}.${nodes.get(si).outs[so].name} -> ${di}.${nodes.get(di).ins[dp].name}`;
				const second = `${si2}.${nodes.get(si2).outs[so2].name} -> ${di2}.${nodes.get(di2).ins[dp2].name}`;
				out.push(`wires cross: ${first} and ${second}`);
			}
		}
	}

	for (const [id, node] of nodes)
	{
		if (!isCheap(node))
		{
			continue;
		}
		const links = [];
		for (let outIndex = 0; outIndex < node.outs.length; outIndex++)
		{
			if (!isExec(node.outs[outIndex]))
			{
				for (const consumer of finalConsumers(nodes, id, outIndex))
				{
					links.push([outIndex, consumer]);
				}
			}
		}
		if (new Set(links.map(([, consumer]) => consumer[0])).size < 2)
		{
			continue;
		}
		const xs = links.map(([, [target, index]]) => metrics.inXY(target, index, pos)[0]);
		const right = metrics.outXY(id, 0, pos)[0];
		if (Math.max(...xs) - Math.min(...xs) > KNOT_DISTANCE || Math.max(...xs) - right > KNOT_DISTANCE)
		{
			const spread = fmtInt(Math.max(...xs) - Math.min(...xs));
			out.push(`cheap pure node ${shortName(id)} feeds far consumers (spread ${spread}): give each its own copy`);
		}
	}

	const chainSize = (entry) =>
	{
		const seen = new Set();
		const todo = [entry];
		while (todo.length > 0)
		{
			const current = todo.pop();
			if (seen.has(current))
			{
				continue;
			}
			seen.add(current);
			for (const pin of nodes.get(current).outs)
			{
				if (isExec(pin))
				{
					todo.push(...pin.connected_pins.map((connected) => idOf(connected.node.refPath)));
				}
			}
		}
		return [...seen].filter((id) => !nodes.get(id).id.startsWith('K2Node_FunctionEntry') &&
			!nodes.get(id).type.includes('ReturnNode') &&
			!startsWithAny(nodes.get(id).id, EVENT_NODES)).length;
	};

	const hasExecIn = new Set();
	for (const id of execNodes)
	{
		for (const pin of nodes.get(id).outs)
		{
			if (isExec(pin))
			{
				for (const connected of pin.connected_pins)
				{
					hasExecIn.add(idOf(connected.node.refPath));
				}
			}
		}
	}
	for (const entry of execNodes)
	{
		if (!hasExecIn.has(entry) && chainSize(entry) >= MAX_EXEC_NODES)
		{
			out.push(`${chainSize(entry)} exec nodes after ${shortName(entry)}: split into functions where the steps ` +
				'form units');
		}
	}
	return out;
}

// The local variables of a function graph; undefined for a graph that has none (an event graph).
async function localsOf(graph)
{
	try
	{
		const blueprint = { refPath: graph.split(':')[0] };
		return await write('list_variables', { blueprint, graph: { refPath: graph } });
	}
	catch (error)
	{
		if (!(error instanceof McpError))
		{
			throw error;
		}
		return undefined;
	}
}

async function main(args)
{
	const [geomFile, withoutGeom] = takeValue(args, '--geom');
	const [cacheFile, rest] = takeValue(withoutGeom, '--geom-cache');
	const measured = new Map(Object.entries(geomFile ? readJson(geomFile) : {}).map(([id, value]) =>
		[id, value && typeof value === 'object' ? value.geom ?? value : value]));
	const cache = cacheFile ? new GeomCache(cacheFile) : null;
	let total = 0;
	for (const target of rest)
	{
		for (const graph of await graphsOf(target))
		{
			let nodes;
			try
			{
				nodes = await load(graph);
			}
			catch (error)
			{
				console.log(`${graph.split(':').at(-1)}: cannot read (${String(error.message).slice(0, 60)})`);
				continue;
			}
			if (nodes.size < 2)
			{
				continue;
			}
			const geometry = geomFile || cache ? resolveGeometry(nodes, measured, cache)[0] : undefined;
			const found = lint(graph, nodes, geometry, await localsOf(graph));
			console.log(`${graph.split(':').at(-1)}: ${found.length === 0 ? 'ok' : `${found.length} finding(s)`}`);
			for (const finding of found)
			{
				console.log(`   ${finding}`);
			}
			for (const note of found.notes ?? [])
			{
				console.log(`   note: ${note}`);
			}
			total += found.length;
		}
	}
	return total > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
{
	try
	{
		process.exitCode = await main(process.argv.slice(2));
	}
	catch (error)
	{
		console.error(error instanceof McpError ? error.message : error.stack);
		process.exitCode = 1;
	}
}
