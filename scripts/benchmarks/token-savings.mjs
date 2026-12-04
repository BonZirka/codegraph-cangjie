// Token cost of a codegraph_explore answer against the same information read
// whole: for each question, the files whose source the answer shows are read
// from disk in full — what an agent without the graph would have to Read —
// and both sides are costed at the usual ~4 characters per token estimate.
// The ratio is the excerpt+graph machinery's savings, per question and overall.
//
//   node scripts/benchmarks/token-savings.mjs <dist> <projectRoot> [topN=4]
//
// Questions are picked from the graph itself, deterministically: the most-called
// functions/methods, asked two ways each ("callers of X", "how does X work"),
// so the sweep exercises the flow-shaped questions explore is built for. A new
// handler per question: the engine leaves out what an earlier call in the same
// session already returned, and each question here stands alone.
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [distArg, projectArg, topArg] = process.argv.slice(2);
if (!distArg || !projectArg) {
  console.error('usage: node scripts/benchmarks/token-savings.mjs <dist> <projectRoot> [topN=4]');
  process.exit(2);
}
const require = createRequire(import.meta.url);
Object.assign(process.env, { CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_DAEMON: '1' });

const dist = resolve(distArg);
const root = resolve(projectArg);
const topN = Number(topArg) || 4;

const index = require(join(dist, 'index.js'));
const tools = require(join(dist, 'mcp', 'tools.js'));
const CodeGraph = index.CodeGraph ?? index.default?.CodeGraph ?? index.default;
const ToolHandler = tools.ToolHandler ?? tools.default?.ToolHandler;

const TOKENS_PER_CHAR = 0.25; // the usual ~4 chars/token estimate; applied to BOTH sides

const toks = (chars) => Math.ceil(chars * TOKENS_PER_CHAR);
const fmt = (n) => n.toLocaleString('en-US');

const cg = CodeGraph.openSync(root);
const files = cg.getStats?.().fileCount ?? '?';

// Most-called functions/methods: the flow hubs a real question lands on.
const candidates = [
  ...cg.getNodesByKind('function'),
  ...cg.getNodesByKind('method'),
]
  .map((f) => ({ f, callers: cg.getCallers(f.id).length }))
  .filter((x) => x.callers >= 2)
  .sort((a, b) => b.callers - a.callers)
  .slice(0, topN);

const queries = [];
for (const { f } of candidates) {
  queries.push(`callers of ${f.name}`, `how does ${f.name} work`);
}

const FILE_HEADER = /\*\*`([^`]+)`\*\*/g;
const rows = [];
for (const query of queries) {
  // Fresh handler: no session history, so the answer is the full first look.
  const handler = new ToolHandler(cg);
  let text = '';
  try {
    const result = await handler.execute('codegraph_explore', { query });
    text = result.content?.[0]?.text ?? '';
  } catch (error) {
    rows.push({ query, failed: String(error?.message ?? error).slice(0, 80) });
    continue;
  }
  if (text.includes('No relevant code found')) {
    rows.push({ query, empty: true });
    continue;
  }
  // The files whose source the answer shows: exactly what the agent needed.
  const shown = [...new Set([...text.matchAll(FILE_HEADER)].map((m) => m[1]))]
    .filter((p) => !p.includes('\n'));
  let readChars = 0;
  let missing = 0;
  for (const rel of shown) {
    const abs = join(root, rel);
    if (existsSync(abs)) readChars += readFileSync(abs, 'utf8').length;
    else missing += 1;
  }
  const answerChars = text.length;
  rows.push({
    query,
    answerTokens: toks(answerChars),
    readTokens: toks(readChars),
    savings: readChars > 0 ? 1 - answerChars / readChars : null,
    files: shown.length,
    missing,
  });
}
await cg.close();

console.log(`project: ${root}  (${fmt(files)} files indexed, ~${fmt(toks(rows.reduce((s, r) => s + (r.answerTokens ?? 0), 0)))} tokens across ${rows.length} answers)\n`);
console.log('query'.padEnd(44), 'answer tok', 'read-whole tok', 'files', 'savings');
let asked = 0;
let savings = [];
let answerTotal = 0;
let readTotal = 0;
for (const r of rows) {
  if (r.failed) {
    console.log(r.query.padEnd(44), 'FAILED:', r.failed);
    continue;
  }
  if (r.empty) {
    console.log(r.query.padEnd(44), '(no answer)');
    continue;
  }
  asked += 1;
  answerTotal += r.answerTokens;
  readTotal += r.readTokens;
  if (r.savings !== null) savings.push(r.savings);
  const pct = r.savings === null ? '—' : `${Math.round(r.savings * 100)}%`;
  console.log(r.query.slice(0, 44).padEnd(44), String(r.answerTokens).padStart(10), String(r.readTokens).padStart(14), String(r.files).padStart(5), pct.padStart(7));
}
if (savings.length > 0) {
  savings.sort((a, b) => a - b);
  const med = savings[Math.floor(savings.length / 2)];
  console.log(`\nanswered ${asked}/${rows.length} — median savings ${Math.round(med * 100)}%, total ${fmt(answerTotal)} answer tokens vs ${fmt(readTotal)} whole-file tokens (${Math.round((1 - answerTotal / readTotal) * 100)}% overall)`);
}
