// Measures the real geometry of the nodes of the graph that is open in the Blueprint editor.
//
// The Slate inspector reports every node as a body image plus a header image and one text widget per pin row, so
// the real width, height and pin row heights of each node can be read from the editor. Graph units are recovered
// by fitting screen = offset + scale * graph position over the nodes (the positions come from the MCP node info).
//
// measure(nodes, snapshotLines, panel) -> Map<node id, { w, h, hdr, rows: [pin row centre offsets], compact }>, plus
// the keys "_scale" and "_matched".
//
// GeomCache keeps measured geometry by node signature (type id plus the ordered pin names and directions) in a JSON
// file, so a node that was never measured in this graph (a copy, a new variable node) still gets its real height and
// pin rows. resolveGeometry(nodes, measured, cache) -> [Map<node id, geometry>, ids that stay estimated].

// Slate reports widget positions in screen pixels (graph units * zoom * DPI) but widget sizes in graph units.

import fs from 'node:fs';
import { isExec, width } from './graph_model.mjs';
import { readJson } from './graph_util.mjs';

const BODY = /^image \[pos=(-?\d+),(-?\d+) size=(\d+),(\d+)\]/;
const TEXT = /^text (?:"[^"]*" )?\[pos=(-?\d+),(-?\d+) size=(\d+),(\d+)\]/;
const MIN_ROW = 22;
const DEFAULT_PANEL = [520, 200, 1915, 715];

function numbers(match)
{
	return match.slice(1, 5).map(Number);
}

function parseNodes(lines, panel)
{
	const images = [];
	const texts = [];
	for (const line of lines)
	{
		const trimmed = line.trim();
		let match = BODY.exec(trimmed);
		if (match)
		{
			images.push(numbers(match));
			continue;
		}
		match = TEXT.exec(trimmed);
		if (match)
		{
			texts.push([...numbers(match), trimmed]);
		}
	}
	const [panelX0, panelY0, panelX1, panelY1] = panel;
	const bodies = [];
	const seen = new Set();
	for (let index = 0; index < images.length - 1; index++)
	{
		const [x, y, w, h] = images[index];
		const [x2, y2, w2, h2] = images[index + 1];
		if (x !== x2 || y !== y2 || w !== w2 || !(panelX0 <= x && x <= panelX1 && panelY0 <= y && y <= panelY1) ||
			w <= 40 || h <= 20)
		{
			continue;
		}
		const key = `${x},${y},${w},${h}`;
		if (seen.has(key))
		{
			continue;
		}
		if (h2 < h)
		{
			seen.add(key);
			bodies.push({ x, y, w, h, hdr: h2, compact: false });
		}
		else if (h2 === h)
		{
			const next = index + 2 < images.length ? images[index + 2] : undefined;
			if (next && next[0] === x && next[1] === y && next[2] === w && next[3] < h)
			{
				continue;
			}
			seen.add(key);
			bodies.push({ x, y, w, h, hdr: 0, compact: true });
		}
	}
	for (const body of bodies)
	{
		body.allTexts = texts;
	}
	return bodies;
}

function textsIn(body, scale)
{
	const result = [];
	for (const [tx, ty, , th, line] of body.allTexts)
	{
		if (body.x <= tx && tx < body.x + body.w * scale && body.y <= ty && ty < body.y + body.h * scale)
		{
			result.push([ty + th / 2.0, line, th]);
		}
	}
	return result;
}

function fit(nodes, bodies)
{
	const ids = [...nodes.keys()];
	const gx = new Map(ids.map((id) => [id, nodes.get(id).pos[0]]));
	const gy = new Map(ids.map((id) => [id, nodes.get(id).pos[1]]));
	const sortedIds = [...ids].sort((a, b) => gx.get(a) - gx.get(b) || gy.get(a) - gy.get(b));

	const assign = (scale, ax, ay) =>
	{
		const match = new Map();
		const used = new Set();
		let error = 0.0;
		for (const id of sortedIds)
		{
			const px = ax + scale * gx.get(id);
			const py = ay + scale * gy.get(id);
			let best;
			bodies.forEach((body, index) =>
			{
				if (used.has(index))
				{
					return;
				}
				const distance = Math.abs(body.x - px) + Math.abs(body.y - py);
				if (best === undefined || distance < best[0])
				{
					best = [distance, index];
				}
			});
			if (best && best[0] < 6 + 3 * scale)
			{
				match.set(id, best[1]);
				used.add(best[1]);
				error += best[0];
			}
		}
		return [match, error];
	};

	let best = [0, 0.0, 1.0, new Map()];
	for (let a = 0; a < bodies.length; a++)
	{
		for (let b = 0; b < bodies.length; b++)
		{
			if (bodies[b].x <= bodies[a].x)
			{
				continue;
			}
			for (const i of ids)
			{
				for (const j of ids)
				{
					if (gx.get(j) <= gx.get(i))
					{
						continue;
					}
					const scale = (bodies[b].x - bodies[a].x) / (gx.get(j) - gx.get(i));
					if (!(scale > 0.1 && scale < 3.0))
					{
						continue;
					}
					const ax = bodies[a].x - scale * gx.get(i);
					const ay = bodies[a].y - scale * gy.get(i);
					const [match, error] = assign(scale, ax, ay);
					if (match.size > best[0] || (match.size === best[0] && error < best[1]))
					{
						best = [match.size, error, scale, match];
					}
				}
			}
		}
	}
	return [best[2], best[3]];
}

export function measure(nodes, lines, panel = DEFAULT_PANEL)
{
	const bodies = parseNodes(lines, panel);
	const result = new Map();
	if (bodies.length < 2)
	{
		return result;
	}
	const [scale, match] = fit(nodes, bodies);
	for (const [id, bodyIndex] of match)
	{
		const body = bodies[bodyIndex];
		// Pin rows: every text of the node except its title (the first text) and the "Target is ..." subtitle; text
		// heights and the header image do not tell titles apart reliably at every zoom.
		const raw = textsIn(body, scale)
			.slice(1)
			.filter(([, line]) => !line.includes('"Target is '))
			.map(([centre]) => (centre - body.y) / scale)
			.sort((a, b) => a - b);
		let groups = [];
		for (const value of raw)
		{
			if (groups.length > 0 && value - groups.at(-1).at(-1) <= 4)
			{
				groups.at(-1).push(value);
			}
			else
			{
				groups.push([value]);
			}
		}
		let rows = groups.map((group) => group.reduce((sum, value) => sum + value, 0) / group.length);
		// A default-value widget (class picker, enum box) adds a text line under its pin label: pin rows are at least
		// MIN_ROW apart, so a closer line belongs to the row above.
		const kept = [];
		for (const value of rows)
		{
			if (kept.length === 0 || value - kept.at(-1) >= MIN_ROW)
			{
				kept.push(value);
			}
		}
		rows = kept;
		result.set(id, { w: body.w, h: body.h, hdr: body.hdr, rows, compact: body.compact });
	}
	result.set('_scale', scale);
	result.set('_matched', match.size);
	return result;
}

export function signature(node)
{
	return [node.type, ...node.ins.map((pin) => `i:${pin.name}`), ...node.outs.map((pin) => `o:${pin.name}`)]
		.join('\u0001');
}

// What the width of a node depends on besides its signature: the default value of every unwired data input.
function defaultValues(node)
{
	return node.ins.map((pin) => (isExec(pin) || pin.connected_pins.length > 0 ? '' : String(pin.value ?? '')));
}

export class GeomCache
{
	constructor(file = null)
	{
		this.file = file;
		this.entries = new Map();
		if (file !== null && fs.existsSync(file))
		{
			for (const [key, entry] of Object.entries(readJson(file)))
			{
				this.entries.set(key, entry);
			}
		}
	}

	get size()
	{
		return this.entries.size;
	}

	learn(node, geometry)
	{
		this.entries.set(signature(node), { ...geometry, defaults: defaultValues(node) });
	}

	// The cached geometry of a node of the same signature. Height and pin rows are always taken; the width only when
	// the input defaults are the same, else the larger of the cached width and the estimate.
	lookup(node)
	{
		const entry = this.entries.get(signature(node));
		if (entry === undefined)
		{
			return undefined;
		}
		const same = JSON.stringify(entry.defaults) === JSON.stringify(defaultValues(node));
		const { defaults, ...geometry } = entry;
		return { ...geometry, w: same ? entry.w : Math.max(entry.w, width(node)) };
	}

	save()
	{
		if (this.file !== null)
		{
			fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.entries)));
		}
	}
}

// Measured geometry by id first, then the cache by signature; the nodes found in neither are estimated.
export function resolveGeometry(nodes, measured, cache = null)
{
	const geom = new Map();
	const estimated = [];
	for (const [id, node] of nodes)
	{
		if (id.startsWith('K2Node_Knot'))
		{
			continue;
		}
		const own = measured.get(id);
		const found = own ?? cache?.lookup(node);
		if (found)
		{
			geom.set(id, found);
		}
		else
		{
			estimated.push(id);
		}
	}
	return [geom, estimated];
}
