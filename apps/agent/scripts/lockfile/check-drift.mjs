// Usage: node check-drift.mjs OLD_LOCK NEW_LOCK
//
// Exit 0 only if NEW_LOCK is OLD_LOCK plus pure additions: every importer, direct
// dependency, `packages` entry and `snapshots` entry of OLD_LOCK exists in NEW_LOCK with
// identical contents (specifier/version, resolution/integrity, deps, peer-suffixed keys).
// Exit 1 and print each difference otherwise. Peer suffixes are NOT stripped: a changed
// peer resolution is drift.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Resolve `yaml` normally; fall back to pnpm's hoisted copy (not a direct dependency). */
async function loadYaml() {
  try {
    return (await import('yaml')).default;
  } catch {
    const hoisted = path.resolve(HERE, '../../../../node_modules/.pnpm/node_modules/');
    try {
      return createRequire(`${hoisted}/`)('yaml');
    } catch {
      throw new Error(
        "cannot resolve 'yaml'. Run from a pnpm workspace after `pnpm install`, or `pnpm dlx` a shell with yaml available.",
      );
    }
  }
}

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Pure: list every way `b` differs from `a` other than additions. */
export function diffLockfiles(a, b) {
  const drift = [];
  for (const [imp, ia] of Object.entries(a.importers ?? {})) {
    const ib = b.importers?.[imp];
    if (!ib) {
      drift.push(`importer removed: ${imp}`);
      continue;
    }
    for (const sec of SECTIONS) {
      for (const [name, da] of Object.entries(ia[sec] ?? {})) {
        const db = ib[sec]?.[name];
        if (!db) drift.push(`${imp} ${sec}.${name}: removed`);
        else if (stable(da) !== stable(db)) {
          drift.push(
            `${imp} ${sec}.${name}: ${da.specifier}@${da.version} -> ${db.specifier}@${db.version}`,
          );
        }
      }
    }
  }
  for (const section of ['packages', 'snapshots']) {
    const sa = a[section] ?? {};
    const sb = b[section] ?? {};
    for (const [key, ea] of Object.entries(sa)) {
      if (!(key in sb)) drift.push(`${section} removed: ${key}`);
      else if (stable(ea) !== stable(sb[key])) drift.push(`${section} changed: ${key}`);
    }
  }
  return drift;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [oldPath, newPath] = process.argv.slice(2);
  if (!oldPath || !newPath) {
    console.error('usage: node check-drift.mjs OLD_LOCK NEW_LOCK');
    process.exit(2);
  }
  const YAML = await loadYaml();
  const a = YAML.parse(readFileSync(oldPath, 'utf8'));
  const b = YAML.parse(readFileSync(newPath, 'utf8'));
  const drift = diffLockfiles(a, b);
  const added = Object.keys(b.packages ?? {}).filter((k) => !(k in (a.packages ?? {}))).length;
  console.log(`packages added: ${added}`);
  if (drift.length > 0) {
    console.log(`DRIFT (${drift.length}):`);
    for (const d of drift) console.log(`  ${d}`);
    process.exit(1);
  }
  console.log('no drift');
}
