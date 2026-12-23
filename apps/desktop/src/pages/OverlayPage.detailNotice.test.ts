import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { setLang, t } from '../lib/i18n';
import * as capture from '../lib/screenCaptureBundle';

const source = fs.readFileSync(path.resolve(__dirname, 'OverlayPage.tsx'), 'utf8');
const start = source.indexOf('const browserNotice = browserTaskNoticeKind');
const end = source.indexOf('image = capturedImage;', start);
if (start < 0 || end < 0) throw new Error('detail notice branch not found');
const branch = new Function('requestCapture', 'setNotice', 't', ...Object.keys(capture), ts.transpile(source.slice(start, end)));
const notify = (request: unknown, notice: (text: string) => void, translate: typeof t) =>
  branch(request, notice, translate, ...Object.values(capture));

afterEach(() => setLang('ru'));

describe('overlay detail degradation notice', () => {
  it.each([
    ['Не найдено полное условие', 'full task statement'],
    ['Связи графической схемы не представлены текстом', 'schema relationships'],
  ])('displays the missing section for %s', (issue, expected) => {
    setLang('en');
    let notice = '';
    notify({ result: () => ({ browserTaskDocument: { completeness: 'partial', issues: [issue] } }) }, (value) => { notice = value; }, t);
    expect(notice).toContain(expected);
  });

  it('uses a bounded fallback without echoing arbitrary page issue text', () => {
    setLang('en');
    let notice = '';
    notify({ result: () => ({ browserTaskDocument: {
      completeness: 'partial', issues: ['<script>orchard violet proof</script>', 'x'.repeat(1000)],
    } }) }, (value) => { notice = value; }, t);
    expect(notice).toBe(t('overlay.browserTaskPartial'));
    expect(notice).not.toContain('orchard violet proof');
  });

  it('shows localized, deduplicated bounded reasons without page-owned section labels', () => {
    setLang('ru');
    let notice = '';
    notify({ result: () => ({ browserTaskDocument: { completeness: 'partial', issues: [
      'Не найдено полное условие', 'Не найдено полное условие',
      'Связи графической схемы не представлены текстом',
      'Пустой раздел: orchard violet proof', 'Недоступен полный редактор: private label',
    ] } }) }, (value) => { notice = value; }, t);
    expect(notice).toContain('Не найдено полное условие задачи.');
    expect(notice).toContain('Недоступны связи графической схемы.');
    expect(notice.match(/Не найдено полное условие задачи/g)).toHaveLength(1);
    expect(notice).not.toContain('orchard violet proof');
    expect(notice).not.toContain('private label');
    expect(notice.length).toBeLessThan(350);
  });
  it.each([
    ['en', 'Screen details are unavailable. The answer uses the overview image; small text may be harder to read.'],
    ['ru', 'Детали экрана недоступны. Ответ строится по общему снимку; мелкий текст может читаться хуже.'],
  ] as const)('shows the unavailable notice in %s', (lang, expected) => {
    setLang(lang);
    let notice = '';
    notify({ result: () => ({ detailStatus: 'unavailable' }) }, (value: string) => { notice = value; }, t);
    expect(notice).toBe(expected);
  });

  it.each(['available', 'not_requested'])('does not warn when details are %s', (detailStatus) => {
    let notice = '';
    notify({ result: () => ({ detailStatus }) }, (value: string) => { notice = value; }, t);
    expect(notice).toBe('');
  });
});
