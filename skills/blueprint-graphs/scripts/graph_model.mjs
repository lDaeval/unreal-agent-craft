// Reads a Blueprint graph through the Unreal Editor MCP into plain objects, and estimates node sizes and pin rows.
// The connection is the shared session of mcp/ue_mcp.mjs.

import { McpError, callRaw, textOf } from '../../../mcp/ue_mcp.mjs';
import { startsWithAny } from './graph_util.mjs';

export const BLUEPRINT_TOOLS = 'editor_toolset.toolsets.blueprint.BlueprintTools';

// Calls a BlueprintTools tool and returns its returnValue. An error reply, or a reply that is not the JSON of a result
// (the editor answers a wrong call with the tool schema as text), raises McpError.
export async function write(tool, args)
{
	const result = await callRaw(BLUEPRINT_TOOLS, tool, args);
	const text = textOf(result);
	let parsed;
	try
	{
		parsed = JSON.parse(text);
	}
	catch
	{
		parsed = undefined;
	}
	if (result.isError || !parsed || typeof parsed !== 'object' || !('returnValue' in parsed))
	{
		throw new McpError(`${tool} failed: ${text.slice(0, 600)}`, 'tool');
	}
	return parsed.returnValue;
}

export function idOf(refPath)
{
	return refPath.split('.').at(-1);
}

export function shortOf(ref)
{
	return idOf(ref.refPath);
}

export function pinRef(ref, index, direction)
{
	return { direction, index_id: index, node: ref };
}

// Returns Map<id, { ref, id, type, ins, outs, pos: [x, y] }> in the order the editor reports the nodes.
export async function load(graph)
{
	const refs = await write('find_nodes', { graph, title: '' });
	const infos = await write('get_node_infos', { nodes: refs });
	const nodes = new Map();
	for (const info of infos)
	{
		const ref = info.node.refPath;
		const id = idOf(ref);
		nodes.set(id, {
			ref,
			id,
			type: info.type_id,
			ins: info.input_pins,
			outs: info.output_pins,
			pos: [info.position.x, info.position.y],
		});
	}
	return nodes;
}

export async function graphsOf(path)
{
	if (path.includes(':'))
	{
		return [path];
	}
	const graphs = await write('list_graphs', { blueprint: path });
	return graphs.map((graph) => (typeof graph === 'object' ? graph.refPath : graph));
}

export function spaced(text)
{
	return text.replace(/_/g, ' ').replace(/(?<=[a-z0-9])(?=[A-Z])/g, ' ');
}

export function kind(node)
{
	if (startsWithAny(node.id, ['K2Node_VariableGet', 'K2Node_Self']))
	{
		return 'pill';
	}
	if (startsWithAny(node.id, ['K2Node_CommutativeAssociativeBinaryOperator', 'K2Node_PromotableOperator']) ||
		node.type.includes('Math|Boolean|NOT'))
	{
		return 'op';
	}
	return 'func';
}

export function isExec(pin)
{
	return pin.type_id === 'Exec';
}

export function hasExec(node)
{
	return node.ins.some(isExec) || node.outs.some(isExec);
}

export function title(node)
{
	return spaced(node.type.split('|').at(-1).replace(/\(.*\)/, ''));
}

function hidden(pin)
{
	return (pin.type_id.startsWith('Self Object') && pin.connected_pins.length === 0) || pin.name === 'OutputDelegate';
}

export function vis(pins)
{
	const shown = [];
	pins.forEach((pin, index) =>
	{
		if (!hidden(pin))
		{
			shown.push(index);
		}
	});
	return shown;
}

function row(pins, index)
{
	const shown = vis(pins);
	const at = shown.indexOf(index);
	return at >= 0 ? at : 0;
}

export function pinIn(node, index)
{
	const rowIndex = row(node.ins, index);
	const nodeKind = kind(node);
	if (nodeKind === 'op')
	{
		return 20 + 30 * rowIndex;
	}
	return nodeKind === 'pill' ? 18 : 40 + 30 * rowIndex;
}

export function pinOut(node, index)
{
	const rowIndex = row(node.outs, index);
	const nodeKind = kind(node);
	if (nodeKind === 'op')
	{
		return 20 + 30 * rowIndex;
	}
	return nodeKind === 'pill' ? 18 : 40 + 30 * rowIndex;
}

export function width(node)
{
	const nodeKind = kind(node);
	if (nodeKind === 'pill')
	{
		if (!node.id.startsWith('K2Node_VariableGet'))
		{
			return 120;
		}
		return 40 + 8.6 * spaced(node.type.split('|').at(-1).replace('Get', '')).length;
	}
	if (nodeKind === 'op')
	{
		return 180;
	}
	let result = 34 + 8.0 * title(node).length;
	const shownIns = vis(node.ins);
	const shownOuts = vis(node.outs);
	const rows = Math.max(shownIns.length, shownOuts.length);
	for (let rowIndex = 0; rowIndex < rows; rowIndex++)
	{
		let left = 0;
		let right = 0;
		if (rowIndex < shownIns.length)
		{
			const pin = node.ins[shownIns[rowIndex]];
			left = 7.7 * spaced(pin.name).length;
			if (!isExec(pin) && pin.connected_pins.length === 0 && pin.name !== 'self')
			{
				left += 8 * String(pin.value).length + 26;
			}
		}
		if (rowIndex < shownOuts.length)
		{
			right = 7.7 * spaced(node.outs[shownOuts[rowIndex]].name).length;
		}
		result = Math.max(result, left + right + 60);
	}
	return Math.max(result, 150);
}

export function height(node)
{
	const nodeKind = kind(node);
	if (nodeKind === 'pill')
	{
		return 36;
	}
	if (nodeKind === 'op')
	{
		return 30 + 30 * Math.max(node.ins.length, node.outs.length) - 10;
	}
	const rows = Math.max(vis(node.ins).length, vis(node.outs).length);
	let result = 30 + 30 * rows;
	if (node.type.includes('FormatText'))
	{
		result += 50;
	}
	if (node.type.endsWith('GetDialogActivityOption') || node.type.includes('GetOwningEncounterHex'))
	{
		result += 14;
	}
	return result;
}
