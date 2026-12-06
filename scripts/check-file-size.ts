/**
 * File-size gate for apps/agent (PRD 008 A.3).
 *
 * Rules (non-test `.ts` files under apps/agent):
 *  - a file over 400 lines must be listed in apps/agent/LARGE_FILES.txt;
 *  - a listed file must not grow past its recorded line count;
 *  - a listed file that is now at or under 400 lines must be removed from the list.
 *
 * Run: node --experimental-strip-types scripts/check-file-size.ts
 * Uses only erasable TypeScript syntax so Node can run it directly.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIMIT = 400;
const ROOT = fileURLToPath(new URL('../apps/agent', import.meta.url));
const LIST_FILE = join(ROOT, 'LARGE_FILES.txt');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'storage', 'tests', '.claude', '.idea']);

function isCheckedFile(name: string): boolean {
  return name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.endsWith('.test.ts');
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(full, out);
    } else if (isCheckedFile(name)) {
      out.push(full);
    }
  }
}

function countLines(file: string): number {
  const text = readFileSync(file, 'utf8');
  if (text.length === 0) return 0;
  const newlines = text.split('\n').length - 1;
  return text.endsWith('\n') ? newlines : newlines + 1;
}

function readList(): Map<string, number> {
  const list = new Map<string, number>();
  for (const raw of readFileSync(LIST_FILE, 'utf8').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(\d+)\s+(\S+)$/.exec(line);
    if (!match)
      throw new Error(`LARGE_FILES.txt: malformed line "${line}" (want "<lines> <path>")`);
    list.set(match[2] as string, Number(match[1]));
  }
  return list;
}

function main(): number {
  const files: string[] = [];
  walk(ROOT, files);
  const listed = readList();
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const rel = relative(ROOT, file).split(sep).join('/');
    const lines = countLines(file);
    const recorded = listed.get(rel);
    if (recorded === undefined) {
      if (lines > LIMIT) {
        errors.push(`${rel}: ${lines} lines, over ${LIMIT} and not in LARGE_FILES.txt. Split it.`);
      }
      continue;
    }
    seen.add(rel);
    if (lines <= LIMIT) {
      errors.push(`${rel}: now ${lines} lines (<= ${LIMIT}). Remove it from LARGE_FILES.txt.`);
    } else if (lines > recorded) {
      errors.push(`${rel}: grew from ${recorded} to ${lines} lines. Listed files may not grow.`);
    }
  }

  for (const rel of listed.keys()) {
    if (!seen.has(rel))
      errors.push(`${rel}: listed in LARGE_FILES.txt but the file does not exist.`);
  }

  if (errors.length > 0) {
    console.error(`check-file-size: ${errors.length} problem(s)`);
    for (const e of errors) console.error(`  - ${e}`);
    return 1;
  }
  console.log(`check-file-size: ok (${files.length} files, ${listed.size} listed as large)`);
  return 0;
}

process.exit(main());
