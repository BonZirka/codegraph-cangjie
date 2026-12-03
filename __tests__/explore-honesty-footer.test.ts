/**
 * Honesty of the explore completeness footer and the clip marker.
 *
 * The footer used to say "Complete source for N files is included above"
 * whenever the budget tier allowed the block at all — even when the rendered
 * sections carried explicit "… (gap) …" markers or had been clipped mid-construct
 * (a section that just ENDS at some line, with no marker at all, is how an
 * agent misses the second half of a method). A real census run on cjls's
 * cjsyntax parser hid four nested match expressions exactly this way.
 *
 * These tests pin the fix: the footer may claim completeness only per-file
 * (whole-file excerpts), and a clipped section carries an explicit end-of-excerpt
 * note telling the agent the file continues and how to get the rest.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ToolHandler } from '../src/mcp/tools';
import CodeGraph from '../src/index';

describe('explore response honesty about excerpted source', () => {
  let testDir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeAll(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-explore-honesty-'));
    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir);

    // ≥500 files puts the project in the budget tier whose completeness
    // signal is ON (500–4999), so the footer block is actually emitted.
    for (let i = 0; i < 505; i++) {
      fs.writeFileSync(path.join(srcDir, `filler${i}.ts`), `export const filler${i} = ${i};\n`);
    }

    // wide.ts: two matched clusters separated by far more than the tier's
    // gap threshold — and a body too long to ship whole (over the central-file
    // whole-render gate), so the excerpt renders as two gapped clusters. The
    // footer must NOT claim the whole file's source is present.
    const wide: string[] = ['export class Wide {'];
    for (let i = 0; i < 6; i++) {
      wide.push(`  alphaHelper${i}(a: string): string {`);
      wide.push(`    return a + 'alpha${i}';`);
      wide.push(`  }`);
      wide.push('');
    }
    // filler between the clusters — far more lines than any gapThreshold,
    // and enough that no whole-file arm (central gate 280 lines, grace, buy)
    // can ship the file: only the clustered excerpt remains.
    for (let i = 0; i < 540; i++) {
      wide.push(`  private wideFiller${i}: string = 'unrelated filler ${i} with no query term';`);
    }
    for (let i = 0; i < 6; i++) {
      wide.push(`  omegaHelper${i}(a: string): string {`);
      wide.push(`    return a + 'omega${i}';`);
      wide.push(`  }`);
      wide.push('');
    }
    wide.push('}');
    fs.writeFileSync(path.join(srcDir, 'wide.ts'), wide.join('\n'));

    // huge.ts: one contiguous run of methods far larger than the tier's
    // per-file cap (6500 chars) — the section must be windowed (clipped) and
    // say so at its end, instead of just stopping mid-file.
    const huge: string[] = ['export class Huge {'];
    for (let i = 0; i < 150; i++) {
      huge.push(`  hugeMethod${i}(a: string): string {`);
      huge.push(`    return a + this.hugePayload${i} + 'padding-to-make-each-method-wider-in-bytes';`);
      huge.push(`  }`);
    }
    huge.push('}');
    fs.writeFileSync(path.join(srcDir, 'huge.ts'), huge.join('\n'));

    cg = CodeGraph.initSync(testDir, {
      config: { include: ['**/*.ts'], exclude: [] },
    });
    await cg.indexAll();
    handler = new ToolHandler(cg);
  }, 120000);

  afterAll(() => {
    if (cg) cg.destroy();
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('does not claim complete source when the rendered excerpt has gaps', async () => {
    const result = await handler.execute('codegraph_explore', {
      query: 'alphaHelper omegaHelper',
    });
    const text = result.content?.[0]?.text ?? '';
    expect(text).toContain('(gap)');
    expect(text).not.toContain('Complete source for');
    expect(text).toContain('Excerpted source for');
    // The instruction that replaces the false claim still tells the agent how
    // to get the missing ranges.
    expect(text).toContain('ANOTHER codegraph_explore targeting');
  });

  it('marks a clipped section at its end instead of stopping silently', async () => {
    const result = await handler.execute('codegraph_explore', { query: 'hugePayload' });
    const text = result.content?.[0]?.text ?? '';
    expect(text).toContain('(clipped: this excerpt ends at line');
    expect(text).not.toContain('Complete source for');
  });
});
