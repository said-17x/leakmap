import { ACTIONS, ACTORS, summarize } from './scan.js';
import { findings, headline } from './text.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const LABEL = { open: 'open', closed: 'closed', shared: 'shared', allowed: 'allowed', untested: 'not tested', check: 'worked' };
const SHAPE = {
  open: '<path d="M12 2.5c4 5 6.5 8 6.5 11.5a6.5 6.5 0 0 1-13 0c0-3.5 2.5-6.5 6.5-11.5z" fill="var(--leak)"/>',
  closed: '<circle cx="12" cy="12" r="7" fill="none" stroke="var(--pipe)" stroke-width="2.5"/><path d="M7 17 17 7" stroke="var(--pipe)" stroke-width="2.5"/>',
  shared: '<circle cx="12" cy="12" r="7" fill="none" stroke="var(--soft)" stroke-width="2.5"/>',
  allowed: '<path d="m6 12.5 4 4 8-9" fill="none" stroke="var(--soft)" stroke-width="2.8"/>',
  untested: '<path d="M8 12h8" stroke="var(--soft)" stroke-width="2.5"/>',
  check: '<circle cx="12" cy="12" r="7" fill="none" stroke="var(--soft)" stroke-width="2.5"/><circle cx="12" cy="12" r="2.5" fill="var(--soft)"/>',
};
const cell = ({ status, detail }, action) =>
  `<td class="${status}" title="${esc(detail || LABEL[status])}"><svg viewBox="0 0 24 24" aria-hidden="true">${SHAPE[status]}</svg><span>${action ? `${action}: ` : ''}${LABEL[status]}</span></td>`;

export function toHtml(result, { title = 'Leak map' } = {}) {
  const s = summarize(result);
  const leaky = new Set([...s.leakyTables, ...s.leakyFunctions]);
  const sort = (list) => [...list].sort((a, b) => leaky.has(b) - leaky.has(a));
  const short = (name) => esc(name.replace(/^public\./, ''));
  const rows = sort(result.tables).map((t) => `<tr${leaky.has(t) ? ' class="leaky"' : ''}><th scope="row">${short(t.name)}${t.kind !== 'table' ? ` <small>${t.kind}</small>` : ''}</th>${ACTORS.map((a) => ACTIONS.map((x) => cell(t.access[a][x], x)).join('')).join('<td class="gap"></td>')}</tr>`).join('');
  const fnRows = sort(result.functions).map((f) => `<tr${leaky.has(f) ? ' class="leaky"' : ''}><th scope="row">${short(f.name)}<small>(${esc(f.signature)})</small></th>${ACTORS.map((a) => cell(f.access[a])).join('')}</tr>`).join('');
    const details = [...s.leakyTables, ...s.leakyFunctions].map((x) => `<article><h3>${short(x.name)}</h3><ul>${findings(x).map((f) => `<li><b>${f.who}:</b> ${esc(f.detail)}</li>`).join('')}</ul>${x.fix ? `<p>A possible fix. Read it before you use it.</p><pre>${esc(x.fix)}</pre>` : x.fix === undefined ? '<p>This function runs with its owner\'s rights, so it has to check who is asking.</p>' : ''}</article>`).join('');
  const notTested = [...s.untestedTables.map((t) => [t.name, t.note || t.access.stranger.read.detail]), ...s.untestedFunctions.map((f) => [f.name, ACTORS.map((a) => f.access[a]).find((c) => c.status === 'untested').detail])];

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#0b1720);--ink:light-dark(#0c2230,#e8f1f5);--pipe:light-dark(#0b5a7a,#6cc3e0);--soft:light-dark(#5b7079,#93a9b3);--leak:light-dark(#d9290f,#ff6b4d);--wash:light-dark(#ffece7,#3a1812);--line:light-dark(#cfdde3,#24404e);--head:light-dark(#0b5a7a,#0d3a4e)}
*{box-sizing:border-box;min-width:0}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 "IBM Plex Sans",system-ui,sans-serif}
header,main{padding:clamp(24px,4vw,48px) max(5vw,16px)}header{background:var(--head);color:#fff}
header>*,main>*{max-width:1120px;margin-inline:auto}h1{font-size:clamp(30px,5vw,48px);line-height:1.05;margin-block:0 12px;letter-spacing:-.02em;text-wrap:balance}
header p{margin-block:0;max-width:1120px;font-size:17px}h2{font-size:24px;margin-block:36px 12px}main h2:first-child{margin-top:0}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}thead th{font-size:14px;font-weight:600;padding:6px 4px;text-align:center}thead .who{border-bottom:2px solid var(--pipe);font-size:16px}
tbody th{text-align:left;font-weight:600;padding:8px 16px 8px 8px;overflow-wrap:anywhere}small{font-weight:400;font-size:14px;color:var(--soft)}
td{text-align:center;padding:6px 4px;border-block:1px solid var(--line)}tbody th{border-block:1px solid var(--line)}td svg{width:26px;height:26px;display:block;margin:auto}td span{font-size:13px;color:var(--soft)}
td.open span{color:var(--leak);font-weight:700}.leaky{background:var(--wash)}.gap{border:0;width:20px;background:var(--bg)}
article{border-top:2px solid var(--leak);padding-block:14px 20px}h3{margin:0 0 6px;font-size:19px}ul{margin:0;padding-left:20px}article p{margin:12px 0 6px}
pre{margin:0;padding:14px;overflow-x:auto;background:var(--head);color:#fff;font:14px/1.5 ui-monospace,Consolas,monospace;border-radius:6px}.fine{color:var(--soft)}.fine span{display:block;max-width:75ch}
</style></head><body>
<header><h1>${esc(headline(s))}</h1><p>${result.tenant ? `leakmap signed in as people who shouldn't have access, then tried to reach the data of each row in <b>${esc(result.tenant)}</b>.` : "leakmap signed in as people who shouldn't have access, then tried to reach each user's rows."} Everything it did was undone.</p></header>
<main><h2>Tables</h2><div class="scroll"><table><thead><tr><td style="border:0"></td><th class="who" colspan="4" scope="colgroup">Stranger</th><td class="gap"></td><th class="who" colspan="4" scope="colgroup">Another customer</th></tr></thead><tbody>${rows}</tbody></table></div>
${fnRows ? `<h2>Functions that skip the table rules</h2><div class="scroll"><table><thead><tr><td style="border:0"></td><th class="who" scope="col">Stranger</th><th class="who" scope="col">Another customer</th></tr></thead><tbody>${fnRows}</tbody></table></div><p class="fine"><span>"Worked" means the function did its job for someone outside. That is fine for public features such as a booking page or a cancel link, so it is not counted as a leak.</span></p>` : ''}
${details ? `<h2>What got through</h2>${details}` : ''}
${notTested.length ? `<h2>Not tested</h2><ul>${notTested.map(([n, why]) => `<li><b>${short(n)}</b>: ${esc(why)}</li>`).join('')}</ul>` : ''}
<h2>What this can't tell you</h2><p class="fine"><span>A clean map means these attempts failed. It doesn't cover file storage, your API routes, server code that uses the service key, or rules that depend on data that wasn't there.</span></p></main></body></html>`;
}
