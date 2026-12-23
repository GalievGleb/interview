// Offline package smoke: real ASAR, renderer, IPC and bundled Python backend,
// matching Electron runtime, temporary profile/port, no protocol registration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const require = createRequire(import.meta.url);
const { validateStablePackage } = require('../build/stableReleaseGate.cjs');
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resources = path.resolve(process.argv[2]);
const expectedVersion = process.argv[3] || JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8')).version;
const identity = validateStablePackage(resources, expectedVersion);
const archive = path.join(resources, 'app.asar');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-stable-smoke-'));
const output = path.resolve(desktop, `../../output/playwright/stable-${expectedVersion}`, path.basename(profile));
fs.mkdirSync(output, { recursive: true });
const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});
const bootstrap = path.join(profile, 'bootstrap.cjs');
fs.writeFileSync(bootstrap, `
const { app, session, shell } = require('electron');
const fs = require('node:fs');
app.setPath('appData', ${JSON.stringify(profile)});
app.setName('@interview/desktop');
Object.defineProperty(app, 'isPackaged', { get: () => true });
app.getAppPath = () => ${JSON.stringify(archive)};
app.getVersion = () => JSON.parse(fs.readFileSync(app.getAppPath() + '/package.json', 'utf8')).version;
Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(resources)} });
global.__stableSmokeProtocols = [];
app.setAsDefaultProtocolClient = protocol => { global.__stableSmokeProtocols.push(protocol); return true; };
global.__stableSmokeAppUserModelId = null;
const setModelId = app.setAppUserModelId.bind(app);
app.setAppUserModelId = id => { global.__stableSmokeAppUserModelId = id; setModelId(id); };
shell.openExternal = async () => { throw new Error('External navigation disabled in isolated smoke'); };
const originalFetch = global.fetch;
global.fetch = (input, init) => String(input).startsWith('http://127.0.0.1:${port}')
  ? originalFetch(input, init) : Promise.reject(new Error('External HTTP disabled in isolated smoke'));
app.whenReady().then(() => {
  const webRequest = session.defaultSession.webRequest;
  const registerHeaders = webRequest.onHeadersReceived.bind(webRequest);
  webRequest.onHeadersReceived = (...args) => {
    const index = args.length - 1;
    const listener = args[index];
    if (typeof listener === 'function') args[index] = (details, callback) => listener(details, result => {
      if (result.responseHeaders) for (const key of Object.keys(result.responseHeaders)) {
        if (key.toLowerCase() === 'content-security-policy') result.responseHeaders[key] =
          result.responseHeaders[key].map(value => value.replace('connect-src ', 'connect-src http://127.0.0.1:${port} '));
      }
      callback(result);
    });
    return registerHeaders(...args);
  };
  webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    if (!/^(?:https?|wss?):/i.test(details.url)) return callback({});
    const url = new URL(details.url);
    if (url.hostname === '127.0.0.1' && url.port === '${port}') return callback({});
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === '8000') {
      url.port = '${port}'; return callback({ redirectURL: url.toString() });
    }
    callback({ cancel: true });
  });
});
const { HhBrowserAssistant } = require(app.getAppPath() + '/dist-electron/hhBrowserAssistant.js');
HhBrowserAssistant.prototype.getApplicantResumes = async () => [];
HhBrowserAssistant.prototype.ensureBrowser = async () => { throw new Error('Browser disabled in isolated smoke'); };
const { autoUpdater } = require(app.getAppPath() + '/node_modules/electron-updater');
autoUpdater.checkForUpdates = async () => null;
require(app.getAppPath() + '/dist-electron/main.js');
`, 'utf8');

let app;
try {
  app = await electron.launch({
    executablePath: path.join(desktop, 'node_modules/electron/dist/electron.exe'), args: [bootstrap], cwd: desktop,
    env: { ...process.env, API_URL: `http://127.0.0.1:${port}`, SKILLCUE_GATEWAY_URL: '',
      PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring', OPENAI_API_KEY: '', OPENROUTER_API_KEY: '' },
    timeout: 30_000,
  });
  const runtime = await app.evaluate(({ app, powerMonitor }) => ({ version: app.getVersion(), userData: app.getPath('userData'), name: app.name,
    accountResumeListeners: powerMonitor.listenerCount('resume'),
    appUserModelId: global.__stableSmokeAppUserModelId, protocols: global.__stableSmokeProtocols }));
  assert.equal(runtime.version, expectedVersion);
  assert.ok(runtime.userData.startsWith(profile + path.sep), 'Refuse a real user profile');
  assert.equal(runtime.name, '@interview/desktop');
  assert.equal(runtime.appUserModelId, 'com.interview.assistant');
  assert.ok(runtime.protocols.includes('skillcue'));
  assert.equal(runtime.accountResumeListeners, 1, 'Packaged stable Windows must install account renewal on resume');
  const main = await app.firstWindow();
  const rendererErrors = [];
  main.on('pageerror', error => rendererErrors.push(error.message));
  await main.waitForLoadState('domcontentloaded');
  await main.waitForFunction(() => Boolean(window.electronAPI?.account?.getState));
  assert.equal(await main.evaluate(() => window.electronAPI.getBuildChannel()), 'stable');
  const account = await main.evaluate(() => window.electronAPI.account.getState());
  assert.equal(account.authenticated, false);
  await main.getByRole('button', { name: 'Продолжить с Google' }).first().waitFor({ timeout: 20_000 });
  await main.screenshot({ path: path.join(output, 'stable-google-gate.png') });
  await main.evaluate(() => window.electronAPI.overlay.show());
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .some(win => win.webContents.getURL().includes('#/overlay') && win.isVisible())), false);
  const token = await main.evaluate(() => window.electronAPI.getApiToken());
  let health;
  for (let attempt = 0; attempt < 40; attempt++) {
    health = await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok ? r.json() : null).catch(() => null);
    if (health) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.equal(health?.version, expectedVersion, 'The bundled backend must start with matching version');
  const status = await fetch(`http://127.0.0.1:${port}/license/status`, { headers: { 'X-SkillCue-Token': token } }).then(r => r.json());
  assert.equal(status.status, 'auth_required', 'Stable Windows must not expose a device Trial before sign-in');
  assert.equal(status.live_allowed, false);
  const rendererHealth = await main.evaluate(async () => (await fetch('http://127.0.0.1:8000/health')).json());
  assert.equal(rendererHealth.version, expectedVersion);
  assert.deepEqual(rendererErrors, []);
  const report = { identity, runtime, output, health, entitlement: { status: status.status, liveAllowed: status.live_allowed },
    rendererErrors, overlayBlockedBeforeSignIn: true, externalNetworkDisabled: true };
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { if (app) await app.close(); }
