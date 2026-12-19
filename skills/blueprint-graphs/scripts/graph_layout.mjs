// Plans node positions from estimated node sizes. relayout.mjs is the measured, better version.
//
// Usage: node graph_layout.mjs [--apply] <graph path or Blueprint object path> [...]
// Prints the planned positions, or moves the nodes with --apply (not saved; save the asset afterwards).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpError } from '../../../mcp/ue_mcp.mjs';
import {
	graphsOf, hasExec, height, idOf, isExec, load, pinIn, pinOut, width, write,
} from './graph_model.mjs';
import { pyRound, sortedBy, takeSwitch } from './graph_util.mjs';

export function layout(nodes, gapX = 30, gapY = 40)
{
	const widths = new Map();
	const heights = new Map();
	for (const [id, node] of nodes)
	{
		widths.set(id, width(node));
		heights.set(id, height(node));
	}
	const execIds = [...nodes].filter(([, node]) => hasExec(node)).map(([id]) => id);

	const execChildren = (node) =>
	{
		const result = [];
		for (const pin of node.outs)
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

	const hasExecIn = new Set();
	for (const id of execIds)
	{
		for (const child of execChildren(nodes.get(id)))
		{
			hasExecIn.add(child);
		}
	}
	const entries = execIds.filter((id) => !hasExecIn.has(id));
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
		for (const child of execChildren(nodes.get(id)))
		{
			walk(child);
		}
	};
	for (const entry of sortedBy(entries, (id) => [nodes.get(id).pos[1], nodes.get(id).pos[0]]))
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

	const owner = new Map();
	const sourceNodes = (node) =>
	{
		const result = [];
		node.ins.forEach((pin, index) =>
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
	const kids = new Map();
	const collect = (id) =>
	{
		if (kids.has(id))
		{
			return;
		}
		kids.set(id, []);
		for (const [index, source, outIndex] of sourceNodes(nodes.get(id)))
		{
			if (owner.has(source) || source === id)
			{
				continue;
			}
			owner.set(source, id);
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

	const depthWidth = (id) =>
	{
		const children = kids.get(id) ?? [];
		if (children.length === 0)
		{
			return widths.get(id);
		}
		return widths.get(id) + gapX + Math.max(...children.map((child) => depthWidth(child[1])));
	};

	const pos = new Map();

	const placeChain = (entry, top, x0) =>
	{
		const sides = [];
		const path = [];
		const visited = new Set();
		let current = entry;
		while (current && !visited.has(current) && !pos.has(current))
		{
			visited.add(current);
			path.push(current);
			const children = execChildren(nodes.get(current)).filter((id) => !pos.has(id) && !visited.has(id));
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
		const rowHeight = Math.max(...path.map((id) => heights.get(id)));
		const bandTop = top + rowHeight + gapY;
		let bottom = top + rowHeight;
		const rects = [];
		let previous = null;
		for (const id of path)
		{
			let reach = 0;
			const children = kids.get(id) ?? [];
			if (children.length > 0)
			{
				reach = gapX + Math.max(...children.map((child) => depthWidth(child[1])));
			}
			let minLeft = x0;
			let hasProducer = false;
			const producers = (source) =>
			{
				for (const pin of nodes.get(source).ins)
				{
					for (const connected of pin.connected_pins)
					{
						const producer = idOf(connected.node.refPath);
						if (pos.has(producer) && hasExec(nodes.get(producer)))
						{
							minLeft = Math.max(minLeft, pos.get(producer)[0] + widths.get(producer) + gapX);
							hasProducer = true;
						}
					}
				}
				for (const [, child] of kids.get(source) ?? [])
				{
					producers(child);
				}
			};
			for (const [, child] of children)
			{
				producers(child);
			}
			let x;
			if (previous === null)
			{
				x = x0 + reach;
			}
			else if (children.length > 0)
			{
				x = Math.max(pos.get(previous)[0] + widths.get(previous) + 50, pos.get(previous)[0] + 30 + reach);
			}
			else
			{
				x = pos.get(previous)[0] + widths.get(previous) + 50;
			}
			if (children.length > 0)
			{
				x = Math.max(x, minLeft + reach);
			}
			pos.set(id, [x, top]);
			const put = (source, parent, pinIndex, outIndex, right) =>
			{
				const left = right - gapX - widths.get(source);
				let y = bandTop;
				if (parent !== id)
				{
					y = pos.get(parent)[1] + pinIn(nodes.get(parent), pinIndex) - pinOut(nodes.get(source), outIndex);
				}
				y = Math.max(y, bandTop);
				const w = widths.get(source);
				const h = heights.get(source);
				while (rects.some(([rx, ry, rw, rh]) =>
					!(left + w + 10 <= rx || rx + rw + 10 <= left || y + h + 10 <= ry || ry + rh + 10 <= y)))
				{
					y += 20;
				}
				pos.set(source, [left, y]);
				rects.push([left, y, w, h]);
				bottom = Math.max(bottom, y + h);
				for (const [childPin, child, childOut] of kids.get(source) ?? [])
				{
					put(child, source, childPin, childOut, left);
				}
			};
			const right = children.length > 0 && hasProducer ? minLeft + reach : x;
			for (const [pinIndex, child, outIndex] of children)
			{
				put(child, id, pinIndex, outIndex, right);
			}
			previous = id;
		}
		bottom = Math.max(bottom, top + rowHeight);
		for (const [parent, side] of sides)
		{
			if (pos.has(side))
			{
				continue;
			}
			bottom = placeChain(side, bottom + 50, pos.get(parent)[0] + widths.get(parent) + 50);
		}
		return bottom;
	};

	let top = 0;
	for (const entry of entries)
	{
		if (pos.has(entry))
		{
			continue;
		}
		top = placeChain(entry, top, 0) + 90;
	}
	for (const id of nodes.keys())
	{
		if (!pos.has(id))
		{
			pos.set(id, [0, top]);
			top += heights.get(id) + 20;
		}
	}
	const result = new Map();
	for (const [id, [x, y]] of pos)
	{
		result.set(id, [pyRound(x), pyRound(y)]);
	}
	return result;
}

async function main(args)
{
	const [apply, rest] = takeSwitch(args, '--apply');
	for (const target of rest)
	{
		for (const graph of await graphsOf(target))
		{
			let nodes;
			try
			{
				nodes = await load(graph);
			}
			catch
			{
				continue;
			}
			if (nodes.size < 2)
			{
				continue;
			}
			const result = layout(nodes);
			console.log('==', graph.split(':').at(-1), nodes.size);
			for (const [id, [x, y]] of sortedBy(result, ([, position]) => position))
			{
				if (apply)
				{
					await write('set_node_position', { node: nodes.get(id).ref, pos: { x, y } });
				}
				else
				{
					console.log('  ', id, nodes.get(id).type.slice(0, 40), `(${x}, ${y})`);
				}
			}
		}
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
{
	try
	{
		await main(process.argv.slice(2));
	}
	catch (error)
	{
		console.error(error instanceof McpError ? error.message : error.stack);
		process.exitCode = 1;
	}
}
