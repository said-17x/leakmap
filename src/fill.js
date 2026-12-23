// Makes up two customers, with a row in every table, for databases that are empty or half empty.
// It happens inside the scan's transaction, so none of it is kept.
import { randomBytes, randomUUID } from 'node:crypto';
import { full, ident } from './model.js';

const word = () => randomBytes(6).toString('hex');

export async function fill(db, tables, model) {
  const base = tables.filter((t) => t.kind === 'r' || t.kind === 'p');
  const checks = (await db.query(
    `select conrelid::int as oid, conname as name, pg_get_constraintdef(oid) as def,
       array(select attname::text from pg_attribute where attrelid = conrelid and attnum = any(conkey)) as columns
     from pg_constraint where contype = 'c' and conrelid = any($1::int[])`, [base.map((t) => t.oid)])).rows;
  const enums = new Map((await db.query(
    `select format_type(enumtypid, null) as type, array_agg(enumlabel::text order by enumsortorder) as labels from pg_enum group by enumtypid`)).rows.map((r) => [r.type, r.labels]));

  // Without triggers and link checks, rows can go in as they are. Not every login may do this.
  const quiet = await attempt(db, () => db.query('set local session_replication_role = replica'));

  const users = [randomUUID(), randomUUID()];
  for (const user of users) await attempt(db, () => db.query('insert into auth.users (id) values ($1)', [user]));

  const made = new Map(); // table -> [row for customer 0, row for customer 1]
  const failed = new Map();
  for (const table of inOrder(base)) {
    const rows = [];
    for (const side of [0, 1]) {
      const row = await makeRow(db, table, side, { users, made, enums, checks: checks.filter((c) => c.oid === table.oid) });
      if (row.error) { failed.set(table.oid, row.error); break; }
      rows.push(row.value);
    }
    if (rows.length === 2) made.set(table.oid, rows);
  }
  if (!quiet.error) await db.query('set local session_replication_role = origin');
  return { failed, worked: !!model.tenant && made.has(model.tenant.oid) };
}

async function attempt(db, work) {
  await db.query('savepoint leakmap_fill');
  try {
    const value = await work();
    await db.query('release savepoint leakmap_fill');
    return { value };
  } catch (error) {
    await db.query('rollback to savepoint leakmap_fill');
    await db.query('release savepoint leakmap_fill');
    return { error };
  }
}

/** Tables that others link to come first. */
function inOrder(tables) {
  const byOid = new Map(tables.map((t) => [t.oid, t]));
  const done = new Set();
  const order = [];
  const visit = (t) => {
    if (done.has(t.oid)) return;
    done.add(t.oid);
    for (const l of t.links) if (byOid.has(l.to)) visit(byOid.get(l.to));
    order.push(t);
  };
  tables.forEach(visit);
  return order;
}

async function makeRow(db, table, side, context) {
  const columns = table.columns.filter((c) => !c.generated && !c.serial);
  const fixed = new Map();
  for (const l of table.links) {
    const parent = l.toSchema === 'auth' && l.toName === 'users' ? { [l.toColumn]: context.users[side] } : context.made.get(l.to)?.[side];
    if (parent?.[l.toColumn] != null) fixed.set(l.column, parent[l.toColumn]);
  }
  for (const c of table.userColumns) if (!fixed.has(c)) fixed.set(c, context.users[side]);

  const options = new Map(columns.filter((c) => !fixed.has(c.name)).map((c) => [c.name, candidates(c, side, context)]));
  // Rules like "ends_at = starts_at + duration" say exactly what a column must be, so let Postgres work it out.
  const formulas = new Map();
  for (const { def, columns: used } of context.checks) {
    const match = /^CHECK \(\((\w+) = (\(.+\))\)\)$/s.exec(def);
    if (match && used.length > 1 && used.includes(match[1]) && !new RegExp(`\\b${match[1]}\\b`).test(match[2])) formulas.set(match[1], { sql: match[2], used });
  }
  let last;
  for (const rich of [true, false]) { // every column first, then only the ones that must have a value
    const picks = new Map([...options.keys()].map((name) => [name, 0]));
    for (let tries = 0; tries < 60; tries++) {
      const names = columns.filter((c) => fixed.has(c.name) || (!c.default && (rich || c.required) && options.get(c.name).length)).map((c) => c.name);
      const values = names.map((n) => (fixed.has(n) ? fixed.get(n) : options.get(n)[picks.get(n) % options.get(n).length]));
      const typed = names.map((n, i) => `$${i + 1}::text::${columns.find((c) => c.name === n).type} as ${ident(n)}`);
      const chosen = names.map((n) => (formulas.get(n)?.used.every((c) => names.includes(c)) ? formulas.get(n).sql : `v.${ident(n)}`));
      const list = names.length ? `(${names.map(ident).join(', ')}) select ${chosen.join(', ')} from (select ${typed.join(', ')}) v` : 'default values';
      const result = await attempt(db, () => db.query(`insert into ${full(table)} as x0 ${list} returning ${table.columns.map((c, i) => `x0.${ident(c.name)}::text as c${i}`).join(', ')}`, values));
      if (!result.error) return { value: Object.fromEntries(table.columns.map((c, i) => [c.name, result.value.rows[0][`c${i}`]])) };
      last = result.error;
      // Change only the columns the failed rule is about, one step at a time, like a combination lock.
      const rule = context.checks.find((c) => c.name === last.constraint);
      const wheel = (rule ? rule.columns : names).filter((n) => names.includes(n) && options.get(n)?.length > 1);
      if (!wheel.length) break;
      for (const n of wheel) {
        const next = (picks.get(n) + 1) % options.get(n).length;
        picks.set(n, next);
        if (next) break;
      }
    }
  }
  return { error: last?.constraint ? `rule "${last.constraint}" was not met` : last?.message?.split('\n')[0] || 'unknown reason' };
}

/** Text for simple patterns such as ^[0-9a-f]{64}$. Anything cleverer is left to the other guesses. */
function fromPattern(def) {
  return [...def.matchAll(/~ '\^\[([^\]\\]+)\]\{(\d+)(?:,\d*)?\}\$'/g)].map(([, set, length]) => {
    const letters = [...'0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-'].filter((c) => new RegExp(`[${set}]`).test(c));
    return letters.length ? Array.from(randomBytes(Number(length)), (b) => letters[b % letters.length]).join('') : '';
  }).filter(Boolean);
}

function candidates(column, side, { enums, checks }) {
  const type = column.type.replace(/\(.*\)/, '');
  if (enums.has(type)) return enums.get(type);
  const mine = checks.filter((c) => c.columns.includes(column.name)).map((c) => c.def).join(' ');
  if (/\[\]$/.test(type)) return ['{}'];
  if (type === 'uuid') return [randomUUID()];
  if (type === 'boolean') return ['false', 'true'];
  if (/^json/.test(type)) return ['{}', '[]'];
  if (type === 'bytea') return [`\\x${randomBytes(32).toString('hex')}`, `\\x${randomBytes(16).toString('hex')}`];
  if (type === 'date') return ['2030-01-15', '2030-01-16'];
  if (/^timestamp/.test(type)) return [`2030-01-15 0${8 + side}:00:00`, `2030-01-15 1${side}:30:00`, `2030-01-15 1${5 + side}:00:00`];
  if (/^time/.test(type)) return ['09:00', '18:00', '12:00'];
  if (type === 'interval') return ['1 hour'];
  if (type === 'inet' || type === 'cidr') return ['127.0.0.1'];
  if (/^(smallint|integer|bigint|numeric|real|double precision)$/.test(type)) {
    const named = [...mine.matchAll(/(?<![\w'])(\d+)(?![\w'])/g)].map((m) => m[1]);
    return [...new Set(['1', ...named, '0', '30', '60'])];
  }
  if (/^(text|character varying|character|citext)$/.test(type)) {
    const quoted = [...mine.matchAll(/'((?:[^']|'')*)'::(?:text|character varying|bpchar)/g)].map((m) => m[1].replace(/''/g, "'")).filter((v) => v && !/[\\^$[\]{}|+*]/.test(v));
    const lengths = [...mine.matchAll(/length\([^)]*\)+\s*(?:=|>=|<=|<|>)\s*\(?(\d+)/g)].map((m) => Number(m[1])).filter((n) => n > 0 && n <= 200);
    const unique = word();
    return [...new Set([
      ...fromPattern(mine),
      ...quoted,
      ...lengths.map((n) => (unique + 'a'.repeat(200)).slice(0, n)),
      ...(/mail/i.test(column.name) ? [`${unique}@example.com`] : []),
      ...(/phone|whatsapp|number|mobile/i.test(column.name) ? [`25884${String(1000000 + randomBytes(3).readUIntBE(0, 3) % 8999999)}`] : []),
      ...(/url|endpoint|link/i.test(column.name) ? [`https://example.com/${unique}`] : []),
      `test-${unique}`, `25884${String(1000000 + randomBytes(3).readUIntBE(0, 3) % 8999999)}`, `${unique}@example.com`, 'pt', 'Africa/Maputo', '#112233', 'A', `https://example.com/${unique}`,
    ])];
  }
  return [];
}
