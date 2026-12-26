/** Loads the native addon the way the CLI's preflight does; exits non-zero, saying why, if it cannot. */
import { requireRustDense } from '../../dense/src/index.ts';
import { requireRustSyntax } from '../../syntax/src/index.ts';

requireRustSyntax('load the addon');
requireRustDense('load the addon');
