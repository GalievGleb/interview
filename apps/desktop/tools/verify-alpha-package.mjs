// Exercise the built ASAR with its matching Electron runtime and real packaged
// Python backend. The harness isolates appData explicitly (APPDATA alone does
// not do that on Windows). External account HTTP and native screen pixels are
// faked; window lifecycle, IPC and the bundled backend remain real.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { createOverlayFixture, overlayBootstrap, verifyOverlayPackage } from './verify-alpha-overlay.mjs';
import { verifyPackagedReport } from './verify-alpha-report.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const smokeChannel = process.env.SKILLCUE_SMOKE_CHANNEL || 'alpha';
assert.ok(['alpha', 'stable'].includes(smokeChannel), 'Smoke channel must be alpha or stable');
const compiledApiPort = smokeChannel === 'stable' ? '8000' : '8002';
const resources = process.env.SKILLCUE_SMOKE_RESOURCES
  ? path.resolve(process.env.SKILLCUE_SMOKE_RESOURCES)
  : path.join(desktop, smokeChannel === 'stable' ? 'release' : 'release-alpha', 'win-unpacked', 'resources');
const archive = path.join(resources, 'app.asar');
const expectedVersion = process.env.SKILLCUE_SMOKE_VERSION || (smokeChannel === 'stable'
  ? JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8')).version
  : '0.1.16-alpha.g41eb9449.r4');
const overlayOnly = process.env.SKILLCUE_SMOKE_OVERLAY === '1';
const pythonDelivery = process.env.SKILLCUE_SMOKE_PYTHON === '1';
const reportOnly = process.env.SKILLCUE_SMOKE_REPORT_ONLY === '1';
assert.ok(!(overlayOnly && reportOnly), 'Choose one isolated smoke mode');
assert.ok(fs.existsSync(archive), `Build Windows ${smokeChannel} before running package smoke`);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), `skillcue-${smokeChannel}-package-`));
const output = path.resolve(desktop, overlayOnly
  ? `../../output/playwright/${smokeChannel}-016-overlay`
  : `../../output/playwright/${smokeChannel}-016-round4`, path.basename(profile));
fs.mkdirSync(output, { recursive: true });
const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});
const bootstrap = path.join(profile, 'bootstrap.cjs');
const overlayFixture = overlayOnly ? await createOverlayFixture(port) : null;
const rendererPort = overlayFixture?.port ?? port;
fs.writeFileSync(bootstrap, `
const { app, desktopCapturer, nativeImage, session, ipcMain } = require('electron');
const fs = require('node:fs');
app.setPath('appData', ${JSON.stringify(profile)});
Object.defineProperty(app, 'isPackaged', { get: () => true });
app.getAppPath = () => ${JSON.stringify(archive)};
app.getVersion = () => JSON.parse(fs.readFileSync(app.getAppPath() + '/package.json', 'utf8')).version;
Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(resources)} });
// The renderer has a build-time API origin, while this harness gives the main
// process/backend a random port. Redirect BEFORE transport so renderer requests
// exercise the isolated backend and can never reach the user's compiled API port.
// Fonts/images and every other network origin remain blocked.
global.__alphaSmokeBlockedNetworkRequests = 0;
global.__alphaSmokeRedirectedApiRequests = 0;
app.whenReady().then(() => {
  // Preserve the production CSP, adding only this run's random loopback origin.
  // Otherwise Chromium correctly refuses the redirect's destination. This
  // wrapper lives only in the generated fixture, never in the distributed app.
  const webRequest = session.defaultSession.webRequest;
  const registerHeaders = webRequest.onHeadersReceived.bind(webRequest);
  webRequest.onHeadersReceived = (...args) => {
    const listenerIndex = args.length - 1;
    const listener = args[listenerIndex];
    if (typeof listener === 'function') args[listenerIndex] = (details, callback) => listener(details, result => {
      const headers = result.responseHeaders;
      if (headers) for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-security-policy') {
          headers[key] = headers[key].map(value => value.replace('connect-src ', 'connect-src http://127.0.0.1:${rendererPort} '));
        }
      }
      callback(result);
    });
    return registerHeaders(...args);
  };
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    if (!/^(?:https?|wss?):/i.test(details.url)) return callback({});
    const url = new URL(details.url);
    if (url.hostname === '127.0.0.1' && url.port === '${rendererPort}') return callback({});
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === '${compiledApiPort}') {
      url.port = '${rendererPort}';
      global.__alphaSmokeRedirectedApiRequests += 1;
      return callback({ redirectURL: url.toString() });
    }
    global.__alphaSmokeBlockedNetworkRequests += 1;
    callback({ cancel: true });
  });
});
// Do not replace the user's installed protocol handler during smoke checks.
app.setAsDefaultProtocolClient = () => true;
// Never photograph the user's desktop. Only the native capture boundary is fake.
const fixtureSize = ${overlayOnly ? '{ width: 1920, height: 1080 }' : '{ width: 32, height: 32 }'};
const image = nativeImage.createFromBitmap(Buffer.alloc(fixtureSize.width * fixtureSize.height * 4, 180), fixtureSize);
const sources = () => [{ id: 'screen:smoke', name: 'Offline fixture', thumbnail: image }];
global.__alphaSmokeCaptureCalls = 0;
global.__alphaSmokeCaptureMode = 'success';
global.__alphaSmokeResolveCapture = null;
desktopCapturer.getSources = () => {
  global.__alphaSmokeCaptureCalls += 1;
  if (global.__alphaSmokeCaptureMode === 'defer') {
    return new Promise(resolve => { global.__alphaSmokeResolveCapture = () => resolve(sources()); });
  }
  return Promise.resolve(sources());
};
const originalFetch = global.fetch;
const user = { id: 'smoke-user', email: 'alpha-smoke@example.test', displayName: 'Alpha smoke', avatarUrl: null };
const subscription = { plan: null, status: 'EXPIRED', currentPeriodEnd: null, sttMinutesUsed: 0, llmTokensUsed: 0, limits: null };
const auth = (n) => ({ user, subscription, tokens: { accessToken: 'access-' + n, refreshToken: 'refresh-' + n } });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
global.__alphaSmokeExpired = false;
let serverRefresh = 'refresh-1';
global.fetch = async (input, init = {}) => {
  const url = String(input);
  if (!url.startsWith('https://alpha-smoke.invalid/')) return originalFetch(input, init);
  if (url.endsWith('/auth/login')) return json(auth(1));
  if (url.endsWith('/auth/logout')) throw new TypeError('Smoke: offline logout');
  if (url.endsWith('/auth/refresh')) {
    if (JSON.parse(init.body).refreshToken !== serverRefresh) return json({ code: 'SESSION_INVALID' }, 401);
    serverRefresh = 'refresh-2';
    return json(auth(2));
  }
  if (global.__alphaSmokeExpired && new Headers(init.headers).get('Authorization') !== 'Bearer access-2') {
    return json({ code: 'TOKEN_EXPIRED' }, 401);
  }
  if (url.endsWith('/subscriptions/license')) return json({ active: false, key: null, expiresAt: null });
  if (url.endsWith('/users/me')) return json(user);
  if (url.endsWith('/subscriptions/me')) return json(subscription);
  if (url.endsWith('/auth/devices')) return json([]);
  throw new Error('Unexpected account request in package smoke');
};
// Resume discovery on Home can launch a separate Chrome process, outside the
// Electron session's webRequest guard. Keep that unrelated service offline.
const { HhBrowserAssistant } = require(app.getAppPath() + '/dist-electron/hhBrowserAssistant.js');
global.__alphaSmokeResumeLookupCalls = 0;
global.__alphaSmokeResumeLookupMode = 'instant';
global.__alphaSmokeResumeLookupPending = 0;
global.__alphaSmokeReleaseResumeLookup = null;
global.__alphaSmokeUnexpectedBrowserCalls = 0;
HhBrowserAssistant.prototype.getApplicantResumes = async function () {
  global.__alphaSmokeResumeLookupCalls += 1;
  if (global.__alphaSmokeResumeLookupMode !== 'defer') return [];
  global.__alphaSmokeResumeLookupPending += 1;
  return new Promise(resolve => {
    global.__alphaSmokeReleaseResumeLookup = () => {
      global.__alphaSmokeResumeLookupPending -= 1;
      global.__alphaSmokeReleaseResumeLookup = null;
      resolve([]);
    };
  });
};
HhBrowserAssistant.prototype.ensureBrowser = async function () {
  global.__alphaSmokeUnexpectedBrowserCalls += 1;
  throw new Error('HH native browser is disabled in the isolated package fixture');
};
// Observe the real registered store handlers; do not bypass their production
// coordinator. Waiting for quiescence is an explicit precondition, not a retry.
global.__alphaSmokePendingStoreIpc = new Map();
let storeRequestId = 0;
const registerIpcHandler = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => registerIpcHandler(channel, async (...args) => {
  if (channel === 'overlay:liveState' && args[1] === false) {
    // The overlay's mount effect invalidates pending capture epochs. Preserve
    // the real IPC, and expose completion so this fixture cannot race mount.
    const result = await listener(...args);
    global.__alphaSmokeOverlayInitialized = true;
    return result;
  }
  const tracked = channel.startsWith('hh-assistant:') || channel.startsWith('hh-chat:') ||
    channel.startsWith('interview-calendar:') || channel === 'keybinds:setToggleOverlay';
  if (!tracked) return listener(...args);
  const requestId = ++storeRequestId;
  global.__alphaSmokePendingStoreIpc.set(requestId, channel);
  try { return await listener(...args); }
  finally { global.__alphaSmokePendingStoreIpc.delete(requestId); }
});
${overlayOnly ? overlayBootstrap : ''}
// Keep real broker/discovery; the offline fixture must not write a Chrome
// native-host manifest or touch the user's Windows registry.
const browserTaskBridge = require(app.getAppPath() + '/dist-electron/browserTaskBridge.js');
browserTaskBridge.prepareAlphaNativeHost = () => 'unavailable';
require(app.getAppPath() + '/dist-electron/main.js');
`, 'utf8');

let app;
try {
  app = await electron.launch({
    executablePath: path.join(desktop, 'node_modules/electron/dist/electron.exe'),
    args: [bootstrap],
    cwd: desktop,
    env: {
      ...process.env,
      API_URL: `http://127.0.0.1:${port}`,
      SKILLCUE_ACCOUNT_API_URL: 'https://alpha-smoke.invalid',
      SKILLCUE_GATEWAY_URL: '',
      // A temporary profile does not isolate the operating system's keyring.
      // Disable it explicitly so synthetic document tests cannot spend credits.
      PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring',
      OPENAI_API_KEY: '',
      OPENROUTER_API_KEY: '',
    },
    timeout: 30_000,
  });
  const identity = await app.evaluate(({ app }) => ({
    version: app.getVersion(), userData: app.getPath('userData'), packaged: app.isPackaged,
  }));
  assert.equal(identity.packaged, true);
  assert.equal(identity.version, expectedVersion, 'Refuse to validate a stale packaged application');
  assert.ok(identity.userData.startsWith(profile + path.sep), 'Refuse to test a real user profile');
  const main = await app.firstWindow();
  await main.waitForLoadState('domcontentloaded');
  main.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
      console.error(`Smoke CSP: ${message.text()}`);
    }
  });
  const errors = [];
  main.on('pageerror', (error) => errors.push(error.message));
  await main.waitForFunction(() => Boolean(window.electronAPI?.account?.getState));
  identity.channel = await main.evaluate(() => window.electronAPI.getBuildChannel());
  assert.equal(identity.channel, smokeChannel,
    'Verify the actual packaged channel; never spoof it');
  assert.equal((await main.evaluate(() => window.electronAPI.account.getState())).authenticated, false);
  await main.evaluate(() => window.electronAPI.overlay.show());
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .some((win) => win.webContents.getURL().includes('#/overlay') && win.isVisible())), false);
  await main.getByRole('button', { name: 'Продолжить с Google' }).first().waitFor({ timeout: 20_000 });
  await main.screenshot({ path: path.join(output, 'google-gate.png') });

  const apiToken = await main.evaluate(() => window.electronAPI.getApiToken());
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    ready = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(ready, true, 'Packaged Python backend must become ready');
  const rendererRequest = (route, method = 'GET', body) => main.evaluate(async ({ route, method, body, compiledApiPort }) => {
    const response = await fetch(`http://127.0.0.1:${compiledApiPort}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-SkillCue-Token': await window.electronAPI.getApiToken() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  }, { route, method, body, compiledApiPort });
  assert.equal((await rendererRequest('/health')).status, 200,
    'Renderer must reach the isolated packaged backend through its compiled API origin');
  const localRequest = async (route, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-SkillCue-Token': apiToken },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.ok, true, `Isolated local endpoint ${route}: ${response.status}`);
    return response.json();
  };
  if (overlayOnly) {
    await verifyOverlayPackage({ app, main, output, identity, fixture: overlayFixture, rendererErrors: errors, pythonDelivery });
  } else if (reportOnly) {
    assert.equal((await main.evaluate(() => window.electronAPI.account.login('alpha-smoke@example.test', 'test-only'))).authenticated, true);
    console.log(JSON.stringify(await verifyPackagedReport({ app, main, localRequest, output, identity }), null, 2));
    assert.deepEqual(errors, [], 'Packaged report renderer must not throw');
  } else {
  const calendarHistory = await main.evaluate(async () => {
    const calendar = window.electronAPI.interviewCalendar;
    const now = Date.now();
    const base = { negotiationKey: 'package-smoke-negotiation', vacancyTitle: 'Offline fixture',
      companyName: 'Offline fixture', status: 'confirmed', source: 'hh' };
    const first = await calendar.upsertEvent({ ...base, type: 'hr', sessionId: 'smoke-completed',
      startAt: new Date(now - 3_600_000).toISOString(), endAt: new Date(now - 1_800_000).toISOString(),
      completedAt: new Date(now - 1_800_000).toISOString() });
    const previous = first.events.find((event) => event.negotiationKey === base.negotiationKey);
    const second = await calendar.upsertEvent({ ...base, type: 'technical',
      startAt: new Date(now + 86_400_000).toISOString(), endAt: new Date(now + 90_000_000).toISOString() });
    const events = second.events.filter((event) => event.negotiationKey === base.negotiationKey);
    for (const event of events) await calendar.removeEvent(event.id);
    return { previous, events };
  });
  assert.equal(calendarHistory.events.length, 2, 'A later interview stage must retain completed history');
  assert.deepEqual(calendarHistory.events.find((event) => event.id === calendarHistory.previous.id), calendarHistory.previous);
  const nextStage = calendarHistory.events.find((event) => event.id !== calendarHistory.previous.id);
  assert.equal(nextStage.sessionId, undefined);
  assert.equal(nextStage.completedAt, undefined);
  assert.equal(nextStage.journeyId, calendarHistory.previous.journeyId);
  const noteText = 'alphasmokefixture document retrieval without provider credentials';
  const note = await rendererRequest('/documents/text', 'POST', {
    kind: 'notes', title: 'Isolated package fixture', text: noteText,
  });
  assert.equal(note.status, 200, 'Renderer redirect must preserve POST method and JSON body');
  assert.equal(note.data.chunks, 1);
  const foundNote = await rendererRequest('/documents/search', 'POST', {
    query: 'alphasmokefixture', kinds: ['notes'], top_k: 5,
  });
  assert.equal(foundNote.status, 200);
  assert.deepEqual(foundNote.data.results.map((row) => row.text), [noteText]);
  assert.equal((await rendererRequest(`/documents/${note.data.id}`, 'DELETE')).status, 200);
  assert.deepEqual((await rendererRequest('/documents/search', 'POST', {
    query: 'alphasmokefixture', kinds: ['notes'], top_k: 5,
  })).data.results, []);
  const historyId = 'package-smoke-history';
  const historyRow = (updatedAt, answer) => ({
    id: historyId, status: 'completed', startedAt: 1_000, updatedAt,
    payload: { id: historyId, status: 'completed', startedAt: 1_000, answer },
  });
  await localRequest(`/mock-sessions/${historyId}`, 'PUT', historyRow(20, 'newer answer'));
  await localRequest(`/mock-sessions/${historyId}`, 'PUT', historyRow(10, 'obsolete answer'));
  const history = await localRequest('/mock-sessions');
  assert.equal(history.sessions.find((row) => row.id === historyId)?.payload.answer, 'newer answer',
    'Packaged backend must reject a delayed obsolete practice save');
  await localRequest(`/mock-sessions/${historyId}`, 'DELETE');
  assert.equal((await localRequest('/mock-sessions')).sessions.some((row) => row.id === historyId), false);
  const refused = await fetch(`http://127.0.0.1:${port}/chat/screen/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SkillCue-Token': apiToken },
    body: JSON.stringify({ image: 'data:image/jpeg;base64,dGVzdA==', question: 'Test', structured_screen: true, taskAction: 'new' }),
  });
  assert.equal(refused.status, 401, 'Anonymous Alpha must not spend model tokens');
  assert.equal((await refused.json()).error.code, 'account_auth_required');

  assert.equal((await main.evaluate(() => window.electronAPI.account.login('alpha-smoke@example.test', 'test-only'))).authenticated, true);
  const reportGate = await verifyPackagedReport({ app, main, localRequest, output, identity });
  await main.evaluate(() => {
    localStorage.setItem('skillcue.vacancyReview.sessions.v1', JSON.stringify([
      null, 'malformed', { id: 'bad-cache-row', status: 'completed', startedAt: 1 },
      {
        id: 'bad-report-row', vacancyAnalysisId: 'smoke-analysis',
        vacancyAnalysis: {
          id: 'smoke-analysis', vacancyText: 'Build a reliable desktop application.',
          targetRole: 'Desktop Engineer', seniorityLevel: 'middle', language: 'ru',
          extractedRequirements: [], optionalSkills: [], interviewTopics: [], projectQuestions: [],
          riskAreas: [], hasResume: false, hasLegend: false, createdAt: 900,
        },
        status: 'completed', startedAt: 1_000, questions: [], answers: [], currentIndex: 0,
        report: {
          overallScore: { bad: true }, status: 'ready', topicScores: [], strengths: [],
          weakAreas: [], criticalGaps: [], nextPracticePlan: [], generatedAt: 1_000,
        },
      },
    ]));
    window.location.hash = '#/practice';
  });
  await main.getByRole('heading', { name: 'Тренировка ответов', exact: true }).waitFor({ timeout: 10_000 });
  await main.screenshot({ path: path.join(output, 'practice-malformed-cache.png') });
  await main.evaluate(() => {
    localStorage.removeItem('skillcue.vacancyReview.sessions.v1');
    window.location.hash = '#/';
  });
  await main.evaluate(() => window.electronAPI.overlay.show());
  const overlayVisible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .some((win) => win.webContents.getURL().includes('#/overlay') && win.isVisible()));
  const waitUntil = async (predicate, label) => {
    const deadline = Date.now() + 15_000;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, label);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await waitUntil(overlayVisible, 'Authenticated overlay must become visible');
  await waitUntil(() => app.evaluate(() => globalThis.__alphaSmokeOverlayInitialized === true),
    'Overlay must finish its initial inactive-state IPC before native capture checks');
  for (let pass = 0; pass < 3; pass += 1) {
    const result = await main.evaluate(() => window.electronAPI.overlay.captureScreen());
    assert.match(result, /^data:image\/jpeg;base64,/);
    assert.equal(await overlayVisible(), true, 'Every capture must restore the real overlay');
  }
  await app.evaluate(() => { globalThis.__alphaSmokeCaptureMode = 'defer'; });
  const stalled = main.evaluate(() => window.electronAPI.overlay.captureScreen());
  await waitUntil(() => app.evaluate(() => globalThis.__alphaSmokeCaptureCalls === 4), 'Stalled capture must start');
  assert.equal(await overlayVisible(), false);
  assert.equal(await stalled, '', 'Native timeout must terminate instead of blocking the queue');
  assert.equal(await overlayVisible(), true, 'Native timeout must restore the overlay');
  await app.evaluate(() => { globalThis.__alphaSmokeCaptureMode = 'success'; });
  assert.match(await main.evaluate(() => window.electronAPI.overlay.captureScreen()), /^data:image\/jpeg;base64,/);
  // Dismiss explicitly while the next native operation owns a hidden overlay.
  await app.evaluate(() => {
    globalThis.__alphaSmokeResolveCapture();
    globalThis.__alphaSmokeCaptureMode = 'defer';
  });
  const dismissed = main.evaluate(() => window.electronAPI.overlay.captureScreen());
  await waitUntil(() => app.evaluate(() => globalThis.__alphaSmokeCaptureCalls === 6), 'Dismissal capture must start');
  await main.evaluate(() => window.electronAPI.overlay.hide());
  await app.evaluate(() => { globalThis.__alphaSmokeResolveCapture(); });
  assert.match(await dismissed, /^data:image\/jpeg;base64,/);
  assert.equal(await overlayVisible(), false, 'Capture completion must respect explicit dismissal');
  await app.evaluate(() => { globalThis.__alphaSmokeExpired = true; });
  assert.equal((await main.evaluate(() => window.electronAPI.account.refresh())).authenticated, true);
  assert.equal((await main.evaluate(() => window.electronAPI.account.logout())).authenticated, false);
  assert.equal((await main.evaluate(() => window.electronAPI.account.getState())).authenticated, false);
  await localRequest('/documents/profile-pack', 'PUT', { content: 'Synthetic private biography for local content deletion verification only.' });
  await localRequest(`/mock-sessions/${historyId}`, 'PUT', historyRow(30, 'private practice content'));
  assert.equal((await localRequest('/data', 'DELETE')).deleted, true);
  assert.equal((await localRequest('/documents/profile-pack')).content, '', 'Content wipe must remove cached biography');
  assert.deepEqual((await localRequest('/mock-sessions')).sessions, [], 'Content wipe must remove practice history');

  // Backup checks use real dialogs' IPC boundary, coordinator, process lifecycle,
  // file archive and SettingsPage. Only native pickers and OS relaunch are fake.
  const backupPath = path.join(profile, 'isolated.skillcue-backup');
  const backendUp = () => fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(700) })
    .then((response) => response.ok).catch(() => false);
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, backupPath);
  const savedBiography = 'Synthetic biography captured inside the isolated backup archive.';
  const laterBiography = 'Synthetic newer biography that a failed restore must leave untouched.';
  await localRequest('/documents/profile-pack', 'PUT', { content: savedBiography });
  await main.evaluate(() => { window.location.hash = '#/settings?tab=account'; });
  const backupCard = main.locator('.sc-card').filter({
    has: main.getByRole('heading', { name: 'Резервная копия', exact: true }),
  });
  await backupCard.waitFor();
  const waitForStoreIdle = () => waitUntil(() => app.evaluate(() =>
    globalThis.__alphaSmokePendingStoreIpc.size === 0), 'Store IPC must settle before a backup transaction');
  await waitForStoreIdle();
  // Prove the real busy guard refuses BEFORE exporting or stopping the backend.
  await app.evaluate(() => { globalThis.__alphaSmokeResumeLookupMode = 'defer'; });
  const heldLookup = main.evaluate(() => window.electronAPI.hhAssistant.getResumes())
    .catch((error) => ({ error: String(error) }));
  await waitUntil(() => app.evaluate(() => globalThis.__alphaSmokeResumeLookupPending === 1),
    'Controlled HH lookup must remain inside the real tracked store handler');
  assert.deepEqual(await app.evaluate(() => [...globalThis.__alphaSmokePendingStoreIpc.values()]),
    ['hh-assistant:get-resumes']);
  await assert.rejects(() => main.evaluate(() => window.electronAPI.backup.export({})), /BACKUP_STORES_BUSY/);
  assert.equal(fs.existsSync(backupPath), false, 'Busy refusal must not write the archive');
  assert.equal(await backendUp(), true, 'Busy refusal must leave the backend running');
  await app.evaluate(() => {
    globalThis.__alphaSmokeResumeLookupMode = 'instant';
    globalThis.__alphaSmokeReleaseResumeLookup();
  });
  assert.deepEqual(await heldLookup, []);
  await waitForStoreIdle();
  const exported = await main.evaluate(() => window.electronAPI.backup.export({
    'skillcue.lang': 'ru', 'skillcue.theme': 'dark',
  }));
  assert.equal(exported.canceled, false);
  assert.equal(exported.path, backupPath);
  assert.ok(fs.existsSync(backupPath));
  await waitUntil(backendUp, 'Export must resume the owned packaged backend');
  const confirmed = await main.evaluate(() => window.electronAPI.backup.preview());
  assert.equal(confirmed.canceled, false);
  const prepared = await main.evaluate((token) => window.electronAPI.backup.prepare(token), confirmed.token);
  assert.deepEqual(prepared.rendererStorage, { 'skillcue.lang': 'ru', 'skillcue.theme': 'dark' });
  assert.equal(await backendUp(), false, 'Prepare must wait for the owned backend to actually exit');
  await assert.rejects(() => main.evaluate(() => window.electronAPI.interviewCalendar.upsertEvent({
    negotiationKey: 'blocked-backup-fixture', vacancyTitle: 'Do not write during restore',
    companyName: 'Offline fixture', type: 'hr', status: 'confirmed', source: 'hh',
    startAt: '2026-10-01T08:00:00Z', endAt: '2026-10-01T09:00:00Z',
  })), 'The main-process calendar writer must be gated during a prepared import');
  assert.equal((await main.evaluate((token) => window.electronAPI.backup.cancel(token), confirmed.token)).canceled, true);
  await waitUntil(backendUp, 'Cancel must resume the owned backend');
  await assert.rejects(() => main.evaluate(() => window.electronAPI.backup.prepare('stale-fixture-token')));
  assert.equal(await backendUp(), true, 'A stale token must not stop the backend');

  await localRequest('/documents/profile-pack', 'PUT', { content: laterBiography });
  await main.evaluate(() => {
    localStorage.setItem('skillcue.lang', 'ru');
    localStorage.setItem('skillcue.theme', 'system');
    localStorage.setItem('alpha-smoke.unrelated', 'keep');
    window.location.hash = '#/settings?tab=account';
  });
  await backupCard.getByRole('button', { name: 'Восстановить из копии', exact: true }).click();
  await backupCard.getByRole('button', { name: 'Подтвердить восстановление', exact: true }).waitFor();
  await main.evaluate(() => {
    window.__alphaSmokeOriginalSetItem = Storage.prototype.setItem;
    window.__alphaSmokeQuotaTriggered = false;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === 'skillcue.theme' && value === 'dark' && !window.__alphaSmokeQuotaTriggered) {
        window.__alphaSmokeQuotaTriggered = true;
        throw new DOMException('Synthetic one-shot storage quota failure', 'QuotaExceededError');
      }
      return window.__alphaSmokeOriginalSetItem.call(this, key, value);
    };
  });
  await backupCard.getByRole('button', { name: 'Подтвердить восстановление', exact: true }).click();
  await backupCard.getByRole('alert').waitFor();
  assert.deepEqual(await main.evaluate(() => ({
    triggered: window.__alphaSmokeQuotaTriggered,
    theme: localStorage.getItem('skillcue.theme'),
    unrelated: localStorage.getItem('alpha-smoke.unrelated'),
  })), { triggered: true, theme: 'system', unrelated: 'keep' });
  await main.evaluate(() => { Storage.prototype.setItem = window.__alphaSmokeOriginalSetItem; });
  await waitUntil(backendUp, 'Storage failure must cancel prepare and resume the backend');
  assert.equal((await localRequest('/documents/profile-pack')).content, laterBiography,
    'A renderer storage failure must not apply archived files');
  await main.screenshot({ path: path.join(output, 'backup-storage-rollback.png') });

  // A failed OS relaunch leaves a retry button and keeps all writers paused.
  // Never start a detached second application from this isolated test runner.
  await app.evaluate(({ app }) => {
    globalThis.__alphaSmokeRelaunchCalls = 0;
    globalThis.__alphaSmokeExitCalls = 0;
    globalThis.__alphaSmokeOriginalExit = app.exit;
    app.relaunch = () => {
      globalThis.__alphaSmokeRelaunchCalls += 1;
      if (globalThis.__alphaSmokeRelaunchCalls === 1) throw new Error('Synthetic relaunch failure');
    };
    app.exit = () => { globalThis.__alphaSmokeExitCalls += 1; };
  });
  await main.reload();
  await backupCard.getByRole('button', { name: 'Восстановить из копии', exact: true }).click();
  await backupCard.getByRole('button', { name: 'Подтвердить восстановление', exact: true }).click();
  const retryRestart = backupCard.getByRole('button', { name: /перезапуст/i });
  await retryRestart.waitFor();
  assert.equal(await backendUp(), false, 'Committed import must not resume stale in-memory writers');
  assert.equal(await main.evaluate(() => localStorage.getItem('skillcue.theme')), 'dark');
  assert.equal(await main.evaluate(() => localStorage.getItem('alpha-smoke.unrelated')), 'keep');
  const archivedFiles = JSON.parse(zlib.gunzipSync(fs.readFileSync(backupPath)).toString('utf8')).files;
  assert.ok(Object.keys(archivedFiles).length > 0);
  for (const [relative, encoded] of Object.entries(archivedFiles)) {
    const restoredPath = path.resolve(identity.userData, relative);
    assert.ok(restoredPath.startsWith(identity.userData + path.sep), 'Archive fixture must stay in its temporary profile');
    assert.equal(Buffer.compare(fs.readFileSync(restoredPath), Buffer.from(encoded, 'base64')), 0,
      `Prepared archive bytes must match restored ${relative}`);
  }
  await main.screenshot({ path: path.join(output, 'backup-restart-retry.png') });
  await retryRestart.click();
  await waitUntil(() => app.evaluate(() => globalThis.__alphaSmokeExitCalls === 1), 'Restart retry must request native exit');
  assert.equal(await app.evaluate(() => globalThis.__alphaSmokeRelaunchCalls), 2);
  assert.equal(await backendUp(), false);
  assert.ok(await app.evaluate(() => globalThis.__alphaSmokeRedirectedApiRequests) > 0);
  assert.ok(await app.evaluate(() => globalThis.__alphaSmokeResumeLookupCalls) > 0);
  assert.equal(await app.evaluate(() => globalThis.__alphaSmokeUnexpectedBrowserCalls), 0);
  assert.equal(fs.existsSync(path.join(identity.userData, 'job-browser-profile-v2')), false,
    'Package checks must not launch a separate HH browser');
  assert.deepEqual(errors, [], 'Packaged renderer must not throw');
  const result = {
    ...identity, backendReady: true, anonymousOverlayBlocked: true, anonymousScreenBlocked: true,
    ...reportGate,
    concurrentRefresh: true, offlineLogout: true, rendererErrors: errors,
    obsoletePracticeSaveIgnored: true, practiceDeleteVerified: true,
    calendarCompletedStagePreserved: true,
    documentKeywordFallbackAndDeletion: true, localContentWipe: true,
    backupPrepareCancel: true, backupStorageFailureRollback: true, backupRestartRetry: true,
    backupBusyRefusalBeforeMutation: true,
    backupBoundary: 'real IPC, UI, files and owned process; temporary profile, fake native dialogs and OS relaunch',
    hhBoundary: 'offline resume-discovery fixture; real tracked IPC, unexpected native browser calls fail',
    malformedPracticeCacheDoesNotCrashPage: true,
    consecutiveIpcCaptures: 3, captureTimeoutRecovery: true, captureRetry: true, captureDismissal: true,
    captureBoundary: 'synthetic pixels; real IPC and Electron windows; no model request',
    accountTransport: 'isolated fake; no Google or payment calls',
    rendererApiBoundary: 'compiled origin redirected before transport to isolated bundled backend; other origins blocked',
    testOnlyCspException: 'only the isolated random loopback origin; production CSP otherwise preserved',
    redirectedApiRequests: await app.evaluate(() => globalThis.__alphaSmokeRedirectedApiRequests),
    blockedNetworkRequests: await app.evaluate(() => globalThis.__alphaSmokeBlockedNetworkRequests),
  };
  fs.writeFileSync(path.join(output, 'package-smoke.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  }
} finally {
  await app?.evaluate(({ app }) => {
    if (globalThis.__alphaSmokeOriginalExit) app.exit = globalThis.__alphaSmokeOriginalExit;
  }).catch(() => undefined);
  await app?.close();
  await overlayFixture?.close();
  if (app) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const stillOpen = await new Promise((resolve) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        const finish = (open) => { socket.destroy(); resolve(open); };
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
        socket.setTimeout(300, () => finish(true));
      });
      if (!stillOpen) break;
      assert.ok(Date.now() < deadline, 'Isolated backend must exit when its Electron owner closes');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
