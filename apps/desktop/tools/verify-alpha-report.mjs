// Development gate: execute the packaged History -> report modal -> formatter
// -> real IPC/file writer. Fixtures use only the runner's temporary profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export async function verifyPackagedReport({ app, main, localRequest, output, identity }) {
  const documents = path.join(identity.userData, 'owned-report-documents');
  fs.mkdirSync(documents, { recursive: true });
  await app.evaluate(({ app, shell }, documents) => {
    globalThis.__reportGateOriginalDocuments = app.getPath('documents');
    globalThis.__reportGateOriginalOpenPath = shell.openPath;
    globalThis.__reportGateOriginalReveal = shell.showItemInFolder;
    globalThis.__reportGateOriginalExternal = shell.openExternal;
    globalThis.__reportGateOpenedPath = null;
    globalThis.__reportGateExternalCalls = 0;
    app.setPath('documents', documents);
    shell.openPath = async target => { globalThis.__reportGateOpenedPath = target; return ''; };
    shell.showItemInFolder = () => { throw new Error('Unexpected report reveal in this controlled open-path gate'); };
    shell.openExternal = async () => {
      globalThis.__reportGateExternalCalls += 1;
      throw new Error('External report sharing is forbidden in this gate');
    };
  }, documents);
  const health = (signal, speech, ready = true, warning = null) => ({
    sourceHealth: { sources: { system: {
      requested: true, ready, firstSignalAtMs: signal, firstSpeechAtMs: speech, warning,
    } } }, exchanges: [],
  });
  const cases = [
    { id: 'historical-speech-active-warning', events: [
      { tMs: 500, type: 'final', source: 'system', text: 'Synthetic attributable speech.' },
    ], extra: health(null, null, false, 'system_capture_failed'),
      check: content => {
        assert.ok(content.includes('Последний снимок состояния захвата'));
        assert.ok(content.includes('Канал system: речь наблюдалась в сохранённой диагностике'));
        assert.ok(content.includes('| system | да | нет | нет | нет | system_capture_failed |'));
        assert.ok(content.includes('не подтверждают текущую готовность'));
        assert.ok(!content.includes('нет признаков сигнала или речи'));
      } },
    { id: 'signal-zero-without-speech', events: [], extra: health(0, null),
      check: content => {
        assert.ok(content.includes('| system | да | да | да | нет |'));
        assert.ok(!content.includes('нет признаков сигнала или речи'));
        assert.ok(!content.includes('Канал system: речь наблюдалась'));
      } },
    { id: 'speaker-not-a-physical-source', events: [
      { tMs: 500, type: 'final', speaker: 'other', text: 'Synthetic role-only evidence.' },
    ], extra: health(null, null),
      check: content => {
        assert.ok(content.includes('| 500 мс | final | — | Synthetic role-only evidence. |'));
        assert.ok(!content.includes('Канал system: речь наблюдалась'));
        assert.ok(content.includes('Это не доказывает отсутствие аудио за всю сессию'));
      } },
  ];
  const verified = [];
  try {
    for (const fixture of cases) {
      const title = `Owned report ${fixture.id}`;
      const session = await localRequest('/sessions', 'POST', { mode: 'interview', title });
      try {
        await localRequest(`/sessions/${session.id}/transcript`, 'POST', {
          speaker: 'other', text: 'Synthetic report fixture only.', is_final: true,
        });
        await localRequest(`/sessions/${session.id}/diagnostics`, 'PUT', {
          schemaVersion: 2, events: fixture.events, extra: fixture.extra,
        });
        const stored = await localRequest(`/sessions/${session.id}`);
        assert.equal(stored.diagnostics.extra.sourceHealth.sources.system.firstSignalAtMs,
          fixture.extra.sourceHealth.sources.system.firstSignalAtMs, 'Fixture must survive real backend sanitation');
        await main.evaluate(() => { window.location.hash = '#/history'; });
        await main.getByRole('button', { name: `Отправить отчёт по интервью «${title}»`, exact: true }).click();
        await main.getByRole('button', { name: 'Открыть файл', exact: true }).click();
        await main.getByRole('status').filter({ hasText: 'Отчёт открыт.' }).waitFor();
        const target = await app.evaluate(() => globalThis.__reportGateOpenedPath);
        assert.ok(typeof target === 'string' && target.startsWith(documents + path.sep), 'Report must stay in owned documents');
        const content = fs.readFileSync(target, 'utf8');
        assert.ok(content.includes(identity.version), 'Formatter must use this packaged version');
        fixture.check(content);
        fs.copyFileSync(target, path.join(output, `report-${fixture.id}.md`));
        await main.locator('button.btn-secondary').filter({ hasText: /^Закрыть$/ }).click();
        verified.push(fixture.id);
      } finally {
        await localRequest(`/sessions/${session.id}`, 'DELETE');
        // Unmount the history route so each next fixture has a fresh list read.
        await main.evaluate(() => { window.location.hash = '#/'; });
        await main.getByRole('button', { name: /Отправить отчёт по интервью/ }).waitFor({ state: 'hidden' });
      }
    }
    assert.equal(await app.evaluate(() => globalThis.__reportGateExternalCalls), 0);
    const result = { version: identity.version, verifiedReportCases: verified,
      reportBoundary: 'real packaged UI/formatter/backend sanitation/IPC/file write; isolated profile and documents, fake shell.openPath, no external sharing' };
    fs.writeFileSync(path.join(output, 'report-smoke.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    await app.evaluate(({ app, shell }) => {
      app.setPath('documents', globalThis.__reportGateOriginalDocuments);
      shell.openPath = globalThis.__reportGateOriginalOpenPath;
      shell.showItemInFolder = globalThis.__reportGateOriginalReveal;
      shell.openExternal = globalThis.__reportGateOriginalExternal;
    });
  }
}
