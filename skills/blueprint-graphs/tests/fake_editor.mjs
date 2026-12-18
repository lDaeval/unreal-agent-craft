import http from 'node:http';

export const GRAPH = '/Game/T.T:F';
export const BP = '/Game/T.T';
export const I = 'EGPD_Input';
export const O = 'EGPD_Output';

export function P(name, typeId = 'Integer', value = '')
{
	return { name, type_id: typeId, value, connected_pins: [] };
}

const WRITES = ['connect_pins', 'delete_node', 'create_node', 'set_pin_value', 'break_pins', 'add_variable',
	'remove_variable', 'set_node_position'];

export class Fake
{
	constructor()
	{
		this.nodes = new Map();
		this.floatType = 'Float (single-precision)';
		this.catalog = new Map();
		this.members = [];
		this.locals = [];
		this.serial = new Map();
		this.failOn = null;
		this.failReads = {};
		this.readCount = {};
		this.failAlways = new Set();
		this.override = {};
		this.writes = 0;
		this.log = [];
		this.required = null;
		this.violations = [];
	}

	add(id, x, ins, outs, typeId = 'X', y = 0)
	{
		this.nodes.set(id, { type_id: typeId, pos: [x, y], ins, outs });
		return id;
	}

	ref(id)
	{
		return { refPath: `${GRAPH}.${id}` };
	}

	wire(a, oi, b, ii)
	{
		this.nodes.get(a).outs[oi].connected_pins.push({ direction: I, index_id: ii, node: this.ref(b) });
		this.nodes.get(b).ins[ii].connected_pins.push({ direction: O, index_id: oi, node: this.ref(a) });
	}

	unlinkIn(b, ii)
	{
		const pin = this.nodes.get(b).ins[ii];
		for (const c of pin.connected_pins)
		{
			const a = c.node.refPath.split('.').at(-1);
			const out = this.nodes.get(a).outs[c.index_id];
			out.connected_pins = out.connected_pins.filter((d) => !(d.node.refPath.endsWith(`.${b}`) && d.index_id === ii));
		}
		pin.connected_pins = [];
	}

	unlinkOut(a, oi)
	{
		const pin = this.nodes.get(a).outs[oi];
		for (const c of pin.connected_pins)
		{
			const b = c.node.refPath.split('.').at(-1);
			const input = this.nodes.get(b).ins[c.index_id];
			input.connected_pins = input.connected_pins.filter((d) => !(d.node.refPath.endsWith(`.${a}`) && d.index_id === oi));
		}
		pin.connected_pins = [];
	}

	reply(value)
	{
		return { content: [{ type: 'text', text: JSON.stringify({ returnValue: value }) }] };
	}

	error(text)
	{
		return { isError: true, content: [{ type: 'text', text }] };
	}

	call(tool, args)
	{
		if (this.override[tool])
		{
			const answer = this.override[tool](args);
			if (answer)
			{
				return answer;
			}
		}
		if (this.failAlways.has(tool))
		{
			return this.error(`injected permanent failure in ${tool}`);
		}
		if (tool in this.failReads)
		{
			this.readCount[tool] = (this.readCount[tool] ?? 0) + 1;
			if (this.readCount[tool] === this.failReads[tool])
			{
				return this.error(`injected failure in read ${this.readCount[tool]} (${tool})`);
			}
		}
		if (WRITES.includes(tool))
		{
			this.writes++;
			this.log.push(tool);
			if (this.failOn !== null && this.writes === this.failOn)
			{
				return this.error(`injected failure in write ${this.writes} (${tool})`);
			}
		}
		const out = this[`t_${tool}`](args);
		this.checkRequired(tool);
		return out;
	}

	freeze()
	{
		this.required = [];
		for (const [id, node] of this.nodes)
		{
			for (const side of ['ins', 'outs'])
			{
				node[side].forEach((pin, k) =>
				{
					if (pin.connected_pins.length > 0 && !id.startsWith('K2Node_Knot'))
					{
						this.required.push([id, side, k]);
					}
				});
			}
		}
		this.violations = [];
	}

	checkRequired(tool)
	{
		if (!this.required)
		{
			return;
		}
		for (const [id, side, k] of this.required)
		{
			if (this.nodes.has(id) && this.nodes.get(id)[side][k].connected_pins.length === 0)
			{
				this.violations.push(`after write ${this.writes} (${tool}): ${id}.${side}[${k}] is unwired`);
				this.required = this.required.filter((r) => !(r[0] === id && r[1] === side && r[2] === k));
				break;
			}
		}
	}

	t_find_nodes()
	{
		return this.reply([...this.nodes.keys()].map((id) => this.ref(id)));
	}

	t_get_node_infos(args)
	{
		const result = [];
		for (const ref of args.nodes)
		{
			const id = ref.refPath.split('.').at(-1);
			const node = this.nodes.get(id);
			const ins = structuredClone(node.ins);
			const outs = structuredClone(node.outs);
			ins.forEach((pin, k) =>
			{
				pin.pin_id = { direction: I, index_id: k };
			});
			outs.forEach((pin, k) =>
			{
				pin.pin_id = { direction: O, index_id: k };
			});
			result.push({
				node: ref, type_id: node.type_id, position: { x: node.pos[0], y: node.pos[1] },
				input_pins: ins, output_pins: outs,
			});
		}
		return this.reply(result);
	}

	t_find_node_types(args)
	{
		const filter = args.type_id_filter;
		if (filter.includes('AddReroute'))
		{
			return this.reply(['|AddRerouteNode...']);
		}
		const found = [...this.catalog.keys()].filter((t) =>
		{
			const last = t.split('|').at(-1);
			return last.startsWith(filter) || last.includes(filter);
		});
		for (const variable of this.locals)
		{
			for (const prefix of ['Set', 'Get'])
			{
				if (filter === prefix + variable[0])
				{
					found.push(`Variables|Default|${prefix}${variable[0]}`);
				}
			}
		}
		return this.reply(found);
	}

	next(prefix)
	{
		let k = this.serial.get(prefix) ?? 100;
		while (this.nodes.has(`${prefix}_${k}`))
		{
			k++;
		}
		this.serial.set(prefix, k + 1);
		return `${prefix}_${k}`;
	}

	t_create_node(args)
	{
		const typeId = args.type_id;
		const pos = [args.pos.x, args.pos.y];
		if (typeId === '|AddRerouteNode...')
		{
			const id = this.next('K2Node_Knot');
			this.add(id, pos[0], [P('InputPin', 'Wildcard')], [P('OutputPin', 'Wildcard')], '|Knot');
			this.nodes.get(id).pos = pos;
			return this.reply(this.ref(id));
		}
		if (typeId.startsWith('Variables|'))
		{
			const name = typeId.split('|').at(-1);
			const kind = name.slice(0, 3);
			const variable = name.slice(3);
			const match = this.locals.find((v) => v[0] === variable);
			if (!match)
			{
				return this.error(`no variable ${variable}`);
			}
			const tid = match[1];
			let id;
			if (kind === 'Set')
			{
				id = this.next('K2Node_VariableSet');
				this.add(id, pos[0], [P('execute', 'Exec'), P(variable, tid)], [P('then', 'Exec'), P('Output_Get', tid)],
					`|Set${variable}`);
			}
			else
			{
				id = this.next('K2Node_VariableGet');
				this.add(id, pos[0], [], [P(variable, tid)], `|Get${variable}`);
			}
			this.nodes.get(id).pos = pos;
			return this.reply(this.ref(id));
		}
		if (!this.catalog.has(typeId))
		{
			return this.error(`type ${typeId} does not exist`);
		}
		const entry = this.catalog.get(typeId);
		const id = this.next(entry[0]);
		this.add(id, pos[0], structuredClone(entry[1]), structuredClone(entry[2]), entry[3] ?? typeId);
		this.nodes.get(id).pos = pos;
		return this.reply(this.ref(id));
	}

	t_connect_pins(args)
	{
		const a = args.output_pin.node.refPath.split('.').at(-1);
		const b = args.input_pin.node.refPath.split('.').at(-1);
		const oi = args.output_pin.index_id;
		const ii = args.input_pin.index_id;
		if (!this.nodes.has(a) || !this.nodes.has(b))
		{
			return this.error('not a valid node');
		}
		if (oi >= this.nodes.get(a).outs.length || ii >= this.nodes.get(b).ins.length)
		{
			return this.error(`PinID index_id out of range for node ${b}`);
		}
		if (this.nodes.get(b).ins[ii].type_id !== 'Exec')
		{
			this.unlinkIn(b, ii);
		}
		else
		{
			this.unlinkOut(a, oi);
		}
		this.wire(a, oi, b, ii);
		return this.reply(null);
	}

	t_break_pins()
	{
		return this.error('break_pins is not used any more');
	}

	t_delete_node(args)
	{
		const id = args.node.refPath.split('.').at(-1);
		const node = this.nodes.get(id);
		if (node)
		{
			node.ins.forEach((_, k) => this.unlinkIn(id, k));
			node.outs.forEach((_, k) => this.unlinkOut(id, k));
			this.nodes.delete(id);
		}
		return this.reply(null);
	}

	t_set_pin_value(args)
	{
		const id = args.pin.node.refPath.split('.').at(-1);
		this.nodes.get(id).ins[args.pin.index_id].value = args.value;
		return this.reply(null);
	}

	t_set_node_position(args)
	{
		const id = (typeof args.node === 'string' ? args.node : args.node.refPath).split('.').at(-1);
		this.nodes.get(id).pos = [args.pos.x, args.pos.y];
		return this.reply(null);
	}

	t_list_variables(args)
	{
		return this.reply(args.graph ? this.locals.map((v) => v[0]) : [...this.members]);
	}

	t_add_variable(args)
	{
		let tid = { int: 'Integer', bool: 'Boolean', string: 'String', float: this.floatType }[args.type_name];
		if (args.container_type)
		{
			tid = `Array of ${tid}s`;
		}
		let name = args.name;
		const names = this.locals.map((v) => v[0]);
		while (names.includes(name))
		{
			name += '_0';
		}
		if (args.graph)
		{
			this.locals.push([name, tid]);
		}
		else
		{
			this.members.push(name);
		}
		return this.reply(null);
	}

	t_remove_variable(args)
	{
		if (args.graph)
		{
			this.locals = this.locals.filter((v) => v[0] !== args.name);
		}
		else
		{
			this.members = this.members.filter((m) => m !== args.name);
		}
		return this.reply(null);
	}

	links()
	{
		const result = new Set();
		for (const [a, node] of this.nodes)
		{
			node.outs.forEach((pin, oi) =>
			{
				for (const c of pin.connected_pins)
				{
					result.add(`${a}.${oi}->${c.node.refPath.split('.').at(-1)}.${c.index_id}`);
				}
			});
		}
		return result;
	}
}

export function startServer()
{
	const state = { fake: new Fake() };
	const server = http.createServer((request, response) =>
	{
		let body = '';
		request.on('data', (chunk) =>
		{
			body += chunk;
		});
		request.on('end', () =>
		{
			const message = JSON.parse(body);
			const headers = { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fake' };
			if (message.id === undefined)
			{
				response.writeHead(202, headers);
				response.end();
				return;
			}
			let result = {};
			if (message.method === 'tools/call')
			{
				const { name, arguments: args } = message.params;
				if (name === 'list_toolsets')
				{
					result = { content: [{ type: 'text', text: '- editor_toolset.toolsets.blueprint.BlueprintTools: x' }] };
				}
				else
				{
					result = state.fake.call(args.tool_name, args.arguments);
				}
			}
			response.writeHead(200, headers);
			response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
		});
	});
	return new Promise((resolve) =>
	{
		server.listen(0, '127.0.0.1', () =>
		{
			resolve({ server, state, url: `http://127.0.0.1:${server.address().port}/mcp` });
		});
	});
}
