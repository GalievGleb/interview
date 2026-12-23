import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { expect, it } from 'vitest';

it('packages a working account endpoint without requiring a shell variable', () => {
  const filename = path.resolve(__dirname, '../electron-builder.alpha.cjs');
  const realRequire = createRequire(filename);
  const module = { exports: {} as { publish?: unknown; extraMetadata?: { accountApiUrl?: string; version?: string; buildChannel?: string } } };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module,
    __dirname: path.dirname(filename),
    process: { env: { GITHUB_SHA: '123456789' } },
    require: (id: string) => id === './build/googleOAuthMetadata.cjs'
      ? { loadGoogleOAuthMetadata: () => ({ googleOAuthClientId: 'test', googleOAuthClientSecret: 'test' }) }
      : id === './package.json'
        ? { ...realRequire(id), version: '0.1.16' }
        : realRequire(id),
  });
  expect(module.exports.extraMetadata?.accountApiUrl).toBe('https://skill-cue.ru/account');
  expect(module.exports.extraMetadata?.version).toBe('0.1.16-alpha.g12345678');
  expect(module.exports.extraMetadata?.buildChannel).toBe('alpha');
  expect(module.exports.publish).toBeNull();
});
