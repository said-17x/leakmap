// Loads the made-up app into a local Supabase and checks that the command finds its holes. Used by CI: it adds tables.
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { sql } from './fixture.js';

const client = new pg.Client('postgresql://postgres:postgres@127.0.0.1:54322/postgres');
await client.connect();
await client.query(sql().replace(/^[\s\S]*?(?=create table companies)/, ''));
await client.end();
const run = spawnSync(process.execPath, ['bin/leakmap.js', '--allow', 'services:read'], { encoding: 'utf8' });
console.log(run.stdout, run.stderr);
if (run.status !== 1 || !run.stdout.includes('4 tables and 1 function let the wrong people in')) process.exit(1);
