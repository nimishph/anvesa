import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bridgeSurface, napiSurface, nativeBoundaryViolations } from './native-boundaries.ts';

/** Proves the native boundary check rejects what it claims to, on a small synthetic workspace. */

let tree = '';

function put(path: string, source: string): void {
  const full = join(tree, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, source);
}

const crate = (name: string, dependencies = '') =>
  put(`crates/${name}/Cargo.toml`, `[package]\nname = "${name}"\n\n${dependencies}\n`);

const rules = () => nativeBoundaryViolations(tree).map((violation) => violation.rule);

beforeEach(() => {
  tree = mkdtempSync(join(tmpdir(), 'anvesa-boundaries-'));
  crate('anvesa-core');
  crate(
    'anvesa-store',
    '[dependencies]\nanvesa-core = { path = "../anvesa-core" }\nrusqlite = "1"',
  );
  crate('anvesa-napi', '[dependencies]\nnapi = "2"\nanvesa-core = { path = "../anvesa-core" }');
  put(
    'crates/anvesa-napi/src/lib.rs',
    '#[napi]\npub fn dot_product_simd() {}\n#[napi]\npub fn fuse_rankings_native() {}\n',
  );
  put(
    'dense/src/rust-bridge.ts',
    'export interface RustDenseBinding {\n  dotProductSimd(): number;\n  fuseRankingsNative(): void;\n}\n',
  );
  put('syntax/src/rust-bridge.ts', 'export interface RustSyntaxBinding {\n}\n');
  put('retriever/src/fuse.ts', "requireRustDense('fuse').fuseRankingsNative();\n");
});

afterEach(() => rmSync(tree, { recursive: true, force: true }));

describe('native boundaries', () => {
  test('this workspace keeps them', () => {
    expect(nativeBoundaryViolations(join(import.meta.dir, '..'))).toEqual([]);
  });

  test('a legal workspace has no violations', () => {
    expect(nativeBoundaryViolations(tree)).toEqual([]);
  });

  test('rejects a lower crate depending on a higher one, for any target or section', () => {
    crate('anvesa-core', '[target."cfg(windows)".dev-dependencies]\nanvesa-store = "1"');
    expect(rules()).toEqual(['crate-allowed-deps']);
  });

  test('rejects a crate using a library another crate owns, even renamed', () => {
    crate('anvesa-core', '[dependencies]\ndb = { package = "rusqlite", version = "1" }');
    expect(rules()).toEqual(['crate-owned-library']);
  });

  test('rejects a crate nobody has placed', () => {
    crate('anvesa-extra');
    expect(rules()).toEqual(['crate-unlisted']);
  });

  test('rejects a front end reaching the addon', () => {
    put('ui/src/server.ts', "requireRustDense('fuse').fuseRankingsNative();\n");
    expect(rules().sort()).toEqual(['addon-caller', 'addon-loader']);
  });

  test('rejects a package calling a function that is not its own', () => {
    put('indexer/src/a.ts', "requireRustDense('fuse').fuseRankingsNative();\n");
    expect(rules()).toEqual(['addon-caller']);
  });

  test('rejects loading the addon outside a bridge', () => {
    put('retriever/src/own.ts', "require('./anvesa_napi.node');\n");
    expect(rules()).toEqual(['addon-loaded-outside-bridge']);
  });

  test('rejects a bridge that disagrees with what the addon exports', () => {
    put('crates/anvesa-napi/src/lib.rs', '#[napi]\npub fn dot_product_simd() {}\n');
    expect(rules()).toEqual(['bridge-mismatch']);
  });

  test('rejects an export nobody is allowed to call yet', () => {
    put(
      'crates/anvesa-napi/src/lib.rs',
      '#[napi]\npub fn dot_product_simd() {}\n#[napi]\npub fn fuse_rankings_native() {}\n#[napi]\npub fn brand_new() {}\n',
    );
    expect(rules().sort()).toEqual(['addon-unlisted', 'bridge-mismatch']);
  });

  test('rejects a class whose members the bridge does not all declare', () => {
    put(
      'crates/anvesa-napi/src/store.rs',
      '#[napi]\npub struct NativeStoreDatabase {}\n#[napi]\nimpl NativeStoreDatabase {\n    #[napi(factory)]\n    pub fn open() {}\n    #[napi]\n    pub fn write_file(&self) {}\n}\n',
    );
    const bridge = (connection: string) =>
      put(
        'indexer/src/store/native.ts',
        `interface NativeConnection {\n${connection}}\ninterface NativeStoreBinding {\n  readonly NativeStoreDatabase: {\n    open(): NativeConnection;\n  };\n}\n`,
      );
    bridge('  writeFile(): void;\n');
    expect(rules()).toEqual([]);
    bridge('');
    expect(rules()).toEqual(['bridge-mismatch']);
  });

  test('reads exports past attributes and js_name, and skips napi objects', () => {
    const surface = napiSurface(
      '#[napi(object)]\npub struct Hit {}\n#[napi(js_name = "scan")]\n#[allow(clippy::all)]\npub fn scan_it() {}\npub fn plain() {}\n',
    );
    expect([...surface.exports]).toEqual(['scan']);
    const declared = bridgeSurface(
      'export interface RustXBinding {\n  a(): void;\n  b?(\n    c: d,\n  ): e;\n}\n',
    );
    expect([...declared.exports]).toEqual(['a', 'b']);
  });
});
