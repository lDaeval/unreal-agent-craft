#!/usr/bin/env node
// Client for the Unreal Editor MCP endpoint (ToolsetRegistry plugin). No dependencies.
// Library: connect(), listToolsets(), describe(toolset), call(toolset, tool, args), runEditorPython(file, options).
// CLI: node ue_mcp.mjs <list|describe|call|script|py> ... (run without arguments for usage).

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_URL = 'http://127.0.0.1:8000/mcp';
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_MAX_CHARS = 20000;
const MIN_IMAGE_BASE64_CHARS = 20000;
const SCRIPT_TOOLSET = 'editor_toolset.toolsets.programmatic.ProgrammaticToolset';
const SCRIPT_TOOL = 'execute_tool_script';

export class McpError extends Error
{
	constructor(message, kind)
	{
		super(message);
		this.kind = kind;
	}
}

// The endpoint comes from UE_MCP_URL, else from the nearest .mcp.json (entry unreal-mcp) above this script or the
// working directory, else the default.
function findMcpConfig(start)
{
	let directory = path.resolve(start);
	for (;;)
	{
		const candidate = path.join(directory, '.mcp.json');
		if (fs.existsSync(candidate))
		{
			return candidate;
		}
		const parent = path.dirname(directory);
		if (parent === directory)
		{
			return undefined;
		}
		directory = parent;
	}
}

function resolveEndpoint()
{
	if (process.env.UE_MCP_URL)
	{
		return new URL(process.env.UE_MCP_URL);
	}
	const here = path.dirname(fileURLToPath(import.meta.url));
	for (const start of [here, process.cwd()])
	{
		const configPath = findMcpConfig(start);
		if (!configPath)
		{
			continue;
		}
		try
		{
			const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
			return new URL(config.mcpServers['unreal-mcp'].url);
		}
		catch
		{
			continue;
		}
	}
	return new URL(DEFAULT_URL);
}

const endpoint = resolveEndpoint();

function tryParse(text)
{
	try
	{
		return JSON.parse(text);
	}
	catch
	{
		return undefined;
	}
}

// Finds the reply for requestId in a partly received body: SSE "data:" lines or one plain JSON document.
function findReply(buffer, requestId)
{
	for (const line of buffer.split('\n'))
	{
		if (!line.startsWith('data:'))
		{
			continue;
		}
		const message = tryParse(line.slice(5).trim());
		if (message && message.id === requestId)
		{
			return message;
		}
	}
	const whole = tryParse(buffer);
	if (whole && whole.id === requestId)
	{
		return whole;
	}
	return undefined;
}

// node:http keeps the header name case; the server matches "Mcp-Session-Id" case-sensitively.
// An SSE reply stays open about 16 s after the answer, so the request is cut at the first matching reply.
function post(message, sessionId, timeoutMs)
{
	return new Promise((resolve, reject) =>
	{
		const payload = JSON.stringify(message);
		const headers = {
			'Content-Type': 'application/json',
			'Accept': 'application/json, text/event-stream',
			'Content-Length': Buffer.byteLength(payload),
		};
		if (sessionId)
		{
			headers['Mcp-Session-Id'] = sessionId;
		}
		let settled = false;
		let request;
		const finish = (error, value) =>
		{
			if (settled)
			{
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (request)
			{
				request.destroy();
			}
			if (error)
			{
				reject(error);
			}
			else
			{
				resolve(value);
			}
		};
		const timer = setTimeout(
			() => finish(new McpError(`No reply within ${timeoutMs} ms (editor busy or blocked by a dialog).`, 'timeout')),
			timeoutMs);
		request = http.request(
			{
				host: endpoint.hostname,
				port: endpoint.port || 80,
				path: endpoint.pathname + endpoint.search,
				method: 'POST',
				headers,
			},
			(response) =>
			{
				const responseSessionId = response.headers['mcp-session-id'];
				const hasId = message.id !== undefined;
				let buffer = '';
				response.setEncoding('utf8');
				response.on('data', (chunk) =>
				{
					buffer += chunk;
					if (!hasId)
					{
						return;
					}
					const reply = findReply(buffer, message.id);
					if (reply)
					{
						finish(null, { reply, sessionId: responseSessionId, status: response.statusCode });
					}
				});
				response.on('end', () =>
				{
					finish(null, {
						reply: hasId ? findReply(buffer, message.id) : undefined,
						sessionId: responseSessionId,
						status: response.statusCode,
						body: buffer,
					});
				});
				response.on('error', (error) => finish(error));
			});
		request.on('error', (error) =>
		{
			if (error.code === 'ECONNREFUSED')
			{
				finish(new McpError(
					`Cannot reach ${endpoint.origin}: the Unreal Editor is not running, or its MCP port is not bound ` +
					'(see the editor log for HttpListener errors).', 'refused'));
				return;
			}
			finish(error);
		});
		request.end(payload);
	});
}

class Session
{
	constructor(timeoutMs)
	{
		this.timeoutMs = timeoutMs;
		this.sessionId = undefined;
		this.nextId = 1;
		this.toolsetNames = undefined;
	}

	async handshake()
	{
		this.sessionId = undefined;
		const id = this.nextId++;
		const initialize = await post(
			{
				jsonrpc: '2.0',
				id,
				method: 'initialize',
				params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bnw-ue-mcp', version: '1' } },
			},
			undefined,
			this.timeoutMs);
		if (!initialize.reply || !initialize.sessionId)
		{
			throw new McpError(`initialize failed (HTTP ${initialize.status}).`, 'handshake');
		}
		this.sessionId = initialize.sessionId;
		await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, this.sessionId, this.timeoutMs);
	}

	async openSession()
	{
		try
		{
			await this.handshake();
		}
		catch (error)
		{
			if (error.kind === 'refused')
			{
				throw error;
			}
			await this.handshake();
		}
	}

	// A request is sent once, because a tool call may already have run. A lost session is dropped so that
	// the next request opens a new one.
	async request(method, params)
	{
		if (!this.sessionId)
		{
			await this.openSession();
		}
		const id = this.nextId++;
		const outcome = await post({ jsonrpc: '2.0', id, method, params }, this.sessionId, this.timeoutMs);
		const reply = outcome.reply;
		const hasResult = reply && (reply.result !== undefined || reply.error !== undefined);
		if (!hasResult || outcome.status === 404 || (reply.error && /session/i.test(reply.error.message || '')))
		{
			this.sessionId = undefined;
		}
		if (!hasResult)
		{
			const target = params?.arguments?.tool_name ?? params?.name ?? method;
			throw new McpError(
				`No result for "${target}" (HTTP ${outcome.status}). It may or may not have been applied: ` +
				'check the state before repeating a write.', 'noreply');
		}
		if (reply.error)
		{
			throw new McpError(`MCP error ${reply.error.code}: ${reply.error.message}`, 'rpc');
		}
		return reply.result;
	}

	callTool(name, args)
	{
		return this.request('tools/call', { name, arguments: args });
	}
}

let sharedSession;

export async function connect(options = {})
{
	sharedSession = new Session(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	await sharedSession.handshake();
	return sharedSession;
}

async function session()
{
	return sharedSession ?? connect();
}

export function textOf(result)
{
	return (result.content ?? [])
		.filter((item) => item.type === 'text')
		.map((item) => item.text)
		.join('\n');
}

// Lines look like "- Toolset.Name: description"; a description may continue on the next lines.
export async function listToolsetsWithDescriptions()
{
	const active = await session();
	const result = await active.callTool('list_toolsets', {});
	const text = textOf(result);
	const entries = [];
	for (const line of text.split('\n'))
	{
		const match = /^- ([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+):\s?(.*)$/.exec(line);
		if (match)
		{
			entries.push({ name: match[1], description: match[2] });
		}
		else if (entries.length > 0 && line.trim() !== '')
		{
			entries[entries.length - 1].description += ' ' + line.trim();
		}
	}
	return entries;
}

export async function listToolsets()
{
	const active = await session();
	if (!active.toolsetNames)
	{
		active.toolsetNames = (await listToolsetsWithDescriptions()).map((entry) => entry.name);
	}
	return active.toolsetNames;
}

export async function resolveToolset(name)
{
	const names = await listToolsets();
	if (names.includes(name))
	{
		return name;
	}
	const lower = name.toLowerCase();
	let matches = names.filter((candidate) => candidate.toLowerCase() === lower);
	if (matches.length === 0)
	{
		matches = names.filter((candidate) => candidate.toLowerCase().endsWith('.' + lower));
	}
	if (matches.length === 0)
	{
		matches = names.filter((candidate) => candidate.toLowerCase().includes(lower));
	}
	if (matches.length === 1)
	{
		return matches[0];
	}
	if (matches.length === 0)
	{
		throw new McpError(`No toolset matches "${name}". Run "list" to see the ${names.length} toolsets.`, 'name');
	}
	throw new McpError(`"${name}" is ambiguous. Candidates:\n  ${matches.join('\n  ')}`, 'name');
}

export function shortToolName(toolset, tool)
{
	if (tool.startsWith(toolset + '.'))
	{
		return tool.slice(toolset.length + 1);
	}
	return tool.includes('.') ? tool.slice(tool.lastIndexOf('.') + 1) : tool;
}

export async function describe(toolset)
{
	const active = await session();
	const full = await resolveToolset(toolset);
	const result = await active.callTool('describe_toolset', { toolset_name: full });
	const text = textOf(result);
	const parsed = tryParse(text);
	if (result.isError || !parsed)
	{
		throw new McpError(`describe_toolset failed for ${full}: ${text.slice(0, 500)}`, 'describe');
	}
	return { toolset: full, tools: parsed.tools ?? parsed };
}

// Returns the raw MCP result ({ content, isError }) with the toolset and tool names resolved.
export async function callRaw(toolset, tool, args = {})
{
	const active = await session();
	const full = await resolveToolset(toolset);
	return active.callTool('call_tool', {
		toolset_name: full,
		tool_name: shortToolName(full, tool),
		arguments: args,
	});
}

function unwrapText(text)
{
	let value = tryParse(text);
	if (value === undefined)
	{
		return text;
	}
	if (value && typeof value === 'object' && !Array.isArray(value) && 'returnValue' in value &&
		Object.keys(value).length === 1)
	{
		value = value.returnValue;
	}
	if (typeof value === 'string')
	{
		const inner = tryParse(value);
		if (inner !== undefined && typeof inner === 'object')
		{
			return inner;
		}
	}
	return value;
}

export async function call(toolset, tool, args = {})
{
	const result = await callRaw(toolset, tool, args);
	const text = textOf(result);
	if (result.isError || /^Function "[^"]*"/.test(text))
	{
		throw new McpError(text || 'Tool call failed without a message.', 'tool');
	}
	return unwrapText(text);
}

const BASE64_PATTERN = /^[A-Za-z0-9+/=\r\n]+$/;

function imageExtension(buffer)
{
	if (buffer.length > 4 && buffer[0] === 0x89 && buffer[1] === 0x50)
	{
		return '.png';
	}
	if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8)
	{
		return '.jpg';
	}
	return '.bin';
}

function saveImage(base64, outPath, index)
{
	const buffer = Buffer.from(base64, 'base64');
	let target = outPath;
	if (!target)
	{
		target = path.join(os.tmpdir(), `ue_mcp_${Date.now()}_${index}${imageExtension(buffer)}`);
	}
	else if (index > 0)
	{
		const parsed = path.parse(outPath);
		target = path.join(parsed.dir, `${parsed.name}_${index}${parsed.ext}`);
	}
	fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
	fs.writeFileSync(target, buffer);
	return { path: path.resolve(target), bytes: buffer.length };
}

function replaceBase64(value, saved, outPath)
{
	if (typeof value === 'string')
	{
		if (value.length >= MIN_IMAGE_BASE64_CHARS && BASE64_PATTERN.test(value))
		{
			const file = saveImage(value, outPath, saved.length);
			saved.push(file);
			return `<image saved to ${file.path}, ${file.bytes} bytes>`;
		}
		return value;
	}
	if (Array.isArray(value))
	{
		return value.map((item) => replaceBase64(item, saved, outPath));
	}
	if (value && typeof value === 'object')
	{
		const copy = {};
		for (const key of Object.keys(value))
		{
			copy[key] = replaceBase64(value[key], saved, outPath);
		}
		return copy;
	}
	return value;
}

// Turns a raw result into printable text; image payloads go to files and never into the text.
export function renderResult(result, outPath)
{
	const saved = [];
	const parts = [];
	for (const item of result.content ?? [])
	{
		if (item.type === 'image' && typeof item.data === 'string')
		{
			const file = saveImage(item.data, outPath, saved.length);
			saved.push(file);
			parts.push(`<image saved to ${file.path}, ${file.bytes} bytes>`);
		}
		else if (item.type === 'text')
		{
			const value = replaceBase64(unwrapText(item.text), saved, outPath);
			parts.push(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
		}
	}
	return { text: parts.join('\n'), images: saved };
}

const MAX_TYPE_CHARS = 260;
const MAX_ENUM_VALUES = 10;
const MAX_DEFAULT_CHARS = 16;
const MAX_STRUCT_DEPTH = 1;
const PRIMITIVE_NAMES = { string: 'str', integer: 'int', number: 'num', boolean: 'bool' };

function shortTitle(title)
{
	if (!title)
	{
		return '';
	}
	return title.slice(title.lastIndexOf('.') + 1);
}

function isReference(schema)
{
	const names = Object.keys(schema.properties ?? {});
	return schema.type === 'object' && names.length === 1 && names[0] === 'refPath';
}

export function clip(text, limit)
{
	return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function typeOf(schema, depth)
{
	if (!schema)
	{
		return 'any';
	}
	if (schema.oneOf)
	{
		return schema.oneOf.map((option) => typeOf(option, depth)).join(' | ');
	}
	if (schema.enum)
	{
		const shown = schema.enum.slice(0, MAX_ENUM_VALUES).map((value) => String(value)).join('|');
		const more = schema.enum.length > MAX_ENUM_VALUES ? `|…+${schema.enum.length - MAX_ENUM_VALUES}` : '';
		const title = schema.enum.length > MAX_ENUM_VALUES ? `${shortTitle(schema.title)}:` : '';
		return `${title}${shown}${more}`;
	}
	if (schema.type === 'array')
	{
		const inner = typeOf(schema.items, depth);
		return /[ |]/.test(inner) && !inner.includes('{') ? `(${inner})[]` : `${inner}[]`;
	}
	if (schema.type === 'object')
	{
		if (isReference(schema))
		{
			return `ref<${shortTitle(schema.title) || 'Object'}>`;
		}
		const properties = Object.entries(schema.properties ?? {});
		const title = shortTitle(schema.title);
		if (properties.length === 0)
		{
			return title || 'object';
		}
		if (depth >= MAX_STRUCT_DEPTH)
		{
			return `${title || 'object'}{…}`;
		}
		const primitiveTypes = new Set(properties.map(([, property]) => property.type));
		const required = new Set(schema.required ?? []);
		if (primitiveTypes.size === 1 && PRIMITIVE_NAMES[[...primitiveTypes][0]] &&
			properties.every(([name]) => required.has(name)))
		{
			return `${title}{${properties.map(([name]) => name).join(',')}: ${PRIMITIVE_NAMES[[...primitiveTypes][0]]}}`;
		}
		const fields = properties.map(
			([name, property]) => `${name}${required.has(name) ? '' : '?'}: ${typeOf(property, depth + 1)}`);
		return `${title}{${fields.join(', ')}}`;
	}
	if (Array.isArray(schema.type))
	{
		return schema.type.map((name) => PRIMITIVE_NAMES[name] ?? name).join('|');
	}
	return PRIMITIVE_NAMES[schema.type] ?? schema.type ?? 'any';
}

export function signatureOf(toolset, tool)
{
	const schema = tool.inputSchema ?? {};
	const required = new Set(schema.required ?? []);
	const parameters = Object.entries(schema.properties ?? {}).map(([name, property]) =>
	{
		let text = `${name}${required.has(name) ? '' : '?'}: ${clip(typeOf(property, 0), MAX_TYPE_CHARS)}`;
		if (property.default !== undefined && !required.has(name))
		{
			const literal = JSON.stringify(property.default);
			if (literal.length <= MAX_DEFAULT_CHARS)
			{
				text += `=${literal}`;
			}
		}
		return text;
	});
	const returnSchema = tool.outputSchema?.properties?.returnValue;
	let returns = '';
	if (returnSchema && returnSchema.type !== 'string')
	{
		returns = ` -> ${clip(typeOf(returnSchema, MAX_STRUCT_DEPTH), 90)}`;
	}
	return `${shortToolName(toolset, tool.name)}(${parameters.join(', ')})${returns}`;
}

function printSignatures(toolset, tools)
{
	console.log(toolset);
	for (const tool of tools)
	{
		console.log(`  ${signatureOf(toolset, tool)}`);
	}
}

function parseArguments(argv)
{
	const positional = [];
	const flags = {};
	for (let index = 0; index < argv.length; index++)
	{
		const token = argv[index];
		if (token.startsWith('--') && ['out', 'max', 'timeout'].includes(token.slice(2)))
		{
			flags[token.slice(2)] = argv[++index];
		}
		else
		{
			positional.push(token);
		}
	}
	return { positional, flags };
}

function readJsonArgument(text)
{
	if (text === undefined)
	{
		return {};
	}
	const source = text.startsWith('@') ? fs.readFileSync(text.slice(1), 'utf8').replace(/^﻿/, '') : text;
	const value = tryParse(source);
	if (value === undefined)
	{
		throw new McpError(`The arguments are not valid JSON: ${source.slice(0, 200)}`, 'usage');
	}
	return value;
}

function emit(rendered, flags)
{
	const max = Number(flags.max ?? DEFAULT_MAX_CHARS);
	const isImageOnly = rendered.images.length > 0 && !flags.out;
	if (flags.out && rendered.images.length === 0)
	{
		fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
		fs.writeFileSync(flags.out, rendered.text);
		console.log(`Result written to ${path.resolve(flags.out)} (${rendered.text.length} chars).`);
		return;
	}
	if (rendered.text.length > max && !isImageOnly)
	{
		console.log(rendered.text.slice(0, max));
		console.log(`\n... truncated: ${max} of ${rendered.text.length} chars shown. Use --out <file> for all of it.`);
		return;
	}
	console.log(rendered.text);
}

const SLATE_TOOLSET = 'SlateInspectorToolset.SlateInspectorToolset';
const POLL_INTERVAL_MS = 250;
const WIDGET_BOX = /pos=(-?\d+),(-?\d+) size=(\d+),(\d+)/;
const MODE_LABEL = /"(Python|Cmd)"/;
const CONSOLE_HINT = /Console Command/i;

function describeWidget(line)
{
	const box = WIDGET_BOX.exec(line);
	const ref = /ref=(\w+)/.exec(line);
	if (!box || !ref)
	{
		return undefined;
	}
	return {
		line: line.trim(),
		type: line.trim().split(/\s/)[0],
		ref: ref[1],
		x: Number(box[1]),
		y: Number(box[2]),
		w: Number(box[3]),
		h: Number(box[4]),
	};
}

async function snapshotLines(ref, depth)
{
	const text = await call(SLATE_TOOLSET, 'Snapshot', { ref, maxDepth: depth });
	return String(text).split(/\r\n|\r|\n/);
}

// Finds the Output Log console input: the textbox that sits right of the "Cmd"/"Python" mode combo, or carries the
// "Enter Console Command" hint. Returns { ref, mode } where mode is "Python" or "Cmd".
export async function findConsoleBox()
{
	const roots = (await snapshotLines('', 1)).filter((line) => line.trim().startsWith('window'));
	const isMain = (line) => line.includes('Unreal Editor');
	const ordered = [...roots.filter(isMain), ...roots.filter((line) => !isMain(line))];
	const seen = [];
	for (const root of ordered)
	{
		const rootRef = /ref=(\w+)/.exec(root)?.[1];
		if (!rootRef)
		{
			continue;
		}
		const widgets = (await snapshotLines(rootRef, 60)).map(describeWidget).filter(Boolean);
		const labels = widgets.filter((widget) => MODE_LABEL.test(widget.line) && widget.w < 200);
		const boxes = widgets.filter((widget) => widget.type === 'textbox' && widget.w > 100);
		seen.push(...boxes.map((box) => box.line));
		let best;
		for (const box of boxes)
		{
			const neighbour = labels
				.filter((label) => Math.abs(label.y + label.h / 2 - (box.y + box.h / 2)) <= 14 && label.x < box.x)
				.sort((a, b) => b.x - a.x)[0];
			const score = (neighbour ? 2 : 0) + (CONSOLE_HINT.test(box.line) ? 1 : 0);
			if (score > 0 && (!best || score > best.score))
			{
				best = { score, ref: box.ref, mode: neighbour ? MODE_LABEL.exec(neighbour.line)[1] : 'Cmd' };
			}
		}
		if (best)
		{
			return { ref: best.ref, mode: best.mode };
		}
	}
	throw new McpError('Output Log console box not found: open it (Window > Output Log) and keep the editor window ' +
		`visible, not in PIE immersive mode. Textboxes seen: ${seen.slice(0, 6).join(' | ') || 'none'}. Headless ` +
		'fallback: UnrealEditor-Cmd <uproject> -run=pythonscript -script=<file>.py -unattended -nopause -nosplash ' +
		'-nullrhi.', 'console');
}

function pythonLiteral(value)
{
	return JSON.stringify(value);
}

function wrapperSource(scriptFile, outFile, statusFile, args)
{
	return [
		'import contextlib, io, json, os, runpy, sys, traceback',
		`script = ${pythonLiteral(scriptFile)}`,
		`status = ${pythonLiteral(statusFile)}`,
		`os.environ["BNW_PY_OUT"] = ${pythonLiteral(outFile)}`,
		`sys.argv = [script] + ${pythonLiteral(args)}`,
		'sys.path.insert(0, os.path.dirname(script))',
		'buffer = io.StringIO()',
		'result = {"ok": True}',
		'try:',
		'    with contextlib.redirect_stdout(buffer), contextlib.redirect_stderr(buffer):',
		'        runpy.run_path(script, run_name="__main__")',
		'except BaseException:',
		'    result = {"ok": False, "error": traceback.format_exc()}',
		'finally:',
		'    sys.path.remove(os.path.dirname(script))',
		'result["output"] = buffer.getvalue()',
		'with open(status + ".tmp", "w", encoding="utf-8") as handle:',
		'    json.dump(result, handle)',
		'os.replace(status + ".tmp", status)',
		'',
	].join('\n');
}

// Runs a Python file inside the running editor by typing into the Output Log console box (no mouse click, no mode
// switch: in "Cmd" mode the text is `py "<file>"`, in "Python" mode the path alone). The editor gives no result back,
// so the script writes it to the path in the environment variable BNW_PY_OUT (the --out file when given), and print
// output is captured. Returns { ok, output, result, error }.
export async function runEditorPython(file, options = {})
{
	const scriptFile = path.resolve(file).replace(/\\/g, '/');
	if (!fs.existsSync(scriptFile))
	{
		throw new McpError(`No such file: ${scriptFile}`, 'usage');
	}
	const stamp = `${process.pid}_${Date.now()}`;
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), `ue_py_${stamp}_`));
	const wrapperFile = path.join(directory, 'run.py').replace(/\\/g, '/');
	const statusFile = path.join(directory, 'status.json').replace(/\\/g, '/');
	const outFile = (options.out ? path.resolve(options.out) : path.join(directory, 'result.txt')).replace(/\\/g, '/');
	fs.mkdirSync(path.dirname(outFile), { recursive: true });
	fs.rmSync(outFile, { force: true });
	fs.writeFileSync(wrapperFile, wrapperSource(scriptFile, outFile, statusFile, options.args ?? []));
	try
	{
		const box = await findConsoleBox();
		const text = box.mode === 'Python' ? wrapperFile : `py "${wrapperFile}"`;
		await call(SLATE_TOOLSET, 'Type', { ref: box.ref, text, submit: true });
		const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		while (!fs.existsSync(statusFile))
		{
			if (Date.now() > deadline)
			{
				throw new McpError(`The script did not finish within ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms ` +
					`(console mode ${box.mode}). The editor may be busy, blocked by a dialog, or Python may have ` +
					'refused the file: read the Output Log.', 'timeout');
			}
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
		}
		const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
		const result = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : undefined;
		return { ok: status.ok, output: status.output, result, error: status.error, outFile };
	}
	finally
	{
		fs.rmSync(directory, { recursive: true, force: true });
	}
}

async function runCommand(command, positional, flags)
{
	if (command === 'list')
	{
		const entries = await listToolsetsWithDescriptions();
		for (const entry of entries)
		{
			console.log(entry.name);
		}
		return;
	}
	if (command === 'describe')
	{
		const { toolset, tools } = await describe(positional[0]);
		if (positional[1] === undefined)
		{
			printSignatures(toolset, tools);
			return;
		}
		const wanted = shortToolName(toolset, positional[1]).toLowerCase();
		const tool = tools.find((candidate) => shortToolName(toolset, candidate.name).toLowerCase() === wanted);
		if (!tool)
		{
			const names = tools.map((candidate) => shortToolName(toolset, candidate.name));
			throw new McpError(`${toolset} has no tool "${positional[1]}". Tools: ${names.join(', ')}`, 'name');
		}
		console.log(JSON.stringify(tool, null, 2));
		return;
	}
	if (command === 'call')
	{
		const result = await callRaw(positional[0], positional[1], readJsonArgument(positional[2]));
		const text = textOf(result);
		const failed = result.isError || /^Function "[^"]*"/.test(text);
		const rendered = renderResult(result, flags.out);
		emit(rendered, flags);
		if (failed)
		{
			process.exitCode = 1;
		}
		return;
	}
	if (command === 'script')
	{
		const code = fs.readFileSync(positional[0], 'utf8').replace(/^﻿/, '');
		const result = await callRaw(SCRIPT_TOOLSET, SCRIPT_TOOL, { script: code });
		const text = textOf(result);
		const rendered = renderResult(result, flags.out);
		emit(rendered, flags);
		if (result.isError || /^Function "[^"]*"/.test(text))
		{
			process.exitCode = 1;
		}
		return;
	}
	if (command === 'py')
	{
		const outcome = await runEditorPython(positional[0], {
			out: flags.out,
			timeoutMs: flags.timeout ? Number(flags.timeout) : undefined,
			args: positional.slice(1),
		});
		if (outcome.output)
		{
			console.log(outcome.output.trimEnd());
		}
		if (flags.out)
		{
			console.log(`Result ${outcome.result === undefined ? 'not written' : 'written'} to ${outcome.outFile}.`);
		}
		else if (outcome.result !== undefined)
		{
			console.log(outcome.result.trimEnd());
		}
		if (!outcome.ok)
		{
			console.error(outcome.error);
			process.exitCode = 1;
		}
		return;
	}
	throw new McpError('usage', 'usage');
}

const USAGE = `Usage:
  node ue_mcp.mjs list
  node ue_mcp.mjs describe <toolset> [tool]
  node ue_mcp.mjs call <toolset> <tool> [<json> | @file.json] [--out <file>] [--max <chars>] [--timeout <ms>]
  node ue_mcp.mjs script <file.py> [--out <file>] [--max <chars>] [--timeout <ms>]
  node ue_mcp.mjs py <file.py> [args...] [--out <file>] [--timeout <ms>]
A toolset is a full name or a unique case-insensitive suffix (ObjectTools). A tool is a short or full name.
"script" runs a sandboxed ProgrammaticToolset script. "py" runs editor Python (import unreal works) through the
Output Log console box: the script writes its result to the file in the environment variable BNW_PY_OUT (the --out
file), print output is captured. The Output Log must be open.`;

async function main()
{
	const { positional, flags } = parseArguments(process.argv.slice(2));
	const command = positional.shift();
	const needed = { list: 0, describe: 1, call: 2, script: 1, py: 1 };
	if (!(command in needed) || positional.length < needed[command])
	{
		console.error(USAGE);
		process.exitCode = 2;
		return;
	}
	try
	{
		await connect({ timeoutMs: flags.timeout ? Number(flags.timeout) : DEFAULT_TIMEOUT_MS });
		await runCommand(command, positional, flags);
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
