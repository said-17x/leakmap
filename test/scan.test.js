import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, summarize, toHtml, toText } from '../src/index.js';
import { database } from './fixture.js';

const statuses = (table, actor) => Object.values(table.access[actor]).map((c) => c.status).join(' ');
const dump = async (db) => {
  const { rows } = await db.query(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1`);
  const all = {};
  for (const { relname } of rows) all[relname] = (await db.query(`select t::text from ${relname} t order by 1`)).rows;
  return JSON.stringify(all);
};

test('finds every hole, and nothing that is closed', async () => {
  const db = await database();
  const before = await dump(db);
  const result = await scan(db, { allow: ['services:read'], fill: false });
  const table = (name) => result.tables.find((t) => t.name === `public.${name}`);
  const fn = (name) => result.functions.find((f) => f.name === `public.${name}`);

  assert.equal(result.tenant, 'public.companies');
  assert.equal(result.members, 'public.company_members');
  assert.equal(result.customers, 2);

  //                                   read     add      change   delete
  assert.equal(statuses(table('invoices'), 'stranger'), 'open open open open');
  assert.equal(statuses(table('invoices'), 'customer'), 'open open open open');
  assert.equal(statuses(table('booking_notes'), 'stranger'), 'closed closed closed closed');
  assert.equal(statuses(table('booking_notes'), 'customer'), 'open closed closed closed');
  assert.equal(statuses(table('staff_messages'), 'customer'), 'closed open closed closed');
  assert.equal(statuses(table('client_list'), 'stranger'), 'open open open open', 'a simple view can be written through too');
  assert.equal(statuses(table('services'), 'stranger'), 'allowed closed closed closed');
  for (const name of ['companies', 'company_members', 'clients', 'bookings', 'push_subscriptions']) {
    assert.equal(statuses(table(name), 'stranger'), 'closed closed closed closed', name);
    assert.equal(statuses(table(name), 'customer'), 'closed closed closed closed', name);
  }
  assert.equal(statuses(table('waitlist'), 'customer'), 'untested untested untested untested', 'no rows means not tested, never "safe"');
  assert.equal(table('booking_notes').owner.via, 'bookings.company_id');
  assert.equal(table('countries').owner, null);

  assert.equal(fn('remove_push_endpoint').access.stranger.status, 'open');
  assert.match(fn('remove_push_endpoint').access.stranger.detail, /push_subscriptions/);
  assert.equal(fn('booking_by_token').access.stranger.status, 'check');
  assert.equal(fn('rename_company').access.customer.status, 'closed');
  assert.equal(fn('call_webhook').access.customer.status, 'untested', 'never runs code that reaches outside');

  const s = summarize(result);
  assert.deepEqual(s.leakyTables.map((t) => t.name).sort(), ['public.booking_notes', 'public.client_list', 'public.invoices', 'public.staff_messages']);
  assert.deepEqual(s.leakyFunctions.map((f) => f.name), ['public.remove_push_endpoint']);
  assert.equal(await dump(db), before, 'the database is exactly as it was');
});

test('a row blocked by a trigger is not reported as a leak', async () => {
  const db = await database(`
    create function guard() returns trigger language plpgsql as $$ begin raise exception 'wrong company' using errcode = 'check_violation'; end $$;
    create trigger guard before insert on clients for each row execute function guard();`);
  const clients = (await scan(db)).tables.find((t) => t.name === 'public.clients');
  assert.equal(clients.access.customer.add.status, 'closed');
  assert.equal(clients.access.customer.add.detail, 'stopped by a trigger');
});

test('an empty database is tested with made-up customers that are gone afterwards', async () => {
  const db = await database(`
    create type mood as enum ('good', 'bad');
    create table visits (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id),
      starts timestamptz not null, minutes int not null check (minutes >= 5), ends timestamptz not null, check (ends = (starts + make_interval(mins => minutes))),
      hash text not null check (hash ~ '^[0-9a-f]{64}$'), kind text not null check (kind in ('walk-in', 'booked')), feeling mood not null);
    create table impossible (id serial primary key, company_id uuid not null references companies(id), code text not null check (md5(code) = 'nope'));
    grant all on visits to anon; alter table impossible enable row level security;`, { rows: false });
  const before = await dump(db);
  const result = await scan(db);
  const table = (name) => result.tables.find((t) => t.name === `public.${name}`);
  assert.equal(result.customers, 0);
  assert.equal(statuses(table('visits'), 'stranger'), 'open open open open');
  assert.equal(statuses(table('bookings'), 'customer'), 'closed closed closed closed');
  assert.equal(statuses(table('booking_notes'), 'customer'), 'open closed closed closed');
  assert.equal(statuses(table('impossible'), 'stranger'), 'untested untested untested untested');
  assert.match(table('impossible').note, /none could be made up: rule "impossible_code_check"/);
  assert.equal(result.functions.find((f) => f.name === 'public.remove_push_endpoint').access.stranger.status, 'open');
  assert.equal(await dump(db), before);
});

test('the suggested fixes close the holes they are for', async () => {
  const db = await database();
  const first = await scan(db, { allow: ['services:read'] });
  for (const name of ['invoices', 'client_list']) await db.exec(first.tables.find((t) => t.name === `public.${name}`).fix);
  const again = summarize(await scan(db, { allow: ['services:read'] })).leakyTables.map((t) => t.name);
  assert.ok(!again.includes('public.invoices'));
  assert.ok(!again.includes('public.client_list'));
  assert.ok(again.includes('public.booking_notes'));
});

test('a column guard is respected, and a unique constraint is not mistaken for one', async () => {
  const db = await database(`
    alter table invoices enable row level security; create policy anyone on invoices for insert to authenticated with check (true);
    revoke all on clients from anon, authenticated; grant select (id, name) on clients to authenticated; create policy all_read on clients for select to authenticated using (true);`);
  const result = await scan(db);
  const invoices = result.tables.find((t) => t.name === 'public.invoices');
  assert.equal(statuses(invoices, 'customer'), 'closed open closed closed');
  assert.match(invoices.access.customer.add.detail, /Only a constraint stopped/);
  assert.equal(statuses(result.tables.find((t) => t.name === 'public.clients'), 'customer'), 'open closed closed closed');
});

test('apps without companies are checked user by user', async () => {
  const db = await database(`drop schema public cascade; create schema public; grant usage on schema public to anon, authenticated;
    create table public.profiles (id uuid primary key references auth.users(id), name text);
    create table public.todos (id serial primary key, author uuid references public.profiles(id), title text);
    insert into public.profiles select id, 'x' from auth.users; insert into public.todos (author, title) select id, 'milk' from public.profiles;
    grant select, insert, update, delete on all tables in schema public to authenticated;
    alter table public.profiles enable row level security; create policy own on public.profiles for all to authenticated using (id = auth.uid());
    alter table public.todos enable row level security; create policy anyone on public.todos for select to authenticated using (true);`);
  const result = await scan(db);
  assert.equal(result.tenant, null);
  assert.equal(statuses(result.tables.find((t) => t.name === 'public.todos'), 'customer'), 'open closed closed closed');
  assert.equal(statuses(result.tables.find((t) => t.name === 'public.profiles'), 'customer'), 'closed closed closed closed');
});

test('wrong names and missing roles are explained, and the database stays usable', async () => {
  const db = await database();
  await assert.rejects(scan(db, { tenant: 'nope' }), /no table called "nope"/);
  assert.equal((await db.query('select count(*)::int as n from companies')).rows[0].n, 2);
  const result = await scan(db, { allow: ['clients:read'] });
  assert.deepEqual(result.unusedAllow, ['clients:read']);
});

test('reports say what was found, and never run names as HTML', async () => {
  const db = await database(`create table "<img src=x onerror=alert(1)>" (id serial primary key, company_id uuid references companies(id)); insert into "<img src=x onerror=alert(1)>" (company_id) select id from companies; grant select on "<img src=x onerror=alert(1)>" to anon;`);
  const result = await scan(db, { allow: ['services:read'], fill: false });
  const html = toHtml(result);
  assert.ok(!html.includes('<img'));
  assert.match(html, /5 tables and 1 function let the wrong people in/);
  const text = toText(result);
  assert.match(text, /LEAK {2}public\.invoices/);
  assert.match(text, /waitlist: There are no rows to test with/);
  assert.match(text, /Nothing in the database changed/);
});
