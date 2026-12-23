#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { scan, summarize, toHtml, toText } from '../src/index.js';

// The port "supabase start" uses, from supabase/config.toml when there is one.
function localUrl() {
  let port = 54322;
  try {
    const db = readFileSync('supabase/config.toml', 'utf8').split(/^\[/m).find((part) => part.startsWith('db]'));
    port = Number(/^port\s*=\s*(\d+)/m.exec(db)?.[1]) || port;
  } catch { /* not in a Supabase project */ }
  return `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
}
const HELP = `
leakmap: see which customers can reach each other's data

  npx leakmap                      test the local Supabase database (supabase start)
  npx leakmap --html map.html      also write the map as a page

  --db <url>          another database (or set LEAKMAP_DB)
  --schema <name>     schema to test, repeatable (default: public)
  --tenant <table>    the table where each row is one customer, when the guess is wrong
  --members <table>   the table linking users to customers
  --allow <rule>      something that is meant to be open, repeatable:
                      services:read, stranger:services:read, services:*, create_booking
  --html, --json <file>
  --no-fill           test only with rows you already have; don't make any up
  --no-functions      only test tables
  --allow-remote      permit a database that is not on this computer

Rules can also live in leakmap.json: { "tenant": "companies", "allow": ["services:read"] }
Exit code: 0 no leaks, 1 leaks found, 2 could not run or nothing could be tested.
`;

const fail = (message) => {
  console.error(`leakmap: ${message}`);
  process.exit(2);
};

let flags;
try {
  flags = parseArgs({
    options: {
      db: { type: 'string' }, schema: { type: 'string', multiple: true }, tenant: { type: 'string' }, members: { type: 'string' },
      allow: { type: 'string', multiple: true }, html: { type: 'string' }, json: { type: 'string' },
      functions: { type: 'boolean', default: true }, fill: { type: 'boolean', default: true }, 'allow-remote': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
    allowNegative: true,
  }).values;
} catch (error) {
  fail(`${error.message}\n${HELP}`);
}
if (flags.help) { console.log(HELP); process.exit(0); }
if (flags.version) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); process.exit(0); }

let file = {};
if (existsSync('leakmap.json')) {
  try { file = JSON.parse(readFileSync('leakmap.json', 'utf8')); } catch (error) { fail(`leakmap.json is not valid JSON: ${error.message}`); }
}

const url = flags.db || process.env.LEAKMAP_DB || localUrl();
let host;
try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { fail('That database address is not a valid URL.'); }
if (!['localhost', '127.0.0.1', '::1'].includes(host) && !flags['allow-remote']) {
  fail(`${host} is not on this computer. leakmap tries to change and delete rows, then undoes it. Use a local copy, or add --allow-remote for a test database.`);
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 8000 });
try {
  await client.connect();
} catch (error) {
  fail(error.code === 'ECONNREFUSED' ? `Nothing is answering at ${host}. Start it with "supabase start", or pass --db.` : `Could not connect: ${error.message}`);
}
try {
  const result = await scan(client, {
    schemas: flags.schema || file.schemas, tenant: flags.tenant || file.tenant, members: flags.members || file.members,
    allow: [...(file.allow || []), ...(flags.allow || [])], functions: flags.functions, fill: flags.fill,
  });
  console.log(toText(result, { color: process.stdout.isTTY && !process.env.NO_COLOR }));
  if (flags.html) { writeFileSync(flags.html, toHtml(result)); console.log(`Map saved to ${flags.html}`); }
  if (flags.json) writeFileSync(flags.json, JSON.stringify(result, null, 2));
  const { leaks, tested } = summarize(result);
  process.exitCode = leaks ? 1 : tested ? 0 : 2;
} catch (error) {
  console.error(`leakmap: ${error.message}`);
  process.exitCode = 2;
} finally {
  await client.end().catch(() => {});
}
