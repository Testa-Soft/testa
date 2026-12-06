// Usage: NEW_DEPS='{"dependencies":["pkg"]}' [REMOVE_DEPS='{"dependencies":["old"]}'] \
//        node merge-additions.mjs BEFORE_LOCK PNPM_RESOLVED_LOCK OUT [IMPORTER=apps/agent]
//
// Textual merge: BEFORE stays byte-identical except for pure additions taken from the
// pnpm-resolved lockfile (new `packages`/`snapshots` blocks and the named importer deps).
import { readFileSync, writeFileSync } from 'node:fs';

const [beforePath, afterPath, outPath, importer = 'apps/agent'] = process.argv.slice(2);
if (!beforePath || !afterPath || !outPath) {
  console.error('usage: node merge-additions.mjs BEFORE_LOCK PNPM_RESOLVED_LOCK OUT [IMPORTER]');
  process.exit(2);
}
const fail = (msg) => {
  console.error(`merge-additions: ${msg}`);
  process.exit(1);
};

const before = readFileSync(beforePath, 'utf8').split('\n');
const after = readFileSync(afterPath, 'utf8').split('\n');
const NEW = JSON.parse(process.env.NEW_DEPS ?? '{}');
const REMOVE = JSON.parse(process.env.REMOVE_DEPS ?? '{}');
const unquote = (k) => k.replace(/^'|'$/g, '');

/** [start, end) of a top-level section; start is the `name:` line. */
function section(lines, name, label) {
  const s = lines.indexOf(`${name}:`);
  if (s < 0) fail(`section "${name}" not found in ${label}`);
  let e = lines.findIndex((l, i) => i > s && /^\S/.test(l));
  if (e < 0) e = lines.length;
  return [s, e];
}

/** Entries at indent 2 of a section body (blank-line separated blocks). */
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
  const [bs, be] = section(before, name, beforePath);
  const [as, ae] = section(after, name, afterPath);
  const res = blocks(before, bs, be);
  const have = new Set(res.map((b) => b.key));
  const add = blocks(after, as, ae).filter((b) => !have.has(b.key));
  // Keep BEFORE's order; insert each new block before the next greater key.
  for (const a of add) {
    const k = unquote(a.key);
    let i = res.findIndex((b) => unquote(b.key) > k);
    if (i < 0) i = res.length;
    res.splice(i, 0, a);
  }
  const body = [];
  for (const b of res) body.push('', ...b.lines);
  body.push('');
  return { body, added: add.length };
}

function importerBlock(lines, label) {
  const [is, ie] = section(lines, 'importers', label);
  const s = lines.findIndex((l, i) => i > is && i < ie && l === `  ${importer}:`);
  if (s < 0) fail(`importer "${importer}" not found in ${label}`);
  let e = lines.findIndex((l, i) => i > s && i < ie && /^ {2}\S/.test(l));
  if (e < 0) e = ie;
  return [s, e];
}

function depEntries(lines, sec, label) {
  const [s, e] = importerBlock(lines, label);
  const ss = lines.findIndex((l, i) => i > s && i < e && l === `    ${sec}:`);
  if (ss < 0) return null;
  let se = lines.findIndex((l, i) => i > ss && i < e && /^ {4}\S/.test(l));
  if (se < 0) se = e;
  const ents = [];
  let cur = null;
  for (let i = ss + 1; i < se; i++) {
    if (/^ {6}\S/.test(lines[i])) {
      cur = { key: unquote(lines[i].trim().replace(/:$/, '')), lines: [lines[i]] };
      ents.push(cur);
    } else if (cur && lines[i] !== '') cur.lines.push(lines[i]);
  }
  return { ss, se, ents };
}

let out = before.slice();
for (const name of ['snapshots', 'packages']) {
  const { body, added } = mergeSection(name);
  const [s, e] = section(out, name, beforePath);
  out = [...out.slice(0, s + 1), ...body, ...out.slice(e)];
  console.log(name, 'added', added);
}
// A blank line must separate the top-level sections.
out = out
  .join('\n')
  .replace(/\n+(packages:|snapshots:)/g, '\n\n$1')
  .split('\n');

for (const [sec, names] of Object.entries(NEW)) {
  const b = depEntries(out, sec, beforePath);
  if (!b) fail(`importer "${importer}" has no "${sec}" section in ${beforePath}`);
  const a = depEntries(after, sec, afterPath);
  const ents = b.ents.filter((x) => !(REMOVE[sec] ?? []).includes(x.key));
  for (const n of names) {
    const src = a?.ents.find((x) => x.key === n);
    if (!src) fail(`dependency "${n}" not found in ${afterPath} importer "${importer}" ${sec}`);
    let i = ents.findIndex((x) => x.key > n);
    if (i < 0) i = ents.length;
    ents.splice(i, 0, src);
  }
  out = [...out.slice(0, b.ss + 1), ...ents.flatMap((x) => x.lines), ...out.slice(b.se)];
}

writeFileSync(
  outPath,
  out
    .join('\n')
    .replace(/([^\n])\n(packages:|snapshots:)/g, '$1\n\n$2')
    .replace(
      /([^\n])\n( {2}\S[^\n]*:\n {4}(?:dependencies|devDependencies|optionalDependencies):)/g,
      '$1\n\n$2',
    ),
);
