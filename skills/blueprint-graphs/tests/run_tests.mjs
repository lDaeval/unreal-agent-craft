import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Fake, GRAPH, I, O, P, startServer } from './fake_editor.mjs';

const SCRIPTS = process.env.SCRIPTS ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const { server, state, url } = await startServer();
process.env.UE_MCP_URL = url;
const base = pathToFileURL(`${SCRIPTS}/`).href;
const dedupe = await import(`${base}dedupe.mjs`);
const knots = await import(`${base}knots.mjs`);
const relayout = await import(`${base}relayout.mjs`);
const lint = await import(`${base}graph_lint.mjs`);
const layout2 = await import(`${base}graph_layout2.mjs`);
const geomModule = await import(`${base}graph_geom.mjs`);
const model = await import(`${base}graph_model.mjs`);
const { load } = model;

const failures = [];
let count = 0;

function check(cond, text)
{
	count++;
	process.stdout.write(`${cond ? 'ok   ' : 'FAIL '}${text}\n`);
	if (!cond)
	{
		failures.push(text);
	}
}

async function quiet(fn)
{
	const lines = [];
	const original = console.log;
	console.log = (...args) => lines.push(args.join(' '));
	try
	{
		return [await fn(), lines.join('\n'), null];
	}
	catch (error)
	{
		return [null, lines.join('\n'), error];
	}
	finally
	{
		console.log = original;
	}
}

function fresh()
{
	state.fake = new Fake();
	return state.fake;
}

async function conns()
{
	return JSON.stringify([...knots.connectionSet(await load(GRAPH)).keys()].sort());
}

const lastLines = (text, n = 1) => text.trim().split('\n').slice(-n);
const setIds = (fk) => new Set(fk.nodes.keys());
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
const added = (fk, ids) => [...fk.nodes.keys()].filter((id) => !ids.has(id)).sort();
const countOf = (fk, prefix) => [...fk.nodes.keys()].filter((id) => id.startsWith(prefix)).length;
const isMcp = (error) => error instanceof knots.McpError;
const nodesOf = () => load(GRAPH);
const forceIndex = { trustPositions: false, locals: true, forced: [['K2Node_MacroInstance_1', 1]] };

function foo(fk, name, x, extra = [], y = 0)
{
	fk.add(`K2Node_CallFunction_${name}`, x, [P('execute', 'Exec'), P('V'), ...extra], [P('then', 'Exec')],
		'Utilities|Foo', y);
}

function loopGraph(fk, xs = [500, 1000, 1500], sequence = false, entry = 'K2Node_FunctionEntry_0', pinType = 'Integer')
{
	fk.add(entry, 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_MacroInstance_1', 200, [P('execute', 'Exec')],
		[P('LoopBody', 'Exec'), P('Index', pinType), P('Completed', 'Exec')], '|ForLoop');
	['A', 'B', 'C'].forEach((n, k) =>
	{
		fk.add(`K2Node_CallFunction_${n}`, xs[k], [P('execute', 'Exec'), P('V', pinType)], [P('then', 'Exec')],
			'Utilities|Foo');
	});
	if (sequence)
	{
		fk.add('K2Node_ExecutionSequence_0', 100, [P('execute', 'Exec')], [P('then_0', 'Exec'), P('then_1', 'Exec')],
			'|Sequence');
		fk.wire(entry, 0, 'K2Node_ExecutionSequence_0', 0);
		fk.wire('K2Node_ExecutionSequence_0', 0, 'K2Node_MacroInstance_1', 0);
		fk.wire('K2Node_ExecutionSequence_0', 1, 'K2Node_CallFunction_C', 0);
	}
	else
	{
		fk.wire(entry, 0, 'K2Node_MacroInstance_1', 0);
	}
	fk.wire('K2Node_MacroInstance_1', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_CallFunction_B', 0, 'K2Node_CallFunction_C', 0);
	for (const n of 'ABC')
	{
		fk.wire('K2Node_MacroInstance_1', 1, `K2Node_CallFunction_${n}`, 1);
	}
}

function copyGraph(fk, three = false)
{
	fk.catalog.set('Math|Integer|MakeLiteralInt',
		['K2Node_CallFunction', [P('Value', 'Integer', '0')], [P('ReturnValue')]]);
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'X', 400);
	foo(fk, 'Y', 1200);
	if (three)
	{
		foo(fk, 'Z', 2000);
	}
	fk.add('K2Node_CallFunction_10', 100, [P('Value', 'Integer', '7')], [P('ReturnValue')],
		'Math|Integer|MakeLiteralInt');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_X', 0);
	fk.wire('K2Node_CallFunction_X', 0, 'K2Node_CallFunction_Y', 0);
	fk.wire('K2Node_CallFunction_10', 0, 'K2Node_CallFunction_X', 1);
	fk.wire('K2Node_CallFunction_10', 0, 'K2Node_CallFunction_Y', 1);
	if (three)
	{
		fk.wire('K2Node_CallFunction_Y', 0, 'K2Node_CallFunction_Z', 0);
		fk.wire('K2Node_CallFunction_10', 0, 'K2Node_CallFunction_Z', 1);
	}
}

function knotGraph(fk)
{
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'X', 400);
	foo(fk, 'Y', 1200);
	fk.add('K2Node_CallFunction_10', 100, [P('Value', 'Integer', '7')], [P('ReturnValue')],
		'Math|Integer|MakeLiteralInt');
	fk.add('K2Node_Knot_0', 300, [P('InputPin', 'Integer')], [P('OutputPin', 'Integer')], '|Knot');
	fk.add('K2Node_Knot_1', 300, [P('InputPin', 'Exec')], [P('OutputPin', 'Exec')], '|Knot');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_X', 0);
	fk.wire('K2Node_CallFunction_X', 0, 'K2Node_Knot_1', 0);
	fk.wire('K2Node_Knot_1', 0, 'K2Node_CallFunction_Y', 0);
	fk.wire('K2Node_CallFunction_10', 0, 'K2Node_Knot_0', 0);
	fk.wire('K2Node_Knot_0', 0, 'K2Node_CallFunction_X', 1);
	fk.wire('K2Node_Knot_0', 0, 'K2Node_CallFunction_Y', 1);
}

function opGraph(fk, readback = null, third = true)
{
	const entry = ['K2Node_PromotableOperator', [P('A'), P('B')], [P('ReturnValue')]];
	if (readback)
	{
		entry.push(readback);
	}
	fk.catalog.set('Utilities|Operators|Add', entry);
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec'), P('N')], '|F');
	foo(fk, 'X', 400);
	foo(fk, 'Y', 1200);
	const ins = [P('A'), P('B', 'Integer', '1'), ...(third ? [P('C', 'Integer', '2')] : [])];
	fk.add('K2Node_PromotableOperator_5', 100, ins, [P('ReturnValue')], 'Math|Integer|int+int');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_X', 0);
	fk.wire('K2Node_CallFunction_X', 0, 'K2Node_CallFunction_Y', 0);
	fk.wire('K2Node_FunctionEntry_0', 1, 'K2Node_PromotableOperator_5', 0);
	fk.wire('K2Node_PromotableOperator_5', 0, 'K2Node_CallFunction_X', 1);
	fk.wire('K2Node_PromotableOperator_5', 0, 'K2Node_CallFunction_Y', 1);
}

function randomGraph(fk)
{
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'X', 400);
	foo(fk, 'Y', 1200);
	fk.add('K2Node_CallFunction_R', 100, [], [P('ReturnValue')], 'Math|Random|RandomInteger');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_X', 0);
	fk.wire('K2Node_CallFunction_X', 0, 'K2Node_CallFunction_Y', 0);
	fk.wire('K2Node_CallFunction_R', 0, 'K2Node_CallFunction_X', 1);
	fk.wire('K2Node_CallFunction_R', 0, 'K2Node_CallFunction_Y', 1);
}

// ---------------------------------------------------------------- the cases of t_pipeline.py
{
	const fk = fresh();
	loopGraph(fk);
	fk.freeze();
	const [, , err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null, `locals: no error (${err})`);
	check(fk.locals.length === 1 && fk.locals[0][0] === 'Index' && fk.members.length === 0,
		'locals: one local variable Index, no member');
	check(countOf(fk, 'K2Node_VariableSet') === 1, 'locals: one Set');
	check(countOf(fk, 'K2Node_VariableGet') === 3, 'locals: one getter per consumer');
	check(fk.violations.length === 0, `locals: no pin ever unwired ${fk.violations}`);
	const setId = [...fk.nodes.keys()].find((n) => n.startsWith('K2Node_VariableSet'));
	check(fk.nodes.get('K2Node_MacroInstance_1').outs[0].connected_pins[0].node.refPath.endsWith(setId),
		'locals: the Set sits right after LoopBody');
}
{
	const fk = fresh();
	loopGraph(fk, [500, 1000, 1500], true);
	fk.freeze();
	const nodes = await nodesOf();
	const [, out, err] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, forceIndex));
	check(err === null && fk.locals.length === 0 && fk.nodes.size === 6, `sequence: no variable, no new node (${err})`);
	check(out.includes('also entered from K2Node_ExecutionSequence_0'), `sequence: reason printed: ${lastLines(out)}`);
}
{
	const fk = fresh();
	loopGraph(fk, [260, 270, 280]);
	const [, , err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null && fk.locals.length === 0 && countOf(fk, 'K2Node_VariableSet') === 0,
		`near: no variable for three near consumers (${err})`);
}
{
	const fk = fresh();
	loopGraph(fk);
	const nodes = await nodesOf();
	await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, { trustPositions: false, locals: true }));
	check(fk.locals.length === 0, 'untrusted, not forced: no variable');
}
{
	let fk = fresh();
	loopGraph(fk);
	let nodes = await nodesOf();
	await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, { trustPositions: true, locals: true }));
	const total = fk.writes;
	check(total > 8, `locals: ${total} writes in a good run`);
	const bad = [];
	for (let k = 1; k <= total; k++)
	{
		fk = fresh();
		loopGraph(fk);
		fk.freeze();
		const baseConns = await conns();
		const ids = setIds(fk);
		fk.failOn = k;
		nodes = await nodesOf();
		const [, , error] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, { trustPositions: true, locals: true }));
		fk.failOn = null;
		if (error === null)
		{
			if (fk.locals.length !== 1 || countOf(fk, 'K2Node_VariableSet') !== 1 || fk.violations.length > 0)
			{
				bad.push(`write ${k}: fallback result wrong`);
			}
			if (fk.log[k - 1] !== 'create_node')
			{
				bad.push(`write ${k} (${fk.log[k - 1]}): no error raised`);
			}
			continue;
		}
		if (!isMcp(error))
		{
			bad.push(`write ${k}: expected McpError, got ${error}`);
			continue;
		}
		if (await conns() !== baseConns || !sameSet(setIds(fk), ids) || fk.locals.length || fk.members.length ||
			fk.violations.length)
		{
			bad.push(`write ${k}: not restored (nodes +${added(fk, ids)}, locals ${fk.locals}, ${fk.violations})`);
		}
	}
	check(bad.length === 0, `undo: every failed write restores the graph ${bad.slice(0, 3)}`);
}
{
	const fk = fresh();
	loopGraph(fk);
	fk.locals.push(['Index', 'Integer']);
	const nodes = await nodesOf();
	const [, , err] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, forceIndex));
	check(err === null && fk.locals.map((v) => v[0]).sort().join() === 'Index,Index2',
		`clash: a free name is chosen, got ${JSON.stringify(fk.locals)}`);
}
{
	const fk = fresh();
	fk.catalog.set('Math|Integer|MakeLiteralInt',
		['K2Node_CallFunction', [P('Value', 'Integer', '0')], [P('ReturnValue')]]);
	fk.catalog.set('Utilities|String|MakeLiteralString',
		['K2Node_CallFunction', [P('Value', 'String', 'dflt')], [P('ReturnValue', 'String')]]);
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_CallFunction_X', 400, [P('execute', 'Exec'), P('V'), P('S', 'String')], [P('then', 'Exec')],
		'Utilities|Foo');
	fk.add('K2Node_CallFunction_Y', 1200, [P('execute', 'Exec'), P('V'), P('S', 'String')], [P('then', 'Exec')],
		'Utilities|Foo');
	fk.add('K2Node_CallFunction_10', 100, [P('Value', 'Integer', '7')], [P('ReturnValue')],
		'Math|Integer|MakeLiteralInt');
	fk.add('K2Node_CallFunction_11', 100, [P('Value', 'String', '')], [P('ReturnValue', 'String')],
		'Utilities|String|MakeLiteralString');
	fk.add('K2Node_Knot_0', 300, [P('InputPin', 'Integer')], [P('OutputPin', 'Integer')], '|Knot');
	fk.add('K2Node_Knot_1', 300, [P('InputPin', 'String')], [P('OutputPin', 'String')], '|Knot');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_X', 0);
	fk.wire('K2Node_CallFunction_X', 0, 'K2Node_CallFunction_Y', 0);
	fk.wire('K2Node_CallFunction_10', 0, 'K2Node_Knot_0', 0);
	fk.wire('K2Node_Knot_0', 0, 'K2Node_CallFunction_X', 1);
	fk.wire('K2Node_Knot_0', 0, 'K2Node_CallFunction_Y', 1);
	fk.wire('K2Node_CallFunction_11', 0, 'K2Node_Knot_1', 0);
	fk.wire('K2Node_Knot_1', 0, 'K2Node_CallFunction_X', 2);
	fk.wire('K2Node_Knot_1', 0, 'K2Node_CallFunction_Y', 2);
	fk.freeze();
	const [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, false));
	check(err === null, `copies: no error (${err}) ${out.slice(-200)}`);
	check(fk.violations.length === 0, `copies: no pin ever unwired ${fk.violations}`);
	const copies = [...fk.nodes.keys()].filter((n) => n.startsWith('K2Node_CallFunction_1') &&
		!['K2Node_CallFunction_10', 'K2Node_CallFunction_11'].includes(n));
	const vals = copies.map((n) => fk.nodes.get(n).ins[0].value).sort();
	check(JSON.stringify(vals) === JSON.stringify(['', '7']), `copies: defaults copied, empty text too: ${vals}`);
}
{
	let fk = fresh();
	knotGraph(fk);
	fk.freeze();
	const baseConns = await conns();
	await knots.strip(await nodesOf());
	check(fk.violations.length === 0 && await conns() === baseConns && countOf(fk, 'K2Node_Knot') === 0,
		`strip: exec and data knots removed, same connections, no pin unwired ${fk.violations}`);
	const total = fk.writes;
	const bad = [];
	for (let k = 1; k <= total; k++)
	{
		fk = fresh();
		knotGraph(fk);
		fk.freeze();
		fk.failOn = k;
		const [, , error] = await quiet(async () => knots.strip(await nodesOf()));
		fk.failOn = null;
		if (!isMcp(error) || fk.violations.length || await conns() !== baseConns)
		{
			bad.push(`write ${k}: ${error} ${fk.violations}`);
		}
	}
	check(bad.length === 0, `strip: a failure at any of its ${total} writes keeps every pin wired ${bad.slice(0, 2)}`);
}
{
	const fk = fresh();
	fk.add('K2Node_CallFunction_R', 100, [], [P('ReturnValue')], 'Math|Random|RandomInteger');
	fk.add('K2Node_CallFunction_S', 100, [P('Stream', 'Random Stream')], [P('ReturnValue')],
		'Math|Random|RandomIntegerFromStream');
	fk.add('K2Node_CallFunction_Q', 100, [P('Array', 'Array of Integers (by ref)')], [P('ReturnValue')],
		'Utilities|Array|Foo');
	fk.add('K2Node_CallFunction_M', 100, [P('A'), P('B')], [P('ReturnValue')], 'Math|Integer|Max');
	const nodes = await nodesOf();
	const cheap = ['R', 'S', 'Q', 'M'].map((k) => lint.isCheap(nodes.get(`K2Node_CallFunction_${k}`)));
	check(JSON.stringify(cheap) === '[false,false,false,true]',
		'cheap: random, stream and by-ref are not cheap, plain math is');
}
{
	const fk = fresh();
	randomGraph(fk);
	const [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, false));
	check(err === null && fk.nodes.size === 4 && out.includes('expensive pure node K2Node_CallFunction_R'),
		`random: no copy, reported (${err}) ${out.trim()}`);
}
for (const [name, runner] of [
	['copier', () => dedupe.dedupe(GRAPH, false, true, false)],
	['pipeline', () => relayout.relayoutMeasured(GRAPH, new Map(), false, true)],
])
{
	let fk = fresh();
	copyGraph(fk);
	await quiet(runner);
	const total = fk.writes;
	const bad = [];
	for (let k = 1; k <= total; k++)
	{
		fk = fresh();
		copyGraph(fk);
		fk.freeze();
		fk.failOn = k;
		await quiet(runner);
		if (fk.violations.length)
		{
			bad.push(`write ${k}: ${fk.violations}`);
		}
	}
	check(bad.length === 0, `${name}: a failure at any of ${total} writes keeps every pin wired ${bad.slice(0, 2)}`);
}
{
	const a = new Map([['A\u00010\u0001B\u00011', ['A', 0, 'B', 1]]]);
	try
	{
		knots.compareConnections(a, new Map());
		check(false, 'compare: difference not raised');
	}
	catch (error)
	{
		check(isMcp(error) && error.message.includes('missing: A.0 -> B.1'), 'compare: difference raised');
	}
}
{
	fresh();
	try
	{
		await knots.write('connect_pins', {
			output_pin: { direction: O, index_id: 0, node: { refPath: '/Game/Nope.N:G.X' } },
			input_pin: { direction: I, index_id: 0, node: { refPath: '/Game/Nope.N:G.Y' } },
		});
		check(false, 'write: error reply not raised');
	}
	catch (error)
	{
		check(isMcp(error), 'write: error reply raised');
	}
}
{
	const fk = fresh();
	loopGraph(fk);
	fk.freeze();
	const [, out, err] = await quiet(() => relayout.relayoutMeasured(GRAPH, new Map(), false, true));
	check(err === null, `pipeline: no error (${err})\n${out.slice(-600)}`);
	check(fk.violations.length === 0, `pipeline: no pin ever unwired ${fk.violations}`);
	check(out.includes('connections unchanged'), 'pipeline: connection check ran');
}

for (const chain of [false, true])
{
	const fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_IfThenElse_0', 200, [P('execute', 'Exec'), P('Condition', 'Boolean')],
		[P('then', 'Exec'), P('else', 'Exec')], '|Branch');
	fk.add('K2Node_Knot_0', 400, [P('InputPin', 'Exec')], [P('OutputPin', 'Exec')], '|Knot');
	fk.add('K2Node_FunctionResult_0', 800, [P('execute', 'Exec')], [], '|Return');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_IfThenElse_0', 0);
	fk.wire('K2Node_IfThenElse_0', 0, 'K2Node_Knot_0', 0);
	if (chain)
	{
		fk.add('K2Node_Knot_1', 500, [P('InputPin', 'Exec')], [P('OutputPin', 'Exec')], '|Knot');
		fk.wire('K2Node_Knot_0', 0, 'K2Node_Knot_1', 0);
		fk.wire('K2Node_IfThenElse_0', 1, 'K2Node_Knot_1', 0);
		fk.wire('K2Node_Knot_1', 0, 'K2Node_FunctionResult_0', 0);
	}
	else
	{
		fk.wire('K2Node_IfThenElse_0', 1, 'K2Node_Knot_0', 0);
		fk.wire('K2Node_Knot_0', 0, 'K2Node_FunctionResult_0', 0);
	}
	fk.freeze();
	const before = await conns();
	await knots.strip(await nodesOf());
	const after = await conns();
	const keys = JSON.parse(after);
	check(before === after && keys.includes('K2Node_IfThenElse_0\u00011\u0001K2Node_FunctionResult_0\u00010') &&
		keys.includes('K2Node_IfThenElse_0\u00010\u0001K2Node_FunctionResult_0\u00010') && fk.violations.length === 0,
		`strip keeps both exec wires of a merging knot${chain ? ' chain' : ''}`);
}
{
	const fk = fresh();
	opGraph(fk);
	const ids = setIds(fk);
	fk.freeze();
	const [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, false));
	check(err === null && sameSet(setIds(fk), ids) && out.includes('cannot copy K2Node_PromotableOperator_5') &&
		out.includes('has 2 input pins, the original 3'),
		`3-pin operator: no stray node, reported, run goes on (${err}) ${lastLines(out, 2)}`);
}
for (const [readback, want] of [['Utilities|Operators|Add', false], ['Math|Integer|int+int', true]])
{
	const fk = fresh();
	opGraph(fk, readback, false);
	const ids = setIds(fk);
	const [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, false));
	const got = added(fk, ids).length;
	check(err === null && (got === 1) === want && (want || out.includes('reads back as')),
		`operator copy reading back as ${readback}: ${want ? 'kept' : 'refused'} (new nodes ${got})`);
}
{
	const fk = fresh();
	copyGraph(fk);
	const ids = setIds(fk);
	fk.failAlways = new Set(['set_pin_value']);
	const [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, false));
	check(err === null && sameSet(setIds(fk), ids) && out.includes('cannot copy K2Node_CallFunction_10'),
		`failing set_pin_value: copy discarded, reported, no exception (${err})`);
}
{
	let fk = fresh();
	copyGraph(fk, true);
	fk.nodes.get('K2Node_CallFunction_10').pos = [100, 200];
	const ids = setIds(fk);
	let armed = true;
	const injected = fk;
	fk.override.set_node_position = () =>
	{
		if (armed)
		{
			armed = false;
			return injected.error('injected');
		}
		return null;
	};
	let [, out, err] = await quiet(() => relayout.relayoutMeasured(GRAPH, new Map(), false, false));
	const copiesAt = added(fk, ids).filter((n) => n.startsWith('K2Node_CallFunction')).map((n) => fk.nodes.get(n).pos);
	check(isMcp(err) && copiesAt.length > 0 && copiesAt.every((p) => p[0] !== 100),
		`failure at the first move: copies are laid out (${JSON.stringify(copiesAt)})`);
	const positions = new Set([...fk.nodes.values()].map((n) => n.pos.join()));
	check(positions.size === fk.nodes.size, 'no two nodes share a position');

	fk = fresh();
	copyGraph(fk, true);
	fk.nodes.get('K2Node_CallFunction_10').pos = [100, 200];
	fk.failAlways = new Set(['set_node_position']);
	[, out, err] = await quiet(() => relayout.relayoutMeasured(GRAPH, new Map(), false, false));
	check(isMcp(err) && countOf(fk, 'K2Node_Knot') === 0 && out.includes('fallback layout failed'),
		'a fallback that fails routes no lanes');
}
{
	const fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_MacroInstance_1', 200, [P('execute', 'Exec')],
		[P('LoopBody', 'Exec'), P('Index'), P('Other'), P('Completed', 'Exec')], '|ForLoop');
	['A', 'B', 'C'].forEach((n, k) => foo(fk, n, [500, 1000, 1500][k]));
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_MacroInstance_1', 0);
	fk.wire('K2Node_MacroInstance_1', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_CallFunction_B', 0, 'K2Node_CallFunction_C', 0);
	for (const n of 'ABC')
	{
		fk.wire('K2Node_MacroInstance_1', 1, `K2Node_CallFunction_${n}`, 1);
	}
	const [, , err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null, `setter graph built (${err})`);
	const nodes = await nodesOf();
	const setId = [...nodes.keys()].find((n) => n.startsWith('K2Node_VariableSet'));
	const mapping = new dedupe.Mapping();
	mapping.setters.set(setId, ['K2Node_MacroInstance_1', 1]);
	let ok;
	try
	{
		knots.checkSetters(nodes, mapping.setters);
		ok = true;
	}
	catch
	{
		ok = false;
	}
	check(ok, 'checkSetters accepts the right source');
	mapping.setters.set(setId, ['K2Node_MacroInstance_1', 2]);
	try
	{
		knots.checkSetters(nodes, mapping.setters);
		ok = false;
	}
	catch (error)
	{
		ok = isMcp(error) && error.message.includes('stores');
	}
	check(ok, 'checkSetters refuses a Set fed from another output');
	fk.unlinkIn(setId, 1);
	fk.wire('K2Node_MacroInstance_1', 2, setId, 1);
	try
	{
		knots.checkSetters(await nodesOf(), new Map([[setId, ['K2Node_MacroInstance_1', 1]]]));
		ok = false;
	}
	catch (error)
	{
		ok = isMcp(error);
	}
	check(ok, 'a rewired Set data input is caught');
}
{
	const bad = [];
	for (const tool of ['get_node_infos', 'list_variables'])
	{
		for (let k = 1; k <= 8; k++)
		{
			const fk = fresh();
			loopGraph(fk);
			fk.freeze();
			const baseConns = await conns();
			const ids = setIds(fk);
			const nodes = await nodesOf();
			fk.failReads = { [tool]: k };
			fk.readCount = {};
			const [, , err] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, { trustPositions: true, locals: true }));
			fk.failReads = {};
			if (err === null)
			{
				continue;
			}
			if (await conns() !== baseConns || !sameSet(setIds(fk), ids) || fk.locals.length || fk.members.length ||
				fk.violations.length)
			{
				bad.push(`${tool} #${k}: nodes +${added(fk, ids)}, locals ${fk.locals}, ${fk.violations}`);
			}
		}
	}
	check(bad.length === 0, `a failed read at any point of the locals step undoes everything ${bad.slice(0, 3)}`);
}
{
	const nodes = new Map();
	for (const [id, ins, outs] of [['S', [], [P('o')]], ['G', [], [P('v')]], ['G2', [], [P('v')]], ['C', [P('a')], []]])
	{
		nodes.set(id, { id, ref: `G.${id}`, type: 'X', pos: [0, 0], ins, outs });
	}
	dedupe.link(nodes, 'G2', 0, 'C', 0);
	const set = knots.connectionSet(nodes, new Map([['G2', 'G']]), new Map([['G', ['S', 0]]]));
	check(set.size === 1 && set.has('S\u00010\u0001C\u00010'), 'getter copy maps to the source output');
}
{
	let fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_IfThenElse_0', 100, [P('execute', 'Exec'), P('Condition', 'Boolean')],
		[P('then', 'Exec'), P('else', 'Exec')], '|Branch');
	fk.add('K2Node_MacroInstance_1', 300, [P('execute', 'Exec')],
		[P('LoopBody', 'Exec'), P('Index'), P('Completed', 'Exec')], '|ForLoop');
	foo(fk, 'A', 700);
	foo(fk, 'B', 1300);
	fk.add('K2Node_FunctionResult_0', 1900, [P('execute', 'Exec')], [], '|Return');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_IfThenElse_0', 0);
	fk.wire('K2Node_IfThenElse_0', 0, 'K2Node_MacroInstance_1', 0);
	fk.wire('K2Node_IfThenElse_0', 1, 'K2Node_FunctionResult_0', 0);
	fk.wire('K2Node_MacroInstance_1', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_CallFunction_B', 0, 'K2Node_FunctionResult_0', 0);
	fk.wire('K2Node_MacroInstance_1', 1, 'K2Node_CallFunction_A', 1);
	fk.wire('K2Node_MacroInstance_1', 1, 'K2Node_CallFunction_B', 1);
	fk.freeze();
	let [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null && fk.locals.map((v) => v[0]).join() === 'Index' && fk.violations.length === 0,
		`a Return that is also reached from an earlier Branch does not block the Set (${err}) ${lastLines(out)}`);

	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_MacroInstance_1', 200, [P('execute', 'Exec'), P('Break', 'Exec')],
		[P('LoopBody', 'Exec'), P('Index'), P('Completed', 'Exec')], '|ForEachLoopWithBreak');
	foo(fk, 'A', 700);
	foo(fk, 'X', 1500);
	fk.add('K2Node_FunctionResult_0', 2200, [P('execute', 'Exec')], [], '|Return');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_MacroInstance_1', 0);
	fk.wire('K2Node_MacroInstance_1', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_MacroInstance_1', 1);
	fk.wire('K2Node_MacroInstance_1', 2, 'K2Node_CallFunction_X', 0);
	fk.wire('K2Node_CallFunction_X', 0, 'K2Node_FunctionResult_0', 0);
	fk.wire('K2Node_MacroInstance_1', 1, 'K2Node_CallFunction_A', 1);
	fk.wire('K2Node_MacroInstance_1', 1, 'K2Node_CallFunction_X', 1);
	[, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null && fk.locals.length === 0 && out.includes('is also entered from K2Node_MacroInstance_1'),
		`ForEachLoopWithBreak with a consumer behind Completed still refuses: ${lastLines(out)}`);
}
{
	let fk = fresh();
	loopGraph(fk);
	for (const n of 'BC')
	{
		fk.unlinkIn(`K2Node_CallFunction_${n}`, 1);
	}
	let nodes = await nodesOf();
	let [, out, err] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, forceIndex));
	check(err === null && fk.locals.length === 0 && out.includes('needs 2 or more consumers'),
		`a single far consumer gets no variable: ${out.trim()}`);
	fk = fresh();
	loopGraph(fk);
	nodes = await nodesOf();
	[, out, err] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, forceIndex));
	check(err === null && fk.locals.map((v) => v[0]).join() === 'Index', 'two or more consumers still get one');
}
{
	let fk = fresh();
	loopGraph(fk, [500, 1000, 1500], false, 'K2Node_FunctionEntry_0', 'Float (single-precision)');
	let [, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null && fk.locals.length === 1 && fk.locals[0][1] === 'Float (single-precision)',
		`float (single-precision) output gets a local variable (${err}) ${lastLines(out)}`);
	fk = fresh();
	fk.floatType = 'Float (double-precision)';
	loopGraph(fk, [500, 1000, 1500], false, 'K2Node_FunctionEntry_0', 'Float (double-precision)');
	[, out, err] = await quiet(() => dedupe.dedupe(GRAPH, false, true, true));
	check(err === null && fk.locals.length === 1, `float (double-precision) output gets a local variable (${err})`);

	fk = fresh();
	randomGraph(fk);
	[, out, err] = await quiet(() => relayout.relayoutMeasured(GRAPH, new Map(), false, true));
	check(err === null && out.includes('expensive pure node K2Node_CallFunction_R'),
		`expensive-node hint also with --locals (${err})`);

	fk = fresh();
	loopGraph(fk, [500, 1000, 1500], false, 'K2Node_Tunnel_0');
	const nodes = await nodesOf();
	[, out, err] = await quiet(() => dedupe.dedupeNodes(GRAPH, nodes, forceIndex));
	check(err === null && fk.locals.length === 0 && out.includes('in a macro or collapsed graph'),
		`tunnel graph is reported as macro or collapsed graph: ${lastLines(out)}`);

	fk = fresh();
	loopGraph(fk);
	fk.freeze();
	[, out, err] = await quiet(() => relayout.relayoutMeasured(GRAPH, new Map(), false, true));
	check(err === null && out.includes('connections unchanged'),
		`pipeline --locals run: connection and Set check (${err})`);
}

// ---------------------------------------------------------------- empty gaps and empty links
{
	const box = { w: 100, h: 60, hdr: 24, rows: [44], compact: false };
	const findings = async (fk, locals) => lint.lint(GRAPH, await nodesOf(),
		Object.fromEntries([...fk.nodes.keys()].map((id) => [id, box])), locals);
	const has = (list, text) => list.some((line) => line.includes(text));
	const pair = (xB, yB = 0) =>
	{
		const fk = fresh();
		fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
		foo(fk, 'A', xB, [], yB);
		fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
		return fk;
	};

	let fk = pair(300);
	let list = await findings(fk);
	check(has(list, 'empty gap of 200 units between K2Node_FunctionEntry_0') &&
		has(list, 'and K2Node_CallFunction_A'), `gap X: 200 units between two nodes is reported`);
	check(lint.EMPTY_GAP === 100, 'gap: the threshold is twice the layout exec gap');
	for (const [x, want] of [[150, false], [200, false], [201, true]])
	{
		list = await findings(pair(x));
		check(has(list, 'empty gap') === want,
			`gap X: nodes ${x - 100} units apart ${want ? 'are' : 'are not'} reported`);
	}
	fk = pair(0, 260);
	list = await findings(fk);
	check(has(list, 'empty vertical gap of 200 units between'), 'gap Y: 200 units inside one stack is reported');
	check(!has(await findings(pair(0, 100)), 'empty vertical gap'), 'gap Y: a 40 unit gap is not reported');
	list = await findings(pair(150, 400));
	check(!has(list, 'empty vertical gap') && !has(list, 'empty gap'),
		'gap Y: nodes in separate columns are not one stack');
	fk = pair(0, 260);
	fk.add('K2Node_Knot_0', 0, [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot', 140);
	check(!has(await findings(fk), 'empty vertical gap'), 'gap Y: a reroute node counts as filling the gap');
	fk = pair(0, 100);
	fk.add('K2Node_Knot_0', 0, [P('InputPin', 'Exec')], [P('OutputPin', 'Exec')], '|Knot', 300);
	list = await findings(fk);
	check(!has(list, 'empty vertical gap'), `gap Y: an exec-lane reroute node below a stack is not reported (${list})`);
	fk = pair(0, 100);
	fk.add('K2Node_Knot_0', 0, [P('InputPin', 'Integer')], [P('OutputPin', 'Integer')], '|Knot', 300);
	check(has(await findings(fk), 'empty vertical gap'),
		'gap Y: a data-lane reroute node below a stack is still reported');
	fk = pair(0, 100);
	fk.add('K2Node_Knot_0', 0, [P('InputPin', 'Exec')], [P('OutputPin', 'Exec')], '|Knot', 150);
	fk.add('K2Node_CallFunction_Z', 0, [P('execute', 'Exec')], [P('then', 'Exec')], 'Utilities|Foo', 500);
	list = await findings(fk);
	check(has(list, 'empty vertical gap of 340 units between K2Node_CallFunction_A (Foo) and K2Node_CallFunction_Z'),
		'gap Y: a hole between two nodes is still reported when an exec-lane reroute node lies in it');

	const rowGraph = (items) =>
	{
		const fk = fresh();
		fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
		for (const [name, x, y] of items)
		{
			foo(fk, name, x, [], y);
		}
		return fk;
	};
	const rowGaps = async (fk) => (await findings(fk)).filter((line) => line.includes('empty row gap'));
	const fillers = [['F1', 100, 200], ['F2', 200, 200]];
	list = await findings(rowGraph([['A', 300, 0], ...fillers]));
	check(!has(list, 'empty gap') && has(list, 'empty row gap of 200 units right of K2Node_FunctionEntry_0') &&
		has(list, 'before K2Node_CallFunction_A'),
		'row gap: a gap in one row is reported although lower nodes fill the X projection');
	check((await rowGaps(rowGraph([['A', 300, 0], ['B', 150, 0], ...fillers]))).length === 0,
		'row gap: a row filled by a node in between has no gap');
	check((await rowGaps(rowGraph([['A', 200, 0], ...fillers]))).length === 0,
		'row gap: exactly 100 units is not reported');
	check((await rowGaps(rowGraph([['A', 300, 65], ...fillers]))).length === 1,
		'row gap: a node 5 units below the row (within the tolerance) is in the row');
	check((await rowGaps(rowGraph([['A', 300, 69], ...fillers]))).length === 0,
		'row gap: a node 9 units below the row is not in the row');
	list = await findings(rowGraph([['A', 300, 0]]));
	check(has(list, 'empty gap of 200') && !has(list, 'empty row gap'),
		'row gap: a pair that the X projection check reported is not reported again');
	fk = rowGraph([['A', 400, 0], ...fillers]);
	fk.add('K2Node_Knot_0', 300, [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot', 20);
	list = await rowGaps(fk);
	check(list.length === 1 && list[0].includes('before K2Node_Knot_0'),
		`row gap: a reroute node ends a row gap (${list})`);
	fk = rowGraph([['A', 400, 0], ...fillers]);
	fk.add('K2Node_Knot_0', 150, [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot', 20);
	list = await rowGaps(fk);
	check(list.length === 0, `row gap: a reroute node fills a row and starts no gap (${list})`);

	fk = fresh();
	fk.add('K2Node_Knot_0', 0, [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot');
	fk.add('K2Node_Knot_1', 40, [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot');
	fk.wire('K2Node_Knot_0', 0, 'K2Node_Knot_1', 0);
	list = await findings(fk);
	check(has(list, 'reroute node has no input: K2Node_Knot_0') &&
		has(list, 'reroute node has no output: K2Node_Knot_1') &&
		has(list, 'reroute chain ends nowhere: K2Node_Knot_0'),
		`knots: dead ends are reported: ${list.filter((line) => line.includes('reroute'))}`);
	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'A', 150);
	fk.add('K2Node_CallFunction_10', 0, [P('Value')], [P('ReturnValue')], 'Math|Integer|MakeLiteralInt', 100);
	fk.add('K2Node_Knot_0', 60, [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot', 100);
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_10', 0, 'K2Node_Knot_0', 0);
	fk.wire('K2Node_Knot_0', 0, 'K2Node_CallFunction_A', 1);
	list = await findings(fk);
	check(!has(list, 'reroute') && !has(list, 'feeds nothing'), `knots: a wired reroute node and its source are fine`);

	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'A', 150);
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	fk.add('K2Node_CallFunction_10', 0, [P('Value')], [P('ReturnValue')], 'Math|Integer|MakeLiteralInt', 100);
	list = await findings(fk);
	check(has(list, 'pure node feeds nothing: K2Node_CallFunction_10'),
		'pure: a literal that feeds nothing is reported');
	check(!has(list, 'feeds nothing: K2Node_CallFunction_A') && !has(list, 'feeds nothing: K2Node_FunctionEntry_0'),
		'pure: exec nodes are not pure nodes');
	fk.wire('K2Node_CallFunction_10', 0, 'K2Node_CallFunction_A', 1);
	check(!has(await findings(fk), 'feeds nothing'), 'pure: a literal that feeds a node is fine');

	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'A', 150);
	foo(fk, 'B', 300);
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	list = await findings(fk);
	const dead = (id) => `exec node is never called, dead code (execute pin not wired): ${id}`;
	check(has(list, dead('K2Node_CallFunction_B')), 'dead code: an exec node that nothing calls is reported');
	check(!has(list, dead('K2Node_CallFunction_A')) && !has(list, dead('K2Node_FunctionEntry_0')),
		'dead code: a called node and the entry are fine');

	fk = pair(150);
	check(has(await findings(fk, ['Index']), 'unused local variable Index: no getter in the graph'),
		'locals: a local variable without getter is reported');
	fk.add('K2Node_VariableGet_0', 0, [], [P('Index')], '|GetIndex', 100);
	check(!has(await findings(fk, ['Index']), 'unused local variable'),
		'locals: a local variable with a getter is fine');
	check(!has(await findings(pair(150)), 'unused local variable'),
		'locals: without a list of locals nothing is reported');

	const runLint = (args) => new Promise((resolve) =>
	{
		const child = spawn(process.execPath, [path.join(SCRIPTS, 'graph_lint.mjs'), ...args],
			{ env: { ...process.env, UE_MCP_URL: url } });
		let output = '';
		child.stdout.on('data', (chunk) =>
		{
			output += chunk;
		});
		child.on('close', (code) => resolve([code, output]));
	});
	const geomFile = path.join(os.tmpdir(), `lint_geom_${process.pid}.json`);
	fs.writeFileSync(geomFile, JSON.stringify(Object.fromEntries(
		['K2Node_FunctionEntry_0', 'K2Node_CallFunction_A', 'K2Node_CallFunction_B'].map((id) => [id, box]))));
	fk = pair(150);
	foo(fk, 'B', 300);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	let [code, output] = await runLint([GRAPH, '--geom', geomFile]);
	check(code === 0 && output.includes('F: ok'), `lint CLI: a clean graph exits 0 (${code}) ${output.trim()}`);
	fk = pair(500);
	fk.locals.push(['Idx', 'Integer']);
	[code, output] = await runLint([GRAPH, '--geom', geomFile]);
	check(code === 1 && output.includes('empty gap of 400 units') && output.includes('unused local variable Idx'),
		`lint CLI: gap and unused local exit 1 (${code}) ${output.trim()}`);
	fs.rmSync(geomFile);
}

// ---------------------------------------------------------------- compact parameter trees
{
	const box = { w: 100, h: 60, hdr: 24, rows: [44], compact: false };
	const fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	foo(fk, 'A', 150);
	foo(fk, 'B', 300);
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	let consumer = ['K2Node_CallFunction_B', 1];
	for (let depth = 1; depth <= 4; depth++)
	{
		const id = `K2Node_CallFunction_P${depth}`;
		const leaf = `K2Node_CallFunction_Q${depth}`;
		fk.add(id, 0, [P('A'), P('B')], [P('ReturnValue')], 'Utilities|Pure');
		fk.add(leaf, 0, [], [P('ReturnValue')], 'Utilities|Leaf');
		fk.wire(id, 0, consumer[0], consumer[1]);
		fk.wire(leaf, 0, id, 1);
		consumer = [id, 0];
	}
	fk.freeze();
	const nodes = await nodesOf();
	const geometry = new Map([...nodes.keys()].map((id) => [id, box]));
	const placed = layout2.layout(nodes, geometry);
	for (const [id, position] of placed)
	{
		nodes.get(id).pos = position;
	}
	const list = lint.lint(GRAPH, nodes, Object.fromEntries(geometry));
	check(!list.some((line) => line.includes('empty row gap') || line.includes('empty gap')),
		`compact: a deep tree after a short node leaves no gap (${list})`);
	check(!list.some((line) => line.includes('overlap')), `compact: no overlapping nodes (${list})`);
	const right = (id) => placed.get(id)[0] + box.w;
	check(placed.get('K2Node_CallFunction_B')[0] >= right('K2Node_CallFunction_A') + layout2.EXEC_GAP,
		'compact: the exec node keeps the exec gap to the previous exec node');
	check(placed.get('K2Node_CallFunction_Q4')[0] < right('K2Node_CallFunction_A'),
		'compact: the parameter tree reaches under the previous exec node');
}

// ---------------------------------------------------------------- drop corridors and placed wires
{
	const box = { w: 100, h: 60, hdr: 24, rows: [44, 74, 104], compact: false };
	const tree = (fk, consumer, depth) =>
	{
		let target = consumer;
		for (let level = 1; level <= depth; level++)
		{
			const id = `K2Node_CallFunction_P${level}`;
			const leaf = `K2Node_CallFunction_Q${level}`;
			fk.add(id, 0, [P('A'), P('B')], [P('ReturnValue')], 'Utilities|Pure');
			fk.add(leaf, 0, [], [P('ReturnValue')], 'Utilities|Leaf');
			fk.wire(id, 0, target[0], target[1]);
			fk.wire(leaf, 0, id, 1);
			target = [id, 0];
		}
	};
	const geometryOf = (fk) => new Map([...fk.nodes.keys()].map((id) => [id, box]));

	let fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_CallFunction_L', 0, [P('execute', 'Exec')], [P('LoopBody', 'Exec'), P('Completed', 'Exec')],
		'Utilities|Loop');
	foo(fk, 'B', 0);
	fk.add('K2Node_FunctionResult_0', 0, [P('execute', 'Exec')], [], '|Return');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_L', 0);
	fk.wire('K2Node_CallFunction_L', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_CallFunction_L', 1, 'K2Node_FunctionResult_0', 0);
	tree(fk, ['K2Node_CallFunction_B', 1], 4);
	fk.freeze();
	let nodes = await nodesOf();
	let placed = layout2.layout(nodes, geometryOf(fk));
	const loopRight = placed.get('K2Node_CallFunction_L')[0] + box.w;
	const strip = loopRight + layout2.LANE_DROP + 2 * layout2.KNOT_HALF + 8;
	const inside = [...placed].filter(([id, [x, y]]) => !id.includes('_L') && !id.includes('Result') &&
		!id.includes('Entry') && x < strip && x + box.w > loopRight &&
		y + box.h > placed.get('K2Node_CallFunction_L')[1] + 74);
	check(inside.length === 0, `corridor: nothing stands in the drop strip (${inside.map(([id]) => id)})`);
	const [, , error] = await quiet(() => relayout.relayoutMeasured(GRAPH, geometryOf(fk), false, false));
	check(error === null && countOf(fk, 'K2Node_Knot') >= 1,
		`corridor: the drop knot is created (${error}, ${countOf(fk, 'K2Node_Knot')} knots)`);

	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec'), P('One'), P('Two')], '|F');
	foo(fk, 'A', 0, [P('V2')]);
	foo(fk, 'B', 0);
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_FunctionEntry_0', 2, 'K2Node_CallFunction_A', 2);
	tree(fk, ['K2Node_CallFunction_B', 1], 4);
	fk.freeze();
	nodes = await nodesOf();
	placed = layout2.layout(nodes, geometryOf(fk));
	for (const [id, position] of placed)
	{
		nodes.get(id).pos = position;
	}
	const list = lint.lint(GRAPH, nodes, Object.fromEntries(geometryOf(fk)));
	check(!list.some((line) => line.includes('passes through') || line.includes('overlap')),
		`wires: no node stands on a placed wire (${list})`);
	const entry = placed.get('K2Node_FunctionEntry_0');
	const wireEnd = placed.get('K2Node_CallFunction_A')[0];
	check(placed.get('K2Node_CallFunction_Q4')[0] >= entry[0] + box.w, 'wires: the tree is not left of the source');
	check(wireEnd > entry[0] + box.w, 'wires: a wire between placed nodes exists');
}

// ---------------------------------------------------------------- entry column, Return column, cache, level check
{
	const box = { w: 100, h: 60, hdr: 24, rows: [44, 74, 104], compact: false };
	const geometryOf = (fk) => new Map([...fk.nodes.keys()].map((id) => [id, box]));
	const treeAt = (fk, consumer, depth) =>
	{
		let target = consumer;
		for (let level = 1; level <= depth; level++)
		{
			const id = `K2Node_CallFunction_P${level}`;
			const leaf = `K2Node_CallFunction_Q${level}`;
			fk.add(id, 0, [P('A'), P('B')], [P('ReturnValue')], 'Utilities|Pure');
			fk.add(leaf, 0, [], [P('ReturnValue')], 'Utilities|Leaf');
			fk.wire(id, 0, target[0], target[1]);
			fk.wire(leaf, 0, id, 1);
			target = [id, 0];
		}
	};

	// A: the entry column keeps the position of the entry, nothing stands left of it
	let fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 300, [], [P('then', 'Exec')], '|F', 120);
	foo(fk, 'A', 600, [], 120);
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	treeAt(fk, ['K2Node_CallFunction_A', 1], 4);
	fk.freeze();
	let placed = layout2.layout(await nodesOf(), geometryOf(fk));
	check(placed.get('K2Node_FunctionEntry_0').join() === '300,120',
		`entry column: the entry stays at its origin (${placed.get('K2Node_FunctionEntry_0')})`);
	check([...placed.values()].every(([x]) => x >= 300), 'entry column: no node stands left of the column');

	fk = fresh();
	const eventOuts = () => [P('OutputDelegate', 'Delegate'), P('then', 'Exec')];
	fk.add('K2Node_Event_5', -640, [], eventOuts(), 'AddEvent|EventBeginPlay', -224);
	fk.add('K2Node_CustomEvent_0', 0, [], eventOuts(), 'AddEvent|Custom|TestSort', 0);
	foo(fk, 'A', 0, [], -224);
	foo(fk, 'B', 300, [], 0);
	fk.wire('K2Node_Event_5', 1, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CustomEvent_0', 1, 'K2Node_CallFunction_B', 0);
	fk.freeze();
	placed = layout2.layout(await nodesOf(), geometryOf(fk));
	check(placed.get('K2Node_Event_5')[0] === -640 && placed.get('K2Node_CustomEvent_0')[0] === -640 &&
		placed.get('K2Node_Event_5')[1] === -224 && placed.get('K2Node_CustomEvent_0')[1] > -224,
		`event graph: BeginPlay and a custom event share one column (${[...placed].slice(0, 2)})`);

	// B: a Return of a side output stands in the drop column, not right of the whole graph
	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_CallFunction_L', 0, [P('execute', 'Exec')], [P('LoopBody', 'Exec'), P('Completed', 'Exec')],
		'Utilities|Loop');
	foo(fk, 'B', 0);
	fk.add('K2Node_FunctionResult_0', 0, [P('execute', 'Exec')], [], '|ReturnNode');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_L', 0);
	fk.wire('K2Node_CallFunction_L', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_CallFunction_L', 1, 'K2Node_FunctionResult_0', 0);
	treeAt(fk, ['K2Node_CallFunction_B', 1], 4);
	fk.freeze();
	placed = layout2.layout(await nodesOf(), geometryOf(fk));
	const loopRight = placed.get('K2Node_CallFunction_L')[0] + box.w;
	const dropColumn = loopRight + layout2.LANE_DROP + 2 * layout2.KNOT_HALF + layout2.EXEC_GAP;
	const others = [...placed].filter(([id]) => !id.includes('Result'));
	const graphRight = Math.max(...others.map(([, [x]]) => x + box.w));
	check(placed.get('K2Node_FunctionResult_0')[0] === dropColumn && dropColumn < graphRight,
		`return column: x ${placed.get('K2Node_FunctionResult_0')[0]} = ${dropColumn}, graph right ${graphRight}`);
	check(placed.get('K2Node_FunctionResult_0')[1] >= Math.max(...others.map(([, [, y]]) => y + box.h)),
		'return column: the Return stays below every other node');

	// C: the cache
	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	const literalType = 'Math|Integer|MakeLiteralInt';
	fk.add('K2Node_CallFunction_M', 0, [P('Value', 'Integer', '7')], [P('ReturnValue')], literalType);
	fk.add('K2Node_CallFunction_N', 0, [P('Value', 'Integer', '7')], [P('ReturnValue')], literalType);
	fk.add('K2Node_CallFunction_O', 0, [P('Value', 'Integer', '123456789012')], [P('ReturnValue')], literalType);
	fk.add('K2Node_CallFunction_Z', 0, [P('Value', 'Integer', '7')], [P('Other')], 'Math|Integer|Other');
	fk.freeze();
	const nodes = await nodesOf();
	const cacheFile = path.join(os.tmpdir(), `geom_cache_${process.pid}.json`);
	let cache = new geomModule.GeomCache(cacheFile);
	cache.learn(nodes.get('K2Node_CallFunction_M'), { w: 219, h: 66, hdr: 26, rows: [46], compact: false });
	cache.save();
	cache = new geomModule.GeomCache(cacheFile);
	check(cache.size === 1, 'cache: one signature after a save and a reload');
	const entryBox = { w: 130, h: 90, hdr: 26, rows: [46], compact: false };
	const measuredBoxes = new Map([['K2Node_FunctionEntry_0', entryBox]]);
	const [resolved, guessed] = geomModule.resolveGeometry(nodes, measuredBoxes, cache);
	check(resolved.get('K2Node_FunctionEntry_0').w === 130, 'cache: measured geometry by id comes first');
	check(resolved.get('K2Node_CallFunction_N').w === 219 && resolved.get('K2Node_CallFunction_N').h === 66,
		'cache: same signature and same defaults take the cached width');
	check(resolved.get('K2Node_CallFunction_O').w === Math.max(219, model.width(nodes.get('K2Node_CallFunction_O'))) &&
		resolved.get('K2Node_CallFunction_O').h === 66 && resolved.get('K2Node_CallFunction_O').w > 219,
		`cache: other defaults take max(cached, estimate) (${resolved.get('K2Node_CallFunction_O').w})`);
	check(guessed.join() === 'K2Node_CallFunction_Z', `cache: another signature stays estimated (${guessed})`);
	fs.rmSync(cacheFile);

	// a tree whose input comes from the output of the previous exec node stays right of that node
	fk = fresh();
	fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
	fk.add('K2Node_CallFunction_A', 0, [P('execute', 'Exec')], [P('then', 'Exec'), P('Sorted')], 'Utilities|Foo');
	foo(fk, 'B', 0);
	fk.add('K2Node_CallFunction_J', 0, [P('Source')], [P('ReturnValue')], 'Utilities|Pure');
	fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
	fk.wire('K2Node_CallFunction_A', 0, 'K2Node_CallFunction_B', 0);
	fk.wire('K2Node_CallFunction_A', 1, 'K2Node_CallFunction_J', 0);
	fk.wire('K2Node_CallFunction_J', 0, 'K2Node_CallFunction_B', 1);
	fk.freeze();
	placed = layout2.layout(await nodesOf(), geometryOf(fk));
	check(placed.get('K2Node_CallFunction_J')[0] >= placed.get('K2Node_CallFunction_A')[0] + box.w,
		`source column: a tree node stands right of its source (${placed.get('K2Node_CallFunction_J')})`);

	// D: the level check
	const levelGraph = (yB) =>
	{
		const fk = fresh();
		fk.add('K2Node_FunctionEntry_0', 0, [], [P('then', 'Exec')], '|F');
		foo(fk, 'A', 300, [], yB);
		fk.wire('K2Node_FunctionEntry_0', 0, 'K2Node_CallFunction_A', 0);
		return fk;
	};
	const level = async (fk, ids) => lint.lint(GRAPH, await nodesOf(), Object.fromEntries(ids.map((id) => [id, box])));
	let list = await level(levelGraph(30), ['K2Node_FunctionEntry_0', 'K2Node_CallFunction_A']);
	check(list.includes('exec wire not level: K2Node_FunctionEntry_0.then -> K2Node_CallFunction_A dy -30'),
		`level: an uneven exec wire is found (${list})`);
	list = await level(levelGraph(2), ['K2Node_FunctionEntry_0', 'K2Node_CallFunction_A']);
	check(!list.some((line) => line.includes('not level')), 'level: 2 units are within the tolerance');
	list = await level(levelGraph(30), ['K2Node_FunctionEntry_0']);
	check(!list.some((line) => line.includes('not level')) &&
		list.notes.includes('estimated geometry: 1 nodes (K2Node_CallFunction_A)') &&
		list.notes.includes('exec wires unchecked: 1'),
		`level: an estimated node leaves its wire unchecked (${list.notes})`);
}

server.close();
process.stdout.write(`\n${count} checks, ${failures.length} failure(s)\n`);
process.exit(failures.length > 0 ? 1 : 0);
