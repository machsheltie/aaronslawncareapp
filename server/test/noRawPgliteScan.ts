import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// alc-s8n: any construction of a PG-lite: plain, qualified (new x.PG-lite), dynamic import, and the static create call.
// The [l] keeps this very file from matching itself.
const raw = /\bnew\b[^;\n]*?\bPG[l]ite\s*\(|\bPG[l]ite\s*\.\s*create\s*\(/;

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.tmp') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(ts|js|mjs|cjs|tsx)$/.test(e.name)) yield p;
  }
}

export function findRawPglite(root: string, allowed: Set<string>): { scanned: number; offenders: string[] } {
  const rels = [...sources(root)].map((f) => relative(root, f).split(sep).join('/'));
  const offenders = rels.filter((rel) => !allowed.has(rel) && raw.test(readFileSync(join(root, rel), 'utf8'))).sort();
  return { scanned: rels.length, offenders };
}
