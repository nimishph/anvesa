/**
 * Reciprocal rank fusion: how results from several ranked lists become one.
 *
 * Each list ("lane") is ranked by its own score, and scores from different lanes (cosine
 * similarity, structural match order) are not comparable. Ranks are. An item's fused score is the
 * sum over lanes of `weight / (k + rank)`, so an item near the top of several lanes beats one at
 * the top of a single lane, and no lane's scale can drown another.
 */

import { type NapiLane, requireRustDense } from '@cntxt-labs/anvesa-dense';

/** The constant from the RRF paper; it damps the advantage of the very top ranks. */
export const DEFAULT_RRF_K = 60;

export interface Lane<T> {
  readonly name: string;
  /** How much this lane counts. 1 is neutral; 0 removes it. */
  readonly weight: number;
  /** Best first. `key` says which items are the same thing across lanes. */
  readonly hits: readonly { readonly key: string; readonly item: T; readonly score?: number }[];
}

export interface Contribution {
  readonly lane: string;
  /** 1-based position in that lane. */
  readonly rank: number;
  readonly weight: number;
  /** The lane's own score, when it has one. */
  readonly score: number | undefined;
}

export interface Fused<T> {
  readonly key: string;
  readonly item: T;
  /**
   * Reciprocal rank fusion score: position across lanes, not similarity. Two unrelated queries
   * can land the same top `score` if their best hit ranks first in as many lanes — it says "this
   * beat the others in this search," never "this is a good match." Compare items within one
   * result page with it; never compare it across queries, and never read it as a confidence level.
   */
  readonly score: number;
  /**
   * The strongest real similarity any lane reported for this item (e.g. a dense channel's cosine
   * score), or `undefined` when every lane that found it only ranks (structural has no such
   * score). This is the number to check for "is this actually relevant," since `score` cannot
   * answer that.
   */
  readonly bestScore: number | undefined;
  /** Which lanes found it and where: why it ranks where it does. */
  readonly foundBy: readonly Contribution[];
}

/**
 * Fused in the native addon (crates/anvesa-core): a lane counts an item once, at its best rank; ties
 * on `score` go to the higher `bestScore`, then to the key, so order is stable.
 */
export function fuse<T>(lanes: readonly Lane<T>[], k: number = DEFAULT_RRF_K): Fused<T>[] {
  const native = requireRustDense('fuse rankings');
  const items = new Map<string, T>();
  const nativeLanes: NapiLane[] = [];
  for (const lane of lanes) {
    if (lane.weight <= 0) continue;
    const hits: { key: string; score?: number }[] = [];
    for (const hit of lane.hits) {
      if (!items.has(hit.key)) items.set(hit.key, hit.item);
      hits.push({ key: hit.key, ...(hit.score !== undefined ? { score: hit.score } : {}) });
    }
    nativeLanes.push({ name: lane.name, weight: lane.weight, hits });
  }
  return native.fuseRankingsNative(nativeLanes, k).map((fused) => ({
    key: fused.key,
    item: items.get(fused.key) as T,
    score: fused.score,
    bestScore: fused.bestScore ?? undefined,
    foundBy: fused.foundBy.map((found) => ({
      lane: found.lane,
      rank: found.rank,
      weight: found.weight,
      score: found.score ?? undefined,
    })),
  }));
}
