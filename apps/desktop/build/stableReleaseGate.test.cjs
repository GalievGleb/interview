const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const builderRequire = createRequire(require.resolve('electron-builder'));
const libRequire = createRequire(builderRequire.resolve('app-builder-lib'));
const asar = libRequire('@electron/asar');

// Real ASAR fixtures catch gates which inspect source config instead of output.
test('stable gate rejects Alpha identity, prerelease, channel, feed and missing account metadata in packaged output', async () => {
  const { validateStablePackage } = require('./stableReleaseGate.cjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-gate-'));
  try {
    for (const mutation of [null, { name: 'skillcue-alpha' }, { productName: 'SkillCue Alpha' }, { version: '0.1.17-alpha.g12345678' },
      { buildChannel: 'alpha' }, { googleOAuthClientId: '' }]) {
      const source = path.join(temp, 'source');
      const resources = path.join(temp, 'resources');
      fs.mkdirSync(source, { recursive: true });
      fs.mkdirSync(path.join(resources, 'backend'), { recursive: true });
      fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({
        name: '@interview/desktop', version: '0.1.17', buildChannel: 'stable',
        accountApiUrl: 'https://skill-cue.ru/account', googleOAuthClientId: 'synthetic-id',
        googleOAuthClientSecret: 'synthetic-secret', ...mutation,
      }));
      fs.writeFileSync(path.join(resources, 'backend', 'skillcue-backend.exe'), 'fixture');
      fs.writeFileSync(path.join(resources, 'app-update.yml'), 'provider: github\nowner: adelinaa1997-a11y\nrepo: SkillCue\n');
      await asar.createPackage(source, path.join(resources, 'app.asar'));
      if (mutation) assert.throws(() => validateStablePackage(resources, '0.1.17'));
      else {
        assert.doesNotThrow(() => validateStablePackage(resources, '0.1.17'));
        for (const feed of [
          'provider: github\nowner: GalievGleb\nrepo: SkillCue\n',
          'provider: github\nowner: adelinaa1997-a11y\nrepo: SkillCue\nchannel: alpha\n',
        ]) {
          fs.writeFileSync(path.join(resources, 'app-update.yml'), feed);
          assert.throws(() => validateStablePackage(resources, '0.1.17'));
        }
      }
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
