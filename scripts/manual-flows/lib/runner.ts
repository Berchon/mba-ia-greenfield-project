import assert from 'node:assert/strict';

const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

export const IS_VERBOSE =
  process.argv.includes('--verbose') || process.env.FLOW_VERBOSE === '1';

export type StepOutcome = 'happy' | 'unhappy';

interface StepRecord {
  index: number;
  kind: StepOutcome;
  name: string;
  durationMs: number;
  passed: boolean;
  error?: string;
}

export class FlowRunner {
  readonly title: string;
  private readonly steps: StepRecord[] = [];
  private readonly startedAt = Date.now();

  constructor(title: string) {
    this.title = title;
  }

  printHeader(): void {
    console.log('');
    console.log(
      `${COLORS.bold}${COLORS.cyan}============================================================${COLORS.reset}`,
    );
    console.log(`${COLORS.bold}${COLORS.cyan}  FLOW: ${this.title}${COLORS.reset}`);
    console.log(
      `${COLORS.bold}${COLORS.cyan}============================================================${COLORS.reset}`,
    );
  }

  async step(
    kind: StepOutcome,
    name: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const index = this.steps.length + 1;
    const tag =
      kind === 'happy'
        ? `${COLORS.green}[HAPPY]${COLORS.reset}`
        : `${COLORS.yellow}[UNHAPPY]${COLORS.reset}`;
    const t0 = Date.now();
    try {
      await fn();
      const durationMs = Date.now() - t0;
      this.steps.push({ index, kind, name, durationMs, passed: true });
      console.log(
        `  ${COLORS.green}PASS${COLORS.reset} ${tag} #${String(index).padStart(2, '0')} ${name} ${COLORS.dim}(${durationMs}ms)${COLORS.reset}`,
      );
    } catch (err: unknown) {
      const durationMs = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      this.steps.push({
        index,
        kind,
        name,
        durationMs,
        passed: false,
        error: message,
      });
      console.error(
        `  ${COLORS.red}FAIL${COLORS.reset} ${tag} #${String(index).padStart(2, '0')} ${name} ${COLORS.dim}(${durationMs}ms)${COLORS.reset}`,
      );
      console.error(`       ${COLORS.red}${message}${COLORS.reset}`);
      throw err;
    }
  }

  info(message: string): void {
    if (IS_VERBOSE) {
      console.log(`       ${COLORS.dim}${message}${COLORS.reset}`);
    }
  }

  printSummary(): void {
    const totalMs = Date.now() - this.startedAt;
    const passed = this.steps.filter((s) => s.passed).length;
    const happyCount = this.steps.filter((s) => s.kind === 'happy').length;
    const unhappyCount = this.steps.filter((s) => s.kind === 'unhappy').length;
    console.log('');
    console.log(
      `${COLORS.bold}${COLORS.green}SUMMARY: ${passed}/${this.steps.length} steps passed${COLORS.reset} ` +
        `${COLORS.dim}(${happyCount} happy, ${unhappyCount} unhappy, ${totalMs}ms)${COLORS.reset}`,
    );
  }
}

export function assertStatus(
  actual: number,
  expected: number,
  context: string,
  body?: unknown,
): void {
  if (actual !== expected) {
    const renderedBody =
      body === undefined
        ? ''
        : ` | body=${typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body)}`;
    assert.fail(
      `${context}: expected HTTP ${expected}, got ${actual}${renderedBody}`,
    );
  }
}

export function assertCondition(condition: unknown, message: string): asserts condition {
  assert.ok(condition, message);
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runFlowMain(
  title: string,
  fn: (runner: FlowRunner) => Promise<void>,
): Promise<void> {
  const runner = new FlowRunner(title);
  runner.printHeader();
  try {
    await fn(runner);
    runner.printSummary();
  } catch {
    console.error(
      `\n${COLORS.bold}${COLORS.red}FLOW FAILED: ${title}${COLORS.reset}`,
    );
    process.exitCode = 1;
  }
}
