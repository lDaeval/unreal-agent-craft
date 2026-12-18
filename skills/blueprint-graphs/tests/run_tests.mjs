import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { Fake, GRAPH, I, O, P, startServer } from './fake_editor.mjs';

const SCRIPTS = process.env.SCRIPTS ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const { server, state, url } = await startServer();
process.env.UE_MCP_URL = url;
const base = pathToFileURL(`${SCRIPTS}/`).href;
const dedupe = await import(`${base}dedupe.mjs`);
const knots = await import(`${base}knots.mjs`);
const relayout = await import(`${base}relayout.mjs`);
const lint = await import(`${base}graph_lint.mjs`);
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

function foo(fk, name, x, extra = [])
{
	fk.add(`K2Node_CallFunction_${name}`, x, [P('execute', 'Exec'), P('V'), ...extra], [P('then', 'Exec')],
		'Utilities|Foo');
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

server.close();
process.stdout.write(`\n${count} checks, ${failures.length} failure(s)\n`);
process.exit(failures.length > 0 ? 1 : 0);
