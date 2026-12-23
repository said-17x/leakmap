// Rebuilds docs/index.html from the made-up salon app in fixture.js.
import { writeFileSync } from 'node:fs';
import { scan, toHtml, toText } from '../src/index.js';
import { database } from './fixture.js';

const result = await scan(await database(), { allow: ['services:read'] });
console.log(toText(result, { color: process.stdout.isTTY }));
writeFileSync(new URL('../docs/example.html', import.meta.url), toHtml(result, { title: 'Leak map: example salon app' }));
