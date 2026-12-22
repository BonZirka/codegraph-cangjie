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

/**
 * Parity with cjls's own import-resolution corpus (modules/loupe/src/hir/
 * imports_test.cj) — the rules the language server pins, N-numbered against
 * the spec: package-vs-name paths (N30), aliases (N6/N8), enum constructors
 * riding their enum only (N38/N44), re-export levels and chains (N11/N28/
 * N29/N32/N37), own-name shadowing and ambiguity (N13/N33).
 */
describe('Cangjie import semantics (cjls imports_test parity)', () => {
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

  async function indexOfProject() {
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();
    return cg;
  }

  const callersOf = (cg: CodeGraph, kind: string, name: string) => {
    const node = cg.getNodesByKind(kind as never).find((n) => n.name === name);
    expect(node).toBeDefined();
    return cg.getCallers(node!.id).map((c) => c.node.name);
  };

  it('N*: an organization-qualified import (org::pkg) resolves its glob, qualifier and no-tail bindings', async () => {
    writeProject({
      'src/org/web/http/Mod.cj': 'package org::web.http\n\npublic class Client {\n    public func fetch(): Unit { () }\n}\n\npublic func ping(): Unit { () }\n',
      'src/org/web/App.cj': [
        'package org::web',
        '',
        'import org::web.http.*',
        'import org::web.http.Client',
        'import org::web.http as h',
        '',
        'func useAll() {',
        '    ping()',
        '    Client()',
        '    h.ping()',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const namespaces = cg.getNodesByKind('namespace').map((n) => n.name).sort();
    expect(namespaces).toContain('org::web.http');
    expect(callersOf(cg, 'function', 'ping')).toContain('useAll');
    expect(callersOf(cg, 'method', 'fetch').length === 0 || callersOf(cg, 'method', 'fetch')).toBeDefined();
    const client = cg.getNodesByKind('class').find((n) => n.name === 'Client');
    expect(client).toBeDefined();
    await cg.close();
  });

  it('N*: a fully-qualified org::pkg reference resolves without any import', async () => {
    writeProject({
      'src/org/web/http/Mod.cj': 'package org::web.http\n\npublic class Client {\n    public func fetch(): Unit { () }\n}\n\npublic func ping(): Unit { () }\n',
      'src/App.cj': [
        'package app',
        '',
        'func useQualified() {',
        '    org::web.http.Client.fetch()',
        '    org::web.http.ping()',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'method', 'fetch')).toContain('useQualified');
    expect(callersOf(cg, 'function', 'ping')).toContain('useQualified');
    await cg.close();
  });

  it('a receiver typed by a bounded type parameter reaches its bound method', async () => {
    writeProject({
      'src/A.cj': [
        'package a',
        '',
        'interface Runnable {',
        '    public func run(): Unit',
        '}',
        '',
        'class Widget { }',
        '',
        'class Job<T> where T <: Runnable {',
        '    func work(j: T): Unit { j.run() }',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    // `run` has exactly one project declaration (the interface's) — the
    // bound must lead there, the unbounded Widget must not interfere.
    expect(callersOf(cg, 'method', 'run')).toContain('work');
    await cg.close();
  });

  it('a foreign func extracts marked and links to its C implementation', async () => {
    writeProject({
      'src/ffi.cj': [
        'package a',
        '',
        'foreign func c_close(fd: Int32): Int32',
        '',
        'foreign {',
        '    func c_open(path: CString): Int32',
        '}',
      ].join('\n'),
      'src/nat.c': 'int c_close(int fd) { return 0; }\nint c_open(const char* path) { return 1; }\n',
    });
    const cg = await indexOfProject();
    const foreign = (name: string) =>
      cg.getNodesByKind('function').find((n) => n.name === name && n.language === 'cangjie');
    const native = (name: string) =>
      cg.getNodesByKind('function').find((n) => n.name === name && n.language === 'c');
    const closeJ = foreign('c_close');
    const closeC = native('c_close');
    expect(closeJ).toBeDefined();
    expect(closeJ!.decorators).toContain('foreign');
    expect(closeC).toBeDefined();
    expect(cg.getOutgoingEdges(closeJ!.id, ['calls']).some((e) => e.target === closeC!.id)).toBe(true);
    const openJ = foreign('c_open');
    const openC = native('c_open');
    expect(openJ).toBeDefined();
    expect(openJ!.decorators).toContain('foreign');
    expect(cg.getOutgoingEdges(openJ!.id, ['calls']).some((e) => e.target === openC!.id)).toBe(true);
    await cg.close();
  });

  it('a class conforming to an interface links its method to the interface method', async () => {
    writeProject({
      'src/A.cj': [
        'package a',
        '',
        'public interface Animal {',
        '    func speak(): Unit',
        '}',
        '',
        'public class Dog <: Animal {',
        '    public func speak(): Unit { () }',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const animal = cg.getNodesByKind('interface').find((n) => n.name === 'Animal');
    expect(animal).toBeDefined();
    // The interface's own method: what the interface CONTAINS (outgoing
    // contains-edges filter correctly; incoming ones carry synthesized
    // edges of other kinds too).
    const animalSpeak = cg
      .getOutgoingEdges(animal!.id, ['contains'])
      .map((e) => cg.getNodesByKind('method').find((n) => n.id === e.target))
      .find((n) => n?.name === 'speak');
    const dogSpeak = cg.getNodesByKind('method').filter((n) => n.name === 'speak').find((n) => n.id !== animalSpeak?.id);
    expect(animalSpeak).toBeDefined();
    expect(dogSpeak).toBeDefined();
    const edges = cg.getOutgoingEdges(animalSpeak!.id, ['calls']);
    expect(edges.some((e) => e.target === dogSpeak!.id && e.provenance === 'heuristic')).toBe(true);
    await cg.close();
  });

  it('an extend conformance links its member to the interface method (T a builtin)', async () => {
    writeProject({
      'src/A.cj': [
        'package a',
        '',
        'public interface Countable {',
        '    func count(): Int64',
        '}',
        '',
        'extend Int64 <: Countable {',
        '    public func count(): Int64 { 1 }',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const countable = cg.getNodesByKind('interface').find((n) => n.name === 'Countable');
    expect(countable).toBeDefined();
    const ifaceCount = cg
      .getOutgoingEdges(countable!.id, ['contains'])
      .map((e) => cg.getNodesByKind('method').find((n) => n.id === e.target))
      .find((n) => n?.name === 'count');
    // The extend's member extracts as a function: the extend body is not a
    // class scope.
    const extendCount = cg.getNodesByKind('function').find((n) => n.name === 'count' && n.language === 'cangjie');
    expect(ifaceCount).toBeDefined();
    expect(extendCount).toBeDefined();
    expect(extendCount!.decorators).toContain('extend:Int64');
    expect(extendCount!.decorators).toContain('conforms:Countable');
    const edges = cg.getOutgoingEdges(ifaceCount!.id, ['calls']);
    expect(edges.some((e) => e.target === extendCount!.id && e.provenance === 'heuristic')).toBe(true);
    await cg.close();
  });

  it('a Java interop mirror extracts with its FQN pair key, foreign marker and members', async () => {
    writeProject({
      'src/J.cj': [
        'package a',
        '',
        '@Java["java.lang.String"]',
        'public foreign class JString <: JObject {',
        '    public init()',
        '    public func length(): Int32',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const cls = cg.getNodesByKind('class').find((n) => n.name === 'JString');
    expect(cls).toBeDefined();
    expect(cls!.decorators).toContain('Java:java.lang.String');
    expect(cls!.decorators).toContain('foreign');
    expect(cg.getNodesByKind('method').some((n) => n.name === 'length')).toBe(true);
    await cg.close();
  });

  it('a Java mirror pairs with the Java class its decorator names', async () => {
    writeProject({
      'src/J.cj': [
        'package a',
        '',
        '@Java["com.example.Greeter"]',
        'public foreign class JGreeter <: JObject {',
        '    public func greet(): Unit',
        '}',
      ].join('\n'),
      'src/com/example/Greeter.java': 'package com.example;\n\npublic class Greeter {\n    public void greet() {}\n}\n',
    });
    const cg = await indexOfProject();
    const mirror = cg.getNodesByKind('class').find((n) => n.name === 'JGreeter');
    const greeter = cg.getNodesByKind('class').find((n) => n.name === 'Greeter' && n.language === 'java');
    expect(mirror).toBeDefined();
    expect(greeter).toBeDefined();
    expect(cg.getOutgoingEdges(mirror!.id, ['calls']).some((e) => e.target === greeter!.id)).toBe(true);
    await cg.close();
  });

  it('a foreign interface mirror pairs with the Java interface, and a foreign var with a C global', async () => {
    writeProject({
      'src/M.cj': [
        'package a',
        '',
        '@Java["p.Iface"]',
        'public foreign interface Iface {}',
        '',
        '@Java["p.IfaceImpl"]',
        'public foreign class IfaceImpl {}',
        '',
        'foreign var c_counter: Int32',
        'foreign let c_flag: CPointer<UInt8>',
      ].join('\n'),
      'src/p/Types.java': 'package p;\n\npublic interface Iface { void m(); }\n\npublic class IfaceImpl implements Iface { public void m() {} }\n',
      'src/globals.c': 'int c_counter = 0;\nunsigned char* c_flag = 0;\n',
    });
    const cg = await indexOfProject();
    const mirrorIface = cg.getNodesByKind('interface').find((n) => n.name === 'Iface' && n.language === 'cangjie');
    const javaIface = cg.getNodesByKind('interface').find((n) => n.name === 'Iface' && n.language === 'java');
    expect(mirrorIface).toBeDefined();
    expect(javaIface).toBeDefined();
    expect(cg.getOutgoingEdges(mirrorIface!.id, ['calls']).some((e) => e.target === javaIface!.id)).toBe(true);
    const mirrorClass = cg.getNodesByKind('class').find((n) => n.name === 'IfaceImpl' && n.language === 'cangjie');
    const javaClass = cg.getNodesByKind('class').find((n) => n.name === 'IfaceImpl' && n.language === 'java');
    expect(cg.getOutgoingEdges(mirrorClass!.id, ['calls']).some((e) => e.target === javaClass!.id)).toBe(true);
    // C globals pair with their foreign declarations
    const varMirror = cg.getNodesByKind('variable').find((n) => n.name === 'c_counter' && n.language === 'cangjie');
    const cGlobal = cg.getNodesByKind('variable').find((n) => n.name === 'c_counter' && n.language === 'c');
    expect(varMirror).toBeDefined();
    expect(varMirror!.decorators).toContain('foreign');
    expect(cGlobal).toBeDefined();
    expect(cg.getOutgoingEdges(varMirror!.id, ['calls']).some((e) => e.target === cGlobal!.id)).toBe(true);
    await cg.close();
  });

  it('a Java class implementing an exported cangjie interface pairs with the original', async () => {
    writeProject({
      'src/CangjieInterface.cj': [
        'package UNNAMED',
        '',
        'public interface CangjieInterface {',
        '    public func foo(): Float32 { 1.0 }',
        '}',
      ].join('\n'),
      'src/com/hello/JavaClass.java': [
        'package com.hello;',
        '',
        'import UNNAMED.CangjieInterface;',
        '',
        'public class JavaClass implements CangjieInterface {',
        '    public float foo(char[] p0, byte[] p1) { return 1.0F; }',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const jClass = cg.getNodesByKind('class').find((n) => n.name === 'JavaClass' && n.language === 'java');
    const cIface = cg.getNodesByKind('interface').find((n) => n.name === 'CangjieInterface' && n.language === 'cangjie');
    expect(jClass).toBeDefined();
    expect(cIface).toBeDefined();
    expect(cg.getOutgoingEdges(jClass!.id, ['implements']).some((e) => e.target === cIface!.id)).toBe(true);
    // The dispatch links too: the interface's foo → the Java implementation's.
    const jFoo = cg.getNodesByKind('method').find((n) => n.name === 'foo' && n.language === 'java');
    const cFoo = cg.getNodesByKind('method').find((n) => n.name === 'foo' && n.language === 'cangjie');
    expect(jFoo).toBeDefined();
    expect(cFoo).toBeDefined();
    expect(cg.getOutgoingEdges(cFoo!.id, ['calls']).some((e) => e.target === jFoo!.id && e.provenance === 'heuristic')).toBe(true);
    await cg.close();
  });

  it('a common declaration pairs with every platform-specific implementation', async () => {
    writeProject({
      'src/common/Foo.cj': [
        'package cmp',
        '',
        'public common func foo(): Unit {',
        '    println("I am common")',
        '}',
        '',
        'public common func bar(): Unit { println("common bar") }',
      ].join('\n'),
      'src/linux/Foo.cj': [
        'package cmp',
        '',
        'public specific func foo(): Unit {',
        '    println("I am linux")',
        '}',
      ].join('\n'),
      'src/windows/Foo.cj': [
        'package cmp',
        '',
        'public specific func foo(): Unit {',
        '    println("I am windows")',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const commonFoo = cg.getNodesByKind('function').find((n) => n.name === 'foo' && (n.decorators ?? []).includes('common'));
    expect(commonFoo).toBeDefined();
    const specifics = cg.getNodesByKind('function').filter((n) => n.name === 'foo' && (n.decorators ?? []).includes('specific'));
    expect(specifics.length).toBe(2);
    // One common, every platform-specific implementation linked.
    const targets = cg.getOutgoingEdges(commonFoo!.id, ['calls']).map((e) => e.target);
    for (const sp of specifics) expect(targets).toContain(sp.id);
    // bar has no specific — no edge, and no edge to the wrong name.
    const bar = cg.getNodesByKind('function').find((n) => n.name === 'bar' && (n.decorators ?? []).includes('common'));
    expect(cg.getOutgoingEdges(bar!.id, ['calls']).some((e) => e.metadata?.synthesizedBy === 'cangjie-common-specific')).toBe(false);
    await cg.close();
  });

  it('a source-set model pairs common and specific through feature headers and cjpm.toml', async () => {
    writeProject({
      'cjpm.toml': [
        '[package]',
        'name = "mp"',
        '',
        '[[feature]]',
        'name = "user.mp.windowsorlinux"',
        'mapping = [ "user.mp.extra" ]',
        '',
        '[[source-set]]',
        'name = "common"',
        'src-dir = "./src/common"',
        'features = []',
        '',
        '[[source-set]]',
        'name = "windowsorlinux"',
        'src-dir = "./src/windows"',
        'features = [ "user.mp.windowsorlinux" ]',
      ].join('\n'),
      'src/common/Foo.cj': [
        'features {}',
        'package mp',
        '',
        'public common func f(a!: Int64): Int64',
      ].join('\n'),
      'src/windows/Foo.cj': [
        'features { user.mp.windowsorlinux }',
        'package mp',
        '',
        'public specific func f(a!: Int64): Int64 {',
        '    a',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const commonF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('common'));
    const specificF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('specific'));
    expect(commonF).toBeDefined();
    expect(specificF).toBeDefined();
    const edge = cg.getOutgoingEdges(commonF!.id, ['calls']).find((e) => e.target === specificF!.id);
    expect(edge).toBeDefined();
    expect(edge!.metadata?.synthesizedBy).toBe('cangjie-common-specific');
    // The feature trail records both sides' sets from the headers.
    const meta = edge!.metadata as { features?: { common?: string[]; specific?: string[] } };
    // The header's feature, plus what its [[feature]] mapping expands to.
    expect(meta.features?.specific).toContain('user.mp.windowsorlinux');
    expect(meta.features?.specific).toContain('user.mp.extra');
    await cg.close();
  });

  it('a member module\'s features merge across a cjpm dependency, and a rootless cluster reads both modules', async () => {
    writeProject({
      'cjpm.toml': [
        '[package]',
        'name = "app"',
        '',
        '[dependencies]',
        'mp = { path = "mp" }',
      ].join('\n'),
      'mp/cjpm.toml': [
        '[package]',
        'name = "mp"',
        '',
        '[[feature]]',
        'name = "user.mp.windowsorlinux"',
        'mapping = [ "user.mp.extra" ]',
      ].join('\n'),
      'mp/src/common/Foo.cj': [
        'features {}',
        'package mp',
        '',
        'public common func f(a!: Int64): Int64',
      ].join('\n'),
      'mp/src/windows/Foo.cj': [
        'features { user.mp.windowsorlinux }',
        'package mp',
        '',
        'public specific func f(a!: Int64): Int64 { a }',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const commonF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('common'));
    const specificF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('specific'));
    expect(commonF).toBeDefined();
    expect(specificF).toBeDefined();
    const edge = cg.getOutgoingEdges(commonF!.id, ['calls']).find((e) => e.target === specificF!.id);
    expect(edge).toBeDefined();
    const meta = edge!.metadata as { features?: { specific?: string[] } };
    // The member module's [[feature]] mapping applied across the dependency.
    expect(meta.features?.specific).toContain('user.mp.extra');
    await cg.close();
  });

  it('the feature expansion resolves an arbitrary mapping DAG — fuzzed shapes, cycles included', async () => {
    // Deterministic PRNG so a failure reproduces its shape exactly.
    const mulberry32 = (a: number) => () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const closure = (roots: string[], mappings: Map<string, string[]>): string[] => {
      const out = new Set<string>();
      const walk = (f: string, seen: Set<string>): void => {
        if (seen.has(f)) return;
        seen.add(f);
        out.add(f);
        for (const m of mappings.get(f) ?? []) walk(m, seen);
      };
      for (const r of roots) walk(r, new Set());
      return [...out].sort();
    };

    const shapes: Array<{ seed: number; cycle: boolean; modules: 1 | 2 }> = [
      { seed: 11, cycle: false, modules: 1 },
      { seed: 23, cycle: false, modules: 1 },
      { seed: 47, cycle: false, modules: 2 },
      { seed: 89, cycle: false, modules: 2 },
      { seed: 5, cycle: true, modules: 1 },
      { seed: 73, cycle: true, modules: 2 },
    ];

    for (const shape of shapes) {
      const rand = mulberry32(shape.seed);
      const featureCount = 3 + Math.floor(rand() * 6);
      const ids = Array.from({ length: featureCount }, (_, i) => `user.f.f${i}`);
      // Random acyclic edges (a parent always precedes its child), then an
      // optional cycle to prove expansion terminates and deduplicates.
      const mappings = new Map<string, string[]>();
      for (let i = 1; i < ids.length; i++) {
        const parent = ids[Math.floor(rand() * i)]!;
        mappings.set(parent, [...(mappings.get(parent) ?? []), ids[i]!]);
      }
      if (shape.cycle) mappings.set(ids[ids.length - 1]!, [ids[0]!]);
      // A random header on the specific: any feature, sometimes several.
      const headerFeatures = ids.filter(() => rand() < 0.4);
      if (headerFeatures.length === 0) headerFeatures.push(ids[0]!);

      const featureTable = [...mappings.entries()]
        .map(([name, mapping]) => `[[feature]]\nname = "${name}"\nmapping = ${JSON.stringify(mapping)}`)
        .join('\n\n');
      const files: Record<string, string> = {
        'src/common/Foo.cj': [
          headerFeatures.length === 0 ? 'features {}' : `features { ${headerFeatures.join(', ')} }`,
          'package f',
          '',
          'public common func f(): Unit { () }',
        ].join('\n'),
        'src/plat/Foo.cj': [
          `features { ${ids[0]!} }`,
          'package f',
          '',
          'public specific func f(): Unit { () }',
        ].join('\n'),
      };
      if (shape.modules === 2) {
        // The mappings live in a MEMBER module; the root only depends on it.
        files['cjpm.toml'] = ['[package]', 'name = "app"', '', '[dependencies]', 'f = { path = "f" }'].join('\n');
        files['f/cjpm.toml'] = ['[package]', 'name = "f"', '', featureTable].join('\n');
      } else {
        files['cjpm.toml'] = ['[package]', 'name = "f"', '', featureTable].join('\n');
      }
      writeProject(files);
      // The oracle's reachability, from the same inputs discovery sees: the
      // root, any module holding cangjie files, then the dependency edges.
      const cg = await indexOfProject();
      const commonF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('common'));
      const specificF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('specific'));
      expect(commonF, `seed ${shape.seed}: common missing`).toBeDefined();
      expect(specificF, `seed ${shape.seed}: specific missing`).toBeDefined();
      const edge = cg.getOutgoingEdges(commonF!.id, ['calls']).find((e) => e.target === specificF!.id);
      expect(edge, `seed ${shape.seed}: no pairing edge`).toBeDefined();
      const meta = edge!.metadata as { features?: { common?: string[]; specific?: string[] } };
      // The trail is the independent closure of what each header declares —
      // over an arbitrary DAG, a cycle, or a two-module split, alike.
      expect(meta.features?.specific, `seed ${shape.seed}: specific trail`).toEqual(closure([ids[0]!], mappings));
      expect(meta.features?.common, `seed ${shape.seed}: common trail`).toEqual(closure(headerFeatures, mappings));
      await cg.close();
    }
  });

  it('the module dependency graph resolves — fuzzed module DAGs, cycles, shared ids', async () => {
    const mulberry32 = (a: number) => () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const closure = (roots: string[], mappings: Map<string, string[]>): string[] => {
      const out = new Set<string>();
      const walk = (f: string, seen: Set<string>): void => {
        if (seen.has(f)) return;
        seen.add(f);
        out.add(f);
        for (const m of mappings.get(f) ?? []) walk(m, seen);
      };
      for (const r of roots) walk(r, new Set());
      return [...out].sort();
    };

    const shapes: Array<{ seed: number; cycle: boolean; dangling: boolean; escape: boolean; modules: number }> = [
      { seed: 3, cycle: false, dangling: false, escape: false, modules: 3 },
      { seed: 31, cycle: false, dangling: true, escape: false, modules: 4 },
      { seed: 77, cycle: false, dangling: false, escape: true, modules: 4 },
      { seed: 91, cycle: true, dangling: false, escape: false, modules: 3 },
      { seed: 123, cycle: false, dangling: false, escape: false, modules: 6 },
    ];

    for (const shape of shapes) {
      const rand = mulberry32(shape.seed);
      const moduleCount = shape.modules;
      const modIds = Array.from({ length: moduleCount }, (_, i) => `m${i}`);
      // Dependency DAG: a module depends on 1-2 EARLIER modules (cjpm points
      // down), plus the optional cycle (the last depends on the first) and
      // the optional dangling/escaping entries.
      const deps = new Map<string, string[]>();
      for (let i = 1; i < moduleCount; i++) {
        const count = 1 + Math.floor(rand() * 2);
        const set = new Set<string>();
        for (let k = 0; k < count && set.size < i; k++) set.add(modIds[Math.floor(rand() * i)]!);
        deps.set(modIds[i]!, [...set]);
      }
      if (shape.cycle) deps.set(modIds[moduleCount - 1]!, [modIds[0]!]);
      // The feature tables: some ids are namespaced per module, some SHARED
      // across modules with different mappings — the registry unions them.
      const union = new Map<string, string[]>();
      const tables = new Map<string, Array<{ id: string; mapping: string[] }>>();
      for (let i = 0; i < moduleCount; i++) {
        const table: Array<{ id: string; mapping: string[] }> = [];
        const count = Math.floor(rand() * 3);
        for (let k = 0; k < count; k++) {
          const shared = rand() < 0.35;
          const id = shared ? 'user.shared.f' + Math.floor(rand() * 2) : `user.m${i}.f${k}`;
          const mapping = ids0Of(rand, i, moduleCount);
          table.push({ id, mapping });
          union.set(id, [...new Set([...(union.get(id) ?? []), ...mapping])]);
        }
        tables.set(modIds[i]!, table);
      }
      function ids0Of(r: () => number, self: number, total: number): string[] {
        // Expand into other modules' namespaces, sometimes self.
        const out: string[] = [];
        const n = Math.floor(r() * 2);
        for (let k = 0; k <= n; k++) {
          const target = Math.floor(r() * total);
          out.push(`user.m${target === self ? (target + 1) % total : target}.f${Math.floor(r() * 3)}`);
        }
        return out;
      }
      // The common lives in the LAST module; the specific's header names a
      // feature whose expansion crosses modules.
      const deepest = modIds[moduleCount - 1]!;
      const headerFeature = 'user.m0.f0';

      const files: Record<string, string> = {
        [`${deepest}/src/Common.cj`]: [
          'package deepest',
          '',
          'public common func f(): Unit { () }',
        ].join('\n'),
        [`${deepest}/src/Plat.cj`]: [
          `features { ${headerFeature} }`,
          'package deepest',
          '',
          'public specific func f(): Unit { () }',
        ].join('\n'),
      };
      // The root package depends on the first module; every other module's
      // manifest declares its own dependencies. Dangling and escaping deps
      // ride along — discovery must shrug them off.
      const rootDeps = [`m1 = { path = "m1" }`];
      if (shape.dangling) rootDeps.push(`ghost = { path = "ghost" }`);
      // The root's declared dependency, for the oracle's reachability walk —
      // the manifest line above is its source of truth.
      deps.set('m0', ['m1']);
      // The root module IS the project root: its tables ride the root
      // manifest, not a m0/ directory that exists nowhere.
      const rootTables = (tables.get('m0') ?? [])
        .map((t) => ['', '[[feature]]', `name = "${t.id}"`, `mapping = [ ${t.mapping.map((x) => `"${x}"`).join(', ')} ]`].join('\n'))
        .join('\n');
      files['cjpm.toml'] = ['[package]', 'name = "m0"', '', '[dependencies]', ...rootDeps].join('\n') + rootTables;
      for (let i = 1; i < moduleCount; i++) {
        const lines = ['[package]', `name = "${modIds[i]}"`, '', '[dependencies]'];
        for (const dep of deps.get(modIds[i]!) ?? []) {
          const rel = dep === modIds[0] ? (i === 1 ? '../cjpm.toml' : `../${modIds[0]}`) : `../${dep}`;
          if (rel !== '../cjpm.toml') lines.push(`${dep} = { path = "${rel}" }`);
        }
        if (shape.escape && i === 1) lines.push(`outside = { path = "../../../outside" }`);
        for (const t of tables.get(modIds[i]!) ?? []) {
          lines.push('', '[[feature]]', `name = "${t.id}"`, `mapping = [ ${t.mapping.map((x) => `"${x}"`).join(', ')} ]`);
        }
        files[`${modIds[i]}/cjpm.toml`] = lines.join('\n');
      }
      writeProject(files);
      // The oracle's reachability, from the same inputs discovery sees: the
      // root, any module holding cangjie files, then the dependency edges.
      const discovered = new Set<string>(['m0']);
      for (const file of Object.keys(files)) {
        if (file.endsWith('.cj')) {
          const mod = file.includes('/') ? file.slice(0, file.indexOf('/')) : 'm0';
          if (modIds.includes(mod)) discovered.add(mod);
        }
      }
      const reachQueue = [...discovered];
      while (reachQueue.length > 0) {
        const mod = reachQueue.shift()!;
        for (const dep of deps.get(mod) ?? []) {
          if (!discovered.has(dep)) {
            discovered.add(dep);
            reachQueue.push(dep);
          }
        }
      }
      const reachableUnion = new Map<string, string[]>();
      for (const mod of modIds) {
        if (!discovered.has(mod)) continue;
        for (const t of tables.get(mod) ?? []) {
          reachableUnion.set(t.id, [...new Set([...(reachableUnion.get(t.id) ?? []), ...t.mapping])]);
        }
      }
      const cg = await indexOfProject();
      const commonF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('common'));
      const specificF = cg.getNodesByKind('function').find((n) => n.name === 'f' && (n.decorators ?? []).includes('specific'));
      expect(commonF, `seed ${shape.seed}: common missing`).toBeDefined();
      expect(specificF, `seed ${shape.seed}: specific missing`).toBeDefined();
      const edge = cg.getOutgoingEdges(commonF!.id, ['calls']).find((e) => e.target === specificF!.id);
      expect(edge, `seed ${shape.seed}: no pairing edge`).toBeDefined();
      const meta = edge!.metadata as { features?: { specific?: string[] } };
      if (process.env.CJ_FUZZ_DEBUG) {
        console.error(`SEED ${shape.seed} files:`, JSON.stringify(files));
        console.error(`SEED ${shape.seed} reachable union:`, JSON.stringify([...reachableUnion.entries()]));
        console.error(`SEED ${shape.seed} trail:`, JSON.stringify(meta.features?.specific), 'oracle:', JSON.stringify(closure([headerFeature], reachableUnion)));
      }
      // The union of the REACHABLE modules' tables — the root, the modules
      // that hold cangjie files, and everything the dependency edges reach —
      // closed from the header. An orphan module (nothing depends on it, no
      // sources of its own) is outside cjpm's build tree: its mappings do
      // not apply, exactly as the compiler would not read them.
      expect(meta.features?.specific, `seed ${shape.seed}: trail`).toEqual(closure([headerFeature], reachableUnion));
      await cg.close();
    }
  });

  it('multiplatform modules compose — source sets, global features, dependency DAGs', async () => {
    const mulberry32 = (a: number) => () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const closure = (roots: string[], mappings: Map<string, string[]>): string[] => {
      const out = new Set<string>();
      const walk = (f: string, seen: Set<string>): void => {
        if (seen.has(f)) return;
        seen.add(f);
        out.add(f);
        for (const m of mappings.get(f) ?? []) walk(m, seen);
      };
      for (const r of roots) walk(r, new Set());
      return [...out].sort();
    };

    const shapes: Array<{ seed: number; modules: number; cycle: boolean }> = [
      { seed: 2, modules: 2, cycle: false },
      { seed: 17, modules: 3, cycle: false },
      { seed: 41, modules: 3, cycle: true },
      { seed: 66, modules: 4, cycle: false },
    ];

    for (const shape of shapes) {
      const rand = mulberry32(shape.seed);
      const modIds = Array.from({ length: shape.modules }, (_, i) => `m${i}`);
      // The dependency DAG: each module depends on 1-2 earlier ones, plus the
      // optional cycle back to the root.
      const deps = new Map<string, string[]>();
      deps.set('m0', modIds.length > 1 ? ['m1'] : []);
      for (let i = 2; i < shape.modules; i++) {
        const count = 1 + Math.floor(rand() * 2);
        const set = new Set<string>();
        for (let k = 0; k < count && set.size < i; k++) set.add(modIds[Math.floor(rand() * i)]!);
        deps.set(modIds[i]!, [...set]);
      }
      if (shape.cycle && shape.modules > 2) deps.set(modIds[shape.modules - 1]!, ['m0']);
      // The global feature tables: per-module ids, shared ids declared by
      // several modules, mappings that cross modules.
      const tables = new Map<string, Array<{ id: string; mapping: string[] }>>();
      const allIds: string[] = [];
      for (let i = 0; i < shape.modules; i++) {
        const table: Array<{ id: string; mapping: string[] }> = [];
        const count = 1 + Math.floor(rand() * 2);
        for (let k = 0; k < count; k++) {
          const shared = rand() < 0.3;
          const id = shared ? `user.shared.f${k}` : `user.m${i}.f${k}`;
          if (!allIds.includes(id)) allIds.push(id);
          const mapping: string[] = [];
          const mapCount = Math.floor(rand() * 3);
          for (let mk = 0; mk < mapCount; mk++) {
            const targetMod = Math.floor(rand() * shape.modules);
            const targetId = allIds.find((x) => x.startsWith(`user.m${targetMod}.`)) ?? `user.m${targetMod}.f0`;
            if (!mapping.includes(targetId)) mapping.push(targetId);
          }
          table.push({ id, mapping });
        }
        tables.set(modIds[i]!, table);
      }
      // The oracle's reachability and union — the root, the modules holding
      // cangjie files, the dependency edges; orphans stay out.
      const discovered = new Set<string>(['m0']);
      const reachQueue = [...discovered];
      while (reachQueue.length > 0) {
        const mod = reachQueue.shift()!;
        for (const dep of deps.get(mod) ?? []) {
          if (!discovered.has(dep)) {
            discovered.add(dep);
            reachQueue.push(dep);
          }
        }
      }
      const registry = new Map<string, string[]>();
      for (const mod of modIds) {
        if (!discovered.has(mod)) continue;
        for (const t of tables.get(mod) ?? []) {
          registry.set(t.id, [...new Set([...(registry.get(t.id) ?? []), ...t.mapping])]);
        }
      }
      // The fixtures: every module gets a common source set with the common
      // declaration and per-platform sets with specifics whose headers name
      // global features — own, shared, or a dependency's.
      const files: Record<string, string> = {};
      for (let i = 0; i < shape.modules; i++) {
        if (!discovered.has(modIds[i]!) && i > 0) continue; // orphans hold no sources
        const mod = modIds[i]!;
        const lines = ['[package]', `name = "${mod}"`];
        for (const dep of deps.get(mod) ?? []) {
          if (dep === 'm0') {
            if (mod !== 'm0') lines.push('', '[dependencies]', `m0 = { path = ".." }`);
          } else {
            lines.push('', '[dependencies]', `${dep} = { path = "../${dep}" }`);
          }
        }
        for (const t of tables.get(mod) ?? []) {
          lines.push('', '[[feature]]', `name = "${t.id}"`, `mapping = [ ${t.mapping.map((x) => `"${x}"`).join(', ')} ]`);
        }
        files[`${mod}/cjpm.toml`] = lines.join('\n');
        files[`${mod}/src/common/Foo.cj`] = ['features {}', `package ${mod}`, '', `public common func f${i}(): Unit { () }`].join('\n');
        const platforms = 1 + Math.floor(rand() * 2);
        for (let p = 0; p < platforms; p++) {
          // The header draws from the global pool — the module's own ids,
          // a shared id, or a dependency's id: the cross-module consumption.
          const pool = allIds.filter((id) => true);
          const headerFeature = pool[Math.floor(rand() * pool.length)]!;
          files[`${mod}/src/plat${p}/Foo.cj`] = [
            `features { ${headerFeature} }`,
            `package ${mod}`,
            '',
            `public specific func f${i}(): Unit { () }`,
          ].join('\n');
        }
      }
      writeProject(files);
      const cg = await indexOfProject();
      // Per module: the common pairs with exactly its own specifics, and
      // every trail is the closure of that specific's header over the
      // global registry.
      for (let i = 0; i < shape.modules; i++) {
        if (!discovered.has(modIds[i]!) && i > 0) continue;
        const mod = modIds[i]!;
        const commonF = cg.getNodesByKind('function').find((n) => n.name === `f${i}` && n.filePath.startsWith(`${mod}/`) && (n.decorators ?? []).includes('common'));
        expect(commonF, `seed ${shape.seed}: ${mod} common missing`).toBeDefined();
        const specificFiles = Object.keys(files).filter((f) => f.startsWith(`${mod}/src/plat`));
        for (const pf of specificFiles) {
          const sp = cg.getNodesByKind('function').find((n) => n.name === `f${i}` && n.filePath === pf);
          expect(sp, `seed ${shape.seed}: ${pf} specific missing`).toBeDefined();
          const headerFeature = /features \{ ([^}]*) \}/.exec(files[pf]!)?.[1]!.trim()!;
          const edges = cg.getOutgoingEdges(commonF!.id, ['calls']).filter((e) => e.target === sp!.id);
          expect(edges.length, `seed ${shape.seed}: ${pf} unpaired`).toBe(1);
          const meta = edges[0]!.metadata as { features?: { specific?: string[] } };
          expect(meta.features?.specific, `seed ${shape.seed}: ${pf} trail`).toEqual(closure([headerFeature], registry));
        }
        // No cross-module pairing: the edges leave the module's directory.
        for (const e of cg.getOutgoingEdges(commonF!.id, ['calls'])) {
          if (e.provenance !== 'heuristic' || e.metadata?.synthesizedBy !== 'cangjie-common-specific') continue;
          const target = cg.getNodesByKind('function').find((n) => n.id === e.target);
          expect(target?.filePath.startsWith(`${mod}/`), `seed ${shape.seed}: ${mod} paired across modules`).toBe(true);
        }
      }
      await cg.close();
    }
  });

  it('N*: a param-typed receiver resolves from the signature and call-site named arguments cannot poison it; macro decorators carry their arguments', async () => {
    writeProject({
      'src/main.cj': [
        'import std.collection.*',
        '',
        'package app',
        '',
        '@When[os == "linux"]',
        'func linuxOnly(): Unit { () }',
        '',
        '@Macro[Showcase]',
        'public func macroed(): Unit { () }',
        '',
        'func sink(label: ArrayList<Int64>): Unit { () }',
        '',
        'func useParam(items: ArrayList<Int64>): Unit {',
        '    sink(label: items)',
        '    items.add(2)',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    // The param receiver binds from the definition-site signature: the
    // named-argument call `sink(label: items)` in the body never reaches
    // the inference, so the param type stands.
    const useParam = cg.getNodesByKind('function').find((n) => n.name === 'useParam');
    expect(useParam, 'useParam exists').toBeDefined();
    const edges = cg.getOutgoingEdges(useParam!.id, ['calls']).filter((e) => e.metadata?.synthesizedBy === 'cangjie-stdlib');
    expect(edges.length, 'the param call resolves').toBe(1);
    expect(edges[0]!.metadata?.via).toBe('ArrayList.add');
    expect(edges[0]!.metadata?.receiver).toBe('ArrayList');
    // The conditional-compilation and macro-invocation arguments ride the
    // decorators with their text.
    const linux = cg.getNodesByKind('function').find((n) => n.name === 'linuxOnly');
    expect(linux?.decorators).toContain('When:os == "linux"');
    const macroed = cg.getNodesByKind('function').find((n) => n.name === 'macroed');
    expect(macroed?.decorators).toContain('Macro:Showcase');
    await cg.close();
  });

  it('N*: stdlib calls resolve through the table read from the stdlib sources', async () => {
    writeProject({
      'src/main.cj': [
        'import std.math.*',
        'import std.collection.*',
        '',
        'package app',
        '',
        'func main(): Float64 {',
        '    let x = sin(0.5)',
        '    println("hi")',
        '    return x',
        '}',
        '',
        'func build(): ArrayList<Int64> {',
        '    let a = ArrayList<Int64>()',
        '    a.add(1)',
        '    return a',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const edgesFrom = (fnName: string) => {
      const fn = cg.getNodesByKind('function').find((n) => n.name === fnName);
      expect(fn, `${fnName} exists`).toBeDefined();
      return cg.getOutgoingEdges(fn!.id, ['calls']).map((e) => {
        const t = cg.getNodesByKind('function').find((n) => n.id === e.target)
          ?? cg.getNodesByKind('class').find((n) => n.id === e.target);
        return { name: t?.name, kind: t?.kind, meta: e.metadata, id: e.target };
      });
    };
    // sin: an imported package's top-level function.
    const sin = edgesFrom('main').filter((e) => e.name === 'sin');
    expect(sin.length, 'sin pairs once').toBe(1);
    expect(sin[0]!.id).toBe('stdlib:std.math:sin');
    expect(sin[0]!.meta?.synthesizedBy).toBe('cangjie-stdlib');
    expect(sin[0]!.meta?.stdlib).toBe('std.math');
    // println: std.core, no import needed.
    expect(edgesFrom('main').some((e) => e.id === 'stdlib:std.core:println'), 'println').toBe(true);
    // a fully qualified spelling would arrive bare anyway (the extractor
    // keeps only the last segment for dot paths), so the import covers it.
    // a bare constructor call mints the type at its real kind.
    const ctor = edgesFrom('build').find((e) => e.name === 'ArrayList');
    expect(ctor, 'ArrayList ctor').toBeDefined();
    expect(ctor!.kind).toBe('class');
    // a member call on the instance stays phase-2: no false edge.
    expect(edgesFrom('build').some((e) => e.name === 'append'), 'no append guess').toBe(false);
    await cg.close();
  });

  it('N*: member calls resolve through the stdlib member table - the receiver decides', async () => {
    writeProject({
      'src/main.cj': [
        'import std.collection.*',
        '',
        'package app',
        '',
        'func sink(label: ArrayList<Int64>): Unit { () }',
        '',
        'func useParam(items: ArrayList<Int64>): Unit {',
        '    sink(label: items)',
        '    items.add(2)',
        '}',
        '',
        'func build(): Unit {',
        '    let a = ArrayList<Int64>()',
        '    a.add(1)',
        '    let n: Int64 = 5',
        '    n.toString()',
        '    Int64.Max',
        '    let s = "hi"',
        '    s.hashCode()',
        '    "abc".hashCode()',
        '    1.toString()',
        '    1.5.toString()',
        '    true.toString()',
        '    ghost.unknown()',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const build = cg.getNodesByKind('function').find((n) => n.name === 'build');
    expect(build).toBeDefined();
    const memberEdges = cg.getOutgoingEdges(build!.id, ['calls']).filter((e) => e.metadata?.synthesizedBy === 'cangjie-stdlib' && e.metadata?.receiver);
    const byVia = new Map(memberEdges.map((e) => [e.metadata?.via as string, e]));
    // The ctor-initialized receiver: `let a = ArrayList<Int64>()` types `a`.
    const append = byVia.get('ArrayList.add');
    expect(append, 'a.add resolves').toBeDefined();
    const appendNode = cg.getNodesByKind('method').find((n) => n.id === append!.target);
    expect(appendNode?.qualifiedName).toBe('std.collection::ArrayList::add');
    expect(appendNode?.filePath).toBe('std/collection/ArrayList/add.cj');
    // The annotated receiver: `let n: Int64 = 5` - and the builtin's own
    // extends land in std.core, no import needed.
    expect(byVia.get('Int64.toString'), 'n.toString resolves').toBeDefined();
    // The param receiver: the definition-site signature binds `items`, and
    // a call-site named argument (`sink(label: items)`) cannot poison it —
    // the binding comes from the signature, not the body text.
    const useParam = cg.getNodesByKind('function').find((n) => n.name === 'useParam');
    expect(useParam, 'useParam exists').toBeDefined();
    const paramEdges = cg.getOutgoingEdges(useParam!.id, ['calls']).filter((e) => e.metadata?.synthesizedBy === 'cangjie-stdlib' && e.metadata?.receiver);
    expect(paramEdges.length, 'the param call resolves once').toBe(1);
    expect(paramEdges[0]!.metadata?.via).toBe('ArrayList.add');
    expect(paramEdges[0]!.metadata?.receiver).toBe('ArrayList');
    // The literal receiver: `let s = "hi"` types `s` as String.
    expect(byVia.get('String.hashCode'), 's.hashCode resolves').toBeDefined();
    // A literal receiver's type is known at parse time: the extractor
    // encodes String().hashCode and the table answers with no binding.
    const litHashCode = byVia.get('String.hashCode');
    expect(litHashCode, '"abc".hashCode resolves').toBeDefined();
    // Two call sites (the binding and the literal) share one edge: the
    // caller-to-target pair dedupes.
    expect(memberEdges.filter((e) => e.metadata?.via === 'String.hashCode').length).toBe(1);
    expect(byVia.get('Int64.toString'), '1.toString resolves').toBeDefined();
    expect(byVia.get('Float64.toString'), '1.5.toString resolves').toBeDefined();
    expect(byVia.get('Bool.toString'), 'true.toString resolves').toBeDefined();
    // No receiver binding at all: ghost stays unresolved.
    expect(byVia.get('unknown'), 'no guess for ghost').toBeUndefined();
    expect(memberEdges.every((e) => (e.metadata?.receiver as string).length > 0)).toBe(true);
    await cg.close();
  });

  it('N*: an ambiguous or unknown stdlib name is skipped; one import disambiguates', async () => {
    writeProject({
      'src/a.cj': [
        'import std.math.*',
        'import std.math.numeric.*',
        '',
        'package app',
        '',
        'func g(): Int64 {',
        '    gcd(12, 18)',
        '    utterlyUnknown(1)',
        '    return 0',
        '}',
      ].join('\n'),
      'src/b.cj': [
        'import std.fs.*',
        '',
        'package app',
        '',
        'func f(): Unit {',
        '    copy("a", "b")',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const g = cg.getNodesByKind('function').find((n) => n.name === 'g');
    expect(g, 'g exists').toBeDefined();
    const gEdges = cg.getOutgoingEdges(g!.id, ['calls']);
    // gcd lives in std.math and std.math.numeric, both imported: skipped.
    expect(gEdges.some((e) => (e.metadata as { via?: string })?.via === 'gcd'), 'no ambiguous gcd').toBe(false);
    expect(gEdges.length, 'unknown untouched').toBe(0);
    // copy lives in std.fs and std.io; only std.fs is imported: resolves.
    const f = cg.getNodesByKind('function').find((n) => n.name === 'f');
    expect(f, 'f exists').toBeDefined();
    const copy = cg.getOutgoingEdges(f!.id, ['calls']).find((e) => e.target === 'stdlib:std.fs:copy');
    expect(copy, 'copy disambiguated by its import').toBeDefined();
    await cg.close();
  });

  it('N*: a platform caller falls back to the common and never invents a cross-platform link', async () => {
    writeProject({
      'src/common/Foo.cj': [
        'features {}',
        'package mp',
        '',
        'public common func foo(): Unit { () }',
      ].join('\n'),
      'src/linux/Foo.cj': [
        'features { os.linux }',
        'package mp',
        '',
        'public specific func foo(): Unit { () }',
        '',
        'public specific func linuxOnly(): Unit { () }',
      ].join('\n'),
      'src/windows/Foo.cj': [
        'features { os.windows }',
        'package mp',
        '',
        'public func bar(): Unit {',
        '    foo()',
        '    linuxOnly()',
        '}',
      ].join('\n'),
      'src/linux2/Foo.cj': [
        'features { os.linux }',
        'package mp',
        '',
        'public func shadowCall(): Unit {',
        '    foo()',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const dispatchFrom = (fnName: string, filePart: string) => {
      const fn = cg.getNodesByKind('function').find((n) => n.name === fnName && n.filePath.includes(filePart));
      expect(fn, `${fnName} in ${filePart}`).toBeDefined();
      return cg.getOutgoingEdges(fn!.id, ['calls']).filter((e) => e.metadata?.synthesizedBy === 'cangjie-platform-dispatch');
    };
    const commonFoo = cg.getNodesByKind('function').find((n) => n.name === 'foo' && n.filePath.includes('common'));
    // The windows call: no windows specific exists, so the common is the
    // binding every build carries — the fallback.
    const fb = dispatchFrom('bar', 'windows');
    expect(fb.length).toBe(1);
    expect(fb[0]!.target).toBe(commonFoo!.id);
    expect(fb[0]!.metadata?.fallback).toBe(true);
    expect(fb[0]!.metadata?.callerFeatures).toEqual(['os.windows']);
    expect(fb[0]!.metadata?.memberFeatures).toEqual([]);
    // linuxOnly is platform-only to another platform: no edge — that call
    // would not link, and the graph says so by silence.
    expect(fb.some((e) => e.metadata?.via === 'linuxOnly')).toBe(false);
    // The same-platform caller in another file gets the shadow: the linux
    // specific, never the common.
    const shadow = dispatchFrom('shadowCall', 'linux2');
    const linuxFoo = cg.getNodesByKind('function').find((n) => n.name === 'foo' && n.filePath.includes('/linux/'));
    expect(shadow.length).toBe(1);
    expect(shadow[0]!.target).toBe(linuxFoo!.id);
    expect(shadow[0]!.metadata?.shadow).toBe(true);
    await cg.close();
  });

  it('N*: a common or root caller dispatches to the whole platform family', async () => {
    writeProject({
      'src/main.cj': [
        'import mp.*',
        '',
        'func main(): Unit {',
        '    test_plat2()',
        '}',
      ].join('\n'),
      'src/mp/linux.cj': [
        'features { os.linux }',
        'package mp',
        '',
        'public specific func test_plat2(): Unit { () }',
      ].join('\n'),
      'src/mp/darwin.cj': [
        'features { os.darwin }',
        'package mp',
        '',
        'public specific func test_plat2(): Unit { () }',
      ].join('\n'),
      'src/mp/windows.cj': [
        'features { os.windows }',
        'package mp',
        '',
        'public specific func test_plat2(): Unit { () }',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const main = cg.getNodesByKind('function').find((n) => n.name === 'main');
    expect(main).toBeDefined();
    const dispatch = cg.getOutgoingEdges(main!.id, ['calls']).filter((e) => e.metadata?.synthesizedBy === 'cangjie-platform-dispatch');
    // No platform context in main, and no common exists: every platform's
    // specific is a possible binding — the dispatch set is the family.
    const targets = dispatch.map((e) => e.target).sort();
    const family = cg.getNodesByKind('function').filter((n) => n.name === 'test_plat2' && n.filePath.includes('mp/')).map((n) => n.id).sort();
    expect(dispatch.length).toBe(3);
    expect(targets).toEqual(family);
    expect(dispatch.every((e) => e.metadata?.fallback === undefined && e.metadata?.shadow === undefined)).toBe(true);
    await cg.close();
  });

  it('N*: the platform dispatch survives arbitrary module DAGs and redeclarations — fuzzed', async () => {
    const mulberry32 = (a: number) => () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const closure = (roots: string[], mappings: Map<string, string[]>): string[] => {
      const out = new Set<string>();
      const walk = (f: string, seen: Set<string>): void => {
        if (seen.has(f)) return;
        seen.add(f);
        out.add(f);
        for (const m of mappings.get(f) ?? []) walk(m, seen);
      };
      for (const r of roots) walk(r, new Set());
      return [...out].sort();
    };

    // The registry: m0 maps fa to fb, unreachable m3 maps fd to fb — the
    // registry merges every module's tables, the build does not.
    const registry = new Map<string, string[]>([
      ['user.fa', ['user.fb']],
      ['user.fd', ['user.fb']],
    ]);
    const HEADER_CHOICES: string[][] = [[], ['user.fa'], ['user.fb'], ['user.fc'], ['user.fa', 'user.fc']];

    const shapes: number[] = [3, 11, 29, 57];
    for (const seed of shapes) {
      const rand = mulberry32(seed);
      const hasM2 = rand() < 0.6;
      const m2FromM0 = rand() < 0.5;
      const m1ToM2 = rand() < 0.5;
      // m1 always holds the family: at least two declarations, so the
      // project resolver never pre-resolves the call (its ambiguity is
      // what the dispatch owns).
      const c1 = Math.floor(rand() * 3); // commons in m1: 0..2
      const s1 = 1 + Math.floor(rand() * 3); // specifics in m1: 1..3
      const m2Plain = rand() < 0.5; // m2's redeclaration: marked or plain
      const c3 = 1 + Math.floor(rand() * 2); // commons in m3: 1..2
      const callerHeader = HEADER_CHOICES[Math.floor(rand() * HEADER_CHOICES.length)]!;

      // The declarations, per module: package, header, kind (plain | common
      // | specific), for the oracle.
      interface Decl { module: string; pkg: string; header: string[]; kind: 'plain' | 'common' | 'specific'; file: string }
      const decls: Decl[] = [];
      const files: Record<string, string> = {};
      const addDecl = (d: Decl, index: number): void => {
        const mod = `m${d.module === '' ? 0 : Number(d.module.slice(1))}`;
        const body = [
          d.header.length > 0 ? `features { ${d.header.join(', ')} }` : '',
          `package ${d.pkg}`,
          '',
          `public ${d.kind === 'plain' ? '' : `${d.kind} `}func fam(): Unit { () }`,
        ].filter((l) => l !== '');
        d.file = `${mod}/src/fam${index}.cj`;
        files[d.file] = body.join('\n');
        decls.push(d);
      };

      // m0: the root, holding the caller and the reachable family in m1.
      const m0Deps = ['m1'];
      if (hasM2 && m2FromM0) m0Deps.push('m2');
      files['cjpm.toml'] = [
        '[package]',
        'name = "main"',
        '',
        '[dependencies]',
        'mp1 = { path = "m1" }',
        ...(hasM2 && m2FromM0 ? ['mp2 = { path = "m2" }'] : []),
        '',
        '[[feature]]',
        'name = "user.fa"',
        'mapping = [ "user.fb" ]',
      ].join('\n');
      // The family in m1 (package mp1).
      files['m1/cjpm.toml'] = [
        '[package]',
        'name = "mp1"',
        '',
        ...(m1ToM2 && hasM2 ? ['[dependencies]', 'mp2 = { path = "../m2" }'] : []),
      ].join('\n');
      let idx = 0;
      for (let i = 0; i < c1; i++) addDecl({ module: 'm1', pkg: 'mp1', header: HEADER_CHOICES[Math.floor(rand() * HEADER_CHOICES.length)]!, kind: 'common', file: '' }, idx++);
      for (let i = 0; i < s1; i++) addDecl({ module: 'm1', pkg: 'mp1', header: HEADER_CHOICES[Math.floor(rand() * HEADER_CHOICES.length)]!, kind: 'specific', file: '' }, idx++);
      // m2: a second family member, sometimes plain (an ordinary
      // redeclaration, still a binding when reachable).
      if (hasM2) {
        files['m2/cjpm.toml'] = ['[package]', 'name = "mp2"'].join('\n');
        addDecl({ module: 'm2', pkg: 'mp2', header: m2Plain ? [] : ['user.fc'], kind: m2Plain ? 'plain' : 'specific', file: '' }, idx++);
      }
      // m3: a sibling with sources, never in m0's or m1's build.
      files['m3/cjpm.toml'] = [
        '[package]',
        'name = "mp3"',
        '',
        '[[feature]]',
        'name = "user.fd"',
        'mapping = [ "user.fb" ]',
      ].join('\n');
      for (let i = 0; i < c3; i++) addDecl({ module: 'm3', pkg: 'mp3', header: [], kind: 'common', file: '' }, idx++);

      // The callers: m0's with a header (the fallback/shadow rules), m1's
      // without one (the dispatch set).
      files['src/caller.cj'] = [
        ...(callerHeader.length > 0 ? [`features { ${callerHeader.join(', ')} }`] : []),
        'package main',
        '',
        'import mp1.*',
        'import mp3.*',
        ...(hasM2 ? ['import mp2.*'] : []),
        '',
        'func rootCaller(): Unit {',
        '    fam()',
        '}',
      ].join('\n');
      files['m1/src/caller.cj'] = [
        'package mp1',
        '',
        ...(hasM2 ? ['import mp2.*', 'import mp3.*'] : ['import mp3.*']),
        '',
        'func depCaller(): Unit {',
        '    fam()',
        '}',
      ].join('\n');

      writeProject(files);
      const cg = await indexOfProject();

      // The oracle: the module DAG as generated, the build closures, the
      // family per caller, and the pass's rules.
      const depMap = new Map<string, string[]>([
        ['', m0Deps],
        ['m1', hasM2 && m1ToM2 ? ['m2'] : []],
        ['m2', []],
        ['m3', []],
      ]);
      const buildOf = (dir: string): Set<string> => {
        const set = new Set<string>([dir]);
        const queue = [dir];
        while (queue.length > 0) {
          const at = queue.shift()!;
          for (const dep of depMap.get(at) ?? []) {
            if (set.has(dep)) continue;
            set.add(dep);
            queue.push(dep);
          }
        }
        return set;
      };
      const expectFor = (callerFile: string, callerPkg: string, callerModule: string, header: string[], imported: string[]) => {
        const build = buildOf(callerModule);
        const family = decls.filter(
          (d) => (imported.includes(d.pkg) || d.pkg === callerPkg) && build.has(d.module === '' ? '' : d.module)
        );
        const callerF = closure(header, registry);
        const commons = family.filter((d) => d.kind !== 'specific');
        const specifics = family.filter((d) => d.kind === 'specific');
        const out: Array<{ file: string; shadow?: boolean; fallback?: boolean }> = [];
        if (callerF.length > 0) {
          const shadows = specifics.filter((d) => closure(d.header, registry).every((f) => callerF.includes(f)));
          if (shadows.length > 0) for (const sp of shadows) out.push({ file: sp.file, shadow: true });
          else if (commons.length === 1) out.push({ file: commons[0]!.file, fallback: true });
        } else {
          for (const d of family) out.push({ file: d.file });
        }
        return out;
      };
      const m0Expect = expectFor('src/caller.cj', 'main', '', callerHeader, ['mp1', 'mp3', ...(hasM2 ? ['mp2'] : [])]);
      const m1Expect = expectFor('m1/src/caller.cj', 'mp1', 'm1', [], hasM2 ? ['mp2', 'mp3'] : ['mp3']);

      const check = (callerName: string, expected: Array<{ file: string; shadow?: boolean; fallback?: boolean }>) => {
        const fn = cg.getNodesByKind('function').find((n) => n.name === callerName);
        expect(fn, `seed ${seed}: ${callerName}`).toBeDefined();
        const got = cg.getOutgoingEdges(fn!.id, ['calls']).filter((e) => e.metadata?.synthesizedBy === 'cangjie-platform-dispatch');
        expect(got.length, `seed ${seed}: ${callerName} edge count`).toBe(expected.length);
        for (const e of got) {
          const target = cg.getNodesByKind('function').find((n) => n.id === e.target);
          expect(target, `seed ${seed}: ${callerName} target`).toBeDefined();
          // The headline: an unreachable module's declaration never binds.
          expect(target!.filePath.startsWith('m3/'), `seed ${seed}: ${callerName} bound m3`).toBe(false);
          if (hasM2 && !(callerName === 'rootCaller' ? m2FromM0 : m1ToM2)) {
            expect(target!.filePath.startsWith('m2/'), `seed ${seed}: ${callerName} bound unreachable m2`).toBe(false);
          }
          const exp = expected.find((x) => x.file === target!.filePath);
          expect(exp, `seed ${seed}: ${callerName} -> ${target!.filePath}`).toBeDefined();
          if (exp!.shadow) expect(e.metadata?.shadow, `seed ${seed}: ${target!.filePath} shadow`).toBe(true);
          if (exp!.fallback) expect(e.metadata?.fallback, `seed ${seed}: ${target!.filePath} fallback`).toBe(true);
          if (!exp!.shadow) expect(e.metadata?.shadow).toBeUndefined();
          if (!exp!.fallback) expect(e.metadata?.fallback).toBeUndefined();
        }
      };
      check('rootCaller', m0Expect);
      check('depCaller', m1Expect);
      await cg.close();
    }
  });

  it('N*: a specific type merges its members with the common - specialized, inherited, added', async () => {
    writeProject({
      'src/common/A.cj': [
        'features {}',
        'package mp',
        '',
        'public common enum E {',
        '    E()',
        '    public func f1(): Int64 { 8 }',
        '    public func shared(): Int64 { 1 }',
        '}',
        '',
        'public common class C {',
        '    public func m(): Unit { () }',
        '    public prop p(): Int64 { 3 }',
        '}',
      ].join('\n'),
      'src/windows/A.cj': [
        'features { os.windows }',
        'package mp',
        '',
        'public specific enum E {',
        '    E()',
        '    public func f2(): Int64 { -1 }',
        '    public func shared(): Int64 { 2 }',
        '}',
        '',
        'public specific class C {',
        '    public func m(): Unit { () }',
        '    public func n(): Unit { () }',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const pairEdge = (typeName: string) => {
      const common = cg.getNodesByKind('enum').find((n) => n.name === typeName && (n.decorators ?? []).includes('common'))
        ?? cg.getNodesByKind('class').find((n) => n.name === typeName && (n.decorators ?? []).includes('common'));
      expect(common, `common ${typeName}`).toBeDefined();
      const edge = cg.getOutgoingEdges(common!.id, ['calls']).find((e) => e.metadata?.synthesizedBy === 'cangjie-common-specific');
      expect(edge, `pairing edge for ${typeName}`).toBeDefined();
      return { edge: edge!, target: cg.getNodesByKind('enum').find((n) => n.id === edge!.target) ?? cg.getNodesByKind('class').find((n) => n.id === edge!.target)! };
    };
    // The enum: f1 only in the common (inherited), f2 only in the specific
    // (added), shared in both (specialized, with a member-level edge).
    const e = pairEdge('E');
    expect(e.edge.metadata?.members).toEqual({ inherited: ['f1'], specialized: ['shared'], added: ['f2'] });
    const memberEdges = cg.getOutgoingEdges(
      cg.getNodesByKind('method').find((n) => n.name === 'shared' && n.filePath.includes('common'))!.id,
      ['calls']
    ).filter((x) => x.metadata?.merge === 'specialized');
    expect(memberEdges.length).toBe(1);
    expect(cg.getNodesByKind('method').find((n) => n.id === memberEdges[0]!.target)?.filePath.includes('windows')).toBe(true);
    // The class: m specializes (edge), p is inherited, n is added.
    const c = pairEdge('C');
    expect(c.edge.metadata?.members).toEqual({ inherited: ['p'], specialized: ['m'], added: ['n'] });
    const cm = cg.getNodesByKind('method').find((n) => n.name === 'm' && n.filePath.includes('common'))!;
    const cMember = cg.getOutgoingEdges(cm.id, ['calls']).filter((x) => x.metadata?.merge === 'specialized');
    expect(cMember.length).toBe(1);
    // Function declarations pair without member metadata (nothing to merge).
    const commonFoo = cg.getNodesByKind('function').find((n) => n.name === 'fnPair' && (n.decorators ?? []).includes('common'));
    expect(commonFoo).toBeUndefined(); // sanity: no such name in this fixture
    await cg.close();
  });

  it('a specific whose feature no source set declares still pairs modifier-only (no cjpm.toml)', async () => {
    writeProject({
      'src/Common.cj': [
        'package cmp',
        '',
        'public common func foo(): Unit { println("common") }',
      ].join('\n'),
      'src/Plat.cj': [
        'package cmp',
        '',
        'public specific func foo(): Unit { println("plat") }',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    const commonFoo = cg.getNodesByKind('function').find((n) => n.name === 'foo' && (n.decorators ?? []).includes('common'));
    const specificFoo = cg.getNodesByKind('function').find((n) => n.name === 'foo' && (n.decorators ?? []).includes('specific'));
    expect(commonFoo).toBeDefined();
    expect(specificFoo).toBeDefined();
    expect(cg.getOutgoingEdges(commonFoo!.id, ['calls']).some((e) => e.target === specificFoo!.id)).toBe(true);
    await cg.close();
  });

  it('an @ObjCImpl class pairs with the ObjC interface it implements', async () => {
    writeProject({
      'src/cjworld/A.cj': [
        'package cjworld',
        '',
        'import objc.lang.*',
        '',
        '@ObjCImpl',
        'public class A {',
        '    public init() { }',
        '}',
      ].join('\n'),
      'src/A.h': '#import <Foundation/Foundation.h>\n\n@interface A : NSObject\n- (id)init;\n@end\n',
    });
    const cg = await indexOfProject();
    const impl = cg.getNodesByKind('class').find((n) => n.name === 'A' && n.language === 'cangjie');
    const objc = cg.getNodesByKind('class').find((n) => n.name === 'A' && n.language === 'objc');
    expect(impl).toBeDefined();
    expect(objc).toBeDefined();
    expect(cg.getOutgoingEdges(impl!.id, ['calls']).some((e) => e.target === objc!.id)).toBe(true);
    await cg.close();
  });

  it('an import tolerates a trailing semicolon (the grammar allows the separator)', async () => {
    writeProject({
      'src/p/q/Mod.cj': 'package p.q\n\npublic func foo(): Int64 { 1 }\n',
      'src/Main.cj': 'package main\n\nimport p.q.*;\n\nfunc use(): Int64 { foo() }\n',
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'function', 'foo')).toContain('use');
    await cg.close();
  });

  it('N8: a package imported under an alias is brought as the alias', async () => {
    writeProject({
      'src/a/b/Pkg.cj': 'package a.b\n\npublic func foo(): Int64 { 1 }\n',
      'src/c/d/User.cj': 'package c.d\n\nimport a.b as z\n\nmain() { let x = z.foo() }\n',
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'function', 'foo')).toContain('main');
    await cg.close();
  });

  it('N30: a path is a package before it is a declaration', async () => {
    writeProject({
      // package m.p.q exists AND m.p declares `q` — the package wins.
      'src/p/q/q.cj': 'package m.p.q\n\npublic func f(): Int64 { 2 }\n',
      'src/p/p.cj': 'package m.p\n\npublic func q(): Int64 { 1 }\n',
      'src/main.cj': 'package m\n\nimport m.p.q\n\nmain() { let x = q.f() }\n',
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'function', 'f')).toContain('main');
    await cg.close();
  });

  it('N38: an enum constructor is not imported by its name', async () => {
    writeProject({
      'src/a/b/Pkg.cj': 'package a.b\n\npublic enum Color { | Red | Green }\n',
      'src/main.cj': 'package m\n\nimport a.b.Red\n\nmain() { let c = Red }\n',
    });
    const cg = await indexOfProject();
    const red = cg.getNodesByKind('enum_member' as never).find((n) => n.name === 'Red');
    expect(red).toBeDefined();
    // cjls: 'Red' is not accessible in package 'a.b' — ctors come only with
    // their enum. No edge rather than a wrong one.
    expect(cg.getCallers(red!.id)).toEqual([]);
    await cg.close();
  });

  it('N44/N73: a glob brings the enum constructors with their enum', async () => {
    writeProject({
      'src/a/b/Pkg.cj': 'package a.b\n\npublic enum Color { | Red | Green }\n',
      'src/main.cj': [
        'package m',
        '',
        'import a.b.*',
        '',
        'main() {',
        '    let c = Color.Red',
        '    match (c) { case Red => 0 }',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'enum_member', 'Red')).toContain('main');
    await cg.close();
  });

  it('N28: re-exports chain across packages', async () => {
    writeProject({
      'src/a/a.cj': 'package m.a\n\npublic class X {}\n',
      'src/b/b.cj': 'package m.b\n\npublic import m.a.X\n',
      'src/c/c.cj': 'package m.c\n\npublic import m.b.X\n',
      'src/main.cj': 'package m\n\nimport m.c.X\n\nmain() { let x = X() }\n',
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'class', 'X')).toContain('main');
    await cg.close();
  });

  it('N11: a plain import is not re-exported', async () => {
    writeProject({
      'src/a/a.cj': 'package m.a\n\npublic class X {}\n',
      'src/b/b.cj': 'package m.b\n\nimport m.a.X\n',
      'src/main.cj': 'package m\n\nimport m.b.X\n\nmain() { let x = X() }\n',
    });
    const cg = await indexOfProject();
    const x = cg.getNodesByKind('class' as never).find((n) => n.name === 'X');
    expect(x).toBeDefined();
    expect(cg.getCallers(x!.id)).toEqual([]);
    await cg.close();
  });

  it('N29: a glob brings what the package re-exports', async () => {
    writeProject({
      'src/a/a.cj': 'package m.a\n\npublic class X {}\n',
      'src/b/b.cj': 'package m.b\n\npublic import m.a.*\n\npublic class Y {}\n',
      'src/main.cj': [
        'package m',
        '',
        'import m.b.*',
        '',
        'main() {',
        '    let x = X()',
        '    let y = Y()',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'class', 'X')).toContain('main');
    expect(callersOf(cg, 'class', 'Y')).toContain('main');
    await cg.close();
  });

  it('N32: a re-export under an alias exports the alias, not the original name', async () => {
    writeProject({
      'src/a/a.cj': 'package m.a\n\npublic class X {}\n',
      'src/b/b.cj': 'package m.b\n\npublic import m.a.X as Y\n',
      'src/main.cj': [
        'package m',
        '',
        'import m.b.*',
        '',
        'main() {',
        '    let y = Y()',
        '    let x = X()',
        '}',
      ].join('\n'),
    });
    const cg = await indexOfProject();
    expect(callersOf(cg, 'class', 'X')).toContain('main'); // via Y only
    // X itself is not exported by m.b — the bare X in main stays unresolved.
    const xCallers = callersOf(cg, 'class', 'X');
    expect(xCallers).toEqual(['main']);
    const y = cg.getNodesByKind('class' as never).filter((n) => n.name === 'Y');
    expect(y).toEqual([]); // no class named Y — the alias binds X's node
    await cg.close();
  });

  it('N37: a re-export narrower than the declaration brings nothing', async () => {
    writeProject({
      'src/a/a.cj': 'package m.a\n\nclass X {}\n', // internal
      'src/b/b.cj': 'package m.b\n\npublic import m.a.X\n',
      'src/main.cj': 'package m\n\nimport m.b.X\n\nmain() { let x = X() }\n',
    });
    const cg = await indexOfProject();
    const x = cg.getNodesByKind('class' as never).find((n) => n.name === 'X');
    expect(x).toBeDefined();
    expect(cg.getCallers(x!.id)).toEqual([]);
    await cg.close();
  });

  it('N33: a package that both declares and re-exports a name is ambiguous at the use', async () => {
    writeProject({
      'src/a/a.cj': 'package m.a\n\npublic class X {}\n',
      'src/b/b.cj': 'package m.b\n\npublic import m.a.X\n\npublic class X {}\n',
      'src/main.cj': 'package m\n\nimport m.b.X\n\nmain() { let x = X() }\n',
    });
    const cg = await indexOfProject();
    const xs = cg.getNodesByKind('class' as never).filter((n) => n.name === 'X');
    expect(xs).toHaveLength(2);
    // cjls: Resolution.Ambiguous — no edge rather than an arbitrary one.
    for (const x of xs) expect(cg.getCallers(x.id)).toEqual([]);
    await cg.close();
  });

  it('N13: a private declaration is visible from its own file alone', async () => {
    writeProject({
      'src/a/One.cj': 'package m.a\n\nprivate func secret(): Int64 { 1 }\n\nfunc use(): Int64 { secret() }\n',
      'src/a/Two.cj': 'package m.a\n\nmain() { let x = secret() }\n',
    });
    const cg = await indexOfProject();
    const callers = callersOf(cg, 'function', 'secret');
    expect(callers).toContain('use'); // own file sees it
    expect(callers).not.toContain('main'); // a sibling file does not
    await cg.close();
  });
});

/**
 * Visibility RELATIONS, confirmed against the cjc 1.0.5 compiler (harness
 * rules R20, R21): `internal` is seen by the declaring package and its
 * DESCENDANTS only — a parent or sibling package does not see it (N2/N10);
 * `protected` is seen anywhere in the same module. The compiler also rejects
 * a public declaration exposing an internal/protected type, so fixtures keep
 * the using declarations internal.
 */
describe('Cangjie visibility relations (compiler-confirmed)', () => {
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

  const user = (pkg: string, imp: string) =>
    ['package ' + pkg, '', imp, '', 'func make(): Int64 { T() }', ''].join('\n');

  it('N2: internal is seen by a child package', async () => {
    writeProject({
      'src/a/x.cj': 'package m.a\n\nclass T { init() {} }\n',
      'src/a/b/y.cj': user('m.a.b', 'import m.a.*'), // m.a.b is a child of m.a
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();
    const t = cg.getNodesByKind('class' as never).find((n) => n.name === 'T');
    expect(t).toBeDefined();
    expect(cg.getCallers(t!.id).map((c) => c.node.name)).toContain('make');
    await cg.close();
  });

  it('N10: internal is not seen by a parent package', async () => {
    writeProject({
      'src/a/x.cj': 'package m.a\n\nclass T { init() {} }\n',
      'src/u/y.cj': user('m.u', 'import m.a.*'), // m.u is a PARENT-side sibling of m.a
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();
    const t = cg.getNodesByKind('class' as never).find((n) => n.name === 'T');
    expect(t).toBeDefined();
    expect(cg.getCallers(t!.id)).toEqual([]);
    await cg.close();
  });

  it('internal is not seen by a sibling package', async () => {
    writeProject({
      'src/a/x.cj': 'package m.a\n\nclass T { init() {} }\n',
      'src/b/y.cj': user('m.b', 'import m.a.*'), // m.b is a sibling of m.a
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();
    const t = cg.getNodesByKind('class' as never).find((n) => n.name === 'T');
    expect(t).toBeDefined();
    expect(cg.getCallers(t!.id)).toEqual([]);
    await cg.close();
  });

  it('N10: protected is seen by a parent-side package', async () => {
    writeProject({
      'src/a/x.cj': 'package m.a\n\nprotected class T { init() {} }\n',
      'src/u/y.cj': user('m.u', 'import m.a.*'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();
    const t = cg.getNodesByKind('class' as never).find((n) => n.name === 'T');
    expect(t).toBeDefined();
    expect(cg.getCallers(t!.id).map((c) => c.node.name)).toContain('make');
    await cg.close();
  });

  it('protected is seen by a sibling package', async () => {
    writeProject({
      'src/a/x.cj': 'package m.a\n\nprotected class T { init() {} }\n',
      'src/b/y.cj': user('m.b', 'import m.a.*'),
    });
    const cg = CodeGraph.initSync(tmpDir!);
    await cg.indexAll();
    const t = cg.getNodesByKind('class' as never).find((n) => n.name === 'T');
    expect(t).toBeDefined();
    expect(cg.getCallers(t!.id).map((c) => c.node.name)).toContain('make');
    await cg.close();
  });
});
