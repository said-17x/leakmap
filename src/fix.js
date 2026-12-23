// Suggested SQL. A starting point to read and adapt, never applied by leakmap.
import { full, ident } from './model.js';

export function suggestFix(table, model) {
  const t = model.tables.find((x) => `${x.schema}.${x.name}` === table.name);
  if (!t || !t.owner) return '';
  if (t.kind === 'v') return `alter view ${full(t)} set (security_invoker = on); -- follow the rules of the person asking (Postgres 15+)`;
  if (t.kind === 'm') return `revoke all on ${full(t)} from anon, authenticated; -- materialized views can't have row level security`;
  const lines = [];
  if (!t.rls) lines.push(`alter table ${full(t)} enable row level security;`);
  const wide = t.policies.filter((p) => p.permissive && [p.using, p.check].some((e) => e && /^\(?(true|\(?\s*(\(\s*select\s+)?auth\.(role|uid)\(\).*(is not null|'authenticated'.*))\)?$/i.test(e.trim())));
  for (const p of wide) lines.push(`drop policy ${ident(p.name)} on ${full(t)}; -- lets everyone it applies to through`);
  if (t.owner.kind === 'user') lines.push(`create policy "own rows" on ${full(t)} for all to authenticated\n  using (${ident(t.owner.column)} = (select auth.uid())) with check (${ident(t.owner.column)} = (select auth.uid()));`);
  else if (t.owner.steps.length === 0 && model.members) {
    const m = model.members;
    const test = `${ident(t.owner.column)} in (select ${ident(m.tenant)} from ${full(m.table)} where ${ident(m.user)} = (select auth.uid()))`;
    lines.push(`create policy "members only" on ${full(t)} for all to authenticated\n  using (${test})\n  with check (${test});`);
  } else lines.push(`-- Add a policy on ${full(t)} that follows ${table.owner.via} to the customer's members.`);
  return lines.join('\n');
}
