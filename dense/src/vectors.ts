import { InvalidArgumentError } from '@cntxt-labs/anvesa-core';
import { requireRustDense, type ScoredIndex } from './rust-bridge.js';

/** A copy of `vector` scaled to unit length. A zero vector cannot be normalised and is refused. */
export function normalize(vector: Float32Array): Float32Array {
  const native = requireRustDense('normalize a vector');
  try {
    return native.normalizeSimd(vector);
  } catch (failure) {
    throw new InvalidArgumentError(
      'vector',
      'a finite, non-zero vector',
      'non-finite or zero length',
      {
        cause: failure,
      },
    );
  }
}

/** Dot product. Equal to cosine similarity when both vectors are unit length. */
export function dot(a: Float32Array, b: Float32Array): number {
  return requireRustDense('score a vector').dotProductSimd(a, b);
}

/**
 * Scans a contiguous byte buffer of 32-bit float vectors against a unit query vector,
 * returning the top `limit` results (index and cosine score) sorted descending by score.
 */
export function batchScanTopK(
  query: Float32Array,
  vectorsBuffer: Uint8Array,
  dims: number,
  limit: number,
): ScoredIndex[] {
  return requireRustDense('scan vectors').batchScanTopK(query, vectorsBuffer, dims, limit);
}

/** Computes dot products for a query vector across a contiguous buffer of vectors. */
export function batchDotProduct(
  query: Float32Array,
  vectorsBuffer: Uint8Array,
  dims: number,
): Float32Array {
  return requireRustDense('score vectors').batchDotProduct(query, vectorsBuffer, dims);
}

export function isUsableVector(vector: Float32Array): boolean {
  for (const value of vector) if (!Number.isFinite(value)) return false;
  return vector.length > 0;
}
