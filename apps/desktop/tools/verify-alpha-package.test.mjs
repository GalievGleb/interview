import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('rejects an unsupported smoke channel before launching Electron', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./verify-alpha-package.mjs', import.meta.url))], {
    env: { ...process.env, SKILLCUE_SMOKE_CHANNEL: 'dev', SKILLCUE_SMOKE_RESOURCES: 'missing-smoke-resources' },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Smoke channel must be alpha or stable/);
});
