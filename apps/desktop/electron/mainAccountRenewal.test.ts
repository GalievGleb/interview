import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountClient } from './accountClient';
import * as renewal from './managedLicenseSync';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// Execute the production initializer rather than reproducing its channel guard
// or refresh callback. Only external HTTP, OS storage and Electron events are
// fixtures; AccountClient and the timer/overlap machinery remain real.
function initialize(channel: string, platform = 'win32') {
  const filename = path.join(__dirname, 'main.ts');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  const initializer = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'initializeAccountClient');
  const resume = source.statements.flatMap(node => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : [])
    .find(node => node.name.getText(source) === 'refreshAccountOnResume');
  if (!initializer || !resume) throw new Error('Production account initializer/resume callback missing');
  let installedLicense = '';
  const powerMonitor = new EventEmitter();
  const errors: unknown[] = [];
  const code = ts.transpileModule(`
    let accountClient = null, accountRestorePromise = null, accountMaintenance = null;
    const quitting = false;
    const ${resume.getText(source)};
    ${initializer.getText(source)}
    initializeAccountClient();
    globalThis.lifecycle = { ready: () => accountRestorePromise, maintenance: () => accountMaintenance };
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const context: any = {
    ...renewal, AccountClient, BUILD_CHANNEL: channel, process: { platform }, powerMonitor,
    ACCOUNT_API_URL: 'https://renewal-fixture.invalid', APP_IDENTITY: { deepLinkProtocol: 'skillcue' },
    app: { getPath: () => 'fixture-profile' }, path, os: { hostname: () => 'fixture-host' },
    crypto: { randomUUID: () => 'fixture-installation' }, safeStorage: {},
    createAccountSessionFiles: () => ({}),
    AccountSessionStore: class {
      getInstallationId() { return 'fixture-installation'; }
      loadRefreshToken() { return 'fixture-refresh'; }
      saveRefreshToken() {}
      clearRefreshToken() {}
    },
    updateLocalManagedLicense: async (key: string) => { installedLicense = key; },
    sendToWindows: () => {}, publishAccountState: () => {},
    logMain: (...args: unknown[]) => errors.push(args),
  };
  vm.runInNewContext(code, context);
  return { lifecycle: context.lifecycle, powerMonitor, errors, license: () => installedLicense };
}

it.each(['stable', 'alpha'])('production %s Windows wiring renews effective licenses on timer and OS resume', async channel => {
  vi.useFakeTimers();
  let revision = 0;
  const user = { id: 'fixture-user', email: 'fixture@example.test', displayName: 'Fixture', avatarUrl: null };
  const subscription = { plan: 'MAX', status: 'ACTIVE', currentPeriodEnd: null, sttMinutesUsed: 0, llmTokensUsed: 0, limits: null };
  vi.stubGlobal('fetch', async (url: string) => {
    let result;
    if (url.endsWith('/auth/refresh')) result = { user, subscription, tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' } };
    else if (url.endsWith('/users/me')) result = user;
    else if (url.endsWith('/subscriptions/me')) result = subscription;
    else if (url.endsWith('/subscriptions/license')) result = {
      active: true, key: `managed-revision-${++revision}`, expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    };
    else throw new Error(`Unexpected fixture request: ${url}`);
    return new Response(JSON.stringify(result), { status: 200 });
  });
  const fixture = initialize(channel);
  try {
    await fixture.lifecycle.ready();
    expect(fixture.license()).toBe('managed-revision-1');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fixture.license()).toBe('managed-revision-2');
    expect(fixture.powerMonitor.listenerCount('resume')).toBe(1);
    fixture.powerMonitor.emit('resume');
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.license()).toBe('managed-revision-3');
    expect(fixture.errors).toEqual([]);
  } finally { fixture.lifecycle.maintenance()?.dispose(); }
});
