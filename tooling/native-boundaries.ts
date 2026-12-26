import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The Rust half of the boundaries in .dependency-cruiser.cjs, which only sees TypeScript imports.
 * The shape is cli (ts) -> sdk (ts) -> core (rust), and this checks where the two languages meet:
 *
 * - which crate may depend on which, and which crate owns each native library;
 * - that only the two bridge files load the addon;
 * - which package may call each function the addon exports, so a front end never calls it;
 * - that the bridges declare exactly the functions `anvesa-napi` exports.
 *
 * Run by `bun run boundaries`. It reads source text and needs neither cargo nor a built addon.
 */

/** crate -> the only workspace crates it may depend on. */
const CRATES: Readonly<Record<string, readonly string[]>> = {
  'anvesa-core': [],
  'anvesa-syntax': [],
  'anvesa-store': ['anvesa-core'],
  // The Rust SDK: one crate over the engine.
  anvesa: ['anvesa-core', 'anvesa-syntax', 'anvesa-store'],
  // The engine's two doors: TypeScript comes in through napi, the native CLI through the SDK.
  'anvesa-napi': ['anvesa-core', 'anvesa-syntax', 'anvesa-store'],
  'anvesa-cli': ['anvesa'],
};

/** Outside libraries that belong to one crate, so nothing else parses, opens the index or binds to JavaScript. */
const OWNED: readonly { readonly library: RegExp; readonly owner: string }[] = [
  { library: /^napi(-derive|-build)?$/, owner: 'anvesa-napi' },
  { library: /^rusqlite$/, owner: 'anvesa-store' },
  { library: /^tree-sitter(-.+)?$/, owner: 'anvesa-syntax' },
  { library: /^clap$/, owner: 'anvesa-cli' },
];

/** The TypeScript packages, front ends included. */
const PACKAGES = [
  'core',
  'syntax',
  'structural',
  'dense',
  'embedder',
  'indexer',
  'retriever',
  'ui',
  'cli',
  'eval',
] as const;

/** The only files that load the addon and declare what it exports. */
const BRIDGES = ['syntax/src/rust-bridge.ts', 'dense/src/rust-bridge.ts'] as const;

/** The packages that may ask a bridge for the addon. Never a front end. */
const LOADERS: ReadonlySet<string> = new Set([
  'syntax',
  'structural',
  'dense',
  'indexer',
  'retriever',
]);

/** addon function -> the packages that may call it. */
const CALLERS: Readonly<Record<string, readonly string[]>> = {
  dotProductSimd: ['dense'],
  normalizeSimd: ['dense'],
  batchScanTopK: ['dense'],
  batchDotProduct: ['dense'],
  scanVectorsNative: ['indexer'],
  releaseVectorScan: ['indexer'],
  fuseRankingsNative: ['retriever'],
  extractFileOutlineNative: ['syntax'],
  parseFilesBatchNative: ['syntax'],
  nativeLanguages: ['syntax'],
  encodeOutlineNative: ['structural'],
  encodeOutlinesBatchNative: ['structural'],
  extractFactsNative: ['structural'],
  extractFactsBatchNative: ['structural'],
  extractFactsManyNative: ['structural'],
  extractForIndexManyNative: ['structural'],
  inspectTopologyNative: ['structural', 'retriever'],
};

export interface BoundaryViolation {
  readonly rule:
    | 'crate-unlisted'
    | 'crate-allowed-deps'
    | 'crate-owned-library'
    | 'addon-loaded-outside-bridge'
    | 'addon-loader'
    | 'addon-caller'
    | 'addon-unlisted'
    | 'bridge-mismatch';
  readonly where: string;
  readonly problem: string;
}

/** Every way the workspace at `root` breaks the native boundaries; empty when it keeps them. */
export function nativeBoundaryViolations(root: string): BoundaryViolation[] {
  return [...crateViolations(root), ...addonViolations(root)];
}

// --- crates -------------------------------------------------------------------------------------

type Table = Readonly<Record<string, unknown>>;

const isTable = (value: unknown): value is Table =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a manifest depends on, by the real package name, in every section and for every target. */
function dependenciesOf(manifest: Table): Set<string> {
  const found = new Set<string>();
  const targets = isTable(manifest.target) ? Object.values(manifest.target).filter(isTable) : [];
  for (const scope of [manifest, ...targets]) {
    for (const section of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
      const listed = scope[section];
      if (!isTable(listed)) continue;
      for (const [name, spec] of Object.entries(listed)) {
        // `x = { package = "rusqlite" }` depends on rusqlite, whatever it is called here.
        found.add(isTable(spec) && typeof spec.package === 'string' ? spec.package : name);
      }
    }
  }
  return found;
}

function crateViolations(root: string): BoundaryViolation[] {
  const found: BoundaryViolation[] = [];
  const crates = readdirSync(join(root, 'crates'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(root, 'crates', name, 'Cargo.toml')));
  const local = new Set([...Object.keys(CRATES), ...crates]);
  for (const crate of crates.sort()) {
    const where = `crates/${crate}/Cargo.toml`;
    const allowed = CRATES[crate];
    if (allowed === undefined) {
      found.push({
        rule: 'crate-unlisted',
        where,
        problem: `${crate} has no entry in CRATES: say which crates it may depend on`,
      });
      continue;
    }
    const manifest = Bun.TOML.parse(readFileSync(join(root, where), 'utf8')) as Table;
    for (const dependency of dependenciesOf(manifest)) {
      if (local.has(dependency) && !allowed.includes(dependency)) {
        found.push({
          rule: 'crate-allowed-deps',
          where,
          problem: `${crate} may not depend on ${dependency}; allowed: ${allowed.join(', ') || 'none'}`,
        });
      }
      const owned = OWNED.find(({ library }) => library.test(dependency));
      if (owned && owned.owner !== crate) {
        found.push({
          rule: 'crate-owned-library',
          where,
          problem: `${dependency} belongs to ${owned.owner}, not ${crate}`,
        });
      }
    }
  }
  return found;
}

// --- the addon ----------------------------------------------------------------------------------

/** napi-rs names an export in camel case unless `js_name` says otherwise. */
const camel = (name: string): string =>
  name.replace(/_+([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

/** The functions `#[napi]` exports, as JavaScript names them. */
export function napiExports(rust: string): Set<string> {
  const found = new Set<string>();
  const item =
    /#\[napi(?:\(([^)]*)\))?\]\s*(?:(?:#\[[^\]]*\]|\/\/[^\n]*)\s*)*pub (?:async )?fn (\w+)/g;
  for (const [, options = '', name = ''] of rust.matchAll(item)) {
    found.add(/js_name\s*=\s*"([^"]+)"/.exec(options)?.[1] ?? camel(name));
  }
  return found;
}

/** The functions a bridge's `Rust…Binding` interface declares. */
export function bridgeMembers(source: string): Set<string> {
  const body = /export interface Rust\w*Binding \{\n([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
  return new Set([...body.matchAll(/^ {2}(\w+)\??\(/gm)].map(([, name = '']) => name));
}

function sourcesOf(root: string, pkg: string): string[] {
  const src = join(root, pkg, 'src');
  if (!existsSync(src)) return [];
  return readdirSync(src, { recursive: true, encoding: 'utf8' })
    .map((path) => `${pkg}/src/${path.replaceAll('\\', '/')}`)
    .filter((path) => path.endsWith('.ts') && !path.endsWith('.test.ts'))
    .sort();
}

function addonViolations(root: string): BoundaryViolation[] {
  const found: BoundaryViolation[] = [];
  const read = (path: string) => readFileSync(join(root, path), 'utf8');

  const exported = napiExports(read('crates/anvesa-napi/src/lib.rs'));
  const declared = new Map<string, string>();
  for (const bridge of BRIDGES) {
    for (const name of bridgeMembers(read(bridge))) declared.set(name, bridge);
  }
  for (const [name, bridge] of declared) {
    if (!exported.has(name)) {
      found.push({
        rule: 'bridge-mismatch',
        where: bridge,
        problem: `${name} is declared, but anvesa-napi does not export it`,
      });
    }
  }
  for (const name of exported) {
    if (!declared.has(name)) {
      found.push({
        rule: 'bridge-mismatch',
        where: 'crates/anvesa-napi/src/lib.rs',
        problem: `${name} is exported, but no bridge declares it`,
      });
    }
    if (CALLERS[name] === undefined) {
      found.push({
        rule: 'addon-unlisted',
        where: 'crates/anvesa-napi/src/lib.rs',
        problem: `${name} has no entry in CALLERS: say which packages may call it`,
      });
    }
  }

  const names = [...new Set([...declared.keys(), ...exported])];
  const call = names.length > 0 ? new RegExp(`\\.(${names.join('|')})\\b`, 'g') : undefined;
  for (const pkg of PACKAGES) {
    for (const path of sourcesOf(root, pkg)) {
      const source = read(path);
      const isBridge = (BRIDGES as readonly string[]).includes(path);
      if (!isBridge && /anvesa_napi\.(node|dll)/.test(source)) {
        found.push({
          rule: 'addon-loaded-outside-bridge',
          where: path,
          problem: `only ${BRIDGES.join(' and ')} may load the addon`,
        });
      }
      if (!LOADERS.has(pkg) && /\b(load|require)Rust(Syntax|Dense)\b/.test(source)) {
        found.push({
          rule: 'addon-loader',
          where: path,
          problem: `${pkg} may not reach the addon; go through the SDK (retriever)`,
        });
      }
      const called = call ? [...source.matchAll(call)].map(([, name = '']) => name) : [];
      for (const name of new Set(called)) {
        const allowed = CALLERS[name];
        if (allowed === undefined || allowed.includes(pkg)) continue;
        found.push({
          rule: 'addon-caller',
          where: path,
          problem: `${pkg} may not call ${name}; allowed: ${allowed.join(', ')}`,
        });
      }
    }
  }
  return found;
}

if (import.meta.main) {
  const violations = nativeBoundaryViolations(join(import.meta.dir, '..'));
  for (const { rule, where, problem } of violations) {
    process.stderr.write(`  error ${rule}: ${where}: ${problem}\n`);
  }
  process.stdout.write(
    violations.length === 0
      ? '✔ no native boundary violations found\n'
      : `x ${violations.length} native boundary violations\n`,
  );
  process.exitCode = violations.length === 0 ? 0 : 1;
}
