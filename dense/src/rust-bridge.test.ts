import { describe, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';
import { InvalidArgumentError } from '@cntxt-labs/anvesa-core';
import { NativeDenseMissingError } from './errors.ts';
import {
  isRustDenseAvailable,
  loadRustDense,
  requireRustDense,
  rustDenseBindingCandidates,
} from './rust-bridge.ts';
import { dot, normalize } from './vectors.ts';

function scalarDot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}

function scalarNormalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const length = Math.sqrt(sum);
  if (!(length > 0) || !Number.isFinite(length)) {
    throw new InvalidArgumentError('vector', 'a finite, non-zero vector', `length ${length}`);
  }
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i += 1) {
    out[i] = (vector[i] ?? 0) / length;
  }
  return out;
}

// The addon is required: build it with `bun run native:build` before testing. These tests fail,
// rather than skip, when it is missing.

describe('Rust Native SIMD Bridge (anv-ja8)', () => {
  test('native dense candidates include the packaged runtime path', () => {
    const candidates = rustDenseBindingCandidates();
    expect(candidates).toContain(join(dirname(process.execPath), 'runtime', 'anvesa_napi.node'));
  });

  test('native bridge loads and detects availability', () => {
    const available = isRustDenseAvailable();
    expect(available).toBe(true);

    const bridge = loadRustDense();
    expect(bridge).not.toBeNull();
    expect(typeof bridge?.dotProductSimd).toBe('function');
    expect(typeof bridge?.normalizeSimd).toBe('function');
    expect(typeof bridge?.batchScanTopK).toBe('function');
    expect(typeof bridge?.batchDotProduct).toBe('function');
  });

  test('dot product SIMD matches scalar dot for small dimensions', () => {
    const a = new Float32Array([1.5, -2.0, 3.25, 4.0]);
    const b = new Float32Array([0.5, 3.0, -1.0, 2.0]);

    const expected = scalarDot(a, b);
    const actual = dot(a, b);

    expect(Math.abs(actual - expected)).toBeLessThan(1e-5);
  });

  test('dot product SIMD achieves exact parity on 384, 768, and 1536 dimension embeddings', () => {
    for (const dims of [128, 384, 768, 1536]) {
      const a = new Float32Array(dims);
      const b = new Float32Array(dims);
      for (let i = 0; i < dims; i += 1) {
        a[i] = Math.sin(i * 0.17);
        b[i] = Math.cos(i * 0.23);
      }

      const expected = scalarDot(a, b);
      const actual = dot(a, b);

      expect(Math.abs(actual - expected)).toBeLessThan(1e-4);
    }
  });

  test('normalize SIMD produces unit length and matches scalar normalization', () => {
    const raw = new Float32Array([3, 4]);
    const unit = normalize(raw);

    expect(Math.abs((unit[0] ?? 0) - 0.6)).toBeLessThan(1e-5);
    expect(Math.abs((unit[1] ?? 0) - 0.8)).toBeLessThan(1e-5);

    const lengthSquared = dot(unit, unit);
    expect(Math.abs(lengthSquared - 1.0)).toBeLessThan(1e-5);

    // High dimensions
    const highDim = new Float32Array(384);
    for (let i = 0; i < 384; i += 1) highDim[i] = (i % 7) - 3;
    const highUnit = normalize(highDim);
    const scalarUnit = scalarNormalize(highDim);

    for (let i = 0; i < 384; i += 1) {
      expect(Math.abs((highUnit[i] ?? 0) - (scalarUnit[i] ?? 0))).toBeLessThan(1e-5);
    }
    expect(Math.abs(dot(highUnit, highUnit) - 1.0)).toBeLessThan(1e-5);
  });

  test('normalize SIMD refuses zero or non-finite vectors with InvalidArgumentError', () => {
    expect(() => normalize(new Float32Array(5))).toThrow(InvalidArgumentError);
    expect(() => normalize(new Float32Array([Number.NaN, 1, 2]))).toThrow(InvalidArgumentError);
    expect(() => normalize(new Float32Array([Number.POSITIVE_INFINITY, 1]))).toThrow(
      InvalidArgumentError,
    );
  });

  test('batchScanTopK accurately ranks vectors directly in contiguous native memory', () => {
    const bridge = requireRustDense('test');

    const dims = 4;
    const numVectors = 5;
    const query = normalize(new Float32Array([1, 0, 0, 0]));

    const vectors = [
      new Float32Array([1, 0, 0, 0]),
      new Float32Array([0, 1, 0, 0]),
      new Float32Array([Math.SQRT1_2, Math.SQRT1_2, 0, 0]),
      new Float32Array([-1, 0, 0, 0]),
      normalize(new Float32Array([0.9, 0.1, 0, 0])),
    ];

    const buffer = new Uint8Array(numVectors * dims * 4);
    for (let i = 0; i < numVectors; i += 1) {
      const vec = vectors[i];
      if (vec) {
        buffer.set(new Uint8Array(vec.buffer), i * dims * 4);
      }
    }

    const top3 = bridge.batchScanTopK(query, buffer, dims, 3);
    expect(top3.length).toBe(3);
    expect(top3[0]?.index).toBe(0); // score 1.0
    expect(top3[1]?.index).toBe(4); // score ~0.99
    expect(top3[2]?.index).toBe(2); // score ~0.7071
    expect(top3[0]?.score).toBeGreaterThan(top3[1]?.score ?? 0);
    expect(top3[1]?.score).toBeGreaterThan(top3[2]?.score ?? 0);
  });

  test('batchDotProduct computes all scores in a single native SIMD pass', () => {
    const bridge = requireRustDense('test');

    const dims = 3;
    const query = new Float32Array([1, 2, 3]);
    const v1 = new Float32Array([2, 0, 1]); // 2*1 + 0*2 + 1*3 = 5
    const v2 = new Float32Array([0, 1, 1]); // 0*1 + 1*2 + 1*3 = 5
    const v3 = new Float32Array([1, 1, 1]); // 1*1 + 1*2 + 1*3 = 6

    const buffer = new Uint8Array(3 * dims * 4);
    buffer.set(new Uint8Array(v1.buffer), 0);
    buffer.set(new Uint8Array(v2.buffer), dims * 4);
    buffer.set(new Uint8Array(v3.buffer), 2 * dims * 4);

    const scores = bridge.batchDotProduct(query, buffer, dims);
    expect(scores.length).toBe(3);
    expect(Math.abs((scores[0] ?? 0) - 5)).toBeLessThan(1e-5);
    expect(Math.abs((scores[1] ?? 0) - 5)).toBeLessThan(1e-5);
    expect(Math.abs((scores[2] ?? 0) - 6)).toBeLessThan(1e-5);
  });

  test('without the addon every vector operation fails at once, saying how to build it', () => {
    const before = process.env.ANVESA_DISABLE_NATIVE;
    process.env.ANVESA_DISABLE_NATIVE = '1';
    try {
      expect(loadRustDense()).toBeNull();
      expect(() => dot(new Float32Array([1]), new Float32Array([1]))).toThrow(
        NativeDenseMissingError,
      );
      expect(() => normalize(new Float32Array([1, 2]))).toThrow(NativeDenseMissingError);
      let caught: unknown;
      try {
        requireRustDense('fuse rankings');
      } catch (failure) {
        caught = failure;
      }
      expect(caught).toBeInstanceOf(NativeDenseMissingError);
      expect((caught as NativeDenseMissingError).code).toBe('DENSE_NATIVE_MISSING');
      expect((caught as NativeDenseMissingError).hint).toContain('native:build');
    } finally {
      if (before === undefined) delete process.env.ANVESA_DISABLE_NATIVE;
      else process.env.ANVESA_DISABLE_NATIVE = before;
    }
  });
});
