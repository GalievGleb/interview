import { it, expect } from 'vitest';
import { chromium, type Page, type Worker } from 'playwright-core';
import { mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const executable = process.env.SKILLCUE_BROWSER_TEST_EXECUTABLE;
const fixtureUrl = process.env.SKILLCUE_BROWSER_FIXTURE_URL;
const integration = executable && fixtureUrl ? it : it.skip;
async function fixture(run: (f: { page: Page; worker: Worker; switchTab: () => Promise<void>; request: (captureId: string, expected?: any) => Promise<any> }) => Promise<void>, editor = 'codemirror') {
  if (new URL(fixtureUrl!).hostname !== '127.0.0.1') throw new Error('Owned loopback fixtures only');
  const owned = await mkdtemp(path.join(os.tmpdir(), 'skillcue-races-'));
  const extension = path.join(owned, 'extension');
  await cp(path.resolve('../../extensions/skillcue-chrome'), extension, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(path.join(extension, 'manifest.json'), JSON.stringify(manifest));
  const context = await chromium.launchPersistentContext(path.join(owned, 'profile'), { executablePath: executable, headless: true, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(() => { const g = globalThis as any; g.replies = []; g.chrome.runtime.connectNative = () => ({ onMessage: { addListener: (cb: any) => { g.nativeRequest = cb; } }, onDisconnect: { addListener: (cb: any) => { g.nativeDisconnected = cb; } }, postMessage: (m: any) => g.replies.push(m), disconnect: () => g.nativeDisconnected() }); });
    const popup = await context.newPage(); await popup.goto('chrome-extension://agollcjfbedfnmplofdidillbgfeaeba/popup.html');
    await popup.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: 'connect' }));
    const decoy = await context.newPage(); await decoy.goto(new URL('/decoy', fixtureUrl).href);
    await (await context.newCDPSession(decoy)).send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const page = await context.newPage(); await page.goto(`${fixtureUrl}?editor=${editor}`); await page.waitForFunction(() => (globalThis as any).fixtureReady); await page.bringToFront();
    // Playwright enables focus emulation per page by default; disable it to test real background eligibility.
    await (await context.newCDPSession(page)).send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await page.waitForFunction(() => document.hasFocus() && document.visibilityState === 'visible');
    let sequence = 0;
    const request = async (captureId: string, expected?: any) => {
      const id = `r-${++sequence}`;
      await worker.evaluate(({ id, captureId, expected }) => (globalThis as any).nativeRequest({ type: expected ? 'validate' : 'capture', captureId, requestId: id, epoch: 1, expected }), { id, captureId, expected });
      await expect.poll(() => worker.evaluate(id => (globalThis as any).replies.find((m: any) => m.requestId === id), id)).toBeTruthy();
      return worker.evaluate(id => (globalThis as any).replies.find((m: any) => m.requestId === id), id);
    };
    await run({ page, worker, request, switchTab: async () => {
      await decoy.bringToFront();
      // A CDP command acknowledgement is not proof the renderer has applied the tab switch.
      await decoy.waitForFunction(() => document.hasFocus() && document.visibilityState === 'visible');
      await expect.poll(() => page.evaluate(() => !document.hasFocus() || document.visibilityState === 'hidden')).toBe(true);
    } });
  } finally { await context.close(); await rm(owned, { recursive: true, force: true }); }
}
const expected = (r: any) => ({ tabId: r.document.tabId, documentId: r.document.documentId, revision: r.document.revision });
async function instrument(page: Page) {
  await page.evaluate(() => {
    const g = globalThis as any; g.taskGetterReads = 0; g.paneReads = 0;
    const ed = (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror;
    const get = ed.getValue; ed.getValue = function (...args: any[]) { g.taskGetterReads++; return get.apply(this, args); };
    const query = document.querySelectorAll; document.querySelectorAll = function (...args: any[]) { g.paneReads++; return query.apply(this, args as any); };
  });
}
integration.each(['codemirror', 'monaco'])('preserves own prose of mixed %s panes and named nested panes without duplicated code', async editor => {
  await fixture(async ({ page, request }) => {
    await page.evaluate(() => {
      const condition = document.querySelector('#condition')!;
      const editor = document.querySelector('#solution')!; const oldPane = editor.parentElement!;
      condition.append(editor); oldPane.remove();
      const child = document.createElement('section'); child.setAttribute('aria-label', 'Instructions detail'); child.innerHTML = '<p>NESTED_REQUIREMENT_EXACT</p>';
      condition.append(child);
      const tail = document.createElement('p'); tail.textContent = 'PARENT_PROSE_TAIL_REQUIRED'; condition.append(tail);
    });
    const result = await request('mixed'); expect(result.type).toBe('result');
    const statement = result.document.documents.filter((d: any) => d.role === 'statement').map((d: any) => d.text).join('\n');
    expect(statement).toContain('PARENT_PROSE_TAIL_REQUIRED'); expect(statement).toContain('FINAL_CONDITION_AFTER_10000'); expect(statement).toContain('NESTED_REQUIREMENT_EXACT');
    const all = result.document.documents.map((d: any) => d.text).join('\n');
    expect(all.split('raise NotImplementedError')).toHaveLength(2); expect(all).not.toContain('DECOY_');
    expect(result.document.documents.some((d: any) => d.role === 'solution' && d.text.includes('raise NotImplementedError'))).toBe(true);
    expect(result.document.completeness).toBe('complete');
  }, editor);
}, 30000);
integration('rejects A-to-B-to-A activity even when endpoint tab and document match', async () => {
  await fixture(async ({ page, request, switchTab }) => {
    const first = await request('tabs'); expect(first.type).toBe('result');
    await switchTab(); await page.bringToFront();
    expect((await request('tabs', expected(first))).type).toBe('error');
  });
}, 30000);
integration('preserves substantive headings in explicitly labelled and nested panes', async () => {
  await fixture(async ({ page, request }) => {
    await page.evaluate(() => {
      const pane = document.querySelector('#condition')!;
      pane.insertAdjacentHTML('beforeend', '<h3>Do not sort the input</h3><section aria-label="Instructions detail"><h5>Keep every duplicate</h5><p>Nested restriction.</p><div role="heading" aria-level="6">Return the original order</div></section>');
    });
    const result = await request('headings'); expect(result.type).toBe('result');
    const text = result.document.documents.map((d: any) => d.text).join('\n');
    for (const required of ['Do not sort the input', 'Keep every duplicate', 'Return the original order']) expect(text).toContain(required);
  });
}, 30000);
integration('allows owned nested editor repaint but rejects child content, visibility and removal', async () => {
  await fixture(async ({ page, request }) => {
    await page.evaluate(() => { const nested = document.querySelector('#sample-tests')!.closest('section')!; document.querySelector('#condition')!.append(nested); });
    const stable = await request('nested-paint'); expect(stable.type).toBe('result');
    await page.evaluate(() => { const host = document.querySelector<HTMLElement>('#sample-tests')!; host.style.setProperty('--new-editor-paint', 'red'); host.classList.add('new-theme'); });
    expect((await request('nested-paint', expected(stable))).type).toBe('result');
    for (const action of ['text', 'language', 'visibility', 'insert', 'remove']) {
      const first = await request(`nested-${action}`); expect(first.type).toBe('result');
      await page.evaluate(action => {
        const host = document.querySelector<HTMLElement>('#sample-tests')!; const pane = host.closest('section')!;
        if (action === 'text') { const model = (globalThis as any).monaco.editor.getEditors().find((e: any) => e.getDomNode().closest('#sample-tests')).getModel(); const text = model.getValue(); model.setValue(text + '\nchanged'); model.setValue(text); }
        else if (action === 'language') { const g = globalThis as any; const model = g.monaco.editor.getEditors().find((e: any) => e.getDomNode().closest('#sample-tests')).getModel(); const old = model.getLanguageId(); g.monaco.editor.setModelLanguage(model, 'plaintext'); g.monaco.editor.setModelLanguage(model, old); }
        else if (action === 'visibility') { pane.hidden = true; pane.hidden = false; }
        else if (action === 'insert') { const child = document.createElement('section'); child.setAttribute('aria-label', 'Instructions extra'); child.textContent = 'Inserted restriction'; pane.append(child); child.remove(); }
        else { const parent = pane.parentElement!; pane.remove(); parent.append(pane); }
      }, action);
      expect((await request(`nested-${action}`, expected(first))).type).toBe('error');
    }
  }, 'monaco');
}, 30000);
integration('discovers DIV/header task panes and orphan editors without marketing prose as code', async () => {
  await fixture(async ({ page, request }) => {
    await page.evaluate(() => {
      for (const section of [...document.querySelectorAll('main > section')]) { const div = document.createElement('div'); for (const attribute of section.attributes) div.setAttribute(attribute.name, attribute.value); while (section.firstChild) div.append(section.firstChild); section.replaceWith(div); }
      const condition = document.querySelector('#condition')!; condition.id = 'description'; condition.removeAttribute('aria-label'); condition.querySelector('h1,h2,h3')?.remove(); condition.insertAdjacentHTML('afterbegin', '<h4>Examples</h4>');
      const samples = document.querySelector('#sample-tests')!.parentElement!; samples.removeAttribute('aria-label'); samples.querySelector('h1,h2,h3')?.remove(); samples.insertAdjacentHTML('afterbegin', '<header><h6>Sample Tests</h6></header>');
      document.body.insertAdjacentHTML('beforeend', '<section><h1>Visualize code execution for everyone</h1><p>MARKETING_NOT_SOLUTION</p></section>');
      document.body.insertAdjacentHTML('beforeend', '<div id="instructionsPane">MARKETING_NOT_SOLUTION</div><div id="codeInputWarnings">MARKETING_NOT_SOLUTION</div>');
      const wrapper = document.createElement('div'); wrapper.id = 'description_area'; wrapper.className = 'description'; condition.replaceWith(wrapper); wrapper.append(condition); wrapper.append('MARKETING_NOT_SOLUTION');
    });
    const result = await request('divs'); expect(result.type).toBe('result');
    expect(result.document.documents.some((d: any) => d.role === 'statement' && d.text.includes('FINAL_CONDITION_AFTER_10000'))).toBe(true);
    expect(result.document.documents.some((d: any) => d.role === 'tests' && d.text.split('\n').length === 33)).toBe(true);
    expect(result.document.documents.some((d: any) => d.role === 'solution' && d.text.includes('    raise NotImplementedError'))).toBe(true);
    expect(JSON.stringify(result.document)).not.toContain('MARKETING_NOT_SOLUTION');
    expect(JSON.stringify(result.document)).not.toContain('DECOY_');
  });
}, 30000);
integration('keeps an orphan editor host paint stable without admitting surrounding prose', async () => {
  await fixture(async ({ page, request }) => {
    await page.evaluate(() => { const host = document.querySelector('#sample-tests')!; host.closest('section')!.replaceWith(host); host.append('ORPHAN_NEIGHBOUR_NOT_CODE'); });
    const first = await request('orphan'); expect(first.type).toBe('result');
    expect(JSON.stringify(first.document)).not.toContain('ORPHAN_NEIGHBOUR_NOT_CODE');
    await page.evaluate(() => { const host = document.querySelector<HTMLElement>('#sample-tests')!; host.style.setProperty('--future-paint', 'green'); host.classList.add('theme-change'); });
    expect((await request('orphan', expected(first))).type).toBe('result');
  }, 'monaco');
}, 30000);
integration('keeps distinct roles and labels for orphan editors sharing one parent', async () => {
  await fixture(async ({ page, request }) => {
    const models = {
      solution: 'def combine(left, right):\n    return left + right\n# SOLUTION_FINAL',
      tests: 'def test_combine():\n    assert combine(2, 3) == 5\n# TESTS_FINAL',
      config: "service:\n  mode: 'strict'\n  last: YAML_FINAL",
    };
    await page.evaluate(models => {
      const shared = document.createElement('div'); document.querySelector('main')!.append(shared);
      shared.append('SHARED_NEIGHBOUR_NOT_CODE');
      for (const [selector, label, text] of [['#solution .CodeMirror', 'Solution', models.solution], ['#sample-tests .CodeMirror', 'Sample Tests', models.tests]]) {
        const root = document.querySelector(selector) as any; const oldPane = root.closest('section');
        const heading = document.createElement('span'); heading.textContent = label; shared.append(heading, root); oldPane.remove(); root.CodeMirror.setValue(text); root.CodeMirror.refresh();
      }
      const label = document.createElement('span'); label.textContent = 'Config YAML'; shared.append(label);
      (globalThis as any).CodeMirror(shared, { value: models.config, mode: 'yaml' });
      const input = document.createElement('input'); input.value = 'SHARED_PRIVATE_INPUT'; shared.append(input);
    }, models);
    const first = await request('shared-parent'); expect(first.type).toBe('result');
    const documents = first.document.documents;
    for (const [role, label] of [['solution', 'Solution'], ['tests', 'Sample Tests'], ['config', 'Config YAML']]) {
      const matches = documents.filter((d: any) => d.text === models[role as keyof typeof models]);
      expect(matches).toHaveLength(1); expect(matches[0].role).toBe(role); expect(matches[0].label).toBe(label);
    }
    expect(documents.some((d: any) => d.role === 'statement' && d.text.includes('FINAL_CONDITION_AFTER_10000'))).toBe(true);
    expect(documents.some((d: any) => d.role === 'config' && d.language === 'yaml' && d.text.includes('LAST_YAML_VALUE'))).toBe(true);
    expect(JSON.stringify(first.document)).not.toContain('SHARED_NEIGHBOUR_NOT_CODE');
    expect(JSON.stringify(first.document)).not.toContain('SHARED_PRIVATE_INPUT');
    expect(JSON.stringify(first.document)).not.toContain('DECOY_');
    expect(first.document.completeness).toBe('complete');
    expect((await request('shared-parent', expected(first))).type).toBe('result');
  });
}, 30000);
integration.each(['codemirror', 'ace', 'monaco'])('rejects %s edit and actual undo while accepting a stable repaint control', async editor => {
  await fixture(async ({ page, request }) => {
    await page.evaluate(editor => {
      const g = globalThis as any;
      if (editor === 'ace') g.ace.edit('sample-tests').focus();
      else if (editor === 'monaco') g.monaco.editor.getEditors().find((e: any) => e.getDomNode().closest('#sample-tests')).focus();
      else (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.focus();
    }, editor);
    const stable = await request('stable'); expect(stable.type).toBe('result');
    await page.evaluate(editor => {
      const g = globalThis as any;
      if (editor === 'ace') g.ace.edit('sample-tests').resize(true);
      else if (editor === 'monaco') {
        g.monaco.editor.getEditors().find((e: any) => e.getDomNode().closest('#sample-tests')).layout();
        // Deterministic replay of the real Monaco font/decorator paint writes (no text/model mutation).
        const host = document.querySelector<HTMLElement>('#sample-tests')!;
        for (const [key, value] of Object.entries({ '--editor-font-size': '15px', '--vscode-editorCodeLens-lineHeight': '17px', '--vscode-editorCodeLens-fontSize': '13px', '--vscode-editorCodeLens-fontFeatureSettings': 'normal', '--vscode-colorPicker-colorDecoratorWidth': '0.9em', '--vscode-colorPicker-colorDecoratorMargin': '0.3em' })) host.style.setProperty(key, value);
        host.style.setProperty('--future-editor-caret-paint', '#abcdef'); host.style.fontSize = '16px'; host.style.padding = '1px';
        host.classList.add('fixture-new-editor-theme');
      }
      else (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.refresh();
    }, editor);
    await page.screenshot(); await page.waitForTimeout(650); // Native-pixel boundary and actual caret blink.
    expect((await request('stable', expected(stable))).type).toBe('result');
    const changed = await request('edit'); expect(changed.type).toBe('result');
    await page.evaluate(editor => {
      if (editor === 'ace') { const ed = (globalThis as any).ace.edit('sample-tests'); ed.session.insert({ row: 0, column: 0 }, '#changed\n'); ed.session.getUndoManager().startNewGroup(); ed.undo(); }
      else if (editor === 'monaco') { const g = globalThis as any; const ed = g.monaco.editor.getEditors().find((e: any) => e.getDomNode().closest('#sample-tests')); ed.pushUndoStop(); ed.executeEdits('fixture', [{ range: new g.monaco.Range(1, 1, 1, 1), text: '#changed\n' }]); ed.pushUndoStop(); ed.trigger('fixture', 'undo', null); }
      else { const ed = (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror; ed.replaceRange('#changed\n', { line: 0, ch: 0 }); ed.undo(); }
    }, editor);
    expect((await request('edit', expected(changed))).type).toBe('error');
    const hidden = await request('visibility'); expect(hidden.type).toBe('result');
    await page.evaluate(() => { const host = document.querySelector<HTMLElement>('#sample-tests')!; const display = host.style.display; host.style.display = 'none'; host.style.display = display; });
    expect((await request('visibility', expected(hidden))).type).toBe('error');
    const language = await request('language'); expect(language.type).toBe('result');
    await page.evaluate(editor => {
      const g = globalThis as any;
      if (editor === 'ace') { const session = g.ace.edit('sample-tests').session; const old = session.getMode(); session.setMode('ace/mode/text'); session.setMode(old); }
      else if (editor === 'monaco') { const model = g.monaco.editor.getEditors().find((e: any) => e.getDomNode().closest('#sample-tests')).getModel(); const old = model.getLanguageId(); g.monaco.editor.setModelLanguage(model, 'plaintext'); g.monaco.editor.setModelLanguage(model, old); }
      else { const ed = (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror; const old = ed.getOption('mode'); ed.setOption('mode', 'text/plain'); ed.setOption('mode', old); }
    }, editor);
    expect((await request('language', expected(language))).type).toBe('error');
  }, editor);
}, 30000);
integration('rejects same-document URL A-to-B-to-A navigation during the lease', async () => {
  await fixture(async ({ page, request }) => {
    const first = await request('history'); expect(first.type).toBe('result');
    await page.evaluate(() => { const url = location.href; history.pushState({}, '', '/temporary-task'); history.pushState({}, '', url); });
    expect((await request('history', expected(first))).type).toBe('error');
  });
}, 30000);
integration.each(['permission', 'dispatch', 'extraction', 'return-dispatch'])('does not read a stale tab when switching during %s', async phase => {
  await fixture(async ({ page, worker, request, switchTab }) => {
    await instrument(page);
    await worker.evaluate(phase => {
      const g = globalThis as any; g.blocked = false;
      const owner = phase === 'permission' ? g.chrome.permissions : g.chrome.scripting;
      const key = phase === 'permission' ? 'contains' : 'executeScript'; const original = owner[key].bind(owner);
      owner[key] = async (...args: any[]) => {
        if (['extraction', 'return-dispatch'].includes(phase) && args[0]?.args?.[0]?.phase !== 'capture') return original(...args);
        owner[key] = original; g.blocked = true; await new Promise(resolve => { g.releaseDispatch = resolve; }); return original(...args);
      };
    }, phase);
    const pending = request(`race-${phase}`); await expect.poll(() => worker.evaluate(() => (globalThis as any).blocked)).toBe(true);
    await switchTab(); if (phase === 'return-dispatch') await page.bringToFront();
    await worker.evaluate(() => (globalThis as any).releaseDispatch());
    expect((await pending).type).toBe('error');
    expect(await page.evaluate(() => ({ editors: (globalThis as any).taskGetterReads, panes: (globalThis as any).paneReads }))).toEqual({ editors: 0, panes: 0 });
  });
}, 30000);
integration('document-bound validation never reads a replacement document in a dispatch race', async () => {
  await fixture(async ({ page, worker, request }) => {
    const first = await request('navigation'); expect(first.type).toBe('result');
    await worker.evaluate(() => { const g = globalThis as any; const original = g.chrome.scripting.executeScript.bind(g.chrome.scripting); g.blocked = false; g.chrome.scripting.executeScript = async (...args: any[]) => { g.chrome.scripting.executeScript = original; g.blocked = true; await new Promise(resolve => { g.releaseDispatch = resolve; }); return original(...args); }; });
    const pending = request('navigation', expected(first)); await expect.poll(() => worker.evaluate(() => (globalThis as any).blocked)).toBe(true);
    await page.reload(); await page.waitForFunction(() => (globalThis as any).fixtureReady); await instrument(page);
    await worker.evaluate(() => (globalThis as any).releaseDispatch()); expect((await pending).type).toBe('error');
    expect(await page.evaluate(() => ({ editors: (globalThis as any).taskGetterReads, panes: (globalThis as any).paneReads }))).toEqual({ editors: 0, panes: 0 });
  });
}, 30000);
integration('invalidates prose edit-and-restore and releases leases after validation, cancel, timeout and disconnect', async () => {
  await fixture(async ({ page, worker, request }) => {
    const stable = await request('stable-cleanup'); expect(stable.type).toBe('result');
    expect((await request('stable-cleanup', expected(stable))).type).toBe('result');
    await expect.poll(() => page.evaluate(() => !!(globalThis as any).__skillCueTaskCaptureLeaseV1)).toBe(false);
    const prose = await request('prose'); expect(prose.type).toBe('result');
    await page.evaluate(() => { const node = document.querySelector('#long-condition p')!.firstChild!; const old = node.textContent; node.textContent = 'temporary'; node.textContent = old; });
    expect((await request('prose', expected(prose))).type).toBe('error');
    const cancel = await request('cancel'); expect(cancel.type).toBe('result');
    await worker.evaluate(() => (globalThis as any).nativeRequest({ type: 'cancel', epoch: 2 }));
    await expect.poll(() => page.evaluate(() => !!(globalThis as any).__skillCueTaskCaptureLeaseV1)).toBe(false);
    expect((await request('cancel', expected(cancel))).type).toBe('error');
    const expires = await request('expires'); expect(expires.type).toBe('result');
    await page.waitForTimeout(10200);
    expect(await page.evaluate(() => !!(globalThis as any).__skillCueTaskCaptureLeaseV1)).toBe(false);
    expect((await request('expires', expected(expires))).type).toBe('error');
    const disconnect = await request('disconnect'); expect(disconnect.type).toBe('result');
    await worker.evaluate(() => (globalThis as any).nativeDisconnected());
    await expect.poll(() => page.evaluate(() => !!(globalThis as any).__skillCueTaskCaptureLeaseV1)).toBe(false);
  });
}, 30000);
