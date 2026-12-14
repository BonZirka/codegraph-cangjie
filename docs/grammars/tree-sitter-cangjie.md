# tree-sitter-cangjie.wasm — provenance & rebuild

`src/extraction/wasm/tree-sitter-cangjie.wasm` is built from
[ide4cj/tree-sitter-cangjie](https://github.com/ide4cj/tree-sitter-cangjie)
[ide4cj/tree-sitter-cangjie](https://github.com/ide4cj/tree-sitter-cangjie)
(MIT) at master `60e23b83a` **plus the collected commit** on the
`codegraph-absorbed` branch (`5bfa27059`, proposed upstream as
[ide4cj/tree-sitter-cangjie#12](https://github.com/ide4cj/tree-sitter-cangjie/pull/12))
**plus one further local commit** (`cc8795dad`: modifiers may precede
`foreign` in a foreign declaration — `public foreign class JString`,
the Java mirrors' spelling, parsed with an ERROR node before):
the `super_or_interface` node is renamed **`superclass`** (shape-neutral, the
Swift spelling the shared extractInheritance list already handles, so
`class C <: Base & Iface` extraction needs no cangjie entry in codegraph),
three query alignments (this/super as keywords, enum cases as
`@enum_member`, primary-constructor naming), the corpus expectations
following the rename, and primitive type keywords accepted as decorator
macro-attribute values. Unlike the COBOL and VB.NET grammars (which carry
vendored patches), these are the only divergences from upstream, proposed
back upstream in one commit; if the PR lands, the vendored wasm is
upstream's own build.

## The grammar's shape (what the extractor depends on)

- **External scanner** (`src/scanner.c`, compiled into the wasm): the statement
  terminator, line/multiline/raw string content, interpolation delimiters, and
  quote (macro) content tokens are externalized. No wasm-specific handling is
  needed — `tree-sitter build --wasm` compiles it.
- **Calls are not `call_expression`**: a call is a `postfix_expression` whose
  `suffix` field is a `call_suffix`; the trailing-lambda form `f() { x => … }`
  puts the lambda INSIDE the call_suffix. A bare callee is wrapped in a
  FIELDLESS `postfix_expression` (the `_primary_expression` production), and
  `obj?.m(1)` puts member + call inside one `quest_access` suffix — the
  cangjie branch in `extractCall` (tree-sitter.ts) absorbs all three.
- **One node, three scopes**: `variable_declaration` is a local in a function
  body, a `field` in a class body, and a variable/constant at the top level.
- **`extend Foo { func m() }`** follows the Rust-`impl`/Scala-`extension`
  model: no container node; members resolve via `getReceiverType`.
- **Supertypes** are `super_or_interface` children of the type header
  (`class C <: Base & Iface`).
- Generics are angle-bracketed (`class Foo<T>`, `Array<Int64>`).

## Measured parse health (at vendoring time)

| Corpus | Clean parses |
|---|---|
| ide4cj/cjls (1516 `.cj`, shallow clone of default branch) | 1487/1516 (98.1%) |
| upstream `tree-sitter test` at `60e23b83a` | all suites green (125 corpus parses) |

Known remaining gaps (localized ERROR regions, deliberately unpatched — both
belong upstream, and a vendored patch would fork the grammar):

- **`@Macro`-decorated `features` directives at file top** — `@NonProduct\n
  features {}` before `package` (22 of the 29 cjls errors; every file in
  `modules/platform` starts this way).
- **Generic-heavy string interpolation** — `"VArray<${element.text(db)},
  ${size}>"` (angle brackets and commas inside interpolation content; a couple
  of loupe files).

## Rebuild

```bash
git clone https://github.com/ide4cj/tree-sitter-cangjie
cd tree-sitter-cangjie
git checkout 60e23b83a
# apply the vendoring clone's codegraph-absorbed branch on top (the superclass rename)
npm install                       # tree-sitter-cli ^0.25.10
npx tree-sitter test              # the regression baseline
npx tree-sitter build --wasm --docker -o tree-sitter-cangjie.wasm
cp tree-sitter-cangjie.wasm <codegraph>/src/extraction/wasm/
```

`--docker` uses the emscripten image when no local `emcc` exists; the CLI
version matters — ABI 15 matches web-tree-sitter ^0.25.3. `npm run build`
(`copy-assets`) ships the wasm into `dist/extraction/wasm/`.

## Upstreaming

Nothing to upstream from here — no patch exists. The two census gaps above are
ide4cj/tree-sitter-cangjie issues (the grammar is also exercised by Zed and
cangjie.nvim, so upstream fixes arrive with editor coverage for free).
