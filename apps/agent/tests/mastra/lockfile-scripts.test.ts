/** Lockfile helper scripts: drift gate exit codes and merge-additions behaviour. */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = path.resolve(import.meta.dirname, '../../scripts/lockfile');
const DRIFT = path.join(DIR, 'check-drift.mjs');
const MERGE = path.join(DIR, 'merge-additions.mjs');

interface Opts {
  readonly integrity?: string;
  readonly snapshotKey?: string;
  readonly depVersion?: string;
  readonly extraPkg?: boolean;
  readonly extraDep?: boolean;
  readonly noPackages?: boolean;
}

function lock(o: Opts = {}): string {
  const dep = o.depVersion ?? '1.0.0';
  const parts = [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .: {}',
    '',
    '  apps/agent:',
    '    dependencies:',
    // bar sorts before foo, matching where the merge script inserts it.
    ...(o.extraDep ? ['      bar:', '        specifier: 2.0.0', '        version: 2.0.0'] : []),
    '      foo:',
    '        specifier: 1.0.0',
    `        version: ${dep}`,
    '',
  ];
  if (!o.noPackages) {
    parts.push(
      'packages:',
      '',
      ...(o.extraPkg ? ['  bar@2.0.0:', '    resolution: {integrity: sha512-bbb}', ''] : []),
      '  foo@1.0.0:',
      `    resolution: {integrity: ${o.integrity ?? 'sha512-aaa'}}`,
      '',
    );
  }
  parts.push(
    'snapshots:',
    '',
    ...(o.extraPkg ? ['  bar@2.0.0: {}', ''] : []),
    `  ${o.snapshotKey ?? 'foo@1.0.0'}: {}`,
    '',
  );
  return parts.join('\n');
}

function tmp(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'lockfile-test-'));
  const out: Record<string, string> = { dir };
  for (const [name, body] of Object.entries(files)) {
    out[name] = path.join(dir, name);
    writeFileSync(out[name] as string, body);
  }
  return out;
}

function run(script: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync('node', [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function drift(before: Opts, after: Opts) {
  const f = tmp({ a: lock(before), b: lock(after) });
  return run(DRIFT, [f['a'] as string, f['b'] as string]);
}

describe('check-drift', () => {
  it('exits 0 for identical lockfiles and for pure additions', () => {
    expect(drift({}, {}).status).toBe(0);
    expect(drift({}, { extraPkg: true, extraDep: true }).status).toBe(0);
  });
  it('exits non-zero when an existing package entry changes (integrity)', () => {
    const r = drift({}, { integrity: 'sha512-zzz' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('foo@1.0.0');
  });
  it('exits non-zero when a snapshot key changes (peer suffix is not stripped)', () => {
    const r = drift({}, { snapshotKey: 'foo@1.0.0(peer@1.0.0)' });
    expect(r.status).not.toBe(0);
  });
  it('exits non-zero when an importer direct dep version changes', () => {
    expect(drift({}, { depVersion: '1.0.1' }).status).not.toBe(0);
  });
  it('exits non-zero when a package is removed', () => {
    expect(drift({ extraPkg: true }, {}).status).not.toBe(0);
  });
});

describe('merge-additions', () => {
  const newDeps = JSON.stringify({ dependencies: ['bar'] });

  it('adds only the new dep/package/snapshot and keeps the rest byte-identical', () => {
    const f = tmp({ before: lock(), after: lock({ extraDep: true, extraPkg: true }) });
    const out = path.join(f['dir'] as string, 'out');
    const r = run(MERGE, [f['before'] as string, f['after'] as string, out], {
      NEW_DEPS: newDeps,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(lock({ extraDep: true, extraPkg: true }));
    expect(drift({}, { extraDep: true, extraPkg: true }).status).toBe(0);
  });

  it('takes the importer as the 4th argument', () => {
    const f = tmp({ before: lock(), after: lock({ extraDep: true, extraPkg: true }) });
    const out = path.join(f['dir'] as string, 'out');
    const r = run(MERGE, [f['before'] as string, f['after'] as string, out, 'apps/nope'], {
      NEW_DEPS: newDeps,
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('apps/nope');
  });

  it('errors clearly when a dep is absent from the new lockfile', () => {
    const f = tmp({ before: lock(), after: lock() });
    const out = path.join(f['dir'] as string, 'out');
    const r = run(MERGE, [f['before'] as string, f['after'] as string, out], {
      NEW_DEPS: newDeps,
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/"bar".*not found/);
  });

  it('errors clearly when a top-level section is missing', () => {
    const f = tmp({ before: lock({ noPackages: true }), after: lock({ extraPkg: true }) });
    const out = path.join(f['dir'] as string, 'out');
    const r = run(MERGE, [f['before'] as string, f['after'] as string, out], {
      NEW_DEPS: JSON.stringify({}),
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/section "packages"/);
  });
});
