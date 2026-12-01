import { HttpError } from '../http/router.ts';

export type SelectNode = { cols: '*' | string[]; embeds: { rel: string; cols: '*' | string[] }[] };

const IDENT = /^[a-z_][a-z0-9_]*$/;

function bad(message: string): never {
  throw new HttpError(400, 'BAD_SELECT', message);
}

function parseCols(list: string, where: string): '*' | string[] {
  const cols: string[] = [];
  const items = list.split(',');
  for (const raw of items) {
    const c = raw.trim();
    if (c === '*') {
      if (items.length > 1) bad(`'*' must stand alone in ${where}`);
      return '*';
    }
    if (!IDENT.test(c)) bad(`invalid column in ${where}`);
    cols.push(c);
  }
  return cols;
}

// Parses supabase-js select strings: "*, customers(name, phone)". One embed level only.
export function parseSelect(s: string): SelectNode {
  const input = s.trim();
  if (input === '') return { cols: '*', embeds: [] };

  // Split on top-level commas, tracking a single level of parentheses.
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') {
      depth++;
      if (depth > 1) bad('nested embeds are not supported');
    } else if (ch === ')') {
      depth--;
      if (depth < 0) bad('unbalanced parentheses');
    } else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0) bad('unbalanced parentheses');
  parts.push(input.slice(start));

  const top: string[] = [];
  const embeds: SelectNode['embeds'] = [];
  for (const raw of parts) {
    const part = raw.trim();
    const open = part.indexOf('(');
    if (open === -1) {
      top.push(part);
      continue;
    }
    if (!part.endsWith(')')) bad('unexpected text after embed');
    const rel = part.slice(0, open).trim();
    if (!IDENT.test(rel)) bad('invalid relation name');
    const inner = part.slice(open + 1, -1);
    if (inner.trim() === '') bad(`empty embed for ${rel}`);
    embeds.push({ rel, cols: parseCols(inner, `embed ${rel}`) });
  }

  // Only embeds were given: no top-level columns.
  if (top.length === 0) return { cols: [], embeds };
  return { cols: parseCols(top.join(','), 'select'), embeds };
}
