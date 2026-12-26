/**
 * NAPI-RS native Rust bridge for @cntxt-labs/anvesa-dense.
 * SIMD vector math, normalization, batch top-k scanning and rank fusion live in crates/anvesa-napi,
 * and only there: without the addon they throw `NativeDenseMissingError`.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeDenseMissingError } from './errors.ts';

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

export interface ScoredIndex {
  readonly index: number;
  readonly score: number;
}

export interface NapiLaneHit {
  readonly key: string;
  readonly score?: number;
}

export interface NapiLane {
  readonly name: string;
  readonly weight: number;
  readonly hits: readonly NapiLaneHit[];
}

export interface NapiContribution {
  readonly lane: string;
  readonly rank: number;
  readonly weight: number;
  readonly score?: number;
}

export interface NapiFusedResult {
  readonly key: string;
  readonly score: number;
  readonly bestScore?: number;
  readonly foundBy: readonly NapiContribution[];
}

export interface NapiScanHit {
  readonly id: string;
  readonly score: number;
}

/** Exactly one is set. A database that cannot be opened or read throws instead. */
export interface NapiScanResult {
  readonly hits?: readonly NapiScanHit[];
  readonly corrupt?: {
    readonly id: string;
    readonly expectedBytes: number;
    readonly actualBytes: number;
  };
  readonly expired?: boolean;
}

export interface RustDenseBinding {
  dotProductSimd(a: Float32Array, b: Float32Array): number;
  normalizeSimd(vector: Float32Array): Float32Array;
  batchScanTopK(
    query: Float32Array,
    vectorsBuffer: Uint8Array,
    dims: number,
    limit: number,
  ): ScoredIndex[];
  batchDotProduct(query: Float32Array, vectorsBuffer: Uint8Array, dims: number): Float32Array;
  fuseRankingsNative(lanes: readonly NapiLane[], k?: number): NapiFusedResult[];
  scanVectorsNative(
    dbPath: string,
    channel: string,
    model: string,
    query: Float32Array,
    limit: number,
    collapse: boolean,
    remainingMs?: number,
  ): NapiScanResult;
  /** Close the connection `scanVectorsNative` keeps for `dbPath`. */
  releaseVectorScan(dbPath: string): void;
}

let nativeModule: RustDenseBinding | null = null;
let attempted = false;
/** Why each candidate that exists could not be loaded, for the error that says so. */
let loadFailures: string[] = [];

/** `ANVESA_DISABLE_NATIVE` hides the addon, as if it were not built: tests use it to see the error. */
function nativeDisabled(): boolean {
  return process.env.ANVESA_DISABLE_NATIVE === '1' || process.env.ANVESA_DISABLE_NATIVE === 'true';
}

/** The addon, or `null` when it is not built or cannot be loaded. Most callers want {@link requireRustDense}. */
export function loadRustDense(): RustDenseBinding | null {
  if (nativeDisabled()) return null;
  if (attempted) return nativeModule;
  attempted = true;
  loadFailures = [];
  for (const candidate of rustDenseBindingCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      nativeModule = require(candidate) as RustDenseBinding;
      return nativeModule;
    } catch (failure) {
      loadFailures.push(
        `${candidate}: ${failure instanceof Error ? failure.message : String(failure)}`,
      );
    }
  }
  return null;
}

/**
 * The addon, or a `NativeDenseMissingError` saying how to build it: vector math and rank fusion
 * have no other implementation.
 */
export function requireRustDense(operation: string): RustDenseBinding {
  const native = loadRustDense();
  if (!native) throw new NativeDenseMissingError(operation, nativeDisabled() ? [] : loadFailures);
  return native;
}

export function rustDenseBindingCandidates(moduleDir = __dirname): readonly string[] {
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

export function isRustDenseAvailable(): boolean {
  return loadRustDense() !== null;
}
