import { ACTIONS, ACTORS, summarize } from './scan.js';

const WHO = { stranger: 'Stranger', customer: 'Other customer' };
const MARK = { open: 'OPEN', closed: '-', shared: 'shared', allowed: 'ok', untested: '?' };

/** One line per finding; the same finding for both kinds of visitor is said once. */
export function findings(x) {
  const cells = (actor) => (x.access[actor].status ? [x.access[actor]] : ACTIONS.map((a) => x.access[actor][a]));
  const [stranger, customer] = ACTORS.map(cells);
  return stranger.flatMap((s, i) => {
    const c = customer[i];
    const found = [s, c].map((cell) => cell.status === 'open');
    if (found[0] && found[1] && s.detail === c.detail) return [{ who: 'Anyone, even signed out', detail: s.detail }];
    return [found[0] && { who: 'A stranger, signed out', detail: s.detail }, found[1] && { who: 'Another customer', detail: c.detail }].filter(Boolean);
  });
}

export function headline(s) {
  if (!s.leaks && !s.tested) return 'Nothing could be tested.';
  if (!s.leaks) return s.untestedTables.length ? 'No leaks found in what could be tested.' : 'No leaks found.';
  const part = (n, one, many) => (n ? `${n} ${n === 1 ? one : many}` : '');
  return `${[part(s.leakyTables.length, 'table', 'tables'), part(s.leakyFunctions.length, 'function', 'functions')].filter(Boolean).join(' and ')} let the wrong people in.`;
}

export function toText(result, { color = false } = {}) {
  const paint = (code, text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const s = summarize(result);
  const out = ['', paint('1', headline(s)), ''];
  out.push(result.tenant
    ? `Customers are rows in ${result.tenant}${result.members ? `, their people are in ${result.members}` : ''}. ${result.customers} found.${result.madeUp ? ' Two made-up customers were added for the test, then removed.' : ''}`
    : 'No customer table was found, so rows are checked by the user who owns them. Name one with --tenant.', '');

  const short = (name) => name.replace(/^public\./, '');
  const width = Math.max(12, ...result.tables.map((t) => short(t.name).length)) + 2;
  out.push(' '.repeat(width) + ACTORS.map((a) => WHO[a].padEnd(32)).join(''));
  out.push(' '.repeat(width) + ACTORS.map(() => ACTIONS.map((a) => a.padEnd(8)).join('')).join(''));
  for (const t of result.tables) {
    out.push(short(t.name).padEnd(width) + ACTORS.map((actor) => ACTIONS.map((a) => {
      const { status } = t.access[actor][a];
      const text = MARK[status].padEnd(8);
      return status === 'open' ? paint('1;31', text) : status === 'closed' ? paint('32', text) : text;
    }).join('')).join(''));
  }

  for (const t of s.leakyTables) {
    out.push('', paint('1;31', `LEAK  ${t.name}`));
    for (const f of findings(t)) out.push(`  ${f.who}: ${f.detail}`);
    if (t.fix) out.push('  Possible fix, to read before you use it:', ...t.fix.split('\n').map((l) => `    ${l}`));
  }
  for (const f of s.leakyFunctions) {
    out.push('', paint('1;31', `LEAK  ${f.name}(${f.signature})`));
    for (const x of findings(f)) out.push(`  ${x.who}: ${x.detail}`);
    out.push('  It runs with its owner\'s rights, so it must check who is asking. If this is intended, allow it by name.');
  }
  if (s.checks.length) out.push('', 'Functions to look at. They worked for someone outside, which is fine if they are meant to be public:', ...s.checks.map((f) => `  ${f.name}: ${ACTORS.map((a) => f.access[a]).find((c) => c.status === "check").detail}`));
  if (s.untestedTables.length) out.push('', 'Not tested:', ...s.untestedTables.map((t) => `  ${t.name}: ${t.note || t.access.stranger.read.detail}`));
  if (s.untestedFunctions.length) out.push('', 'Functions not tested:', ...s.untestedFunctions.map((f) => `  ${f.name}: ${ACTORS.map((a) => f.access[a]).find((c) => c.status === 'untested').detail}`));
  if (result.unusedAllow.length) out.push('', `Allowed but no longer open, so you can remove them: ${result.unusedAllow.join(', ')}`);
  out.push('', 'Everything was undone. Nothing in the database changed.', '');
  return out.join('\n');
}
