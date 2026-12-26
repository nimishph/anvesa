import { requireRustDense } from '@cntxt-labs/anvesa-dense';
import { requireRustSyntax } from '@cntxt-labs/anvesa-syntax';

/**
 * Throws `SYNTAX_NATIVE_MISSING` or `DENSE_NATIVE_MISSING` unless the native addon is loaded.
 * Parsing, vector math and rank fusion have no other implementation, so a command checks this
 * before it opens anything: without the addon it would only fail later, partway through.
 */
export function requireNativeAddon(operation: string): void {
  requireRustSyntax(operation);
  requireRustDense(operation);
}
