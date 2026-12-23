// Tries to cross the line between customers, inside one transaction that is always rolled back.
import { randomUUID } from 'node:crypto';
import { fill } from './fill.js';
import { suggestFix } from './fix.js';
import { buildModel, full, ident, ownerSql, readSchema } from './model.js';

export const ACTIONS = ['read', 'add', 'change', 'delete'];
export const ACTORS = ['stranger', 'customer'];
const ROLES = { stranger: 'anon', customer: 'authenticated' };
const UNSAFE = /dblink|\bhttp(_get|_post|_put|_delete)?\s*\(|pg_sleep|pg_terminate|pg_cancel|lo_export|pg_read_file/i;

const affected = (result) => result.rowCount ?? result.affectedRows ?? 0;

export async function scan(db, options = {}) {
  const schemas = options.schemas || ['public'];
  await db.query('begin');
  try {
    await db.query(`set local statement_timeout = '10s'`);
    await db.query(`set local lock_timeout = '3s'`);
    const roles = (await db.query(`select rolname from pg_roles where rolname in ('anon', 'authenticated')`)).rows;
    if (roles.length < 2) throw new Error('This database has no "anon" and "authenticated" roles. leakmap tests databases set up like Supabase.');

    const model = buildModel(await readSchema(db, schemas), options);
    const real = (await loadPeople(db, model)).tenants.length;
    const madeUp = options.fill === false ? null : await fill(db, model.tables, model);
    const people = await loadPeople(db, model);
    const tables = [];
    for (const table of model.tables) tables.push(await scanTable(db, table, people, madeUp));
    const functions = options.functions === false ? [] : await scanFunctions(db, schemas, model, people);

    const result = {
      tenant: model.tenant && `${model.tenant.schema}.${model.tenant.name}`,
      members: model.members && `${model.members.table.schema}.${model.members.table.name}`,
      customers: real, madeUp: !!madeUp,
      tables, functions,
    };
    applyAllowed(result, options.allow || []);
    for (const t of summarize(result).leakyTables) t.fix = suggestFix(t, model);
    return result;
  } finally {
    await db.query('rollback');
  }
}

/* ---------- who is who ---------- */

async function loadPeople(db, { tenant, members }) {
  const rows = members
    ? (await db.query(`select distinct ${ident(members.user)}::text as "user", ${ident(members.tenant)}::text as tenant from ${full(members.table)}
        where ${ident(members.user)} is not null and ${ident(members.tenant)} is not null limit 5000`)).rows
    : [];
  const byUser = new Map();
  for (const r of rows) byUser.set(r.user, (byUser.get(r.user) || new Set()).add(r.tenant));
  const nobody = randomUUID(); // signed in, but a member of nothing
  const users = [...byUser.keys()];
  return {
    tenant,
    tenants: [...new Set(rows.map((r) => r.tenant))],
    /** A real customer with no tie to this owner, or a brand new account when there is none. */
    outsider(kind, owner) {
      const theirs = kind === 'user' ? byUser.get(owner) || new Set() : new Set([owner]);
      return users.find((u) => u !== owner && ![...byUser.get(u)].some((t) => theirs.has(t))) || nobody;
    },
  };
}

/** Runs `work` as a stranger or another customer. The savepoint undoes the role, the login and any change. */
async function as(db, actor, user, work) {
  await db.query('savepoint leakmap');
  try {
    const claims = actor === 'customer' ? { sub: user, role: 'authenticated', aud: 'authenticated' } : { role: 'anon' };
    await db.query(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true), set_config('request.jwt.claim.role', $3, true)`,
      [JSON.stringify(claims), claims.sub || '', claims.role]);
    await db.query(`set local role ${ROLES[actor]}`);
    return await work();
  } finally {
    await db.query('rollback to savepoint leakmap');
    await db.query('release savepoint leakmap');
  }
}

/* ---------- tables ---------- */

const open = (detail) => ({ status: 'open', detail });
const closed = (detail) => ({ status: 'closed', detail });
const untested = (detail) => ({ status: 'untested', detail });

/**
 * What an error says about the rules. Postgres checks RLS before constraints, so a constraint error means RLS said yes.
 * But a trigger can raise the same code by hand, and it runs before RLS. Only a real constraint names itself.
 */
function verdict(error, action) {
  const code = error.code || '';
  if (code === '42501') return closed('refused');
  const rule = error.constraint || (code === '23502' && error.column);
  if (code.startsWith('23') && rule) return open(`The rules allow it. Only a constraint stopped this ${action} (${rule}).`);
  if (code.startsWith('23') || code === 'P0001') return closed('stopped by a trigger');
  if (code === '55000' || code === '0A000' || code === '42809') return closed('not possible on this view');
  return untested(error.message.split('\n')[0]);
}

async function scanTable(db, table, people, madeUp) {
  const report = {
    name: `${table.schema}.${table.name}`, kind: { v: 'view', m: 'materialized view' }[table.kind] || 'table', rls: table.rls,
    owner: table.owner && { kind: table.owner.kind, via: [...table.owner.steps.map((s) => s.table.name), table.owner.column].join('.') },
    policies: table.policies, access: {},
  };
  for (const actor of ACTORS) report.access[actor] = Object.fromEntries(ACTIONS.map((a) => [a, untested('')]));

  if (!table.owner) {
    report.note = 'No link to a customer was found, so it is treated as shared data. Check who may change it.';
    for (const actor of ACTORS) report.access[actor] = await granted(db, table, ROLES[actor], actor);
    return report;
  }

  const owner = ownerSql(table.owner);
  const keys = table.pk.map((name) => ({ name, type: table.columns.find((c) => c.name === name).type }));
  const rows = (await db.query(
    `select distinct on (o) o, k, j from (select ${owner}::text as o, array[${keys.map((k) => `x0.${ident(k.name)}::text`).join(', ')}]::text[] as k, to_jsonb(x0)::text as j
       from ${full(table)} x0 limit 20000) s where o is not null order by o limit 3`)).rows;

  if (!rows.length) {
    const why = madeUp?.failed.get(table.oid);
    report.note = `There are no rows to test with${why ? `, and none could be made up: ${why}` : ''}.`;
    const isTable = table.kind === 'r' || table.kind === 'p';
    if (isTable && !table.rls) {
      report.note = 'No rows to test with, but row level security is off, so every row added here will be open.';
      for (const actor of ACTORS) report.access[actor] = await granted(db, table, ROLES[actor], actor);
    }
    return report;
  }

  for (const actor of ACTORS) {
    for (const row of rows) {
      const user = people.outsider(table.owner.kind, row.o);
      for (const action of ACTIONS) {
        if (report.access[actor][action].status === 'open') continue;
        report.access[actor][action] = await as(db, actor, user, () => probe(db, table, keys, row, action, ROLES[actor])).catch((e) => verdict(e, action));
      }
    }
  }
  return report;
}

/** With nothing to try on, fall back to what the role was granted and whether RLS is on. */
async function granted(db, table, role, actor) {
  const result = {};
  for (const [action, privilege] of [['read', 'select'], ['add', 'insert'], ['change', 'update'], ['delete', 'delete']]) {
    const { rows } = await db.query(`select has_table_privilege($1, $2::oid, $3) as ok`, [role, table.oid, privilege]);
    const letter = { read: 'r', add: 'a', change: 'w', delete: 'd' }[action];
    const policy = table.policies.some((p) => p.permissive && (p.command === '*' || p.command === letter));
    if (!rows[0].ok) result[action] = closed('not granted');
    else if (table.kind === 'v' || table.kind === 'm') result[action] = action === 'read' ? { status: 'shared', detail: 'readable' } : closed('');
    else if (table.rls && !policy) result[action] = closed('no policy allows it');
    else if (table.rls) result[action] = { status: 'shared', detail: 'depends on a policy' };
    else result[action] = action === 'read' && table.owner == null ? { status: 'shared', detail: 'readable' } : open(`Row level security is off, so ${actor === 'stranger' ? 'anyone' : 'any customer'} can ${action} here.`);
  }
  return result;
}

async function probe(db, table, keys, row, action, role) {
  const where = keys.length
    ? { sql: keys.map((k, i) => `${ident(k.name)} = $${i + 1}::${k.type}`).join(' and '), values: row.k }
    : table.owner.steps.length === 0 ? { sql: `${ident(table.owner.column)}::text = $1`, values: [row.o] } : null;
  if (!where) return untested('no primary key');

  if (action === 'read') {
    const found = await db.query(`select 1 from ${full(table)} where ${where.sql} limit 1`, where.values);
    return found.rows.length ? open("Read another customer's row.") : closed('no rows');
  }
  if (table.kind === 'm') return closed('');
  if (action === 'delete') {
    const n = affected(await db.query(`delete from ${full(table)} where ${where.sql}`, where.values));
    return n ? open("Deleted another customer's row.") : closed('no rows');
  }

  const may = action === 'add' ? 'insert' : 'update';
  const usable = [];
  for (const c of table.columns.filter((c) => !c.generated)) {
    if ((await db.query(`select has_column_privilege($1, $2::oid, $3, $4) as ok`, [role, table.oid, c.name, may])).rows[0].ok) usable.push(c);
  }
  if (!usable.length) return closed('not granted');

  if (action === 'change') {
    const plain = usable.find((c) => !table.pk.includes(c.name)) || usable[0];
    const n = affected(await db.query(`update ${full(table)} set ${ident(plain.name)} = ${ident(plain.name)} where ${where.sql}`, where.values));
    return n ? open("Changed another customer's row.") : closed('no rows');
  }

  // add: a copy of their row with a new key, so it lands in the other customer's account
  const copy = JSON.parse(row.j);
  const linked = new Set(table.links.map((l) => l.column));
  const columns = usable.filter((c) => copy[c.name] !== null && !(table.pk.includes(c.name) && c.serial));
  for (const c of columns) if (table.pk.includes(c.name) && c.type === 'uuid' && !linked.has(c.name)) copy[c.name] = randomUUID();
  const names = columns.map((c) => ident(c.name)).join(', ');
  await db.query(`insert into ${full(table)} (${names}) select ${names} from jsonb_populate_record(null::${full(table)}, $1::jsonb)`, [JSON.stringify(copy)]);
  return open("Added a row to another customer's account.");
}

/* ---------- functions ---------- */

const singular = (name) => name.replace(/ies$/, 'y').replace(/(ss|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1');
const plainName = (arg) => arg.toLowerCase().replace(/^_+/, '').replace(/^(p|in|arg|target|the)_/, '').replace(/_+$/, '');

/** For arguments that don't point at anyone's data, any value will do. Ids and tokens are never invented: a wrong one proves nothing. */
function harmless(name, type) {
  if (type === 'boolean') return 'true';
  if (/^(smallint|integer|bigint|numeric|real|double precision)$/.test(type) && !/(^|_)(id|code|pin)$/.test(name)) return '1';
  if (type === 'date') return '2030-01-15';
  if (/^timestamp/.test(type)) return '2030-01-15 09:00:00';
  if (/^time/.test(type)) return '09:00';
  if (type === 'interval') return '1 hour';
  if (type === 'text' && /(note|name|label|title|body|message|reason|comment|description)$/.test(name)) return 'test';
  return null;
}

/** Functions often refuse politely: { "ok": false } or { "error": "not_allowed" }. */
function isRefusal(text) {
  try {
    const answer = JSON.parse(text);
    return !!answer && typeof answer === 'object' && (answer.ok === false || answer.success === false || (!!answer.error && !answer.data)
      || /^(not_?found|not_?allowed|forbidden|denied|unauthori[sz]ed|invalid|error)$/i.test(answer.status ?? answer.result ?? ''));
  } catch {
    return false;
  }
}

async function scanFunctions(db, schemas, model, people) {
  const functions = (await db.query(
    `select p.oid::int as oid, n.nspname as schema, p.proname as name, p.provolatile as volatility, p.prosrc as source,
       pg_get_function_identity_arguments(p.oid) as signature, p.pronargs::int as nargs, p.pronargdefaults::int as defaults,
       coalesce(p.proargnames, '{}') as names, coalesce(p.proargmodes::text[], '{}') as modes,
       array(select format_type(t, null) from unnest(p.proargtypes) with ordinality u(t, i) order by i) as types,
       has_function_privilege('anon', p.oid, 'execute') as stranger, has_function_privilege('authenticated', p.oid, 'execute') as customer
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = any($1) and p.prokind = 'f' and p.prosecdef and p.prorettype <> 'trigger'::regtype and p.prorettype <> 'event_trigger'::regtype
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
     order by n.nspname, p.proname`, [schemas])).rows.filter((f) => f.stranger || f.customer);
  if (!functions.length) return [];

  // The customer with the most data makes the most convincing victim.
  const owned = model.tables.filter((t) => t.owner?.kind === 'tenant' && (t.kind === 'r' || t.kind === 'p'));
  let victim = null;
  for (const tenant of people.tenants.slice(0, 25)) {
    let filled = 0;
    for (const t of owned) filled += (await db.query(`select exists(select 1 from ${full(t)} x0 where ${ownerSql(t.owner)}::text = $1) as ok`, [tenant])).rows[0].ok ? 1 : 0;
    if (!victim || filled > victim.filled) victim = { tenant, filled };
  }
  const samples = new Map();
  if (victim) {
    for (const t of owned) {
      const rows = (await db.query(`select ${t.columns.map((c, i) => `x0.${ident(c.name)}::text as c${i}`).join(', ')} from ${full(t)} x0 where ${ownerSql(t.owner)}::text = $1 limit 1`, [victim.tenant])).rows;
      if (rows[0]) samples.set(t, Object.fromEntries(t.columns.map((c, i) => [c.name, rows[0][`c${i}`]])));
    }
  }

  const valueFor = (arg, type) => {
    const name = plainName(arg);
    const base = (s) => s.replace(/\(.*\)/, '');
    const fits = (t, column) => {
      const c = t.columns.find((x) => x.name === column);
      return c && (base(c.type) === base(type) || (/^(text|character varying)$/.test(base(c.type)) && base(type) === 'text')) ? samples.get(t)[column] : null;
    };
    const tenantKey = model.tenant?.columns.find((c) => c.name === model.tenant.pk[0]);
    if (tenantKey?.type === type && [`${singular(model.tenant.name)}_id`, singular(model.tenant.name), 'tenant_id', 'tenant'].includes(name)) return victim.tenant;
    for (const t of samples.keys()) if (name === `${singular(t.name)}_id` && t.pk.length === 1 && fits(t, t.pk[0])) return fits(t, t.pk[0]);
    for (const t of samples.keys()) if (fits(t, name)) return fits(t, name);
    for (const t of samples.keys()) for (const c of t.columns) if (c.name.endsWith(`_${name}`) && fits(t, c.name)) return fits(t, c.name);
    return harmless(name, type);
  };

  const snapshot = async () => {
    if (!owned.length) return '';
    const parts = owned.map((t, i) => `select ${i} as i, count(*)::text || md5(coalesce(string_agg(md5(x0::text), '' order by md5(x0::text)), '')) as h from ${full(t)} x0 where ${ownerSql(t.owner)}::text = $1`);
    return (await db.query(`${parts.join(' union all ')} order by i`, [victim.tenant])).rows.map((r) => r.h);
  };
  const before = victim ? await snapshot() : null;

  const reports = [];
  for (const f of functions) {
    const report = { name: `${f.schema}.${f.name}`, signature: f.signature, access: {} };
    const names = f.modes.length ? f.names.filter((_, i) => f.modes[i] === 'i' || f.modes[i] === 'b' || f.modes[i] === 'v') : f.names.slice(0, f.nargs);
    const required = f.types.slice(0, f.nargs - f.defaults).map((type, i) => ({ name: names[i], type }));
    const args = victim ? required.map((a) => ({ ...a, value: a.name ? valueFor(a.name, a.type) : null })) : [];
    const missing = args.filter((a) => a.value === null).map((a) => a.name || a.type);
    const reason = !victim ? 'there is no customer to try with' : UNSAFE.test(f.source) ? 'it reaches outside the database, so it was not run' : missing.length ? `no value found for ${missing.join(', ')}` : '';

    for (const actor of ACTORS) {
      if (!f[actor]) report.access[actor] = closed('not granted');
      else if (reason) report.access[actor] = untested(reason);
      else {
        const user = people.outsider('tenant', victim.tenant);
        report.access[actor] = await as(db, actor, user, async () => {
          const call = `${ident(f.schema)}.${ident(f.name)}(${args.map((a, i) => `${ident(a.name)} => $${i + 1}::${a.type}`).join(', ')})`;
          const { rows } = await db.query(`select to_jsonb(r)::text as r from ${call} r limit 5`, args.map((a) => a.value));
          await db.query('reset role');
          const after = f.volatility === 'v' ? await snapshot() : before;
          const changed = owned.filter((_, i) => after[i] !== before[i]).map((t) => t.name);
          const secret = args.find((a) => /token|secret|password|(^|_)key$/.test(a.name));
          if (changed.length && secret) return { status: 'check', detail: `Changed ${changed.join(', ')} for someone who has the right ${secret.name}. Fine for a link you send out.` };
          if (changed.length) return open(`Changed another customer's data in ${changed.join(', ')}.`);
          const told = rows.map((r) => r.r).filter((r) => r !== null && !isRefusal(r) && !['null', '[]', '{}', 'false', '""', '0'].includes(r) && !/^\{"[^"]+": ?(null|false|0|\[\]|"")\}$/.test(r));
          return told.length && args.length ? { status: 'check', detail: secret ? `Answered someone who has the right ${secret.name}. Fine for a link you send out.` : 'Answered with data. Fine if this is meant to be public.' } : closed('nothing returned');
        }).catch((e) => (['P0001', '42501', '28000', 'P0002'].includes(e.code) ? closed('refused') : untested(e.message.split('\n')[0])));
      }
    }
    if (ACTORS.some((a) => report.access[a].status !== 'closed')) report.args = args.map((a) => a.name);
    reports.push(report);
  }
  return reports;
}

/* ---------- what you said is fine ---------- */

/** "services:read" for both, "stranger:services:read" for one, "services:*" or a function name for everything. */
function applyAllowed(result, allow) {
  const rules = allow.map((text) => {
    const parts = text.split(':');
    const actor = ACTORS.includes(parts[0]) ? parts.shift() : null;
    return { actor, name: parts[0], action: parts[1] || '*', text, used: false };
  });
  const hit = (name, actor, action) => {
    const rule = rules.find((r) => (r.name === name || `public.${r.name}` === name) && (!r.actor || r.actor === actor) && (r.action === '*' || action === null || r.action === action));
    if (rule) rule.used = true;
    return !!rule;
  };
  for (const t of result.tables) for (const actor of ACTORS) for (const action of ACTIONS) {
    const cell = t.access[actor][action];
    if (cell.status === 'open' && hit(t.name, actor, action)) t.access[actor][action] = { status: 'allowed', detail: 'You marked this as intended.' };
  }
  for (const f of result.functions) for (const actor of ACTORS) {
    if (['open', 'check'].includes(f.access[actor].status) && hit(f.name, actor, null)) f.access[actor] = { status: 'allowed', detail: 'You marked this as intended.' };
  }
  result.unusedAllow = rules.filter((r) => !r.used).map((r) => r.text);
}

export function summarize(result) {
  const cells = (t) => ACTORS.flatMap((actor) => ACTIONS.map((action) => ({ actor, action, ...t.access[actor][action] })));
  const leakyTables = result.tables.filter((t) => cells(t).some((c) => c.status === 'open'));
  const leakyFunctions = result.functions.filter((f) => ACTORS.some((a) => f.access[a].status === 'open'));
  const tested = result.tables.filter((t) => t.owner && cells(t).some((c) => c.status !== 'untested')).length;
  return {
    leakyTables, leakyFunctions, tested,
    leaks: leakyTables.length + leakyFunctions.length,
    checks: result.functions.filter((f) => ACTORS.some((a) => f.access[a].status === 'check')),
    untestedTables: result.tables.filter((t) => cells(t).every((c) => c.status === 'untested')),
    untestedFunctions: result.functions.filter((f) => ACTORS.some((a) => f.access[a].status === 'untested')),
  };
}
