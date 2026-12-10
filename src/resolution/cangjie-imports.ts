/**
 * Cangjie (仓颉) import resolution — the package model, in the cjls resolver's
 * semantics (N5-N47). Like cpp-namespaces or rust-scopes, the language's
 * resolution logic lives in its own module; import-resolver.ts keeps only the
 * two dispatch lines.
 *
 * What the tree cannot say (and why this is text/scan work, not grammar):
 * imports are PACKAGE paths, not file paths; `public`/`internal` import is a
 * re-export level; `import a.b.c as d` renames the package; `.*` and `.{x}`
 * bind names bare. The extractor indexes one namespace node per file (its
 * `package` declaration spells the path), and everything below resolves
 * against those.
 */
import { Node } from '../types';
import { ImportMapping, ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/**
 * Extract Cangjie import mappings. The forms (no statement terminators —
 * newline-delimited, an optional visibility modifier, comments can precede
 * them on a line):
 *   import a.b.c            — package qualifier `c`, or (when no such package
 *                             exists) a single name `c` of package a.b (N30)
 *   import a.b.c as d       — the same two readings, bound under d (N7/N8, N5/N6)
 *   import a.b.c.*          — star: every top-level name of package a.b.c (N10)
 *   import a.b.{x, y as z}  — named bindings from package a.b (N5, N6)
 * `level` records the import's own visibility — a non-private import is a
 * RE-EXPORT (N11): what it brings joins its package's exports at that level.
 * Package-vs-name disambiguation happens at resolve time (it needs the
 * package index); the mapping carries the full path and the binding name.
 */
export function extractCangjieImports(content: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];
  const push = (
    sourcePath: string,
    level: string,
    localName: string,
    exportedName: string,
    isNamespace: boolean
  ) => mappings.push({ localName, exportedName, source: sourcePath, isDefault: false, isNamespace, level });
  // Strip comments so `// import foo` doesn't false-match.
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  // The path may be organization-qualified — `org::pkg.sub`, one `::` after
  // the first segment; the namespace carries the spelling verbatim, so the
  // mapping keeps it too (an `org::a.b` and an `a.b` are DIFFERENT packages,
  // the organization is part of the path).
  const re =
    /^[ \t]*(?:(public|internal|protected|private)[ \t]+)?import\s+((?:[A-Za-z_]\w*::)?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(\.\s*\*|\.\s*\{[^}]*\}|[ \t]+as[ \t]+[A-Za-z_]\w*)?[ \t]*;?[ \t]*$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const level = match[1] ?? 'private';
    const source = match[2]!;
    const tail = match[3]?.trim();
    if (!tail) {
      // Package qualifier under its last segment — or, when that path names
      // no package, the last segment as a plain name of the parent package.
      push(source, level, source.split('.').pop()!, '*', true);
    } else if (tail === '.*' || tail === '. *') {
      push(source, level, '*', '*', true);
    } else if (tail.startsWith('as')) {
      push(source, level, tail.split(/\s+/)[1]!, '*', true);
    } else {
      // `.{x, y as z}` — named bindings (an alias renames locally, N6).
      const body = tail.replace(/^[^{]*\{/, '').replace(/\}$/, '');
      for (const spec of body.split(',')) {
        const trimmed = spec.trim();
        if (!trimmed) continue;
        const alias = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
        if (alias) {
          push(source, level, alias[2]!, alias[1]!, false);
        } else if (/^\w+$/.test(trimmed)) {
          push(source, level, trimmed, trimmed, false);
        }
      }
    }
  }
  return mappings;
}

/**
 * Cangjie visibility ranks (the cjls semantics): an import may never WIDEN a
 * declaration — `public import` of an `internal` one brings nothing (N37).
 */
const CANGJIE_VISIBILITY_RANK: Record<string, number> = {
  private: 0,
  internal: 1,
  protected: 2,
  public: 3,
};

/** The node kinds that sit in a package's (or file's) name scope. */
const CANGJIE_SCOPE_KINDS = new Set([
  'function',
  'class',
  'struct',
  'interface',
  'enum',
  'type_alias',
  'variable',
  'constant',
  // Enum constructors ride their enum into every scope that sees the enum
  // (N44); bare names have package scope (N73).
  'enum_member',
]);

/** One scoped name: its declaration and the visibility it carries there. */
interface CangjieScopedName {
  node: Node;
  level: string;
}

/**
 * Files whose `package` declaration spells exactly `pkg` — the extractor
 * indexes one namespace node (named by the full dotted package) per cangjie
 * file, so the package's file set is a name lookup away.
 */
function cangjiePackageFiles(pkg: string, context: ResolutionContext): Set<string> {
  const files = new Set<string>();
  for (const ns of context.getNodesByName(pkg)) {
    if (ns.kind === 'namespace' && ns.language === 'cangjie') {
      files.add(ns.filePath.replace(/\\/g, '/'));
    }
  }
  return files;
}

function cangjieNamespaceExists(pkg: string, context: ResolutionContext): boolean {
  return cangjiePackageFiles(pkg, context).size > 0;
}

/**
 * The package a mapping's names live in. A glob or group names its package
 * directly; the ambiguous no-tail form (`import a.b.c`, maybe `... as d`) is
 * a PACKAGE when one by that path exists, and otherwise a single NAME of the
 * PARENT package (N30: a path is a package before it is a declaration).
 */
function cangjieTargetPackage(m: ImportMapping, context: ResolutionContext): string | null {
  if (cangjieNamespaceExists(m.source, context)) return m.source;
  if (m.exportedName === '*' && m.localName !== '*') {
    const dot = m.source.lastIndexOf('.');
    if (dot > 0) return m.source.slice(0, dot);
  }
  return null;
}

/**
 * The names a package's own declarations occupy (D44/D46): every declaration
 * of every file, `private` ones seen from their own file alone (N1/N23), enum
 * constructors included (they come with their enum, N44 — and a bare ctor has
 * package scope even when the enum's name is private, N73). NOT what the
 * package imports — the re-export layering is {@link cangjiePackageNames}.
 */
function cangjieOwnNames(
  pkg: string,
  context: ResolutionContext,
  refFile: string,
  viewerPkg: string | null
): Map<string, CangjieScopedName[]> {
  const names = new Map<string, CangjieScopedName[]>();
  for (const file of cangjiePackageFiles(pkg, context)) {
    for (const node of context.getNodesInFile(file)) {
      if (node.language !== 'cangjie' || !CANGJIE_SCOPE_KINDS.has(node.kind)) continue;
      if (node.kind === 'namespace') continue;
      const level = node.visibility ?? 'internal';
      // The relation matrix the compiler confirms (verified against cjc 1.0.5,
      // harness rules R20*/R21*): `private` from its own file alone, `internal`
      // from the declaring package and its DESCENDANTS only (a parent or
      // sibling package does not see it, N2/N10), `protected` anywhere in the
      // same module, `public` everywhere.
      let seen = false;
      switch (level) {
        case 'public':
          seen = true;
          break;
        case 'private':
          seen = file === refFile;
          break;
        case 'internal':
          seen = viewerPkg === pkg || (!!viewerPkg && viewerPkg.startsWith(pkg + '.'));
          break;
        case 'protected':
          seen = !!viewerPkg && viewerPkg.split('.')[0] === pkg.split('.')[0];
          break;
      }
      if (!seen) continue;
      const entry = names.get(node.name) ?? [];
      entry.push({ node, level });
      names.set(node.name, entry);
    }
  }
  return names;
}

/**
 * Every name `pkg` shows (D46): its own declarations plus, transitively, what
 * its non-private imports RE-EXPORT (N28/N29) — a glob re-export lays the
 * whole source package's names in (N29), a name re-export binds exactly its
 * one name under the alias it was written with, original name gone (N32), a
 * declaration re-exported twice appears once (N34 — dedup by node id), a
 * package itself is never re-exported (N31), a re-export narrower than the
 * declaration leaves it out silently (N37), and a re-export cycle yields
 * nothing (N36). Each entry keeps the level it was exported at, so a further
 * import can be rank-checked against it.
 */
function cangjiePackageNames(
  pkg: string,
  context: ResolutionContext,
  refFile: string,
  viewerPkg: string | null,
  visited: Set<string> = new Set()
): Map<string, CangjieScopedName[]> {
  const names = new Map<string, CangjieScopedName[]>();
  if (visited.has(pkg)) return names; // N36: cyclic re-exports bring nothing
  visited.add(pkg);
  const add = (name: string, entry: CangjieScopedName) => {
    const list = names.get(name) ?? [];
    if (!list.some((e) => e.node.id === entry.node.id)) list.push(entry); // N34
    names.set(name, list);
  };
  for (const [name, entries] of cangjieOwnNames(pkg, context, refFile, viewerPkg)) {
    for (const entry of entries) add(name, entry);
  }
  for (const file of cangjiePackageFiles(pkg, context)) {
    for (const m of context.getImportMappings(file, 'cangjie')) {
      // A plain (private) import is not exported (N11).
      if ((m.level ?? 'private') === 'private') continue;
      if (m.localName === '*') {
        // Glob re-export: every name the source package shows (N29), none
        // narrower than this import's level (N37).
        for (const [name, entries] of cangjiePackageNames(m.source, context, refFile, viewerPkg, visited)) {
          for (const entry of cangjieAtLevel(entries, m.level ?? 'private')) add(name, entry);
        }
      } else {
        // A name (or aliased name) re-export: only the alias is exported
        // (N32), only as wide as the declaration (N37), and never an enum
        // constructor — constructors are not imported by their name (N38),
        // they come with their enum. A path that names a PACKAGE is not
        // re-exportable at all (N31) — cangjieTargetPackage returns null for
        // one, skipping it here.
        const target = cangjieTargetPackage(m, context);
        if (target) {
          const defName = m.exportedName === '*' ? m.source.split('.').pop()! : m.exportedName;
          for (const entry of cangjieAtLevel(
            cangjiePackageNames(target, context, refFile, viewerPkg, visited).get(defName),
            m.level ?? 'private'
          )) {
            if (entry.node.kind === 'enum_member') continue;
            add(m.localName, entry);
          }
        }
      }
    }
  }
  return names;
}

/** Entries of `names` an import of `level` may bring (N37's rank rule). */
function cangjieAtLevel(
  entries: CangjieScopedName[] | undefined,
  level: string
): CangjieScopedName[] {
  const rank = CANGJIE_VISIBILITY_RANK[level] ?? 0;
  return (entries ?? []).filter((e) => rank <= (CANGJIE_VISIBILITY_RANK[e.level] ?? 0));
}

/**
 * Resolve a cangjie reference through its file's imports and package scope,
 * with the precedence cjls pins (hir/scope.cj lookUpIn): the package's OWN
 * declarations first — a non-function own name shadows every import; all-
 * function own names gather the imported functions of the same name (N14);
 * competing import routes resolve only when unique or all-function (N33's
 * ambiguity at the use); enum constructors ride their enum (N44, N73).
 * Three reachability rules against the imported (or own) package's names:
 *   - `import a.b.c`      → qualified refs `c.member`; bare `c` → the package
 *   - `import a.b.c.*`    → any top-level name of a.b.c, bare
 *   - `import a.b.{x as y}` / `import a.b.c as d` → aliased bindings
 *   - same package        → sibling files' top-level names, no import
 * An `imports` ref (the import statement itself) resolves to the package's
 * namespace node, giving file→package dependency edges; `std.*` and other
 * unindexed packages resolve to nothing — no edge rather than a wrong one.
 */
export function resolveCangjieImportedReference(
  ref: UnresolvedRef,
  imports: ImportMapping[],
  context: ResolutionContext
): ResolvedRef | null {
  const refFile = ref.filePath.replace(/\\/g, '/');
  if (ref.referenceKind === 'imports') {
    const ns = context
      .getNodesByName(ref.referenceName)
      .find((n) => n.kind === 'namespace' && n.language === 'cangjie');
    if (ns) {
      return { original: ref, targetNodeId: ns.id, confidence: 0.9, resolvedBy: 'import' };
    }
    return null;
  }

  // The viewing package (the ref's own), for the compiler-confirmed relation
  // matrix on `internal`/`protected` visibility.
  const ownNs = context
    .getNodesInFile(refFile)
    .find((n) => n.kind === 'namespace' && n.language === 'cangjie');
  const viewerPkg = ownNs?.name ?? null;

  const resolveUnique = (candidates: CangjieScopedName[]): ResolvedRef | null => {
    const distinct = [...new Map(candidates.map((c) => [c.node.id, c])).values()];
    // One target — or several same-named FUNCTIONS (overloads, N5/N14), where
    // the call site's signature picks and a graph edge would be a guess:
    // unique-or-drop either way.
    if (distinct.length !== 1) return null;
    return {
      original: ref,
      targetNodeId: distinct[0]!.node.id,
      confidence: 0.9,
      resolvedBy: 'import',
    };
  };

  const importedFunctionTargets = (candidates: CangjieScopedName[]): CangjieScopedName[] =>
    candidates.filter((c) => c.node.kind === 'function' || c.node.kind === 'method');

  // A fully-qualified organization-spelled reference — `org::pkg.Type.make()`
  // or `org::pkg.func()` — names its package with the `::` separator and needs
  // no import. The longest `::`-bearing prefix that names an indexed package
  // leads; the remaining segments are the name within it, then its members.
  if (ref.referenceName.includes('::')) {
    const segments = ref.referenceName.split('.');
    for (let cut = segments.length - 1; cut >= 1; cut--) {
      const pkg = segments.slice(0, cut).join('.');
      if (!pkg.includes('::') || !cangjieNamespaceExists(pkg, context)) continue;
      const rest = segments.slice(cut);
      const first = rest[0]!.replace(/\(.*$/, '');
      const names = cangjieOwnNames(pkg, context, refFile, viewerPkg).get(first);
      if (!names || names.length === 0) continue;
      if (rest.length === 1) {
        const resolved = resolveUnique(names);
        if (resolved) return resolved;
        continue;
      }
      // More segments: the first names a type, the next its member.
      const typeNode = names.find((n) =>
        ['class', 'struct', 'interface', 'enum', 'type_alias'].includes(n.node.kind)
      )?.node;
      if (!typeNode) continue;
      const memberName = rest[1]!.replace(/\(.*$/, '');
      const member = context
        .getNodesByName(memberName)
        .find(
          (n) =>
            n.filePath === typeNode.filePath &&
            n.language === 'cangjie' &&
            ['method', 'function', 'property', 'constructor'].includes(n.kind)
        );
      if (member) {
        return { original: ref, targetNodeId: member.id, confidence: 0.85, resolvedBy: 'import' };
      }
      continue;
    }
    return null;
  }

  // Qualified access through a package qualifier: `c.foo()` after
  // `import a.b.c` (or `... as c`) — the member among the package's names,
  // re-exports included.
  const dotIdx = ref.referenceName.indexOf('.');
  if (dotIdx > 0) {
    const receiver = ref.referenceName.substring(0, dotIdx);
    const memberName = ref.referenceName.substring(dotIdx + 1).split('.')[0]!;
    for (const m of imports) {
      if (m.localName === '*' || m.localName !== receiver) continue;
      if (!cangjieNamespaceExists(m.source, context)) continue;
      const members = cangjieAtLevel(
        cangjiePackageNames(m.source, context, refFile, viewerPkg).get(memberName),
        m.level ?? 'private'
      );
      const resolved = resolveUnique(members);
      if (resolved) return resolved;
    }
    return null;
  }

  // The package's own names shadow imports (N13/N33): a non-function own hit
  // wins outright; all-function own hits gather the imported ones (N14).
  const own =
    ownNs
      ? cangjieOwnNames(ownNs.name, context, refFile, viewerPkg).get(ref.referenceName) ?? []
      : [];
  if (own.length > 0 && !own.every((e) => e.node.kind === 'function')) {
    return resolveUnique(own);
  }

  // Bare name through the import routes: a package-qualifier binding names
  // the PACKAGE itself (N7/N8 — a bare `c` is a PackageDef in cjls); a glob
  // or named binding brings the member (aliased under its local name, N6).
  const imported: CangjieScopedName[] = [];
  let importedPackageNodeId: string | null = null;
  for (const m of imports) {
    if (
      m.exportedName === '*' &&
      m.localName === ref.referenceName &&
      cangjieNamespaceExists(m.source, context)
    ) {
      // Bare use of a package qualifier → the package (PackageDef parity).
      const ns = context
        .getNodesByName(m.source)
        .find((n) => n.kind === 'namespace' && n.language === 'cangjie');
      if (ns) importedPackageNodeId = ns.id;
      continue;
    }
    if (m.localName === '*') {
      for (const entry of cangjieAtLevel(
        cangjiePackageNames(m.source, context, refFile, viewerPkg).get(ref.referenceName),
        m.level ?? 'private'
      )) {
        imported.push(entry);
      }
    } else if (m.localName === ref.referenceName) {
      const target = cangjieTargetPackage(m, context);
      const defName = m.exportedName === '*' ? m.source.split('.').pop()! : m.exportedName;
      for (const entry of cangjieAtLevel(
        target ? cangjiePackageNames(target, context, refFile, viewerPkg).get(defName) : undefined,
        m.level ?? 'private'
      )) {
        // A constructor is not imported by its name (N38) — it rides its
        // enum, so only a glob (or the enum's own package) brings it.
        if (entry.node.kind === 'enum_member') continue;
        imported.push(entry);
      }
    }
  }

  if (own.length > 0) {
    // All-function own names gather the imported functions (N14).
    const gathered = [...own, ...importedFunctionTargets(imported)];
    return resolveUnique(gathered);
  }
  if (importedPackageNodeId) {
    return {
      original: ref,
      targetNodeId: importedPackageNodeId,
      confidence: 0.85,
      resolvedBy: 'import',
    };
  }
  // One target of any kind resolves (cjls: size == 1 → Found); several
  // same-named targets are ambiguous (N33) — unique-or-drop even when they
  // are all functions (N14's overloads), since a graph edge would pick one.
  return imported.length > 0 ? resolveUnique(imported) : null;
}
