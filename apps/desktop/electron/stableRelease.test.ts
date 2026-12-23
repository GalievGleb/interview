import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { expect, it } from 'vitest';
import { requiresStableAccount } from './buildChannel';

function stableConfig(oauth = { googleOAuthClientId: 'synthetic-id', googleOAuthClientSecret: 'synthetic-secret' }) {
  const filename = path.resolve(__dirname, '../electron-builder.stable.cjs');
  const localRequire = createRequire(filename);
  const module = { exports: {} as any };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, process: { env: {} },
    require: (id: string) => id === './build/googleOAuthMetadata.cjs'
      ? { loadGoogleOAuthMetadata: () => oauth } : localRequire(id),
  });
  return module.exports;
}

it('requires sign-in for configured stable Windows and macOS accounts only', () => {
  expect(requiresStableAccount('stable', 'https://skill-cue.ru/account')).toBe(true);
  expect(requiresStableAccount('stable', '')).toBe(false);
  expect(requiresStableAccount('stable', null)).toBe(false);
  expect(requiresStableAccount('alpha', 'https://skill-cue.ru/account')).toBe(false);
  expect(requiresStableAccount('dev', 'https://skill-cue.ru/account')).toBe(false);
});

it('assembles stable Windows account metadata without changing the historical identity', () => {
  const config = stableConfig();
  expect(config.appId).toBe('com.interview.assistant');
  expect(config.productName).toBe('SkillCue');
  expect(config.extraMetadata.name).toBeUndefined();
  expect(config.extraMetadata.productName).toBeUndefined();
  expect(config.protocols[0].schemes).toEqual(['skillcue']);
  expect(config.extraMetadata.buildChannel).toBe('stable');
  expect(config.extraMetadata.accountApiUrl).toBe('https://skill-cue.ru/account');
  expect(Boolean(config.extraMetadata.googleOAuthClientId)).toBe(true);
  expect(Boolean(config.extraMetadata.googleOAuthClientSecret)).toBe(true);
  expect(config.publish.owner).toBe('adelinaa1997-a11y');
});

it('refuses a stable build without complete desktop OAuth metadata', () => {
  expect(() => stableConfig({ googleOAuthClientId: '', googleOAuthClientSecret: '' })).toThrow('complete Desktop OAuth');
});
