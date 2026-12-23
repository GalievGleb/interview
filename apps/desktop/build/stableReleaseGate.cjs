const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

function validateStablePackage(resources, expectedVersion) {
  const builderRequire = createRequire(require.resolve('electron-builder'));
  const libRequire = createRequire(builderRequire.resolve('app-builder-lib'));
  const asar = libRequire('@electron/asar');
  const archive = path.join(resources, 'app.asar');
  asar.uncacheAll();
  const metadata = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
  assert.equal(metadata.name, '@interview/desktop', 'Keep the historical stable package/profile identity');
  // Introducing productName here would change Electron default app.name and
  // therefore userData for installations whose package previously omitted it.
  assert.equal(metadata.productName, undefined, 'Keep the historical Electron profile name');
  assert.match(metadata.version, /^\d+\.\d+\.\d+$/, 'Stable version must not be a prerelease');
  assert.equal(metadata.version, expectedVersion, 'Packaged version differs from release version');
  assert.equal(metadata.buildChannel, 'stable', 'Stable runtime channel required');
  assert.ok(metadata.accountApiUrl?.startsWith('https://'), 'Stable account service required');
  assert.ok(metadata.googleOAuthClientId && metadata.googleOAuthClientSecret, 'Complete desktop OAuth metadata required');
  const feed = fs.readFileSync(path.join(resources, 'app-update.yml'), 'utf8');
  assert.match(feed, /^provider: github\s*$/m, 'GitHub updater required');
  assert.match(feed, /^owner: adelinaa1997-a11y\s*$/m, 'Canonical public owner required');
  assert.match(feed, /^repo: SkillCue\s*$/m, 'Canonical public repository required');
  assert.doesNotMatch(feed, /^channel:\s*(?!latest\s*$).+/m, 'Prerelease update channels forbidden');
  assert.ok(fs.existsSync(path.join(resources, 'backend', 'skillcue-backend.exe')), 'Bundled Windows backend required');
  return { version: metadata.version, productName: metadata.productName, buildChannel: metadata.buildChannel };
}
module.exports = { validateStablePackage };

if (require.main === module) {
  const [resources, version] = process.argv.slice(2);
  if (!resources || !version) throw new Error('Usage: node build/stableReleaseGate.cjs <resources> <version>');
  console.log(JSON.stringify(validateStablePackage(path.resolve(resources), version)));
}
