import { it, expect } from 'vitest';
import { chromium } from 'playwright-core';
import { mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const evidence = process.env.SKILLCUE_BROWSER_TEST_EVIDENCE;
const executable = process.env.SKILLCUE_BROWSER_TEST_EXECUTABLE;
const fixtureUrl = process.env.SKILLCUE_BROWSER_FIXTURE_URL;
const integration = executable && fixtureUrl ? it : it.skip;
integration('real extension binds active documents, rejects edits and missing permission, and disconnects', async () => {
  if (new URL(fixtureUrl!).hostname !== '127.0.0.1') throw new Error('Integration fixtures must use owned IPv4 loopback');
  const owned = await mkdtemp(path.join(evidence || os.tmpdir(), 'task3-extension-'));
  const extension = path.join(owned, 'extension');
  await cp(path.resolve('../../extensions/skillcue-chrome'), extension, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*']; // QA only, never a real user grant.
  await writeFile(path.join(extension, 'manifest.json'), JSON.stringify(manifest));
  const context = await chromium.launchPersistentContext(path.join(owned, 'profile'), {
    executablePath: executable, headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    expect(worker.url()).toContain('agollcjfbedfnmplofdidillbgfeaeba');
    // Replace only Chrome's external native-host boundary. Real tabs, permissions and MAIN extraction remain.
    await worker.evaluate(() => {
      const scope = globalThis as any;
      scope.replies = []; scope.nativeRequest = null; scope.nativeDisconnect = null;
      scope.chrome.runtime.connectNative = () => ({
        onMessage: { addListener: (cb: unknown) => { scope.nativeRequest = cb; } },
        onDisconnect: { addListener: (cb: unknown) => { scope.nativeDisconnect = cb; } },
        postMessage: (message: unknown) => scope.replies.push(message),
        disconnect: () => { scope.nativeDisconnect?.(); },
      });
    });
    const popup = await context.newPage();
    await popup.goto('chrome-extension://agollcjfbedfnmplofdidillbgfeaeba/popup.html');
    await popup.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: 'connect' }));
    if (evidence) await popup.locator('body').screenshot({ path: path.join(evidence, 'task3-popup.png') });
    const page = await context.newPage();
    await page.goto(`${fixtureUrl}?editor=codemirror`);
    await page.waitForFunction(() => (globalThis as any).fixtureReady);
    await page.bringToFront();
    const request = async (id: string, expected?: unknown) => {
      await worker.evaluate(({ id, expected }) => (globalThis as any).nativeRequest({ type: expected ? 'validate' : 'capture', requestId: id, captureId: 'capture-1', epoch: 3, expected }), { id, expected });
      await expect.poll(() => worker.evaluate(id => (globalThis as any).replies.find((r: any) => r.requestId === id), id)).toBeTruthy();
      return worker.evaluate(id => (globalThis as any).replies.find((r: any) => r.requestId === id), id);
    };
    const captured = await request('one');
    expect(captured.type).toBe('result');
    expect(captured.document.documents.find((d: any) => d.role === 'tests').text.split('\n')).toHaveLength(33);
    let expected = { tabId: captured.document.tabId, documentId: captured.document.documentId, revision: captured.document.revision };
    expect((await request('validate', expected)).type).toBe('result');
    await page.reload(); await page.waitForFunction(() => (globalThis as any).fixtureReady);
    expect((await request('navigated', expected)).type).toBe('error');
    const refreshed = await request('fresh');
    expected = { tabId: refreshed.document.tabId, documentId: refreshed.document.documentId, revision: refreshed.document.revision };
    await page.evaluate(() => (document.querySelector('.CodeMirror') as any).CodeMirror.setValue('CHANGED'));
    expect((await request('changed', expected)).type).toBe('error');
    const decoy = await context.newPage(); await decoy.goto(new URL('/decoy', fixtureUrl).href); await decoy.bringToFront();
    expect((await request('other-tab', expected)).type).toBe('error');
    await page.bringToFront();
    await page.evaluate(() => (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.setValue('\0'.repeat(120000)));
    const oversized = await request('oversized');
    expect(oversized.type).toBe('result');
    expect(oversized.document.completeness).toBe('partial');
    expect(oversized.document.issues.join(' ')).toContain('524288');
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeLessThanOrEqual(524288);
    await page.goto(fixtureUrl!.replace('127.0.0.1', 'localhost')); // Different origin, no seeded permission.
    expect((await request('no-permission')).type).toBe('error');
    await popup.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: 'disconnect' }));
    expect(await popup.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: 'status' }))).toEqual({ connected: false });
  } finally { await context.close(); await rm(owned, { recursive: true, force: true }); }
}, 60000);
