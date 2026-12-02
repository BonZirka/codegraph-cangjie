/**
 * Cangjie end-to-end resolution tests.
 *
 * Cangjie imports name PACKAGES (dotted paths resolved against the `package`
 * declaration of the indexed files), not file paths. Pins the three
 * reachability rules plus same-package visibility:
 *   - `import a.b`      → qualified access `b.foo()`
 *   - `import a.b.*`    → bare `foo()`
 *   - `import a.b.{foo as bar}` → bare `bar()`
 *   - same package      → sibling files' top-level names, no import
 * and the file→namespace import edge.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('Cangjie package-import resolution', () => {
  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  function writeProject(files: Record<string, string>): void {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cangjie-'));
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
  }

  it('resolves a qualified call through import a.b (b.foo())', async () => {
    writeProject({
      'src/a/b/Pkg.cj': 'package a.b\n\npublic func foo(): Int64 { 1 }\n',
      'src/c/d/User.cj': [
        'package c.d',
        '',
        'import a.b',
        '',
        'main() {',
        '    let x = b.foo()',
        '}',
      ].join('\n'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();

    const foo = cg.getNodesByKind('function').find((n) => n.name === 'foo');
    expect(foo).toBeDefined();
    const callers = cg.getCallers(foo!.id).map((c) => c.node.name);
    expect(callers).toContain('main');
    await cg.close();
  });

  it('resolves a bare call through import a.b.*', async () => {
    writeProject({
      'src/a/b/Pkg.cj': 'package a.b\n\npublic func star(): Int64 { 1 }\n',
      'src/c/d/User.cj': [
        'package c.d',
        '',
        'import a.b.*',
        '',
        'main() {',
        '    let x = star()',
        '}',
      ].join('\n'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();

    const star = cg.getNodesByKind('function').find((n) => n.name === 'star');
    expect(star).toBeDefined();
    const callers = cg.getCallers(star!.id).map((c) => c.node.name);
    expect(callers).toContain('main');
    await cg.close();
  });

  it('resolves an aliased binding import a.b.{foo as bar}', async () => {
    writeProject({
      'src/a/b/Pkg.cj': 'package a.b\n\npublic func foo(): Int64 { 1 }\n',
      'src/c/d/User.cj': [
        'package c.d',
        '',
        'import a.b.{foo as bar}',
        '',
        'main() {',
        '    let x = bar()',
        '}',
      ].join('\n'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();

    const foo = cg.getNodesByKind('function').find((n) => n.name === 'foo');
    expect(foo).toBeDefined();
    const callers = cg.getCallers(foo!.id).map((c) => c.node.name);
    expect(callers).toContain('main');
    await cg.close();
  });

  it('resolves same-package siblings without any import', async () => {
    writeProject({
      'src/a/b/One.cj': 'package a.b\n\npublic func one(): Int64 { 1 }\n',
      'src/a/b/Two.cj': [
        'package a.b',
        '',
        'main() {',
        '    let x = one()',
        '}',
      ].join('\n'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();

    const one = cg.getNodesByKind('function').find((n) => n.name === 'one');
    expect(one).toBeDefined();
    const callers = cg.getCallers(one!.id).map((c) => c.node.name);
    expect(callers).toContain('main');
    await cg.close();
  });

  it('links an extend member call and a same-file method call', async () => {
    writeProject({
      'src/x/Ext.cj': [
        'package x',
        '',
        'class Widget {',
        '    func base(): Int64 { 1 }',
        '}',
        '',
        'extend Widget {',
        '    func tuned(): Int64 { 2 }',
        '}',
        '',
        'main() {',
        '    let w = Widget()',
        '    let a = w.base()',
        '    let b = w.tuned()',
        '}',
      ].join('\n'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();

    const base = cg.getNodesByKind('method').find((n) => n.name === 'base');
    const tuned = cg.getNodesByKind('method').find((n) => n.name === 'tuned');
    expect(base).toBeDefined();
    expect(tuned).toBeDefined();
    expect(cg.getCallers(base!.id).map((c) => c.node.name)).toContain('main');
    expect(cg.getCallers(tuned!.id).map((c) => c.node.name)).toContain('main');
    await cg.close();
  });
});

describe('Cangjie constructed/factory chain resolution', () => {
  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  it('resolves Widget().tuned() and Widget.make().tuned() (matchDottedCallChain)', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cangjie-'));
    fs.writeFileSync(
      path.join(tmpDir, 'Chains.cj'),
      [
        'package x',
        '',
        'class Widget {',
        '    Widget() {}',
        '    static func make(): Widget { Widget() }',
        '    func tuned(): Int64 { 2 }',
        '}',
        '',
        'main() {',
        '    let a = Widget().tuned()',
        '    let b = Widget.make().tuned()',
        '}',
      ].join('\n'),
    );
    const cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    const tuned = cg.getNodesByKind('method').find((n) => n.name === 'tuned');
    expect(tuned).toBeDefined();
    const callerNames = cg.getCallers(tuned!.id).map((c) => c.node.name);
    // Both chain spellings resolve to the same constructor-receiver inference.
    expect(callerNames).toContain('main');
    expect(callerNames).toHaveLength(1);
    await cg.close();
  });
});
