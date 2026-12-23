// Works out, from the schema alone, which customer ("tenant") each row belongs to.

export const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
export const full = (t) => `${ident(t.schema)}.${ident(t.name)}`;

const TENANT_NAME = /^(compan(y|ies)|org(anization|anisation)?s?|tenants?|workspaces?|teams?|accounts?|shops?|stores?|business(es)?|clinics?|schools?|agenc(y|ies)|projects?)$/i;
const USER_COLUMN = /^(user_?id|owner_?id|profile_?id|member_?id|created_by|author_?id)$/i;

export async function readSchema(db, schemas) {
  const tables = (await db.query(
    `select c.oid::int as oid, n.nspname as schema, c.relname as name, c.relkind as kind, c.relrowsecurity as rls,
       (select coalesce(json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
          'generated', a.attgenerated <> '' or a.attidentity = 'a', 'required', a.attnotnull, 'default', d.adbin is not null, 'serial', a.attidentity <> '' or coalesce(pg_get_expr(d.adbin, d.adrelid) like 'nextval(%', false)) order by a.attnum), '[]')
        from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
       (select coalesce(json_agg(a.attname), '[]') from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = c.oid and i.indisprimary) as pk,
       (select coalesce(json_agg(json_build_object('name', p.polname, 'command', p.polcmd, 'permissive', p.polpermissive,
          'using', pg_get_expr(p.polqual, p.polrelid), 'check', pg_get_expr(p.polwithcheck, p.polrelid))), '[]')
        from pg_policy p where p.polrelid = c.oid) as policies
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = any($1) and c.relkind in ('r', 'p', 'v', 'm') and not c.relispartition
       and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
     order by n.nspname, c.relname`, [schemas])).rows;

  const links = (await db.query(
    `select con.conrelid::int as "from", a.attname as "column", con.confrelid::int as "to", fa.attname as "toColumn",
       fn.nspname as "toSchema", fc.relname as "toName"
     from pg_constraint con
     join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
     join pg_attribute fa on fa.attrelid = con.confrelid and fa.attnum = con.confkey[1]
     join pg_class fc on fc.oid = con.confrelid join pg_namespace fn on fn.oid = fc.relnamespace
     where con.contype = 'f' and array_length(con.conkey, 1) = 1`)).rows;

  for (const t of tables) t.links = links.filter((l) => l.from === t.oid);
  return tables;
}

/** Columns that hold a user's id: a link to auth.users (directly or through a profiles table), or a telling name. */
function userColumns(tables) {
  const isUser = (l) => l.toSchema === 'auth' && l.toName === 'users';
  const profiles = new Set(tables.filter((t) => t.links.some((l) => isUser(l) && t.pk.length === 1 && t.pk[0] === l.column)).map((t) => t.oid));
  for (const t of tables) {
    const linked = t.links.filter((l) => isUser(l) || (profiles.has(l.to) && l.to !== t.oid)).map((l) => l.column);
    const elsewhere = new Set(t.links.filter((l) => !linked.includes(l.column)).map((l) => l.column));
    const named = t.columns.filter((c) => c.type === 'uuid' && USER_COLUMN.test(c.name) && !elsewhere.has(c.name)).map((c) => c.name);
    t.userColumns = [...new Set([...linked, ...named])];
  }
}

const find = (tables, wanted) => {
  const found = tables.find((t) => t.name === wanted || `${t.schema}.${t.name}` === wanted);
  if (!found) throw new Error(`There is no table called "${wanted}".`);
  return found;
};

export function buildModel(tables, options = {}) {
  userColumns(tables);
  const base = tables.filter((t) => t.kind === 'r' || t.kind === 'p');
  const linkTo = (t, target) => t.links.find((l) => l.to === target.oid);
  const memberTables = (tenant) => base.filter((t) => t !== tenant && t.userColumns.length && linkTo(t, tenant));

  let tenant = options.tenant ? find(tables, options.tenant) : null;
  if (!tenant) {
    const score = (t) => (TENANT_NAME.test(t.name) ? 10 : 0) + base.filter((o) => o !== t && linkTo(o, t)).length;
    tenant = base
      .filter((t) => t.pk.length === 1 && (memberTables(t).length || (t.userColumns.length && TENANT_NAME.test(t.name))) && !t.userColumns.includes(t.pk[0]))
      .filter((t) => TENANT_NAME.test(t.name) || memberTables(t).some((m) => /member|user|staff|role/i.test(m.name)))
      .sort((a, b) => score(b) - score(a))[0] || null;
  }

  let members = null;
  if (tenant) {
    const table = options.members
      ? find(tables, options.members)
      : memberTables(tenant).sort((a, b) => /member|user|staff|role/i.test(b.name) - /member|user|staff|role/i.test(a.name) || a.columns.length - b.columns.length)[0];
    if (table && (options.members || /member|user|staff|role/i.test(table.name))) {
      const link = linkTo(table, tenant);
      if (!link || !table.userColumns.length) throw new Error(`"${table.name}" does not link users to "${tenant.name}".`);
      const user = table.userColumns.find((c) => /user|profile|member/i.test(c)) || table.userColumns[0];
      members = { table, user, tenant: link.column };
    } else if (tenant.userColumns.length) {
      members = { table: tenant, user: tenant.userColumns[0], tenant: tenant.pk[0] };
    }
  }
  const tenantColumns = new Set(tenant ? base.map((t) => linkTo(t, tenant)?.column).filter(Boolean) : []);

  // How to get from a row to its owner: its own column, or up to three links away (order_items -> orders -> companies).
  const ownerOf = (start) => {
    if (tenant) {
      if (start === tenant) return { kind: 'tenant', steps: [], column: tenant.pk[0] };
      let paths = [{ table: start, steps: [] }];
      const seen = new Set([start.oid]);
      for (let depth = 0; depth <= 3; depth++) {
        for (const p of paths) {
          const direct = linkTo(p.table, tenant)?.column || (p.table.kind === 'v' || p.table.kind === 'm' ? p.table.columns.find((c) => tenantColumns.has(c.name))?.name : null);
          if (direct) return { kind: 'tenant', steps: p.steps, column: direct };
        }
        paths = paths.flatMap((p) => p.table.links.map((l) => {
          const next = base.find((t) => t.oid === l.to);
          if (!next || seen.has(next.oid)) return null;
          seen.add(next.oid);
          return { table: next, steps: [...p.steps, { column: l.column, table: next, key: l.toColumn }] };
        }).filter(Boolean));
      }
    }
    return start.userColumns.length ? { kind: 'user', steps: [], column: start.userColumns[0] } : null;
  };
  for (const t of tables) t.owner = ownerOf(t);
  return { tables, tenant, members };
}

/** SQL for the owner id of a row in table alias x0. */
export function ownerSql(owner) {
  const build = (i) => (i === owner.steps.length
    ? `x${i}.${ident(owner.column)}`
    : `(select ${build(i + 1)} from ${full(owner.steps[i].table)} x${i + 1} where x${i + 1}.${ident(owner.steps[i].key)} = x${i}.${ident(owner.steps[i].column)})`);
  return build(0);
}
