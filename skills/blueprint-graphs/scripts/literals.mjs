// Replaces Make Literal nodes with default values on the pins they feed (same result, fewer nodes and wires).
//
// Usage: node literals.mjs <graph path> [...]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpError } from '../../../mcp/ue_mcp.mjs';
import { idOf, load, write } from './graph_model.mjs';

const LITERAL_TYPES = ['Math|Integer|MakeLiteralInt', 'Math|Float|MakeLiteralFloat', 'Math|Boolean|MakeLiteralBool'];
const REROUTE_ID_PREFIX = 'K2Node_Knot';

export async function inline(graph)
{
	const nodes = await load(graph);
	let done = 0;
	for (const [id, node] of nodes)
	{
		if (!LITERAL_TYPES.includes(node.type) || node.outs.length === 0 || node.ins[0].connected_pins.length > 0 ||
			node.outs[0].connected_pins.length === 0)
		{
			continue;
		}
		const value = node.ins[0].value;
		const targets = node.outs[0].connected_pins;
		if (targets.some((target) => idOf(target.node.refPath).startsWith(REROUTE_ID_PREFIX)))
		{
			console.log(`  ${id} feeds a reroute node: run relayout (it strips reroutes) first`);
			continue;
		}
		if (value === undefined)
		{
			throw new Error(`Literal ${id} has no value`);
		}
		for (const target of targets)
		{
			if (target.index_id === undefined)
			{
				throw new Error(`Literal ${id} has a link without index_id`);
			}
		}
		for (const target of targets)
		{
			const inputPin = { direction: 'EGPD_Input', index_id: target.index_id, node: target.node };
			const outputPin = { direction: 'EGPD_Output', index_id: 0, node: { refPath: node.ref } };
			await write('break_pins', { output_pin: outputPin, input_pin: inputPin });
			await write('set_pin_value', { pin: inputPin, value });
		}
		await write('delete_node', { node: { refPath: node.ref } });
		console.log(`  ${id} = ${value} inlined`);
		done++;
	}
	return done;
}

async function main()
{
	try
	{
		for (const graph of process.argv.slice(2))
		{
			console.log(graph.split(':').at(-1));
			await inline(graph);
		}
	}
	catch (error)
	{
		console.error(error instanceof McpError ? error.message : error.stack);
		process.exitCode = 1;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
{
	await main();
}
