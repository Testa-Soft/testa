// Usage: NEW_DEPS=JSON [REMOVE_DEPS=JSON] node merge-additions.mjs OLD_LOCK PNPM_RESOLVED_LOCK OUT
// Textual merge: BEFORE lockfile stays byte-identical except for pure additions taken from AFTER.
import { readFileSync, writeFileSync } from 'node:fs';
const [beforeP, afterP, outP] = process.argv.slice(2);
const before = readFileSync(beforeP, 'utf8').split('\n');
const after = readFileSync(afterP, 'utf8').split('\n');

function section(lines, name) {
  const s = lines.indexOf(name + ':');
  let e = lines.findIndex((l, i) => i > s && /^\S/.test(l));
  if (e < 0) e = lines.length;
  return [s, e];
}
// split section body into blocks (entries at indent 2), separated by blank lines
function blocks(lines, s, e) {
  const out = [];
  let cur = null;
  for (let i = s + 1; i < e; i++) {
    const l = lines[i];
    if (/^ {2}\S/.test(l)) {
      cur = { key: l.trim().replace(/:( \{\})?$/, ''), lines: [l] };
      out.push(cur);
    } else if (cur && l !== '') cur.lines.push(l);
  }
  return out;
}
function mergeSection(name) {
  const [bs, be] = section(before, name);
  const [as_, ae] = section(after, name);
  const bb = blocks(before, bs, be);
  const ab = blocks(after, as_, ae);
  const have = new Set(bb.map((b) => b.key));
  const add = ab.filter((b) => !have.has(b.key));
  const merged = [...bb, ...add].sort((x, y) =>
    x.key.replace(/^'/, '') < y.key.replace(/^'/, '') ? -1 : 1,
  );
  // keep before's relative order for existing blocks: only insert new ones at the position of next-greater key
  const res = [...bb];
  for (const a of add) {
    const k = a.key.replace(/^'/, '');
    let i = res.findIndex((b) => b.key.replace(/^'/, '') > k);
    if (i < 0) i = res.length;
    res.splice(i, 0, a);
  }
  const body = [];
  for (const b of res) {
    body.push('', ...b.lines);
  }
  body.push('');
  return { bs, be, body, added: add.length };
}
// importer additions for apps/agent
function importerBlock(lines, imp) {
  const s = lines.indexOf(`  ${imp}:`);
  const e = lines.findIndex((l, i) => i > s && /^ {2}\S/.test(l));
  return [s, e];
}
const NEW = JSON.parse(process.env.NEW_DEPS);
const REMOVE = JSON.parse(process.env.REMOVE_DEPS || '{}');
function depEntries(lines, imp, sec) {
  const [s, e] = importerBlock(lines, imp);
  const ss = lines.findIndex((l, i) => i > s && i < e && l === `    ${sec}:`);
  if (ss < 0) return null;
  let se = lines.findIndex((l, i) => i > ss && i < e && /^ {4}\S/.test(l));
  if (se < 0) se = e;
  const ents = [];
  let cur = null;
  for (let i = ss + 1; i < se; i++) {
    if (/^ {6}\S/.test(lines[i])) {
      cur = { key: lines[i].trim().replace(/:$/, '').replace(/^'|'$/g, ''), lines: [lines[i]] };
      ents.push(cur);
    } else if (cur && lines[i] !== '') cur.lines.push(lines[i]);
  }
  return { ss, se, ents };
}
const IMP = 'apps/agent';
let out = before.slice();
// do sections first (bottom-up so indexes stay valid): snapshots, packages, then importer
for (const name of ['snapshots', 'packages']) {
  const m = mergeSection(name);
  // recompute indexes on 'out'
  const [s, e] = section(out, name);
  out = [...out.slice(0, s + 1), ...m.body, ...out.slice(e)];
  // ensure a blank line separates sections
  console.log(name, 'added', m.added);
}
// restore blank line before next top-level section if lost
out = out
  .join('\n')
  .replace(/\n+(packages:|snapshots:)/g, '\n\n$1')
  .split('\n');
for (const [sec, names] of Object.entries(NEW)) {
  const b = depEntries(out, IMP, sec);
  const a = depEntries(after, IMP, sec);
  const ents = b.ents.filter((x) => !(REMOVE[sec] ?? []).includes(x.key));
  for (const n of names) {
    const src = a.ents.find((x) => x.key === n);
    let i = ents.findIndex((x) => x.key > n);
    if (i < 0) i = ents.length;
    ents.splice(i, 0, src);
  }
  const body = ents.flatMap((x) => x.lines);
  out = [...out.slice(0, b.ss + 1), ...body, ...out.slice(b.se)];
}
writeFileSync(
  outP,
  out
    .join('\n')
    .replace(
      /([^\n])\n( {2}\S[^\n]*:\n {4}(?:dependencies|devDependencies|optionalDependencies):)/g,
      '$1\n\n$2',
    ),
);
