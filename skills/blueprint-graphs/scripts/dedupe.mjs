// Gives every far consumer of a cheap pure node (getter, literal, operator, array item, math or string call) its own
// copy of the node and of its cheap input chain. Every consumer of a pure node runs it again anyway, so the copies
// change no behaviour; they only keep a wire from running across the graph.
//
// Usage: node dedupe.mjs <graph path> [<graph path> ...] [--dry] [--locals]
// A graph path looks like /Game/Folder/BP_Name.BP_Name:FunctionName. Reroute nodes are removed first. Run relayout.mjs
// afterwards. A pure node that is not cheap and feeds far consumers is only reported: keep its result in a local
// variable. A node that reads a clock or a random stream, or takes an input by reference, is never copied.
// --locals does that for the outputs of impure nodes (a loop Index, a call result) that feed 2 or more consumer nodes
// far apart, in a function graph: a local variable of the function, one Set after the exec output that makes the value
// valid, one getter next to every consumer. The Set must run before every consumer on every path: otherwise the output
// is left as it is and the reason is printed. An event graph, a macro or a collapsed graph never gets a variable; it
// is only reported.
// Every write is checked (an error reply raises), and the set of connections before and after is compared.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpError } from '../../../mcp/ue_mcp.mjs';
import {
	hasExec, isExec, load, pinRef, shortOf, width, write,
} from './graph_model.mjs';
import { KNOT_DISTANCE, isCheap, isKnot } from './graph_lint.mjs';
import * as knots from './knots.mjs';
import { repr, sortedBy, startsWithAny, takeSwitch } from './graph_util.mjs';

const OPERATOR_NODES = ['K2Node_PromotableOperator', 'K2Node_CommutativeAssociativeBinaryOperator'];
const LOCAL_TYPES = {
	Integer: 'int', Boolean: 'bool', Float: 'float', 'Float (single-precision)': 'float',
	'Float (double-precision)': 'float', Byte: 'byte', String: 'string', Name: 'name', Text: 'text',
};
const OPERATOR_IDS = {
	'+': 'Add', '-': 'Subtract', '*': 'Multiply', '/': 'Divide', '==': 'Equal(==)', '!=': 'NotEqual(!=)',
	'<': 'Less(<)', '<=': 'LessEqual(<=)', '>': 'Greater(>)', '>=': 'GreaterEqual(>=)',
};

// What the pipeline added, for the connection check and the geometry: copies (copy id -> original id), getters of a
// local variable or function input (getter id -> [node id, output index]), the Set nodes of local variables (Set id ->
// [node id, output index] of the value it stores), and templates (new node id -> id of a node of the same type) for
// the geometry only.
export class Mapping
{
	constructor()
	{
		this.copies = new Map();
		this.getters = new Map();
		this.setters = new Map();
		this.templates = new Map();
	}

	geometryAlias()
	{
		return new Map([...this.templates, ...this.copies]);
	}
}

function isToolError(error)
{
	return error instanceof McpError;
}

// Candidate type ids for create_node, best first.
async function typeIdsFor(graph, node)
{
	const last = node.type.split('|').at(-1);
	const found = await write('find_node_types', { graph, type_id_filter: last, context_pins: [] });
	let exact = found.filter((id) => id.split('|').at(-1) === last);
	if (node.id.startsWith('K2Node_VariableGet'))
	{
		exact = exact.filter((id) => id.startsWith('Variables|'));
	}
	if (exact.length > 1)
	{
		// A static library function and a member function can share a name: the original's Target pin tells.
		const hasSelf = node.ins.some((pin) => pin.name === 'self');
		const narrowed = exact.filter((id) => id.includes('Library') !== hasSelf);
		exact = narrowed.length > 0 ? narrowed : exact;
	}
	const first = node.id.startsWith('K2Node_VariableGet') ? [] : [node.type];
	if (startsWithAny(node.id, OPERATOR_NODES))
	{
		// An operator reads back as "Math|Integer|int+int" but is created from its generic Utilities|Operators entry.
		const symbol = />=|<=|==|!=|[-+*/<>]/.exec(last);
		return symbol ? [`Utilities|Operators|${OPERATOR_IDS[symbol[0]]}`] : [];
	}
	return [...first, ...exact.filter((id) => !first.includes(id))];
}

// [output index, consumer id, input index] of every data wire that leaves node id.
function outLinks(nodes, id)
{
	const result = [];
	nodes.get(id).outs.forEach((pin, outIndex) =>
	{
		if (isExec(pin))
		{
			return;
		}
		for (const connected of pin.connected_pins)
		{
			const target = shortOf(connected.node);
			if (nodes.has(target))
			{
				result.push([outIndex, target, connected.index_id]);
			}
		}
	});
	return result;
}

// Several consumer nodes that sit far apart. Positions that the layout is about to replace are not trusted: then every
// consumer node of its own counts as far.
function isFar(nodes, id, links, trustPositions)
{
	if (new Set(links.map(([, target]) => target)).size < 2)
	{
		return false;
	}
	if (!trustPositions)
	{
		return true;
	}
	const xs = links.map(([, target]) => nodes.get(target).pos[0]);
	const right = nodes.get(id).pos[0] + width(nodes.get(id));
	return Math.max(...xs) - Math.min(...xs) > KNOT_DISTANCE || Math.max(...xs) - right > KNOT_DISTANCE;
}

function nodeRefPin(nodeRef, direction, index)
{
	return pinRef({ refPath: nodeRef }, index, direction);
}

export function link(nodes, a, outIndex, b, inIndex)
{
	nodes.get(a).outs[outIndex].connected_pins.push(
		{ direction: 'EGPD_Input', index_id: inIndex, node: { refPath: nodes.get(b).ref } });
	nodes.get(b).ins[inIndex].connected_pins.push(
		{ direction: 'EGPD_Output', index_id: outIndex, node: { refPath: nodes.get(a).ref } });
}

export function unlink(nodes, a, outIndex, b, inIndex)
{
	const out = nodes.get(a).outs[outIndex];
	out.connected_pins = out.connected_pins.filter((c) => !(shortOf(c.node) === b && c.index_id === inIndex));
	const input = nodes.get(b).ins[inIndex];
	input.connected_pins = input.connected_pins.filter((c) => !(shortOf(c.node) === a && c.index_id === outIndex));
}

class Copier
{
	constructor(graph, nodes, dry, mapping)
	{
		this.graph = graph;
		this.nodes = nodes;
		this.dry = dry;
		this.serial = new Map();
		this.reason = '';
		this.copies = mapping.copies;
	}

	async read(ref)
	{
		return (await write('get_node_infos', { nodes: [ref] }))[0];
	}

	// A text when the new node does not have the pins of the original; checked before any wire is made.
	shapeProblem(original, info)
	{
		for (const [side, mine, theirs] of [['input', info.input_pins, original.ins],
			['output', info.output_pins, original.outs]])
		{
			if (mine.length !== theirs.length)
			{
				return `the new node has ${mine.length} ${side} pins, the original ${theirs.length}`;
			}
		}
		return null;
	}

	// Creates a node of the same type as original. Returns [id, ref] or null; this.reason says why not.
	async create(original, pos)
	{
		this.reason = 'no node type of that name';
		if (this.dry)
		{
			const count = (this.serial.get(original.id) ?? 0) + 1;
			this.serial.set(original.id, count);
			const id = `${original.id}_copy${count}`;
			return [id, { refPath: `${this.graph}.${id}` }];
		}
		for (const typeId of await typeIdsFor(this.graph, original))
		{
			let ref;
			try
			{
				ref = await write('create_node', { graph: this.graph, type_id: typeId, pos: { x: pos[0], y: pos[1] } });
			}
			catch (error)
			{
				if (!isToolError(error))
				{
					throw error;
				}
				continue;
			}
			let info;
			try
			{
				info = await this.read(ref);
			}
			catch (error)
			{
				if (!isToolError(error))
				{
					throw error;
				}
				await write('delete_node', { node: ref });
				continue;
			}
			const family = (id) => id.replace(/_[^_]*$/, '');
			const same = info.type_id === original.type ||
				(startsWithAny(original.id, OPERATOR_NODES) && family(shortOf(ref)) === family(original.id));
			const problem = (same ? null : `the new node is ${info.type_id}, not ${original.type}`) ||
				this.shapeProblem(original, info);
			if (!problem)
			{
				return [shortOf(ref), ref];
			}
			this.reason = problem;
			await write('delete_node', { node: ref });
		}
		return null;
	}

	async wire(sourceRef, outIndex, targetRef, inIndex)
	{
		if (!this.dry)
		{
			await write('connect_pins', {
				output_pin: pinRef(sourceRef, outIndex, 'EGPD_Output'),
				input_pin: pinRef(targetRef, inIndex, 'EGPD_Input'),
			});
		}
	}

	async checkTypes(original, ref)
	{
		const info = await this.read(ref);
		const sides = [['in', info.input_pins, original.ins], ['out', info.output_pins, original.outs]];
		if (info.type_id !== original.type)
		{
			return `the node reads back as ${info.type_id}, not ${original.type}`;
		}
		for (const [side, mine, theirs] of sides)
		{
			if (mine.length !== theirs.length)
			{
				return `${side} pin count differs`;
			}
			for (let k = 0; k < mine.length; k++)
			{
				if (mine[k].type_id !== theirs[k].type_id || mine[k].type_id.includes('ildcard'))
				{
					return `pin ${mine[k].name} is ${mine[k].type_id}, was ${theirs[k].type_id}`;
				}
			}
		}
		return null;
	}

	// Sets the default of every unconnected input that differs from the original (an empty text too) and reads it back.
	// Returns a problem text or null.
	async copyDefaults(original, ref)
	{
		let mine = (await this.read(ref)).input_pins;
		const changed = [];
		for (let ii = 0; ii < original.ins.length; ii++)
		{
			const pin = original.ins[ii];
			const want = pin.value === null || pin.value === undefined ? '' : pin.value;
			if (isExec(pin) || pin.connected_pins.length > 0 || mine[ii].value === want)
			{
				continue;
			}
			await write('set_pin_value', { pin: { direction: 'EGPD_Input', index_id: ii, node: ref }, value: want });
			changed.push([ii, want]);
		}
		if (changed.length > 0)
		{
			mine = (await this.read(ref)).input_pins;
		}
		for (const [ii, want] of changed)
		{
			if (mine[ii].value !== want)
			{
				return `default of pin ${mine[ii].name} is ${repr(mine[ii].value)}, wanted ${repr(want)}`;
			}
		}
		return null;
	}

	// Creates a copy of node src and, below it, a fresh copy of its whole cheap input tree. Inputs that are not cheap
	// are wired from the same original source pin. Returns the record of the copy or null when it failed; every
	// created node is appended to made.
	async build(src, pos, made)
	{
		const original = this.nodes.get(src);
		const created = await this.create(original, pos);
		if (!created)
		{
			console.log(`  cannot copy ${src} (${original.type}): ${this.reason}`);
			return null;
		}
		const [id, ref] = created;
		const record = { id, ref, orig: src, inputs: [], pos };
		made.push(record);
		for (let ii = 0; ii < original.ins.length; ii++)
		{
			const pin = original.ins[ii];
			if (isExec(pin) || pin.connected_pins.length === 0)
			{
				continue;
			}
			const connected = pin.connected_pins[0];
			const source = shortOf(connected.node);
			if (this.nodes.has(source) && isCheap(this.nodes.get(source)))
			{
				const sub = await this.build(source, [pos[0] - 40, pos[1] + 40 * made.length], made);
				if (!sub)
				{
					return null;
				}
				await this.wire(sub.ref, connected.index_id, ref, ii);
				record.inputs.push([ii, sub.id, connected.index_id]);
			}
			else
			{
				await this.wire(connected.node, connected.index_id, ref, ii);
				record.inputs.push([ii, source, connected.index_id]);
			}
		}
		if (!this.dry)
		{
			const problem = (await this.copyDefaults(original, ref)) || (await this.checkTypes(original, ref));
			if (problem)
			{
				console.log(`  copy of ${src} failed (${problem})`);
				return null;
			}
		}
		return record;
	}

	async discard(made)
	{
		if (!this.dry)
		{
			for (const record of made)
			{
				try
				{
					await write('delete_node', { node: record.ref });
				}
				catch (error)
				{
					if (!isToolError(error))
					{
						throw error;
					}
					console.log(`  could not remove ${record.id}: ${error.message}`);
				}
			}
		}
	}

	// Puts the created copies into the node map.
	commit(made)
	{
		for (const record of made)
		{
			const original = this.nodes.get(record.orig);
			const copy = {
				...original,
				id: record.id,
				ref: record.ref.refPath,
				ins: structuredClone(original.ins),
				outs: structuredClone(original.outs),
				pos: record.pos,
			};
			for (const pin of [...copy.ins, ...copy.outs])
			{
				pin.connected_pins = [];
			}
			this.nodes.set(copy.id, copy);
			this.copies.set(copy.id, this.copies.get(record.orig) ?? record.orig);
		}
		for (const record of made)
		{
			for (const [ii, source, outIndex] of record.inputs)
			{
				link(this.nodes, source, outIndex, record.id, ii);
			}
		}
	}

	async process(id, done, trustPositions)
	{
		if (done.has(id))
		{
			return;
		}
		done.add(id);
		const node = this.nodes.get(id);
		for (const [, target] of outLinks(this.nodes, id))
		{
			if (isCheap(this.nodes.get(target)))
			{
				await this.process(target, done, trustPositions);
			}
		}
		const links = outLinks(this.nodes, id);
		if (!isFar(this.nodes, id, links, trustPositions))
		{
			return;
		}
		const groups = new Map();
		for (const [outIndex, target, inIndex] of links)
		{
			if (!groups.has(target))
			{
				groups.set(target, []);
			}
			groups.get(target).push([outIndex, inIndex]);
		}
		const order = sortedBy(groups.keys(), (target) => this.nodes.get(target).pos[0]);
		console.log(`  ${id} feeds ${order.length} consumers`);
		for (let step = 1; step < order.length; step++)
		{
			const target = order[step];
			const made = [];
			const at = [node.pos[0], node.pos[1] + 60 * step];
			let record = null;
			try
			{
				record = await this.build(id, at, made);
			}
			catch (error)
			{
				if (!isToolError(error))
				{
					throw error;
				}
				console.log(`  cannot copy ${id}: ${error.message}`);
			}
			if (!record)
			{
				await this.discard(made);
				continue;
			}
			const extra = made.length === 1 ? '' : ` (with ${made.length - 1} input node(s))`;
			console.log(`    copy for ${target}${extra}`);
			this.commit(made);
			for (const [outIndex, inIndex] of groups.get(target))
			{
				await this.wire({ refPath: this.nodes.get(record.id).ref }, outIndex,
					{ refPath: this.nodes.get(target).ref }, inIndex);
				unlink(this.nodes, id, outIndex, target, inIndex);
				link(this.nodes, record.id, outIndex, target, inIndex);
			}
		}
	}

	async run(trustPositions)
	{
		const done = new Set();
		for (const id of [...this.nodes.keys()])
		{
			if (isCheap(this.nodes.get(id)) && !done.has(id))
			{
				await this.process(id, done, trustPositions);
			}
		}
	}
}

function pascal(name)
{
	const words = name.split(/[^0-9A-Za-z]+/).filter(Boolean);
	const joined = words.map((word) => word[0].toUpperCase() + word.slice(1)).join('');
	return /^[A-Za-z]/.test(joined) ? joined : `Value${joined}`;
}

// [type name, container] that add_variable takes for a pin type, or null.
function variableType(typeId)
{
	if (typeId.startsWith('Array of '))
	{
		const base = typeId.slice('Array of '.length).replace(/s+$/, '');
		return base in LOCAL_TYPES ? [LOCAL_TYPES[base], 'ARRAY'] : null;
	}
	return typeId in LOCAL_TYPES ? [LOCAL_TYPES[typeId], null] : null;
}

function firstPin(pins, wantExec)
{
	return pins.findIndex((pin) => isExec(pin) === wantExec);
}

// Keeps the value of an output that cannot be copied (a loop Index, the result of an impure call) in a local variable
// of the function, so that every consumer reads its own getter instead of a long wire.
class Locals
{
	constructor(graph, nodes, dry, mapping)
	{
		this.graph = graph;
		this.nodes = nodes;
		this.dry = dry;
		this.mapping = mapping;
		this.blueprint = { refPath: graph.split(':')[0] };
		this.graphRef = { refPath: graph };
		const entry = [...nodes.keys()].find((id) => id.startsWith('K2Node_FunctionEntry'));
		if (entry)
		{
			this.kind = 'function';
		}
		else
		{
			this.kind = [...nodes.keys()].some((id) => id.startsWith('K2Node_Tunnel')) ? 'macro' : 'event';
		}
		this.taken = new Set();
		this.serial = 0;
	}

	// The impure nodes that run the node id: itself, or the impure consumers behind a pure chain.
	owners(id)
	{
		if (hasExec(this.nodes.get(id)))
		{
			return new Set([id]);
		}
		const found = new Set();
		for (const [, consumer] of outLinks(this.nodes, id))
		{
			for (const owner of this.owners(consumer))
			{
				found.add(owner);
			}
		}
		return found;
	}

	execReach(id, outIndex)
	{
		const seen = new Set();
		const todo = this.nodes.get(id).outs[outIndex].connected_pins.map((c) => shortOf(c.node));
		while (todo.length > 0)
		{
			const current = todo.pop();
			if (seen.has(current) || !this.nodes.has(current))
			{
				continue;
			}
			seen.add(current);
			for (const pin of this.nodes.get(current).outs)
			{
				if (isExec(pin))
				{
					todo.push(...pin.connected_pins.map((c) => shortOf(c.node)));
				}
			}
		}
		return seen;
	}

	// Every node that runs after node id through any exec output.
	execClosure(id)
	{
		const seen = new Set();
		this.nodes.get(id).outs.forEach((pin, outIndex) =>
		{
			if (isExec(pin))
			{
				for (const reached of this.execReach(id, outIndex))
				{
					seen.add(reached);
				}
			}
		});
		return seen;
	}

	// A text when a node behind exec output k of node id that leads to a consumer can also be entered without passing
	// that output.
	enteredFromOutside(id, k, reach, owners)
	{
		const target = shortOf(this.nodes.get(id).outs[k].connected_pins[0].node);
		for (const r of [...reach].filter((x) => x !== id).sort())
		{
			if (!owners.has(r) && ![...this.execClosure(r)].some((reached) => owners.has(reached)))
			{
				continue;
			}
			for (const pin of this.nodes.get(r).ins)
			{
				for (const connected of isExec(pin) ? pin.connected_pins : [])
				{
					const q = shortOf(connected.node);
					if ((q === id && connected.index_id === k && r === target) || (q !== id && reach.has(q)))
					{
						continue;
					}
					return `${r} is also entered from ${q}, so a Set after ${id}.${this.nodes.get(id).outs[k].name} ` +
						'would not always run before it';
				}
			}
		}
		return null;
	}

	// [exec output index, null] of node id where a Set runs before every owner on every path, else [null, why].
	placement(id, owners)
	{
		let why = `no exec output of ${id} is followed by every consumer`;
		const outs = this.nodes.get(id).outs;
		for (let k = 0; k < outs.length; k++)
		{
			if (!(isExec(outs[k]) && outs[k].connected_pins.length > 0))
			{
				continue;
			}
			const reach = this.execReach(id, k);
			if (![...owners].every((owner) => reach.has(owner)))
			{
				continue;
			}
			const problem = this.enteredFromOutside(id, k, reach, owners);
			if (problem === null)
			{
				return [k, null];
			}
			why = problem;
		}
		return [null, why];
	}

	candidates(trustPositions, forced)
	{
		const result = [];
		for (const [id, node] of [...this.nodes])
		{
			if (!hasExec(node) || isKnot(id) || startsWithAny(id, ['K2Node_FunctionEntry', 'K2Node_VariableSet']))
			{
				continue;
			}
			node.outs.forEach((pin, outIndex) =>
			{
				if (isExec(pin) || pin.type_id.includes('Delegate'))
				{
					return;
				}
				const links = outLinks(this.nodes, id).filter((entry) => entry[0] === outIndex);
				const isForced = forced.has(`${id}\u0001${outIndex}`);
				if (new Set(links.map(([, target]) => target)).size < 2)
				{
					if (isForced && links.length > 0)
					{
						console.log(`  ${id}.${pin.name} has one far consumer and no lane: kept direct ` +
							'(a local variable needs 2 or more consumers)');
					}
					return;
				}
				if (isForced || (trustPositions && isFar(this.nodes, id, links, true)))
				{
					result.push([id, outIndex, links]);
				}
			});
		}
		return result;
	}

	localNames()
	{
		return write('list_variables', { blueprint: this.blueprint, graph: this.graphRef });
	}

	async freeName(base)
	{
		const taken = new Set(this.taken);
		for (const name of await write('list_variables', { blueprint: this.blueprint }))
		{
			taken.add(name);
		}
		for (const name of await this.localNames())
		{
			taken.add(name);
		}
		for (const [id, node] of this.nodes)
		{
			if (startsWithAny(id, ['K2Node_FunctionEntry', 'K2Node_FunctionResult']))
			{
				for (const pin of [...node.ins, ...node.outs])
				{
					if (!isExec(pin))
					{
						taken.add(pin.name);
					}
				}
			}
		}
		let name = base;
		let k = 1;
		while (taken.has(name))
		{
			k++;
			name = `${base}${k}`;
		}
		this.taken.add(name);
		return name;
	}

	async typeIds(prefix, name)
	{
		const want = prefix + name;
		const found = await write('find_node_types', { graph: this.graph, type_id_filter: want, context_pins: [] });
		const exact = found.filter((id) => id.split('|').at(-1) === want && id.startsWith('Variables|'));
		const categories = ['Default', 'Local Variables', 'LocalVariables'];
		const guesses = categories.map((category) => `Variables|${category}|${want}`);
		return [...exact, ...guesses.filter((guess) => !exact.includes(guess))];
	}

	// A Set or Get node of the local variable, read back from the editor, so that its type and pins are the real ones;
	// a dry run has no editor and uses the pins that the editor reports for such nodes. null on failure. Every node
	// made goes on the undo list at once.
	async make(prefix, name, typeId, pos, undo)
	{
		const kind = `K2Node_Variable${prefix}`;
		if (this.dry)
		{
			const pin = (pinName, pinType) => ({ name: pinName, type_id: pinType, value: '', connected_pins: [] });
			this.serial++;
			const id = `${kind}_local${this.serial}`;
			let ins = [];
			let outs = [pin(name, typeId)];
			if (prefix === 'Set')
			{
				ins = [pin('execute', 'Exec'), pin(name, typeId)];
				outs = [pin('then', 'Exec'), pin('Output_Get', typeId)];
			}
			return { id, ref: `${this.graph}.${id}`, type: `|${prefix}${name}`, ins, outs, pos };
		}
		for (const candidate of await this.typeIds(prefix, name))
		{
			let ref;
			try
			{
				const at = { x: pos[0], y: pos[1] };
				ref = await write('create_node', { graph: this.graph, type_id: candidate, pos: at });
			}
			catch (error)
			{
				if (!isToolError(error))
				{
					throw error;
				}
				continue;
			}
			undo.push(['delete_node', { node: ref }]);
			const info = (await write('get_node_infos', { nodes: [ref] }))[0];
			const pins = [...info.input_pins, ...info.output_pins].map((pin) => pin.name);
			if (shortOf(ref).startsWith(kind) && pins.includes(name) && !pins.includes('self'))
			{
				return {
					id: shortOf(ref),
					ref: ref.refPath,
					type: info.type_id,
					ins: info.input_pins,
					outs: info.output_pins,
					pos,
				};
			}
			await write('delete_node', { node: ref });
		}
		return null;
	}

	// Adds the local variable. The remove step goes on the undo list right after the write. The editor renames a
	// clashing name silently, so the new names are read back: anything but exactly `name` goes on the undo list too and
	// stops the run.
	async addVariable(name, variable, undo)
	{
		const args = { blueprint: this.blueprint, name, type_name: variable[0], graph: this.graphRef };
		if (variable[1])
		{
			args.container_type = variable[1];
		}
		const members = new Set(await write('list_variables', { blueprint: this.blueprint }));
		const localsBefore = new Set(await this.localNames());
		await write('add_variable', args);
		undo.push(['remove_variable', { blueprint: this.blueprint, name, graph: this.graphRef }]);
		const membersAfter = await write('list_variables', { blueprint: this.blueprint });
		const newMembers = membersAfter.filter((n) => !members.has(n));
		const newLocals = (await this.localNames()).filter((n) => !localsBefore.has(n));
		for (const member of newMembers)
		{
			undo.push(['remove_variable', { blueprint: this.blueprint, name: member }]);
		}
		for (const local of newLocals.filter((n) => n !== name))
		{
			undo.push(['remove_variable', { blueprint: this.blueprint, name: local, graph: this.graphRef }]);
		}
		if (newMembers.length > 0 || !(newLocals.length === 1 && newLocals[0] === name))
		{
			const listed = (names) => `[${names.sort().map(repr).join(', ')}]`;
			throw new McpError(`variable ${name} did not become a local variable of ${this.graph} (new members: ` +
				`${listed(newMembers)}, new locals: ${listed(newLocals)})`, 'tool');
		}
	}

	async localize(id, outIndex, links)
	{
		const source = this.nodes.get(id);
		const pin = source.outs[outIndex];
		const label = `${id}.${pin.name}`;
		const variable = variableType(pin.type_id);
		if (!variable)
		{
			console.log(`  ${label} (${pin.type_id}) feeds far consumers: no local variable for this type, ` +
				'keep it by hand');
			return false;
		}
		const owners = new Set();
		for (const [, target] of links)
		{
			for (const owner of this.owners(target))
			{
				owners.add(owner);
			}
		}
		const [k, why] = this.placement(id, owners);
		if (k === null)
		{
			console.log(`  ${label} feeds far consumers, but no local variable: ${why}`);
			return false;
		}
		const name = await this.freeName(pascal(pin.name));
		const groups = new Map();
		for (const [, target, inIndex] of links)
		{
			if (!groups.has(target))
			{
				groups.set(target, []);
			}
			groups.get(target).push(inIndex);
		}
		const order = sortedBy(groups.keys(), (target) => this.nodes.get(target).pos[0]);
		console.log(`  ${label} feeds ${order.length} consumers: local variable ${name}, ` +
			`Set after ${source.outs[k].name}`);
		const targetPin = source.outs[k].connected_pins[0];
		const targetId = shortOf(targetPin.node);
		const targetIndex = targetPin.index_id;
		const undo = [];
		let setter;
		let setExec;
		let setData;
		let setThen;
		const getters = new Map();
		try
		{
			if (!this.dry)
			{
				await this.addVariable(name, variable, undo);
			}
			setter = await this.make('Set', name, pin.type_id, [source.pos[0] + 60, source.pos[1] + 60], undo);
			if (!setter)
			{
				throw new McpError(`cannot create the Set node of local variable ${name}`, 'tool');
			}
			for (const target of order)
			{
				const getter = await this.make('Get', name, pin.type_id, this.nodes.get(target).pos, undo);
				getters.set(target, getter);
				if (!getter)
				{
					throw new McpError(`cannot create the Get node of local variable ${name}`, 'tool');
				}
			}
			setExec = firstPin(setter.ins, true);
			setData = firstPin(setter.ins, false);
			setThen = firstPin(setter.outs, true);
			if (setter.ins[setData].type_id !== pin.type_id)
			{
				throw new McpError(`the Set node of ${name} takes ${setter.ins[setData].type_id}, not ${pin.type_id}`,
					'tool');
			}
			await this.wire(source, outIndex, setter, setData);
			await this.wire(setter, setThen, this.nodes.get(targetId), targetIndex);
			undo.push(['connect_pins', {
				output_pin: nodeRefPin(source.ref, 'EGPD_Output', k),
				input_pin: nodeRefPin(this.nodes.get(targetId).ref, 'EGPD_Input', targetIndex),
			}]);
			await this.wire(source, k, setter, setExec);
			for (const target of order)
			{
				for (const inIndex of groups.get(target))
				{
					undo.push(['connect_pins', {
						output_pin: nodeRefPin(source.ref, 'EGPD_Output', outIndex),
						input_pin: nodeRefPin(this.nodes.get(target).ref, 'EGPD_Input', inIndex),
					}]);
					await this.wire(getters.get(target), 0, this.nodes.get(target), inIndex);
				}
			}
		}
		catch (error)
		{
			if (!this.dry)
			{
				for (const [tool, args] of undo.reverse())
				{
					try
					{
						await write(tool, args);
					}
					catch (undoError)
					{
						if (!isToolError(undoError))
						{
							throw undoError;
						}
						console.log(`  undo step failed: ${undoError.message}`);
					}
				}
			}
			throw error;
		}
		const setTemplate = this.template('K2Node_VariableSet');
		const getTemplate = this.template('K2Node_VariableGet');
		this.nodes.set(setter.id, setter);
		for (const getter of getters.values())
		{
			this.nodes.set(getter.id, getter);
		}
		unlink(this.nodes, id, k, targetId, targetIndex);
		link(this.nodes, id, k, setter.id, setExec);
		link(this.nodes, setter.id, setThen, targetId, targetIndex);
		link(this.nodes, id, outIndex, setter.id, setData);
		this.mapping.setters.set(setter.id, [id, outIndex]);
		if (setTemplate)
		{
			this.mapping.templates.set(setter.id, setTemplate);
		}
		for (const target of order)
		{
			const getter = getters.get(target);
			this.mapping.getters.set(getter.id, [id, outIndex]);
			if (getTemplate)
			{
				this.mapping.templates.set(getter.id, getTemplate);
			}
			for (const inIndex of groups.get(target))
			{
				unlink(this.nodes, id, outIndex, target, inIndex);
				link(this.nodes, getter.id, 0, target, inIndex);
			}
		}
		return true;
	}

	async wire(source, outIndex, target, inIndex)
	{
		if (!this.dry)
		{
			await write('connect_pins', {
				output_pin: nodeRefPin(source.ref, 'EGPD_Output', outIndex),
				input_pin: nodeRefPin(target.ref, 'EGPD_Input', inIndex),
			});
		}
	}

	// A node of the graph with the same kind as the new variable nodes, whose geometry they can use.
	template(prefix)
	{
		return [...this.nodes.keys()].find((id) => id.startsWith(prefix) && !this.mapping.getters.has(id) &&
			!this.mapping.setters.has(id) && !this.mapping.copies.has(id));
	}

	async run(trustPositions, forced)
	{
		for (const [id, outIndex, links] of this.candidates(trustPositions, forced))
		{
			const consumers = new Set(links.map(([, target]) => target)).size;
			const label = `${id}.${this.nodes.get(id).outs[outIndex].name}`;
			if (this.kind === 'function')
			{
				await this.localize(id, outIndex, links);
			}
			else if (this.kind === 'macro')
			{
				console.log(`  ${label} feeds ${consumers} far consumers in a macro or collapsed graph: it has no ` +
					'local variable, keep the value by hand or move this part into a function');
			}
			else
			{
				console.log(`  ${label} feeds ${consumers} far consumers in an event graph: move this part into a ` +
					'function and keep the value in a local variable there');
			}
		}
	}
}

// Copies cheap pure chains for their far consumers and reads function inputs next to their consumers. With locals, an
// output that cannot be copied is kept in a local variable (a function graph) or reported when its consumers are far
// apart (trusted positions) or when it is in `forced` (the outputs whose wire found no lane); the copies run again
// afterwards. `nodes` (no reroute nodes) is updated to match. Returns the Mapping.
export async function dedupeNodes(graph, nodes, options = {})
{
	const {
		dry = false, trustPositions = true, locals = false, forced = [], hints = true, localsHint = true,
	} = options;
	const mapping = options.mapping ?? new Mapping();
	const copier = new Copier(graph, nodes, dry, mapping);
	await copier.run(trustPositions);
	if (locals)
	{
		const forcedKeys = new Set(forced.map(([id, outIndex]) => `${id}\u0001${outIndex}`));
		await new Locals(graph, nodes, dry, mapping).run(trustPositions, forcedKeys);
		await copier.run(trustPositions);
	}
	await paramGetters(graph, nodes, dry, mapping);
	if (!hints)
	{
		return mapping;
	}
	for (const [id, node] of nodes)
	{
		if (hasExec(node) || isKnot(id) || isCheap(node))
		{
			continue;
		}
		if (isFar(nodes, id, outLinks(nodes, id), trustPositions))
		{
			console.log(`  expensive pure node ${id} feeds far consumers: keep its result in a local variable`);
		}
	}
	for (const [id, node] of nodes)
	{
		if (!hasExec(node) || id.startsWith('K2Node_FunctionEntry'))
		{
			continue;
		}
		node.outs.forEach((pin, outIndex) =>
		{
			const links = outLinks(nodes, id).filter((entry) => entry[0] === outIndex);
			if (!isExec(pin) && isFar(nodes, id, links, trustPositions) && !locals && localsHint)
			{
				console.log(`  output ${id}.${pin.name} feeds far consumers: keep it in a local variable (--locals)`);
			}
		});
	}
	return mapping;
}

export async function dedupe(graph, dry = false, trustPositions = true, locals = false)
{
	let nodes = await load(graph);
	const before = knots.connectionSet(nodes);
	if ([...nodes.keys()].some(isKnot))
	{
		if (dry)
		{
			nodes = knots.bypass(nodes);
		}
		else
		{
			await knots.strip(nodes);
			nodes = await load(graph);
		}
	}
	const mapping = await dedupeNodes(graph, nodes, { dry, trustPositions, locals });
	const after = dry ? nodes : await load(graph);
	knots.compareConnections(before,
		knots.connectionSet(after, mapping.copies, mapping.getters, mapping.setters));
	knots.checkSetters(after, mapping.setters, mapping.copies);
	console.log(`  connections unchanged: ${before.size}`);
	return mapping;
}

// A function input used beyond the first step after the entry is read with a getter next to its consumer
// (Get <Param>) instead of a long wire from the entry node.
export async function paramGetters(graph, nodes, dry = false, mapping = null)
{
	const entry = [...nodes.keys()].find((id) => id.startsWith('K2Node_FunctionEntry'));
	if (!entry)
	{
		return 0;
	}
	const node = nodes.get(entry);
	let first = null;
	for (const pin of node.outs)
	{
		if (isExec(pin) && pin.connected_pins.length > 0)
		{
			first = shortOf(pin.connected_pins[0].node);
		}
	}
	let made = 0;
	for (let outIndex = 0; outIndex < node.outs.length; outIndex++)
	{
		const pin = node.outs[outIndex];
		if (isExec(pin))
		{
			continue;
		}
		const far = pin.connected_pins.filter((connected) => shortOf(connected.node) !== first);
		if (far.length === 0)
		{
			continue;
		}
		const found = await write('find_node_types', {
			graph, type_id_filter: `Get${pin.name}`, context_pins: [],
		});
		const typeId = found.find((candidate) => candidate === `Variables|Get${pin.name}`);
		if (!typeId)
		{
			console.log('  no getter for input', pin.name);
			continue;
		}
		console.log(`  input ${pin.name}: getter for ${far.length} far consumer(s)`);
		for (const connected of far)
		{
			if (dry)
			{
				continue;
			}
			const created = await write('create_node', {
				graph, type_id: typeId, pos: { x: node.pos[0], y: node.pos[1] + 120 },
			});
			const target = pinRef(connected.node, connected.index_id, 'EGPD_Input');
			await write('connect_pins', { output_pin: pinRef(created, 0, 'EGPD_Output'), input_pin: target });
			if (mapping)
			{
				mapping.getters.set(shortOf(created), [entry, outIndex]);
				const template = [...nodes.keys()].find((id) => id.startsWith('K2Node_VariableGet'));
				if (template)
				{
					mapping.templates.set(shortOf(created), template);
				}
			}
			made++;
		}
	}
	return made;
}

async function main(args)
{
	const [dry, withoutDry] = takeSwitch(args, '--dry');
	const [locals, graphs] = takeSwitch(withoutDry, '--locals');
	for (const graph of graphs)
	{
		console.log(graph.split(':').at(-1));
		await dedupe(graph, dry, true, locals);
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
