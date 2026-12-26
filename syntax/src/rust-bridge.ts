/**
 * NAPI-RS native Rust bridge for @cntxt-labs/anvesa-syntax.
 * Delegates native Tree-Sitter AST parsing and concurrent outline extraction to crates/anvesa-napi.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeSyntaxMissingError } from './errors.ts';

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

export interface NapiSymbol {
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature?: string;
  readonly doc?: string;
  readonly exported: boolean;
}

export interface NapiCall {
  readonly name: string;
  readonly line: number;
  readonly kind: string;
}

export interface NapiImport {
  readonly specifier: string;
  readonly kind: string;
  readonly line: number;
}

export interface NapiFileOutline {
  readonly path: string;
  readonly language: string;
  readonly symbols: readonly NapiSymbol[];
  readonly calls: readonly NapiCall[];
  readonly imports: readonly NapiImport[];
  readonly hasSyntaxErrors: boolean;
}

export interface FileInput {
  readonly path: string;
  readonly language: string;
  readonly source: string;
}

export interface NapiEncodeOptions {
  readonly path?: string;
  readonly docs?: boolean;
  readonly positions?: boolean;
  readonly maxDepth?: number;
}

export interface RustSyntaxBinding {
  extractFileOutlineNative(path: string, language: string, source: string): NapiFileOutline;
  parseFilesBatchNative(files: readonly FileInput[]): readonly NapiFileOutline[];
  /**
   * The outline a `LanguageMapping` (given as its JSON) makes of one file, as JSON; `null` when no
   * grammar for the language is compiled in.
   */
  encodeOutlineNative(
    source: string,
    language: string,
    mappingJson: string,
    options?: NapiEncodeOptions,
  ): string | null;
  /** Many files on every core; `mappingsJson` maps language keys to mappings. */
  encodeOutlinesBatchNative(
    files: readonly FileInput[],
    mappingsJson: string,
    options?: NapiEncodeOptions,
  ): (string | null)[];
  /** The language keys with a grammar compiled into the addon. */
  nativeLanguages(): string[];
  /** One parse: outline (docs and positions on) and indexing facts, as JSON. */
  extractFactsNative(
    path: string,
    language: string,
    source: string,
    mappingJson: string,
  ): string | null;
  /** Many files on every core. */
  extractFactsBatchNative(files: readonly FileInput[], mappingsJson: string): (string | null)[];
  /**
   * Many files on every core, off the JavaScript thread, one outcome per file in order: the facts
   * as JSON, `unsupported` (read it another way), or that file's failure.
   */
  extractFactsManyNative(
    files: readonly FileInput[],
    mappingsJson: string,
  ): Promise<{ json?: string; unsupported?: boolean; error?: string }[]>;
  /**
   * As `extractFactsManyNative`, but ready for the index: each file's facts as JSON and its
   * outline as W-expression text, without the attributes in `omit`.
   */
  extractForIndexManyNative(
    files: readonly FileInput[],
    mappingsJson: string,
    omit: readonly string[],
  ): Promise<{ facts?: string; wexpr?: string; unsupported?: boolean; error?: string }[]>;
  /** Node-type statistics of samples, for learning a mapping, as JSON. */
  inspectTopologyNative(language: string, files: readonly FileInput[]): string | null;
}

const NATIVE_LANGUAGES: ReadonlySet<string> = new Set([
  'c',
  'cpp',
  'csharp',
  'css',
  'go',
  'java',
  'javascript',
  'php',
  'python',
  'ruby',
  'rust',
  'tsx',
  'typescript',
  'vue',
]);

/**
 * The languages the native addon parses, with a grammar compiled in: every built-in language.
 * These are parsed natively or not at all; without the addon they fail with
 * `NativeSyntaxMissingError`. Only languages added beyond these are parsed on web-tree-sitter.
 */
export function nativeLanguageKeys(): ReadonlySet<string> {
  return NATIVE_LANGUAGES;
}

let nativeModule: RustSyntaxBinding | null = null;
let attempted = false;
/** Why each candidate that exists could not be loaded, for the error that says so. */
let loadFailures: string[] = [];

/** `ANVESA_DISABLE_NATIVE` hides the addon, as if it were not built: tests use it to see the error. */
function nativeDisabled(): boolean {
  return process.env.ANVESA_DISABLE_NATIVE === '1' || process.env.ANVESA_DISABLE_NATIVE === 'true';
}

/** The addon, or `null` when it is not built or cannot be loaded. Most callers want {@link requireRustSyntax}. */
export function loadRustSyntax(): RustSyntaxBinding | null {
  if (nativeDisabled()) return null;
  if (attempted) return nativeModule;
  attempted = true;
  loadFailures = [];
  for (const candidate of rustSyntaxBindingCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      nativeModule = require(candidate) as RustSyntaxBinding;
      return nativeModule;
    } catch (failure) {
      loadFailures.push(
        `${candidate}: ${failure instanceof Error ? failure.message : String(failure)}`,
      );
    }
  }
  return null;
}

export function rustSyntaxBindingCandidates(moduleDir = __dirname): readonly string[] {
  const rootDir = join(moduleDir, '..', '..');
  const executableDir = dirname(process.execPath);
  return [
    join(executableDir, 'runtime', 'anvesa_napi.node'),
    join(executableDir, 'runtime', 'anvesa_napi.dll'),
    join(executableDir, 'anvesa_napi.node'),
    join(executableDir, 'anvesa_napi.dll'),
    join(rootDir, 'crates', 'anvesa-napi', 'anvesa_napi.node'),
    join(rootDir, 'target', 'release', 'anvesa_napi.node'),
    join(rootDir, 'target', 'release', 'anvesa_napi.dll'),
    join(rootDir, 'target', 'debug', 'anvesa_napi.node'),
    join(rootDir, 'target', 'debug', 'anvesa_napi.dll'),
    join(moduleDir, 'anvesa_napi.node'),
  ];
}

export function isRustSyntaxAvailable(): boolean {
  return loadRustSyntax() !== null;
}

/**
 * Extracts the AST outline (symbols, methods, classes, calls, imports) for a single file.
 * Parsed natively; throws `NativeSyntaxMissingError` when the addon is not loaded.
 */
export function extractFileOutline(
  path: string,
  language: string,
  source: string,
): NapiFileOutline {
  return requireRustSyntax('outline a file').extractFileOutlineNative(path, language, source);
}

/**
 * Concurrently extracts AST outlines across a batch of files.
 * Parsed natively on the addon's thread pool.
 */
export function parseFilesBatch(files: readonly FileInput[]): readonly NapiFileOutline[] {
  return requireRustSyntax('outline files').parseFilesBatchNative(files);
}

/** The addon, or a `NativeSyntaxMissingError` saying how to build it: there is no other parser. */
export function requireRustSyntax(operation: string): RustSyntaxBinding {
  const native = loadRustSyntax();
  if (!native) throw new NativeSyntaxMissingError(operation, nativeDisabled() ? [] : loadFailures);
  return native;
}
