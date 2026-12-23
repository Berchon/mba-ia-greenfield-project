import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/runner.ts';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FLOWS = [
  '01-auth-lifecycle.ts',
  '02-password-reset.ts',
  '03-video-upload-and-playback.ts',
  '04-video-failures-and-abort.ts',
];

const parsedCooldown = Number(process.env.FLOW_COOLDOWN_SECONDS ?? '20');
const cooldownSeconds =
  Number.isFinite(parsedCooldown) && parsedCooldown >= 0 ? parsedCooldown : 20;

const extraArgs = process.argv.slice(2);
const results: Array<{ file: string; ok: boolean; durationMs: number }> = [];

for (let i = 0; i < FLOWS.length; i++) {
  const file = FLOWS[i];
  const fullPath = path.join(DIR, file);
  const t0 = Date.now();
  const child = spawnSync(process.execPath, [fullPath, ...extraArgs], {
    stdio: 'inherit',
    env: {
      ...process.env,
      FLOW_AUTO_WAIT_429: process.env.FLOW_AUTO_WAIT_429 ?? '1',
    },
  });
  const ok = child.status === 0;
  results.push({ file, ok, durationMs: Date.now() - t0 });

  if (!ok) {
    break;
  }

  if (i < FLOWS.length - 1 && cooldownSeconds > 0) {
    console.log(
      `\n[cooldown] Waiting ${cooldownSeconds}s before next flow to stay within NestJS 10 req/min ThrottlerGuard...`,
    );
    await sleep(cooldownSeconds * 1000);
  }
}

console.log('\n============================================================');
console.log('  MANUAL FLOWS SUITE SUMMARY');
console.log('============================================================');
for (const r of results) {
  const badge = r.ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  ${badge}  ${r.file} (${r.durationMs}ms)`);
}

if (results.some((r) => !r.ok) || results.length !== FLOWS.length) {
  process.exitCode = 1;
}
