// Drives the Blueprint editor window through the Slate inspector MCP toolset (clicks are simulated Slate events).
//
// The Blueprint editor must be open and maximised as the only asset-editor window ("w4" is the window ref of the
// first asset editor; look it up with windows() when it differs). Never run it while the user is working in that
// editor: it clicks and presses keys. relayout.mjs uses it only without --measured.

import fs from 'node:fs';
import { call, callRaw, textOf } from '../../../mcp/ue_mcp.mjs';
import { sleep, splitLines } from './graph_util.mjs';

const TOOLSET = 'SlateInspectorToolset.SlateInspectorToolset';
const EDITOR_APP = 'EditorToolset.EditorAppToolset';
export const PANEL = [520, 200, 1915, 715];

export function slate(tool, args = {})
{
	return call(TOOLSET, tool, args);
}

export async function snapshot(ref, depth = 5)
{
	return splitLines(await slate('Snapshot', { ref, maxDepth: depth }));
}

export async function screenshot(ref, file)
{
	const result = await callRaw(TOOLSET, 'Screenshot', { ref });
	let data;
	const image = (result.content ?? []).find((item) => item.type === 'image');
	if (image)
	{
		data = image.data;
	}
	else
	{
		data = JSON.parse(textOf(result)).returnValue.data;
	}
	fs.writeFileSync(file, Buffer.from(data, 'base64'));
}

export function refOf(line)
{
	return /ref=(\w+)/.exec(line)[1];
}

function boxOf(line)
{
	const match = /pos=(-?\d+),(-?\d+) size=(\d+),(\d+)/.exec(line);
	return match ? match.slice(1, 5).map(Number) : undefined;
}

export async function windowRef()
{
	for (const line of await snapshot('', 1))
	{
		if (line.startsWith('window') && !line.includes('Unreal Editor'))
		{
			return refOf(line);
		}
	}
	throw new Error('no asset editor window');
}

export async function openBlueprint(assetPath)
{
	await call(EDITOR_APP, 'OpenEditorForAsset', { assetPath });
	await sleep(5000);
	const window = await windowRef();
	const name = assetPath.split('/').at(-1);
	await slate('Observe', { ref: window, maxDepth: 60 });
	for (const line of await snapshot(window, 3))
	{
		if (line.trim().startsWith(`tab "${name}"`))
		{
			await slate('Click', { ref: refOf(line) });
			await sleep(1000);
			break;
		}
	}
	return window;
}

export async function panelRefs(window)
{
	let tree;
	let search;
	let blank;
	for (const line of await snapshot(window, 14))
	{
		const box = boxOf(line);
		if (!box || !/pos=(\d+),(\d+) size=(\d+),(\d+)/.test(line))
		{
			continue;
		}
		const [x, y, w, h] = box;
		const text = line.trim();
		if (text.startsWith('treeview "List"') && x < 20 && y > 600)
		{
			tree = refOf(line);
		}
		if (text.startsWith('textbox "Search"') && x < 300 && y > 640 && y < 700)
		{
			search = refOf(line);
		}
		if (text.startsWith('text [') && w === 1 && h === 32 && y > 208 && y < 710)
		{
			blank = refOf(line);
		}
	}
	return [tree, search, blank];
}

// Opens the graph (function, event graph) in the editor and fits it into the view.
export async function showGraph(window, name)
{
	let [tree, search, blank] = await panelRefs(window);
	if (name === 'EventGraph')
	{
		for (const line of await snapshot(window, 14))
		{
			if (line.trim().startsWith('tab "EventGraph"'))
			{
				await slate('Click', { ref: refOf(line) });
				break;
			}
		}
	}
	else
	{
		await slate('Click', { ref: search });
		await slate('PressKey', { key: 'Ctrl+A' });
		await slate('Type', { ref: search, text: name });
		await sleep(1000);
		[tree, , blank] = await panelRefs(window);
		const items = (await snapshot(tree, 4)).filter((line) => line.trim().startsWith(`listitem "${name}`));
		if (items.length === 0)
		{
			throw new Error(`graph not found: ${name}`);
		}
		await slate('Click', { ref: refOf(items[0]), doubleClick: true });
	}
	await sleep(1200);
	await fitAll(window);
}

// The graph panel in screen pixels: from the graph toolbar's first button to the Zoom label, down to the results tabs
// below the graph (the editor's side panels differ per Blueprint, so this is looked up).
export async function panelRect(window)
{
	let x0;
	let x1;
	let y1;
	for (const line of await snapshot(window, 16))
	{
		const text = line.trim();
		const box = /pos=(-?\d+),(-?\d+) size=(\d+),(\d+)/.test(text) ? boxOf(text) : undefined;
		if (!box)
		{
			continue;
		}
		const [x, y, w, h] = box;
		if (text.startsWith('button [') && w === 44 && h === 34 && y > 150 && y < 180 && x0 === undefined)
		{
			x0 = x;
		}
		if (text.startsWith('text "Zoom') && y > 150 && y < 200)
		{
			x1 = x + w + 30;
		}
		if ((text.startsWith('tab "Find Results"') || text.startsWith('tab "Compiler Results"')) && y > 300)
		{
			y1 = y1 === undefined ? y : Math.min(y1, y);
		}
	}
	return [x0 ?? PANEL[0], 205, x1 ?? PANEL[2], y1 ?? 960];
}

export async function nodeTitleInPanel(window)
{
	const panel = await panelRect(window);
	for (const line of await snapshot(window, 16))
	{
		const text = line.trim();
		const box = boxOf(text);
		if (text.startsWith('text "') && box)
		{
			const [x, y, w, h] = box;
			if (panel[0] < x && x < panel[2] - 40 && panel[1] < y && y < panel[3] - 40 && h >= 15 && w > 20)
			{
				return refOf(text);
			}
		}
	}
	return undefined;
}

// Selects every node and zooms to them: Home alone zooms to the current selection, not to the graph.
export async function fitAll(window)
{
	await slate('PressKey', { key: 'Home' });
	await sleep(800);
	// Focus the graph by clicking its empty background widget, never a node text: a click on a node's text can land on
	// a button ("Add pin" adds a pin, changing the logic).
	const [, , blank] = await panelRefs(window);
	if (blank)
	{
		await slate('Click', { ref: blank });
		await sleep(300);
		await slate('PressKey', { key: 'Ctrl+A' });
		await sleep(300);
	}
	await slate('PressKey', { key: 'Home' });
	await sleep(1000);
	await settle(window);
}

// Waits until the zoom animation ends: two snapshots in a row report the same widget positions.
export async function settle(window, tries = 8)
{
	let last;
	for (let attempt = 0; attempt < tries; attempt++)
	{
		const current = (await snapshot(window, 16)).filter((line) => line.trim().startsWith('image ['));
		if (last !== undefined && current.length === last.length && current.every((line, i) => line === last[i]))
		{
			return;
		}
		last = current;
		await sleep(600);
	}
}
