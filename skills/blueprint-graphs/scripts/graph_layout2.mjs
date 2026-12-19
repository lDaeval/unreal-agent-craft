// Lays out a Blueprint graph from measured node geometry (see graph_geom.mjs).
//
// Rules (blueprint-graphs): the exec nodes of a chain share one straight exec line, every pure node stands left of its
// consumer with its output pin level with the consumer's input pin (straight wire), pure nodes feeding several
// consumers must be copies (see dedupe), side branches go to lanes below. The Return node of a side branch goes to the
// right end, below all other nodes.
//
// layout(nodes, geom) -> Map<node id, [x, y]> in graph units.

import {
	hasExec, height, idOf, isExec, kind, pinIn, pinOut, vis, width,
} from './graph_model.mjs';
import { pyRound } from './graph_util.mjs';

const GAP = 30;
export const EXEC_GAP = 50;
const LANE_GAP = 70;
const CLEAR = 8;
const VGAP = 12;
// Distance from an exec output pin to the reroute node that a branch-lane exec wire drops through (see knots).
export const LANE_DROP = 25;
export const KNOT_HALF = 8;
const CORRIDOR_MARGIN = 8;
const WIRE_INSET = 6;
const DEFAULT_EVENT = /\|(?:Receive|Event)?(?:BeginPlay|ActorBeginOverlap|Tick)$/;

// The top-left corner of the column the entry nodes (events, function entry) stand in: the top-most default event or
// function entry of the graph as it is now; [0, 0] without one.
function columnOrigin(nodes)
{
	const found = [...nodes.values()].filter((node) => node.id.startsWith('K2Node_FunctionEntry') ||
		(node.id.startsWith('K2Node_Event') && DEFAULT_EVENT.test(node.type)));
	found.sort((a, b) => a.pos[1] - b.pos[1] || a.pos[0] - b.pos[0]);
	return found.length > 0 ? [found[0].pos[0], found[0].pos[1]] : [0.0, 0.0];
}
const MAX_SHIFTS = 100;

// Measured geometry of one node: { w, h, hdr, rows, compact }. geom is a Map from node id to it.
export class Geometry
{
	constructor(nodes, geom)
	{
		this.nodes = nodes;
		this.geom = geom;
	}

	w(id)
	{
		const measured = this.geom.get(id);
		return measured ? measured.w : width(this.nodes.get(id));
	}

	h(id)
	{
		const measured = this.geom.get(id);
		return measured ? measured.h : height(this.nodes.get(id));
	}

	// Centre height of pin index (into node.ins / node.outs) relative to the node top.
	row(id, side, index)
	{
		const node = this.nodes.get(id);
		const pins = side === 'in' ? node.ins : node.outs;
		let shown = vis(pins);
		const measured = this.geom.get(id);
		const rows = this.bodyRows(id);
		if (rows.length > 0 && side === 'in')
		{
			// A Target (self) pin is shown on calls of the Blueprint's own functions; the measured rows tell.
			const withSelf = [];
			pins.forEach((pin, position) =>
			{
				if (pin.name !== 'OutputDelegate')
				{
					withSelf.push(position);
				}
			});
			if (rows.length > Math.max(shown.length, vis(node.outs).length) && withSelf.length > shown.length)
			{
				shown = withSelf;
			}
		}
		const at = shown.indexOf(index);
		const k = at >= 0 ? at : 0;
		if (measured && (measured.compact || kind(node) === 'pill'))
		{
			const inputs = vis(node.ins).length;
			if (kind(node) === 'pill' || inputs <= 1)
			{
				return measured.h / 2.0;
			}
			if (side === 'out')
			{
				return 20.0;
			}
			return 17.5 + 29.5 * k;
		}
		if (rows.length > 0 && rows.length >= shown.length && k < rows.length)
		{
			return rows[k];
		}
		return side === 'in' ? pinIn(node, index) : pinOut(node, index);
	}

	// The measured pin rows below the header: a subtitle such as "Custom Event" is not a pin row.
	bodyRows(id)
	{
		const measured = this.geom.get(id);
		return measured ? measured.rows.filter((rowValue) => rowValue > measured.hdr) : [];
	}

	// Whole-unit centre height of an exec pin. The first pin row stays valid when advanced pins below it are collapsed,
	// which leaves fewer measured rows than pins.
	execRow(id, side, index)
	{
		const rows = this.bodyRows(id);
		const node = this.nodes.get(id);
		const shown = vis(side === 'in' ? node.ins : node.outs);
		const at = shown.indexOf(index);
		if (rows.length > 0 && (at >= 0 ? at : 0) === 0)
		{
			return pyRound(rows[0]);
		}
		return pyRound(this.row(id, side, index));
	}
}

// Whether the segment p-q passes through the rect [x0, y0, x1, y1] (slab test).
function segmentInRect(p, q, [x0, y0, x1, y1])
{
	let enter = 0.0;
	let leave = 1.0;
	for (const [from, to, low, high] of [[p[0], q[0], x0, x1], [p[1], q[1], y0, y1]])
	{
		const delta = to - from;
		if (delta === 0)
		{
			if (from < low || from > high)
			{
				return false;
			}
			continue;
		}
		const a = (low - from) / delta;
		const b = (high - from) / delta;
		enter = Math.max(enter, Math.min(a, b));
		leave = Math.min(leave, Math.max(a, b));
	}
	return enter <= leave;
}

export function layout(nodes, geom)
{
	const G = new Geometry(nodes, geom);
	const execIds = [...nodes].filter(([, node]) => hasExec(node)).map(([id]) => id);
	const [originX, originY] = columnOrigin(nodes);

	const execChildren = (id) =>
	{
		const result = [];
		for (const pin of nodes.get(id).outs)
		{
			if (isExec(pin))
			{
				for (const connected of pin.connected_pins)
				{
					result.push(idOf(connected.node.refPath));
				}
			}
		}
		return result;
	};

	const execParents = (id) =>
	{
		const result = [];
		for (const pin of nodes.get(id).ins)
		{
			if (isExec(pin))
			{
				for (const connected of pin.connected_pins)
				{
					result.push(idOf(connected.node.refPath));
				}
			}
		}
		return result;
	};

	const execOff = (id) =>
	{
		const node = nodes.get(id);
		for (let k = 0; k < node.ins.length; k++)
		{
			if (isExec(node.ins[k]))
			{
				return G.execRow(id, 'in', k);
			}
		}
		for (let k = 0; k < node.outs.length; k++)
		{
			if (isExec(node.outs[k]))
			{
				return G.execRow(id, 'out', k);
			}
		}
		return 0;
	};

	// Row of the exec output of id that is wired to child.
	const execOutRow = (id, child) =>
	{
		const outs = nodes.get(id).outs;
		for (let k = 0; k < outs.length; k++)
		{
			if (isExec(outs[k]) && outs[k].connected_pins.some((c) => idOf(c.node.refPath) === child))
			{
				return G.execRow(id, 'out', k);
			}
		}
		return execOff(id);
	};

	const hasIn = new Set();
	for (const id of execIds)
	{
		for (const child of execChildren(id))
		{
			hasIn.add(child);
		}
	}
	const entries = execIds
		.filter((id) => !hasIn.has(id))
		.sort((a, b) => nodes.get(a).pos[1] - nodes.get(b).pos[1] || nodes.get(a).pos[0] - nodes.get(b).pos[0]);
	const order = [];
	const seen = new Set();
	const walk = (id) =>
	{
		if (seen.has(id))
		{
			return;
		}
		seen.add(id);
		order.push(id);
		for (const child of execChildren(id))
		{
			walk(child);
		}
	};
	for (const entry of entries)
	{
		walk(entry);
	}
	for (const id of execIds)
	{
		if (!seen.has(id))
		{
			entries.push(id);
			walk(id);
		}
	}

	const owner = new Set();
	const kids = new Map();

	const sources = (id) =>
	{
		const result = [];
		nodes.get(id).ins.forEach((pin, index) =>
		{
			if (isExec(pin))
			{
				return;
			}
			for (const connected of pin.connected_pins)
			{
				const source = idOf(connected.node.refPath);
				if (nodes.has(source) && !hasExec(nodes.get(source)))
				{
					result.push([index, source, connected.index_id]);
				}
			}
		});
		return result;
	};

	const collect = (id) =>
	{
		if (kids.has(id))
		{
			return;
		}
		kids.set(id, []);
		for (const [index, source, outIndex] of sources(id))
		{
			if (owner.has(source) || source === id)
			{
				continue;
			}
			owner.add(source);
			kids.get(id).push([index, source, outIndex]);
		}
		for (const [, source] of [...kids.get(id)])
		{
			collect(source);
		}
	};
	for (const id of order)
	{
		collect(id);
	}

	const pos = new Map();
	const rects = new Map();

	const compact = (id) =>
	{
		const measured = geom.get(id);
		return kind(nodes.get(id)) === 'pill' || Boolean(measured && measured.compact);
	};

	// Lays out the parameter tree of id relative to its output pin (id's right edge at x = 0, the pin at y = 0).
	//
	// Blueprint Assist LeftSide for a whole tree: every input source stands left of id with its output pin level with
	// the input pin it feeds; the subtrees of the inputs are stacked top to bottom in pin order, and a subtree that
	// would overlap the one above moves down. Returns [[[node, x, y]], [x0, y0, x1, y1]].
	const subtree = (id, outIndex) =>
	{
		const w = G.w(id);
		const h = G.h(id);
		const ro = G.row(id, 'out', outIndex);
		const items = [[id, -w, -ro]];
		const box = [-w, -ro, 0.0, h - ro];
		let below = null;
		for (const [pinIndex, child, childOut] of kids.get(id) ?? [])
		{
			const [sub, childBox] = subtree(child, childOut);
			const dx = -w - GAP;
			let dy = G.row(id, 'in', pinIndex) - ro;
			if (below !== null && childBox[1] + dy < below + VGAP)
			{
				dy = below + VGAP - childBox[1];
			}
			for (const [n, x, y] of sub)
			{
				items.push([n, x + dx, y + dy]);
			}
			below = childBox[3] + dy;
			box[0] = Math.min(box[0], childBox[0] + dx);
			box[1] = Math.min(box[1], childBox[1] + dy);
			box[2] = Math.max(box[2], childBox[2] + dx);
			box[3] = Math.max(box[3], childBox[3] + dy);
		}
		return [items, box];
	};

	// A branch-lane exec wire drops through a reroute node right of its source pin: nothing may stand in that strip,
	// which runs from the pin down to the bottom of the graph. Returns [x0, y0, x1, y1, target id] per side output.
	const corridors = () =>
	{
		const result = [];
		for (const id of execIds)
		{
			if (!rects.has(id))
			{
				continue;
			}
			const [x, y] = pos.get(id);
			let main = true;
			nodes.get(id).outs.forEach((pin, k) =>
			{
				if (!isExec(pin) || pin.connected_pins.length === 0)
				{
					return;
				}
				if (main)
				{
					main = false;
					return;
				}
				const left = x + G.w(id);
				const row = y + G.execRow(id, 'out', k);
				result.push([left, row, left + LANE_DROP + 2 * KNOT_HALF + CORRIDOR_MARGIN, Infinity,
					idOf(pin.connected_pins[0].node.refPath)]);
			});
		}
		return result;
	};

	// The data wires between placed nodes, each as the straight segment between its pins.
	const wires = () =>
	{
		const result = [];
		for (const id of rects.keys())
		{
			const [x, y] = pos.get(id);
			nodes.get(id).outs.forEach((pin, k) =>
			{
				if (isExec(pin))
				{
					return;
				}
				for (const connected of pin.connected_pins)
				{
					const target = idOf(connected.node.refPath);
					if (rects.has(target))
					{
						const [tx, ty] = pos.get(target);
						result.push([[x + G.w(id), y + G.row(id, 'out', k)],
							[tx, ty + G.row(target, 'in', connected.index_id)]]);
					}
				}
			});
		}
		return result;
	};

	// The shift to the right that clears the worst overlap of items with the placed rects, the drop corridors and the
	// placed data wires, or null without overlap.
	const clearance = (items) =>
	{
		let need = null;
		const strips = corridors();
		const lines = wires();
		for (const [n, x, y] of items)
		{
			const w = G.w(n);
			const h = G.h(n);
			if (x < originX)
			{
				need = Math.max(need ?? 0, Math.ceil(originX - x));
			}
			for (const pin of nodes.get(n).ins)
			{
				for (const connected of isExec(pin) ? [] : pin.connected_pins)
				{
					const source = idOf(connected.node.refPath);
					const right = rects.has(source) ? rects.get(source)[0] + rects.get(source)[2] : -Infinity;
					if (x < right + CORRIDOR_MARGIN)
					{
						need = Math.max(need ?? 0, Math.ceil(right + CORRIDOR_MARGIN - x));
					}
				}
			}
			for (const [rx, ry, rw, rh] of rects.values())
			{
				if (!(x + w + 8 <= rx || rx + rw + 8 <= x || y + h + 8 <= ry || ry + rh + 8 <= y))
				{
					need = Math.max(need ?? 0, Math.ceil(rx + rw + 8 - x));
				}
			}
			for (const [sx0, sy0, sx1, sy1, target] of strips)
			{
				if (n !== target && x < sx1 && sx0 < x + w && y + h > sy0 && y < sy1)
				{
					need = Math.max(need ?? 0, Math.ceil(sx1 - x));
				}
			}
			for (const [p, q] of lines)
			{
				if (segmentInRect(p, q, [x + WIRE_INSET, y + WIRE_INSET, x + w - WIRE_INSET, y + h - WIRE_INSET]))
				{
					need = Math.max(need ?? 0, Math.ceil(Math.max(p[0], q[0]) + 8 - x));
				}
			}
		}
		return need;
	};

	// Places the parameter trees of exec node id (already in pos). Returns the absolute items.
	const placeParams = (id, floorY) =>
	{
		const [x, y] = pos.get(id);
		const placed = [];
		let below = floorY - VGAP;
		const children = kids.get(id) ?? [];
		for (const [pinIndex, child, childOut] of children)
		{
			const [sub, box] = subtree(child, childOut);
			let pinY = y + G.row(id, 'in', pinIndex);
			const right = x - GAP;
			const rootTop = pinY + box[1];
			if (!compact(child) && sub.length === 1 && (rootTop < floorY || children.length === 1))
			{
				// Helixing: a lone tall node goes below its consumer, under every other wire entering it.
				const linked = [];
				nodes.get(id).ins.forEach((pin, k) =>
				{
					if (k !== pinIndex && pin.connected_pins.length > 0 && !isExec(pin))
					{
						linked.push(G.row(id, 'in', k));
					}
				});
				const under = linked.length > 0 ? y + Math.max(...linked) + 14 : floorY;
				const top = Math.max(floorY, y + G.h(id) - G.h(child), under);
				pinY += top - rootTop;
			}
			const shift = Math.max(0.0, floorY - (pinY + box[1]), below + VGAP - (pinY + box[1]));
			pinY += shift;
			for (const [n, nx, ny] of sub)
			{
				placed.push([n, right + nx, pinY + ny]);
			}
			below = pinY + box[3];
		}
		return placed;
	};

	const putGroup = (placed) =>
	{
		for (const [n, x, y] of placed)
		{
			pos.set(n, [x, y]);
			rects.set(n, [x, y, G.w(n), G.h(n)]);
		}
	};

	const returns = [];

	const placeChain = (first, lineStart, x0, free = false) =>
	{
		const path = [];
		const sides = [];
		const seenLocal = new Set();
		let current = first;
		while (current && !pos.has(current) && !seenLocal.has(current))
		{
			seenLocal.add(current);
			path.push(current);
			const children = execChildren(current).filter((id) => !pos.has(id) && !seenLocal.has(id));
			if (children.length === 0)
			{
				break;
			}
			for (const side of children.slice(1))
			{
				sides.push([current, side]);
			}
			current = children[0];
		}
		const lineY = pyRound(lineStart);
		let bottom = lineY;
		const chainNodes = [];
		let previous = null;
		for (const id of path)
		{
			const line = previous === null ? lineY : pos.get(previous)[1] + execOutRow(previous, id);
			const y = line - execOff(id);
			const bound = previous === null ? x0 : pos.get(previous)[0] + G.w(previous) + GAP;
			let x = previous === null ? x0 : pos.get(previous)[0] + G.w(previous) + EXEC_GAP;
			pos.set(id, [x, y]);
			let items = placeParams(id, line + CLEAR);
			// Expand the node ahead of its parameters (Blueprint Assist: bExpandNodesAheadOfParameters): the whole
			// group moves right only as far as its trees need to clear everything placed before, so they may sit under
			// the previous node. The first node of a chain keeps its trees right of the chain start, except a Return,
			// which stands in the drop column of its wire. An entry without an exec input (an event) stays in the
			// shared event column.
			const anchored = previous === null && !nodes.get(id).ins.some(isExec);
			if (items.length > 0 && !anchored)
			{
				const leftmost = Math.min(...items.map(([, ix]) => ix));
				let delta = previous === null && !free ? Math.max(0.0, bound - leftmost) : 0.0;
				for (let attempt = 0; ; attempt++)
				{
					if (attempt === MAX_SHIFTS)
					{
						throw new Error(`no free place for ${id} and its parameters after ${MAX_SHIFTS} shifts`);
					}
					const moved = items.map(([n, ix, iy]) => [n, ix + delta, iy]);
					moved.push([id, x + delta, y]);
					const need = clearance(moved);
					if (need === null)
					{
						break;
					}
					delta += need;
				}
				x += delta;
				pos.set(id, [x, y]);
				items = items.map(([n, ix, iy]) => [n, ix + delta, iy]);
			}
			rects.set(id, [x, y, G.w(id), G.h(id)]);
			putGroup(items);
			chainNodes.push(id, ...items.map(([n]) => n));
			previous = id;
		}
		for (const node of chainNodes)
		{
			const rect = rects.get(node);
			bottom = Math.max(bottom, rect[1] + rect[3]);
		}
		for (const [parent, side] of sides)
		{
			if (pos.has(side))
			{
				continue;
			}
			if (side.startsWith('K2Node_FunctionResult'))
			{
				returns.push(side);
				continue;
			}
			bottom = placeChain(side, bottom + LANE_GAP + execOff(side), pos.get(parent)[0] + G.w(parent) + EXEC_GAP);
		}
		return bottom;
	};

	let top = originY;
	for (const entry of entries)
	{
		if (pos.has(entry))
		{
			continue;
		}
		top = placeChain(entry, top + execOff(entry), originX) + LANE_GAP;
	}
	for (const result of returns)
	{
		if (pos.has(result))
		{
			continue;
		}
		const dropRight = Math.max(...execParents(result).filter((id) => pos.has(id))
			.map((id) => pos.get(id)[0] + G.w(id)));
		const below = Math.max(...[...rects.values()].map(([, y, , h]) => y + h));
		const dropColumn = dropRight + LANE_DROP + 2 * KNOT_HALF + EXEC_GAP;
		placeChain(result, below + LANE_GAP + execOff(result), dropColumn, true);
	}
	top = Math.max(top, ...[...rects.values()].map(([, y, , h]) => y + h + LANE_GAP));
	for (const id of nodes.keys())
	{
		if (!pos.has(id))
		{
			pos.set(id, [originX, top]);
			top += G.h(id) + 20;
		}
	}
	const shift = entries.length > 0 && pos.has(entries[0])
		? [originX - pos.get(entries[0])[0], originY - pos.get(entries[0])[1]] : [0.0, 0.0];
	const result = new Map();
	for (const [id, [x, y]] of pos)
	{
		result.set(id, [pyRound(x + shift[0]), pyRound(y + shift[1])]);
	}
	return result;
}
