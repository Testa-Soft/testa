import { readFileSync } from 'node:fs';
// Usage: node check-drift.mjs OLD_LOCK NEW_LOCK REPO_ROOT (needs yaml in node_modules/.pnpm)
import { createRequire } from 'node:module';
const require = createRequire(
  process.argv[4] + '/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/',
);
const YAML = require('./dist/index.js');
const a = YAML.parse(readFileSync(process.argv[2], 'utf8'));
const b = YAML.parse(readFileSync(process.argv[3], 'utf8'));
const base = (v) => String(v).replace(/\(.*$/, '');
const drift = [];
for (const [imp, ia] of Object.entries(a.importers)) {
  const ib = b.importers[imp];
  if (!ib) {
    drift.push(['importer removed', imp]);
    continue;
  }
  for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [n, d] of Object.entries(ia[sec] ?? {})) {
      const nb = (ib[sec] ?? {})[n];
      if (!nb) {
        drift.push([imp, n, 'removed']);
        continue;
      }
      if (base(d.version) !== base(nb.version)) drift.push([imp, n, d.version, nb.version]);
    }
  }
}
console.log('importer direct dep drift:', JSON.stringify(drift));
const pa = new Set(Object.keys(a.packages));
const pb = new Set(Object.keys(b.packages));
console.log('packages removed:', JSON.stringify([...pa].filter((k) => !pb.has(k))));
console.log('packages added:', [...pb].filter((k) => !pa.has(k)).length);
// per-importer transitive closure comparison of base versions
function closure(lock, imp) {
  const seen = new Set();
  const stack = [];
  const i = lock.importers[imp];
  for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies'])
    for (const [n, d] of Object.entries(i[sec] ?? {})) stack.push(`${n}@${d.version}`);
  while (stack.length) {
    const k = stack.pop();
    if (seen.has(k)) continue;
    seen.add(k);
    const s = lock.snapshots[k];
    if (!s) continue;
    for (const sec of ['dependencies', 'optionalDependencies'])
      for (const [n, v] of Object.entries(s[sec] ?? {})) stack.push(`${n}@${v}`);
  }
  return new Set([...seen].map((k) => k.replace(/\(.*?\)(?=\(|$)/g, '').replace(/\(.*$/, '')));
}
const out = {};
for (const imp of Object.keys(a.importers)) {
  const ca = closure(a, imp);
  const cb = closure(b, imp);
  const removed = [...ca].filter((x) => !cb.has(x));
  if (removed.length) out[imp] = removed;
}
console.log('per-importer transitive base versions lost:', JSON.stringify(out, null, 1));
