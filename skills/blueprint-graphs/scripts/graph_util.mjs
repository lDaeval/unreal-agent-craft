// Small helpers shared by the graph scripts. They keep the arithmetic and the printed text of the scripts exact.

import fs from 'node:fs';

// Round half to even, the way the first (Python) version of these scripts rounded.
export function pyRound(value)
{
	const floor = Math.floor(value);
	const diff = value - floor;
	if (diff < 0.5)
	{
		return floor;
	}
	if (diff > 0.5)
	{
		return floor + 1;
	}
	return floor % 2 === 0 ? floor : floor + 1;
}

export function fmtInt(value)
{
	return String(Math.trunc(value) + 0);
}

export function compare(a, b)
{
	if (Array.isArray(a))
	{
		for (let index = 0; index < Math.min(a.length, b.length); index++)
		{
			const order = compare(a[index], b[index]);
			if (order !== 0)
			{
				return order;
			}
		}
		return a.length - b.length;
	}
	if (a < b)
	{
		return -1;
	}
	return a > b ? 1 : 0;
}

export function sortedBy(items, key)
{
	return [...items].sort((a, b) => compare(key(a), key(b)));
}

export function repr(value)
{
	if (typeof value === 'string')
	{
		return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
	}
	if (value === null || value === undefined)
	{
		return 'None';
	}
	return String(value);
}

export function pyStr(value)
{
	if (value === null || value === undefined)
	{
		return 'None';
	}
	if (value === true)
	{
		return 'True';
	}
	if (value === false)
	{
		return 'False';
	}
	return String(value);
}

export function splitLines(text)
{
	const lines = text.split(/\r\n|\r|\n/);
	if (lines.at(-1) === '')
	{
		lines.pop();
	}
	return lines;
}

export function startsWithAny(text, prefixes)
{
	return prefixes.some((prefix) => text.startsWith(prefix));
}

export function readJson(file)
{
	return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

// Removes "--name <value>" from args. Returns [value or undefined, remaining args].
export function takeValue(args, name)
{
	const index = args.indexOf(name);
	if (index < 0)
	{
		return [undefined, args];
	}
	return [args[index + 1], [...args.slice(0, index), ...args.slice(index + 2)]];
}

export function takeSwitch(args, name)
{
	return [args.includes(name), args.filter((arg) => arg !== name)];
}

export function sleep(milliseconds)
{
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
