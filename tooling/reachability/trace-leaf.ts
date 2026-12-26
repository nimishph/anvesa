/**
 * The runtime half of the reachability graph: run one leaf through the real CLI and report whether
 * it returned to the CLI loop, and if not, the stack of the failure.
 *
 * `runCli` turns a failure into a message and an exit code, which is all a user sees. Here each
 * command's `run` is wrapped first, so the failure is recorded with its stack (and its causes')
 * before that happens. Nothing else changes: options, the native preflight and the network audit
 * run as they do for anyone.
 *
 * Usage: bun trace-leaf.ts <argv...>. The last line of stdout is the report, after REPORT_MARK.
 */
import { runCli } from '../../cli/src/cli.ts';
import { REGISTRY } from '../../cli/src/cmd/registry.ts';
import type { Command } from '../../cli/src/cmd/shared/command.ts';
import { processEnvironment } from '../../cli/src/environment.ts';

export const REPORT_MARK = '@@reachability-report@@';

export interface Frame {
  readonly fn: string;
  readonly file: string;
  readonly line: number;
}

export interface CapturedFailure {
  readonly name: string;
  readonly code: string | undefined;
  readonly message: string;
  readonly frames: readonly Frame[];
}

export interface TraceReport {
  readonly exit: number;
  readonly ms: number;
  readonly instrumented: boolean;
  readonly failures: readonly CapturedFailure[];
}

/** `at fn (file:line:col)` and `at file:line:col`, as V8 and JavaScriptCore print them. */
function framesOf(stack: string | undefined): Frame[] {
  const frames: Frame[] = [];
  for (const line of (stack ?? '').split('\n')) {
    const match = /^\s*at (?:(.*?) \()?(.+?):(\d+):\d+\)?\s*$/.exec(line);
    if (!match) continue;
    frames.push({ fn: match[1] ?? '(anonymous)', file: match[2] ?? '', line: Number(match[3]) });
  }
  return frames;
}

function describe(failure: unknown): CapturedFailure[] {
  const out: CapturedFailure[] = [];
  for (let at: unknown = failure; at instanceof Error && out.length < 8; at = at.cause) {
    const code = (at as { code?: unknown }).code;
    out.push({
      name: at.name,
      code: typeof code === 'string' ? code : undefined,
      message: at.message,
      frames: framesOf(at.stack),
    });
  }
  return out;
}

let failures: CapturedFailure[] = [];
let instrumented = true;
for (const command of REGISTRY.commands) {
  const original = command.run.bind(command);
  const wrapped: Command['run'] = async (ctx, services) => {
    try {
      await original(ctx, services);
    } catch (failure) {
      failures = describe(failure);
      throw failure;
    }
  };
  try {
    (command as { run: Command['run'] }).run = wrapped;
  } catch (refused) {
    instrumented = false;
    process.stderr.write(`could not instrument ${command.id}: ${String(refused)}\n`);
  }
}

const started = performance.now();
const exit = await runCli(process.argv.slice(2), processEnvironment());
const report: TraceReport = {
  exit,
  ms: Math.round(performance.now() - started),
  instrumented,
  failures,
};
process.stdout.write(`\n${REPORT_MARK}${JSON.stringify(report)}\n`);
process.exitCode = exit;
