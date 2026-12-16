/**
 * Cangjie's cjpm workspace: the multi-module feature registry.
 *
 * A cangjie project is a cluster of cjpm modules — a root `cjpm.toml` whose
 * `[dependencies]` carry `mp = { path = "../mp" }` entries, or a rootless
 * cluster of standalone modules (the cangjie_tools repository has no root
 * manifest at all). Each module's cjpm.toml declares `[[feature]]` tables:
 * a feature's dotted id is namespaced by its package
 * (`user.mp.windowsorlinux`), so ids are unique across the cluster and one
 * module's files can carry another module's features. Every module's
 * mappings merge into one registry — the common/specific pairing expands a
 * file's header features through it.
 *
 *   - discovery: `cjpm.toml` at the project root, then at every directory
 *     the indexed cangjie files hint at (each file's ancestor chain), and
 *     along the `[dependencies]` `path` entries each found manifest names —
 *     cycle-safe, and nothing outside the project root is read
 *   - the `[[source-set]]` table is not read: the file headers name their
 *     feature sets, and the mappings say how one feature expands into
 *     others — the header is the truth
 *   - the parser is hand-rolled, in the cargo-workspace style: the tables
 *     read here are flat `key = value` records, and a section header closes
 *     the current one
 */

import * as fs from 'fs';
import * as path from 'path';
import { escapesRoot } from '../utils';

export interface CangjieWorkspaceFeatures {
  /** Feature id → the features it expands to, merged across every module. */
  mappings: Map<string, string[]>;
  /**
   * The manifests read, with their package names, their project-relative
   * module directories, and the dependency paths each one builds against
   * (resolved to module directories, escapes already filtered). A module
   * is in a caller's build iff it is the caller's own or the dependency
   * closure reaches it — the dispatch resolves in that set alone.
   */
  modules: Array<{ path: string; name: string | null; dir: string; deps: string[] }>;
}

interface CjpmModule {
  name: string | null;
  depPaths: string[];
  features: Map<string, string[]>;
}

/** Parse one cjpm.toml: the package name, the dependency paths, the features. */
function parseCjpmToml(text: string): CjpmModule {
  const mod: CjpmModule = { name: null, depPaths: [], features: new Map() };
  let section = '';
  let subTable: string | null = null;
  let featureRecord: { names?: string[]; mapping?: string[] } | null = null;
  const flushFeature = (): void => {
    // A record may declare one feature (`name`) or a group (`names`) — the
    // mapping applies to each. The diamond fixtures write grouped pairs.
    const rec = featureRecord as { names?: string[]; mapping?: string[] } | null;
    if (rec) {
      for (const id of rec.names ?? []) {
        mod.features.set(id, rec.mapping ?? []);
      }
    }
    featureRecord = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const arrayTable = /^\[\[([a-z-]+)\]\]$/.exec(line);
    const table = /^\[([a-z.\w-]+)\]$/.exec(line);
    if (arrayTable) {
      flushFeature();
      section = arrayTable[1]!;
      subTable = null;
      if (section === 'feature') featureRecord = {};
      continue;
    }
    if (table) {
      flushFeature();
      const parts = table[1]!.split('.');
      if (parts[0] === 'dependencies' && parts.length === 2) {
        section = 'dependencies';
        subTable = parts[1]!;
      } else {
        section = table[1]!;
        subTable = null;
      }
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const value = kv[2]!;
    if (section === 'package' && key === 'name') {
      mod.name = value.replace(/^"/, '').replace(/"$/, '').trim() || null;
    } else if (section === 'dependencies') {
      // `mp = { path = "../mp", ... }` — the inline-table form. The value
      // here is the table itself (the key was already split off), so the
      // shape test looks at the braces, not at the line.
      const inline = /^\{[\s\S]*\}$/.test(value)
        ? /path\s*=\s*"([^"]+)"/.exec(value)?.[1]
        : undefined;
      if (inline) mod.depPaths.push(inline);
      // …and `[dependencies.mp]` with a bare `path = "…"` line.
      else if (subTable && key === 'path') {
        const p = value.replace(/^"/, '').replace(/"$/, '').trim();
        if (p) mod.depPaths.push(p);
      }
    } else if (section === 'feature' && featureRecord) {
      if (key === 'name' || key === 'names') {
        const stripped = value.replace(/[\[\]"']/g, '').trim();
        if (stripped) featureRecord.names = stripped.split(',').map((x) => x.trim()).filter(Boolean);
      } else if (key === 'mapping') {
        featureRecord.mapping = value
          .replace(/[[\]"']/g, '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      }
    }
  }
  flushFeature();
  return mod;
}

/**
 * Read the cluster's feature registry: every cjpm.toml the discovery finds,
 * merged. Null when the project declares no cjpm module at all — single-
 * directory projects and non-cjpm layouts pay nothing.
 */
export function loadCangjieWorkspaceFeatures(
  projectRoot: string,
  cangjieFiles: Iterable<string>
): CangjieWorkspaceFeatures | null {
  const result: CangjieWorkspaceFeatures = { mappings: new Map(), modules: [] };
  const depsByDir = new Map<string, string[]>();
  // Every directory a cangjie file lives in, and its ancestors: the candidate
  // module roots. A cluster without a root manifest is found this way.
  const candidateDirs = new Set<string>(['']);
  for (const file of cangjieFiles) {
    const normalized = file.replace(/\\/g, '/');
    let dir = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
    while (dir !== '' && !candidateDirs.has(dir)) {
      candidateDirs.add(dir);
      dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
    }
  }
  const probed = new Set<string>();
  const queue = [...candidateDirs];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    if (probed.has(dir)) continue;
    probed.add(dir);
    const manifestRel = dir ? `${dir}/cjpm.toml` : 'cjpm.toml';
    const abs = path.join(projectRoot, manifestRel);
    let text: string | null = null;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const mod = parseCjpmToml(text);
    result.modules.push({ path: manifestRel, name: mod.name, dir, deps: [] });
    if (!depsByDir.has(dir)) depsByDir.set(dir, []);
    for (const [id, mapping] of mod.features) {
      const existing = result.mappings.get(id);
      if (existing) {
        for (const m of mapping) if (!existing.includes(m)) existing.push(m);
      } else {
        result.mappings.set(id, mapping);
      }
    }
    // The modules this one builds against: `[dependencies] mp = { path = … }`.
    // cjpm resolves a dependency path against the declaring module's own root.
    for (const dep of mod.depPaths) {
      const rel = dir ? path.posix.normalize(`${dir}/${dep}`) : path.posix.normalize(dep);
      if (rel.startsWith('..') || escapesRoot(rel)) continue;
      depsByDir.get(dir)!.push(rel);
      if (!probed.has(rel)) queue.push(rel);
    }
  }
  for (const m of result.modules) m.deps = depsByDir.get(m.dir) ?? [];
  return result.modules.length > 0 ? result : null;
}
