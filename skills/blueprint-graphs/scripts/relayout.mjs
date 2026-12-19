// Re-lays out Blueprint graphs from measured geometry.
//
// Usage (editor running and idle):
//   node relayout.mjs <Blueprint asset path> <graph name> [<graph name> ...] [--geom-out <dir>] [--locals]
//                     [--geom-cache <file>]
//   node relayout.mjs --measured <geometry json> <graph path> [--dry] [--locals] [--geom-cache <file>]
//
// Example:
//   node relayout.mjs /Game/Gameplay/Adventure/Activities_Old/BP_HeroChoiceActivity UpdateButtons \
//     HandleConfirmRequested
//
// For every graph it removes the reroute nodes, gives the far consumers of cheap pure nodes their own copies
// (dedupe.mjs), spreads the nodes so their texts do not overlap, measures the real node sizes and pin heights in the
// editor, computes the layout of graph_layout2.mjs, moves the nodes, and routes the long wires along lanes (knots.mjs).
// --geom-out writes the measured geometry of each graph to <dir>/<Blueprint>_<graph>.json for graph_lint.mjs --geom.
// The order is always: strip, copies, layout, (locals), move, lanes; a failure on the way still ends in the lanes
// (after a whole-graph layout), and the set of connections is compared before and after (a difference raises).
// --locals keeps an output of an impure node whose wire finds no lane in a local variable (dedupe.mjs), then lays out
// again.
// --measured does the same without the editor window: the geometry comes from a JSON file { node id: geometry } (a
// copy of a node uses the geometry of its original, a new variable node the one of a node of its kind), nothing is
// clicked or measured, and --dry only prints the plan.
// --geom-cache <file> keeps measured geometry by node signature (graph_geom.mjs GeomCache): a node without measured
// geometry takes its height and pin rows from the cache, and every measured node updates it. The file is written only
// where the option points.
// The assets are not saved; save them afterwards (AssetTools.save_assets).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpError } from '../../../mcp/ue_mcp.mjs';
import { Mapping, dedupeNodes } from './dedupe.mjs';
import * as ui from './editor_ui.mjs';
import { GeomCache, measure } from './graph_geom.mjs';
import { Geometry, layout } from './graph_layout2.mjs';
import { hasExec, load, write } from './graph_model.mjs';
import { readJson, takeSwitch, takeValue } from './graph_util.mjs';
import * as knots from './knots.mjs';

async function move(nodes, positions)
{
	for (const [id, [x, y]] of positions)
	{
		await write('set_node_position', { node: nodes.get(id).ref, pos: { x, y } });
		nodes.get(id).pos = [x, y];
	}
}

async function spread(nodes, columns = 5, dx = 420, dy = 260)
{
	const positions = new Map();
	[...nodes.keys()].forEach((id, k) =>
	{
		positions.set(id, [(k % columns) * dx, Math.floor(k / columns) * dy]);
	});
	await move(nodes, positions);
}

// Routes the long wires of the laid out graph along lanes. Every move of nodes ends here.
async function route(graph, geom)
{
	const laid = await load(graph);
	const made = await knots.add(graph, laid, new Geometry(laid, geom));
	if (made)
	{
		console.log('  reroute tracks:', made);
	}
	return made;
}

// Geometry per node: its own, else the one of the node it was copied from or modelled on.
function inherit(geomById, mapping, nodes)
{
	const alias = mapping.geometryAlias();
	const geom = new Map();
	for (const id of nodes.keys())
	{
		let found = geomById.get(id) || geomById.get(alias.get(id) ?? id);
		if (found && typeof found === 'object' && 'geom' in found)
		{
			found = found.geom;
		}
		if (found)
		{
			geom.set(id, found);
		}
	}
	return geom;
}

function measuredLayout(geomById, cache = null)
{
	return async (nodes, mapping) =>
	{
		const geom = inherit(geomById, mapping, nodes);
		for (const [id, node] of nodes)
		{
			const own = geomById.get(id);
			if (cache !== null && own && typeof own === 'object')
			{
				cache.learn(node, own.geom ?? own);
			}
			else if (cache !== null && !geom.has(id) && cache.lookup(node))
			{
				geom.set(id, cache.lookup(node));
			}
		}
		cache?.save();
		return [layout(nodes, geom), geom];
	};
}

function windowLayout(window, graphName, cache = null)
{
	return async (nodes) =>
	{
		await spread(nodes);
		await ui.showGraph(window, graphName);
		const geom = measure(nodes, await ui.snapshot(window, 16), await ui.panelRect(window));
		const matched = geom.get('_matched') ?? 0;
		geom.delete('_matched');
		geom.delete('_scale');
		for (const [id, measured] of geom)
		{
			cache?.learn(nodes.get(id), measured);
		}
		cache?.save();
		if (matched < nodes.size)
		{
			throw new Error(`measured only ${matched} of ${nodes.size} nodes in ${graphName}: positions restored`);
		}
		return [layout(nodes, geom), geom];
	};
}

// strip -> copies -> layout -> (locals for the wires that find no lane, copies, layout) -> move -> lanes. When a step
// fails, the whole graph is still laid out (estimated sizes for nodes without measured geometry) and only then routed;
// lanes are never routed over nodes that were not laid out. The connections before and after must be the same set.
// With dry nothing is written and the plan is printed. Returns the geometry.
async function run(graph, layOut, dry = false, locals = false)
{
	let nodes = await load(graph);
	if (nodes.size < 2)
	{
		return null;
	}
	const before = knots.connectionSet(nodes);
	if (dry)
	{
		nodes = knots.bypass(nodes);
	}
	const mapping = new Mapping();
	let geom = new Map();
	let error = null;
	let laid = false;
	try
	{
		if (!dry && (await knots.strip(nodes)))
		{
			nodes = await load(graph);
		}
		await dedupeNodes(graph, nodes, { dry, trustPositions: false, locals: false, mapping, localsHint: !locals });
		if (!dry)
		{
			nodes = await load(graph);
		}
		let positions;
		[positions, geom] = await layOut(nodes, mapping);
		if (locals)
		{
			for (const [id, position] of positions)
			{
				nodes.get(id).pos = position;
			}
			const sources = await knots.failedSources(nodes, new Geometry(nodes, geom));
			const failed = sources.filter(([id]) => hasExec(nodes.get(id)));
			if (failed.length > 0)
			{
				const names = failed.map(([id, outIndex]) => `${id}.${nodes.get(id).outs[outIndex].name}`);
				console.log(`  no lane within the limit for: ${names.join(', ')}`);
				await dedupeNodes(graph, nodes,
					{ dry, trustPositions: false, locals: true, mapping, forced: failed, hints: false });
				if (!dry)
				{
					nodes = await load(graph);
				}
				[positions, geom] = await layOut(nodes, mapping);
			}
		}
		if (dry)
		{
			for (const [id, position] of positions)
			{
				nodes.get(id).pos = position;
			}
		}
		else
		{
			await move(nodes, positions);
		}
		laid = true;
	}
	catch (caught)
	{
		error = caught;
		if (!dry)
		{
			try
			{
				nodes = await load(graph);
				await move(nodes, layout(nodes, new Map([...geom].filter(([id]) => nodes.has(id)))));
				laid = true;
			}
			catch (fallbackError)
			{
				console.log(`  the fallback layout failed, no lanes: ${fallbackError.message}`);
			}
		}
	}
	try
	{
		if (laid && dry)
		{
			await knots.add(graph, nodes, new Geometry(nodes, geom), true);
		}
		else if (laid)
		{
			await route(graph, geom);
		}
	}
	catch (caught)
	{
		error = error ?? caught;
	}
	const after = dry ? nodes : await load(graph);
	try
	{
		knots.compareConnections(
			before, knots.connectionSet(after, mapping.copies, mapping.getters, mapping.setters));
		knots.checkSetters(after, mapping.setters, mapping.copies);
		console.log(`  connections unchanged: ${before.size}`);
	}
	catch (caught)
	{
		if (!(caught instanceof McpError))
		{
			throw caught;
		}
		error = error ?? caught;
	}
	if (error)
	{
		throw error;
	}
	return geom;
}

export async function relayout(asset, graphName, window, geomDir = null, locals = false, cache = null)
{
	const short = asset.split('/').at(-1);
	const graph = `${asset}.${short}:${graphName}`;
	const geom = await run(graph, windowLayout(window, graphName, cache), false, locals);
	if (geom === null)
	{
		return null;
	}
	await ui.showGraph(window, graphName);
	if (geomDir)
	{
		fs.mkdirSync(geomDir, { recursive: true });
		fs.writeFileSync(path.join(geomDir, `${short}_${graphName}.json`), JSON.stringify(Object.fromEntries(geom)));
	}
	return geom;
}

// relayout without the editor window: geometry from geomById (a Map), no measuring and no clicks. With dry nothing is
// written: the copies are made in the node map only and the plan is printed. Returns the geometry.
export function relayoutMeasured(graph, geomById, dry = false, locals = false, cache = null)
{
	return run(graph, measuredLayout(geomById, cache), dry, locals);
}

async function main(all)
{
	const [cacheFile, args] = takeValue(all, '--geom-cache');
	const cache = cacheFile === undefined ? null : new GeomCache(cacheFile);
	const [geomFile] = takeValue(args, '--measured');
	if (geomFile !== undefined)
	{
		const index = args.indexOf('--measured');
		const geomById = new Map(Object.entries(readJson(geomFile)));
		const graph = args[index + 2];
		await relayoutMeasured(graph, geomById, args.includes('--dry'), args.includes('--locals'), cache);
		return;
	}
	const [geomDir, withoutGeom] = takeValue(args, '--geom-out');
	const [locals, rest] = takeSwitch(withoutGeom, '--locals');
	const [asset, ...names] = rest;
	const window = await ui.openBlueprint(asset);
	for (const name of names)
	{
		console.log('relayout', name);
		await relayout(asset, name, window, geomDir, locals, cache);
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
