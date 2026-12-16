#!/usr/bin/env node
/**
 * Generates src/resolution/cangjie-stdlib.ts from the Cangjie standard
 * library's own sources — the same discipline as gen-go-stdlib-methods.mjs:
 * the table is read from the real thing, never hand-curated, so a call
 * site that resolves through it resolves to a symbol the compiler ships.
 *
 * Usage: node scripts/gen-cangjie-stdlib.mjs [stdlib-root]
 *   stdlib-root defaults to the layout of the cangjie_runtime checkout:
 *   <root>/libs/std/<package>[/<subpackage>]/*.cj
 *
 * What is kept, per package path (`std.math`, `std.crypto.digest`, …):
 *   funcs   — the top-level `public func` declarations, column 0, as
 *             name → `params/results` (the arity shape go-stdlib-methods
 *             uses, so the same gate applies if the call ever carries one).
 *             Native-backend files (`native.cj`, `*_cjnative.cj`) are skipped:
 *             they re-declare the same surface per backend.
 *   types   — the top-level `public class|interface|struct|enum` names, with
 *             their kind, so a bare constructor call (`ArrayList<Int64>()`)
 *             has a target and the kind is the real one.
 *   members — the members each type carries in this package: the bodies of
 *             its own declarations (funcs, statics, props) plus everything
 *             its `extend` blocks attach (an `extend Int64` in std.core is
 *             where the builtin types' methods live). A brace-depth scan,
 *             because member declarations are indented and `${…}`
 *             interpolation inside bodies balances itself.
 *
 * The `native` subdirectories are skipped entirely — they are platform
 * backends of their parent package, not packages of their own.
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ROOT = '/home/huawei/newrepos/main/cangjie_runtime/stdlib/libs/std';
const root = process.argv[2] ?? DEFAULT_ROOT;

if (!fs.existsSync(root)) {
  console.error(`stdlib root not found: ${root}`);
  process.exit(1);
}

// Split a parameter list on top-level commas: depth counts (), <> and [],
// so `x: Array<(Int64, Int64)>, flush!: Bool` is two parameters.
const paramCount = (params) => {
  const s = params.trim();
  if (s === '') return 0;
  let depth = 0;
  let count = 1;
  for (const ch of s) {
    if (ch === '(' || ch === '<' || ch === '[') depth++;
    else if (ch === ')' || ch === '>' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) count++;
  }
  return count;
};

// The tail after the parameter list is the return type and/or a where
// clause — `: Float64 {`, ` where T <: X {`, `: Int64 where T <: X {` — so
// results are read off the trimmed tail's leading colon. A `foreign func`
// wrapper (native.cj's CJ_ symbols) never matches: it has no `public`.
const FUNC_RE = /^public (?:unsafe |open |redef )?func (\w+)\s*\(([^)]*)\)([^{]*)\{/gm;
const TYPE_RE = /^public (?:open |abstract |sealed )?(class|interface|struct|enum) (\w+)/gm;

const packages = new Map(); // 'std.math' -> { funcs: Map, types: Map, members: Map<type, Map<member, Set>> }
const pkgAt = (key) => {
  let p = packages.get(key);
  if (!p) packages.set(key, (p = { funcs: new Map(), types: new Map(), members: new Map() }));
  return p;
};

// One line's brace delta; `${x}` interpolation balances itself, comments are
// stripped before the scan, and string literals with lone braces are rare
// enough in declaration files to accept.
const braceDelta = (line) => {
  let d = 0;
  for (const ch of line) {
    if (ch === '{') d++;
    else if (ch === '}') d--;
  }
  return d;
};
const MEMBER_RE = /^\s+(?:@\S+\s+)*(?:public\s+)?(?:open\s+|redef\s+|static\s+|unsafe\s+|const\s+)*(func|prop)\s+(\w+)/;
const TYPE_HEAD_RE = /^public (?:open |abstract |sealed )?(class|interface|struct|enum) (\w+)/;
const EXTEND_HEAD_RE = /^(?:public )?extend\s+(?:<[^>]*>\s*)?([A-Za-z_][\w]*)/;

// The member scan for one file: every `public func|prop` inside a type body
// or an extend block, credited to the type the block targets.
const scanMembers = (text, pkg) => {
  const lines = text.split('\n');
  let depth = 0;
  let owner = null;
  let bodyOpen = false;
  for (const line of lines) {
    if (depth === 0) {
      const t = TYPE_HEAD_RE.exec(line);
      const e = t ? null : EXTEND_HEAD_RE.exec(line);
      if (t) owner = t[2];
      else if (e) owner = e[1];
      else owner = null;
      bodyOpen = false;
    } else if (owner) {
      const m = MEMBER_RE.exec(line);
      if (m) {
        if (!pkg.members.has(owner)) pkg.members.set(owner, new Map());
        const members = pkg.members.get(owner);
        if (!members.has(m[2])) members.set(m[2], new Set());
        // Arity: props carry none (a read, not a call).
        members.get(m[2]).add(m[1] === 'prop' ? 'prop' : 'func');
      }
    }
    const delta = braceDelta(line);
    if (owner) {
      if (!bodyOpen && delta > 0) bodyOpen = true;
      depth += delta;
      if (bodyOpen && depth <= 0) owner = null;
    } else {
      depth += delta;
    }
  }
};

const walkPackage = (dir, key) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'native') continue; // platform backend, not a package
      walkPackage(path.join(dir, entry.name), `${key}.${entry.name}`);
    } else if (entry.name.endsWith('.cj')) {
      const text = fs.readFileSync(path.join(dir, entry.name), 'utf8').replace(/\/\/[^\n]*/g, '');
      const pkg = pkgAt(key);
      for (const m of text.matchAll(FUNC_RE)) {
        const arity = `${paramCount(m[2])}/${m[3].trim().startsWith(':') ? 1 : 0}`;
        if (!pkg.funcs.has(m[1])) pkg.funcs.set(m[1], new Set());
        pkg.funcs.get(m[1]).add(arity);
      }
      for (const m of text.matchAll(TYPE_RE)) {
        pkg.types.set(m[2], m[1]);
      }
      scanMembers(text, pkg);
    }
  }
};

for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
  if (entry.isDirectory()) walkPackage(path.join(root, entry.name), `std.${entry.name}`);
}

// One `name: 'a/b c/d'` string per symbol, sets sorted for a stable diff.
const sortSet = (s) => [...s].sort().join(' ');
const out = [];
out.push('/**');
out.push(' * The Cangjie standard library, read from its own sources by');
out.push(' * scripts/gen-cangjie-stdlib.mjs — never hand-curated, so a call');
out.push(' * site that resolves through it resolves to a symbol the compiler');
out.push(' * ships. Regenerate after a toolchain update; do not edit.');
out.push(' *');
out.push(` * Source: ${root}`);
out.push(` * Packages: ${packages.size}, symbols: ${[...packages.values()].reduce((n, p) => n + p.funcs.size + p.types.size, 0)}`);
out.push(' *');
out.push(' * Per package path (`std.math`, `std.crypto.digest`, …): `funcs` maps');
out.push(' * a top-level `public func` to its `params/results` arities (a set,');
out.push(' * space-separated — the stdlib overloads, `println:0/1 1/1`), and');
out.push(' * `types` maps a top-level `public class|interface|struct|enum` name');
out.push(' * to its kind, so a bare constructor call has a real-kind target.');
out.push(' */');
out.push('export const CANGJIE_STDLIB: Readonly<Record<string, {');
out.push('  funcs: Readonly<Record<string, string>>;');
out.push('  types: Readonly<Record<string, string>>;');
out.push('  members: Readonly<Record<string, Readonly<Record<string, string>>>>;');
out.push('}>> = {');
for (const key of [...packages.keys()].sort()) {
  const { funcs, types } = packages.get(key);
  out.push(`  '${key}': {`);
  out.push('    funcs: {');
  for (const name of [...funcs.keys()].sort()) out.push(`      ${JSON.stringify(name)}: '${sortSet(funcs.get(name))}',`);
  out.push('    },');
  out.push('    types: {');
  for (const [name, kind] of [...types.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out.push(`      ${JSON.stringify(name)}: '${kind}',`);
  out.push('    },');
  out.push('    members: {');
  const { members } = packages.get(key);
  for (const [type, ms] of [...members.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out.push(`      ${JSON.stringify(type)}: {`);
    for (const [name, arities] of [...ms.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out.push(`        ${JSON.stringify(name)}: '${sortSet(arities)}',`);
    out.push('      },');
  }
  out.push('    },');
  out.push('  },');
}
out.push('};');
out.push('');
out.push('/**');
out.push(' * Whether a package path names a Cangjie standard-library package (`std.*`,');
out.push(' * `stdx.*`) — the imports a project file can bring in that no project');
out.push(' * package should ever be mistaken for, and whose symbols resolve only');
out.push(' * through this table.');
out.push(' */');
out.push('export function isCangjieStdlibPackage(name: string): boolean {');
out.push("  return name === 'std' || name.startsWith('std.') || name === 'stdx' || name.startsWith('stdx.');");
out.push('}');
fs.writeFileSync(new URL('../src/resolution/cangjie-stdlib.ts', import.meta.url), out.join('\n') + '\n');
console.log(`packages: ${packages.size}`);
