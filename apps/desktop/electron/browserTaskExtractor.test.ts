import { it, expect } from 'vitest';
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const executable = process.env.SKILLCUE_BROWSER_TEST_EXECUTABLE;
const fixtureUrl = process.env.SKILLCUE_BROWSER_FIXTURE_URL;
const evidence = process.env.SKILLCUE_BROWSER_TEST_EVIDENCE;
const integration = executable && fixtureUrl ? it : it.skip;
integration('reads real attached editors completely without input, hidden or closed-model decoys', async () => {
  if (new URL(fixtureUrl!).hostname !== '127.0.0.1') throw new Error('Integration fixtures must use owned IPv4 loopback');
  const browser = await chromium.launch({ executablePath: executable, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    for (const editor of ['codemirror', 'ace', 'monaco']) {
      await page.goto(`${fixtureUrl}?editor=${editor}`);
      await page.waitForFunction(() => (globalThis as any).fixtureReady === true);
      if (editor === 'codemirror') {
        const rendered = await page.evaluate(() => {
          const ed = (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror;
          ed.setSize(null, 300); ed.refresh();
          return ed.getWrapperElement().querySelectorAll('.CodeMirror-line').length;
        });
        expect(rendered).toBe(17);
      }
      await page.addScriptTag({ content: readFileSync(path.resolve('../../extensions/skillcue-chrome/extract-task.js'), 'utf8').replace('export async function', 'async function') });
      const result = await page.evaluate(() => (globalThis as any).extractTask());
      expect(result.documents.find((d: any) => d.role === 'tests')?.text.split('\n').length).toBe(33);
      expect(result.documents.find((d: any) => d.role === 'statement')?.text).toContain('FINAL_CONDITION_AFTER_10000');
      expect(result.documents.find((d: any) => d.role === 'solution')?.text).toContain('    raise NotImplementedError');
      expect(result.documents.find((d: any) => d.role === 'config')?.text).toContain('LAST_YAML_VALUE');
      expect(JSON.stringify(result)).not.toContain('DECOY_');
      expect(result.completeness).toBe('complete');
      const before = result.revision;
      if (editor === 'codemirror') {
        await page.evaluate(() => {
          const scope = globalThis as any;
          (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.swapDoc(new scope.CodeMirror.Doc(scope.fixtureExpected.tests, 'python'));
        });
        expect((await page.evaluate(() => (globalThis as any).extractTask())).revision).not.toBe(before);
        await page.evaluate(() => (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.setValue('x'.repeat(130000) + 'tail-A'));
        const limited = await page.evaluate(() => (globalThis as any).extractTask());
        expect(limited.completeness).toBe('partial');
        expect(limited.documents.reduce((n: number, d: any) => n + d.text.length, 0)).toBe(120000);
        await page.evaluate(() => (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.setValue('x'.repeat(130000) + 'tail-B'));
        expect((await page.evaluate(() => (globalThis as any).extractTask())).revision).not.toBe(limited.revision);
        await page.evaluate(() => (document.querySelector('#sample-tests .CodeMirror') as any).CodeMirror.setValue((globalThis as any).fixtureExpected.tests));
      }
      await page.evaluate(() => { document.querySelector('#long-condition')!.append('NEW_REVISION'); });
      expect((await page.evaluate(() => (globalThis as any).extractTask())).revision).not.toBe(before);
      if (evidence) await page.screenshot({ path: path.join(evidence, `task3-extractor-${editor}.png`) });
    }
    await page.setContent('<main><section aria-label="Solution"><div class="monaco-editor">rendered fragment</div><canvas></canvas></section><section aria-label="Instructions"></section></main>');
    await page.addScriptTag({ content: readFileSync(path.resolve('../../extensions/skillcue-chrome/extract-task.js'), 'utf8').replace('export async function', 'async function') });
    const partial = await page.evaluate(() => (globalThis as any).extractTask());
    expect(partial.completeness).toBe('partial');
    expect(partial.issues.length).toBeGreaterThan(0);
    await page.setContent('<main>' + Array.from({ length: 17 }, (_, i) => `<section aria-label="Instructions ${i}"><p>Loaded condition ${i}</p></section>`).join('') + '</main>');
    const many = await page.evaluate(() => (globalThis as any).extractTask());
    expect(many.documents).toHaveLength(16);
    expect(many.completeness).toBe('partial');
    expect(many.issues.join(' ')).toContain('16');
  } finally { await browser.close(); }
}, 60000);
