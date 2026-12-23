// Optional overlay suite for verify-alpha-package.mjs. Use its isolated profile,
// bundled backend, native-capture fixture and HH-browser guard. Only transport /
// hardware boundaries below are synthetic; renderer, hooks, preload and main
// shortcut callbacks remain the packaged production code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const overlayBootstrap = `
const { globalShortcut, clipboard } = require('electron');
global.__overlayShortcuts = new Map();
// Avoid taking real global hotkeys away from the user's running applications.
globalShortcut.register = (key, callback) => {
  if (global.__overlayShortcuts.has(key)) return false;
  global.__overlayShortcuts.set(key, callback);
  return true;
};
globalShortcut.unregister = key => global.__overlayShortcuts.delete(key);
globalShortcut.unregisterAll = () => global.__overlayShortcuts.clear();
globalShortcut.isRegistered = key => global.__overlayShortcuts.has(key);
global.__overlayClipboard = '';
clipboard.writeText = value => { global.__overlayClipboard = value; };
app.on('browser-window-created', (_event, win) => {
  win.__overlayNativeCalls = [];
  for (const method of ['setAlwaysOnTop', 'setSkipTaskbar', 'setContentProtection', 'setFocusable', 'show', 'showInactive', 'moveTop']) {
    const original = win[method].bind(win);
    win[method] = (...args) => {
      const before = win.isAlwaysOnTop();
      const result = original(...args);
      win.__overlayNativeCalls.push({ method, args, before, after: win.isAlwaysOnTop() });
      return result;
    };
  }
  win.webContents.on('did-fail-load', (_event, code, description) => {
    win.__overlayLoadFailure = { code, description };
  });
  const setIgnore = win.setIgnoreMouseEvents.bind(win);
  win.setIgnoreMouseEvents = (ignore, options) => {
    win.__overlayIgnoreMouseEvents = ignore;
    return setIgnore(ignore, options);
  };
});
`;

const sse = (...events) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A real loopback HTTP boundary avoids Chromium's interaction between a
// webRequest redirect and Playwright fulfill (which exposed a synthetic 307).
// Unrelated paths still reach this run's real packaged backend, never port 8002.
export async function createOverlayFixture(backendPort) {
  let handler = route => route.continue();
  const server = http.createServer(async (request, response) => {
    const cors = { 'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-SkillCue-Token',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS' };
    if (request.method === 'OPTIONS') { response.writeHead(204, cors); response.end(); return; }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const route = {
        request: () => ({ url: () => `http://127.0.0.1:${server.address().port}${request.url}`,
          method: () => request.method, postDataJSON: () => JSON.parse(body.toString()) }),
        fulfill: async ({ status, contentType, body: content }) => {
          if (response.destroyed) return;
          response.writeHead(status, { ...cors, 'Content-Type': contentType });
          response.end(content);
        },
        continue: async () => {
          const upstream = await fetch(`http://127.0.0.1:${backendPort}${request.url}`, {
            method: request.method,
            headers: { 'Content-Type': 'application/json',
              'X-SkillCue-Token': request.headers['x-skillcue-token'] ?? '' },
            ...(body.length ? { body } : {}), signal: AbortSignal.timeout(10_000),
          });
          return route.fulfill({ status: upstream.status,
            contentType: upstream.headers.get('Content-Type') ?? 'application/json',
            body: Buffer.from(await upstream.arrayBuffer()) });
        },
      };
      await handler(route);
    } catch (error) {
      if (!response.destroyed) {
        response.writeHead(502, { ...cors, 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: String(error) } }));
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { port: server.address().port, handle: callback => { handler = callback; },
    close: async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    } };
}
async function until(predicate, message, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, message);
    await sleep(50);
  }
}

function taskState(marker) {
  const now = Date.now();
  return JSON.stringify({
    version: 1, task_kind: 'code', response_kind: 'code_solution', correction_mode: 'exact_new',
    requirements: { objective: marker }, frames: [], ledger: [],
    ttl: { created_at_ms: now, updated_at_ms: now, expires_at_ms: now + 60_000 },
  });
}

export async function verifyOverlayPackage({ app, main, output, identity, fixture, rendererErrors = [], pythonDelivery = false }) {
  const context = app.context();
  const errors = rendererErrors;
  context.on('page', page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') console.error(`Overlay fixture console: ${message.text()}`);
    });
  });
  let screenMode = 'success';
  let interviewMode = 'success';
  let pythonScreenIndex = 0;
  // Hand-written, public code fixtures. They qualify rendering/copying, not AI
  // generation, task extraction, below-fold capture or arbitrary Python semantics.
  const pythonCodes = [
    'import pytest\n# Импортировать инструменты тестирования.\nfrom calculator import add\n# Импортировать существующую функцию, не переопределяя её.\n\n@pytest.mark.parametrize("a,b,expected", [(2,3,5), (-4,1,-3), (1.25,2.5,3.75)])\ndef test_add(a,b,expected):\n    assert add(a,b) == pytest.approx(expected)\n    # Сравнить результат с ожидаемым с учётом погрешности float.\n\ndef test_string_input():\n    with pytest.raises(TypeError):\n        add("3",2)\n        # Проверить исключение для строкового аргумента.\n',
    'from pydantic import BaseModel, ConfigDict, Field, StrictInt\n# Импортировать модель и ограничения Pydantic.\n\nclass User(BaseModel):\n    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)\n    # Запретить лишние поля и убрать внешние пробелы в строках.\n    id: StrictInt\n    # Принимать целое число, но не bool или строку.\n    name: str = Field(min_length=1)\n    # Требовать непустое имя после удаления пробелов.\n\nif __name__ == "__main__":\n    print(User(id=7, name=" Анна ").model_dump())\n    # Показать создание модели и результат нормализации.\n',
    'from functools import wraps\n# Сохранить имя и документацию исходной функции.\nfrom time import perf_counter\n# Использовать монотонный таймер высокой точности.\n\ndef timed(func):\n    @wraps(func)\n    def wrapper(*args, **kwargs):\n        started = perf_counter()\n        # Запомнить время начала вызова.\n        try:\n            return func(*args, **kwargs)\n            # Передать аргументы и сохранить результат функции.\n        finally:\n            print(perf_counter() - started)\n            # Измерить время даже при исключении.\n    return wrapper\n    # Вернуть обёртку.\n\n@timed\ndef add(a, b):\n    return a + b\n    # Сложить два числа.\n\nprint(add(2, 3))\n# Вызвать декорированную функцию и вывести результат.\n',
  ];
  const pythonMarkdown = index => `Дать готовый Python-код.\n\n\`\`\`python\n${pythonCodes[index]}\`\`\``;
  const rejectedPromise = 'Сейчас напишу нормальный код.';
  const screens = [];
  const interviews = [];
  const transcriptWrites = [];
  const diagnosticWrites = [];
  const pending = [];
  const sockets = new Map();
  const checks = [];
  const routedPaths = [];
  const pass = name => { checks.push(name); console.log(`PASS overlay: ${name}`); };
  const assertInterviewQuestion = (request, expected, label) => {
    assert.ok(request, `${label} must be captured`);
    assert.equal(request.question, expected, `${label} question must match the captured transcript exactly`);
    assert.equal(request.raw_question, expected, `${label} raw_question must match the captured transcript exactly`);
  };

  fixture.handle(async route => {
    const url = new URL(route.request().url());
    routedPaths.push(url.pathname);
    if (!/^https?:/.test(url.protocol)) return route.continue();
    const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/stt/providers') return json({
      default: 'fixture', providers: [{ id: 'fixture', available: true }],
    });
    if (url.pathname === '/license/status') return json({
      status: 'active', plan: 'max', live_allowed: true, tokens_left_month: 999,
    });
    if (url.pathname === '/stt/warmup') return json({ warmed: {}, ms: 0 });
    if (url.pathname === '/providers/readiness') return json({ ok: true, model: 'offline-fixture' });
    if (url.pathname === '/chat/screen/stream') {
      const body = route.request().postDataJSON();
      screens.push(body);
      const marker = `screen-answer-${screens.length}`;
      const text = `Выбрать имя из таблицы Passenger. ${marker}\n\n\`\`\`sql\nSELECT name\n-- Выбрать имя пассажира.\nFROM Passenger\n-- Использовать таблицу пассажиров.\nWHERE name LIKE '%man';\n-- Оставить имена с нужным окончанием.\n\`\`\``;
      const answerText = screenMode === 'python'
        ? `${marker}\n\n${pythonMarkdown(pythonScreenIndex++)}` : text;
      const respond = () => route.fulfill({ status: 200, contentType: 'text/event-stream',
        body: screenMode === 'error'
          ? sse({ type: 'error', code: 'provider_timeout', message: 'Тестовый обрыв соединения. Повторите запрос.' })
          : sse({ type: 'chunk', text: answerText }, { type: 'done', model: 'offline-fixture', task_state: taskState(marker) }),
      }).catch(() => undefined); // cancellation can close a deliberately held request
      if (screenMode === 'hold') { pending.push(respond); return; }
      return respond();
    }
    if (url.pathname === '/chat/interview/stream') {
      const body = route.request().postDataJSON();
      interviews.push(body);
      if (interviewMode === 'reject-code') return route.fulfill({ status: 200, contentType: 'text/event-stream',
        body: sse({ type: 'delivery_contract', version: 1, required: 'code', allow_partial: false },
          { type: 'chunk', text: rejectedPromise },
          { type: 'stream_failed', reason: 'incomplete_response', message: 'Тестовый отказ доставки кода.' }),
      });
      if (interviewMode === 'retry-code') return route.fulfill({ status: 200, contentType: 'text/event-stream',
        body: sse({ type: 'delivery_contract', version: 1, required: 'code', allow_partial: false },
          { type: 'done', spoken: pythonMarkdown(2), id: 'python-delivery-retry' }),
      });
      return route.fulfill({ status: 200, contentType: 'text/event-stream',
        body: sse({ type: 'delivery_contract', version: 1, required: 'text', allow_partial: true },
          { type: 'chunk', text: `Тестовый ответ interview-answer-${interviews.length}.` },
          { type: 'done', spoken: `Тестовый ответ interview-answer-${interviews.length}.`,
            id: `offline-${interviews.length}` }),
      });
    }
    if (url.pathname === '/chat/meeting-summary/stream') {
      return route.fulfill({ status: 200, contentType: 'text/event-stream',
        body: sse({ type: 'chunk', text: 'Тестовая сессия завершена.' }, { type: 'done' }),
      });
    }
    // Fail closed for unexpected AI routes; never fall through to a provider.
    if (url.pathname.startsWith('/chat/')) return route.fulfill({ status: 503,
      contentType: 'application/json', body: '{"detail":"Unexpected offline AI route"}' });
    if (url.pathname.endsWith('/analysis') && route.request().method() === 'POST') {
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"Offline test"}' });
    }
    if (/^\/sessions\/[^/]+\/transcript$/.test(url.pathname) && route.request().method() === 'POST') {
      transcriptWrites.push(route.request().postDataJSON());
    }
    if (/^\/sessions\/[^/]+\/diagnostics$/.test(url.pathname) && route.request().method() === 'PUT') {
      diagnosticWrites.push(route.request().postDataJSON());
    }
    return route.continue();
  });
  await context.routeWebSocket(/\/stt\/stream\?/, socket => {
    const speaker = new URL(socket.url()).searchParams.get('speaker');
    sockets.set(speaker, socket);
    socket.onMessage(message => {
      if (typeof message !== 'string') return; // synthetic silent PCM
      const event = JSON.parse(message);
      if (event.type === 'finalize') socket.send(JSON.stringify({ type: 'force_empty', force_request_id: event.request_id }));
    });
    socket.onClose(() => { if (sockets.get(speaker) === socket) sockets.delete(speaker); });
    socket.send(JSON.stringify({ type: 'ready', engine: 'fixture', model: 'offline', sample_rate: 16000 }));
  });
  await context.addInitScript(() => {
    if (!location.hash.includes('/overlay')) return;
    localStorage.setItem('skillcue.overlayQuickGuideSeen.v1', '1');
    localStorage.setItem('copilot-live-prefs', JSON.stringify({
      sources: { mic: true, system: true }, language: 'ru', audioRate: '16k',
    }));
    window.__overlaySyntheticTracks = [];
    // An in-memory, silent audio track. Never call the native media methods.
    const capture = async () => {
      const audio = new AudioContext();
      const destination = audio.createMediaStreamDestination();
      const tracks = destination.stream.getTracks();
      for (const track of tracks) {
        window.__overlaySyntheticTracks.push(track);
        const stop = track.stop.bind(track);
        track.stop = () => { stop(); void audio.close(); };
      }
      return destination.stream;
    };
    navigator.mediaDevices.getUserMedia = capture;
    navigator.mediaDevices.getDisplayMedia = capture;
  });
  // Stable may already have created its overlay during the earlier anonymous
  // IPC check. Init scripts apply only to new documents; reload that owned
  // renderer after installing all fixture boundaries, before recording.
  const existingOverlay = app.windows().find(page => page.url().includes('#/overlay'));
  if (existingOverlay) await existingOverlay.reload();

  const trigger = async key => app.evaluate((_electron, accelerator) => {
    const callback = globalThis.__overlayShortcuts.get(accelerator);
    if (!callback) throw new Error(`Shortcut not registered: ${accelerator}`);
    callback();
  }, key);
  const nativeState = () => app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('#/overlay'));
    return { visible: win?.isVisible(), top: win?.isAlwaysOnTop(), loadFailure: win?.__overlayLoadFailure,
      ignore: win?.__overlayIgnoreMouseEvents, focusable: win?.isFocusable(), calls: win?.__overlayNativeCalls };
  });

  await main.evaluate(() => window.electronAPI.account.login('alpha-smoke@example.test', 'test-only'));
  await main.evaluate(() => window.electronAPI.overlay.show());
  await until(() => app.windows().some(page => page.url().includes('#/overlay')), 'Overlay renderer must open');
  const overlay = app.windows().find(page => page.url().includes('#/overlay'));
  try {
    // show IPC returns before the renderer is ready; a page handle can still
    // belong to a hidden native window. Wait for actual visibility, not a delay.
    await until(async () => (await nativeState()).visible === true,
      'Native overlay must be shown before its first mouse interaction');
    assert.equal(await overlay.evaluate(() => Array.isArray(window.__overlaySyntheticTracks)), true,
      'Synthetic media fixture must be installed before starting recording');
    await overlay.getByRole('button', { name: 'Начать запись', exact: true }).click();
    await overlay.getByRole('button', { name: 'Поставить запись на паузу', exact: true }).waitFor();
    await until(() => sockets.size === 2, 'Both synthetic audio transports must open');
    await overlay.waitForFunction(() => window.__overlaySyntheticTracks.length === 2);
    assert.equal((await nativeState()).top, true);
    assert.equal(await overlay.locator('textarea').count(), 0);
    pass('start with two synthetic audio sources, always-on-top, no manual composer');

    for (let index = 1; index <= 3; index++) {
      await trigger('CommandOrControl+Shift+Enter');
      await overlay.locator('.ovl-answer-body').filter({ hasText: `screen-answer-${index}` }).waitFor();
      await until(async () => await overlay.locator('.ovl-think-dot, .sc-caret').count() === 0,
        'Completed screen request must clear thinking');
      assert.equal(await overlay.locator('.ovl-answer-issue').count(), 0);
      assert.equal((await nativeState()).visible, true);
      assert.equal((await nativeState()).top, true);
      assert.equal(screens.length, index);
      const body = screens[index - 1];
      assert.ok(Array.isArray(body.current_detail_images), 'Detailed native capture must reach the request body');
      assert.equal(body.current_detail_images.length, 2, 'The entire 1920x1080 native fixture must reach the model as two same-frame crops');
      assert.ok(body.current_detail_images.every(value => /^data:image\/jpeg;base64,/.test(value)));
      assert.ok(body.current_detail_images.reduce((sum, value) => sum + value.length, 0) <= 800_000);
    }
    assert.equal(screens[0].taskAction, 'new');
    assert.equal(screens[1].taskAction, 'continue');
    assert.ok(screens[1].taskState);
    pass('three shortcut -> native capture with complete same-frame details -> structured SSE -> rendered answers, with continuity');

    await overlay.getByRole('button', { name: 'Скопировать', exact: true }).last().click();
    assert.match(await app.evaluate(() => globalThis.__overlayClipboard), /screen-answer-3/);
    assert.match(await app.evaluate(() => globalThis.__overlayClipboard), /SELECT name/);
    pass('copy via real preload/main IPC to isolated clipboard boundary');

    screenMode = 'error';
    await trigger('CommandOrControl+Shift+Enter');
    await overlay.locator('.ovl-answer-issue').filter({ hasText: 'Тестовый обрыв' }).waitFor();
    assert.equal(await overlay.locator('.ovl-think-dot, .sc-caret').count(), 0);
    screenMode = 'success';
    await trigger('CommandOrControl+Shift+Enter');
    await overlay.locator('.ovl-answer-body').filter({ hasText: 'screen-answer-5' }).waitFor();
    assert.equal(await overlay.locator('.ovl-answer-issue').count(), 0);
    pass('visible stream error clears pending state; next shortcut succeeds');

    screenMode = 'hold';
    await trigger('CommandOrControl+Shift+Enter');
    await until(() => pending.length === 1, 'Held screen transport must start');
    await trigger('CommandOrControl+Shift+Enter');
    await sleep(300);
    assert.equal(screens.length, 6, 'Duplicate shortcut must not start a second paid request');
    await overlay.locator('.ovl-close').click();
    await pending.shift()();
    await sleep(150);
    assert.equal(await overlay.locator('.ovl-response').count(), 0, 'Late cancelled output must not resurrect the card');
    screenMode = 'success';
    await trigger('CommandOrControl+Shift+Enter');
    await overlay.locator('.ovl-answer-body').filter({ hasText: 'screen-answer-7' }).waitFor();
    assert.equal(screens[6].taskAction, 'new', 'Clear must discard previous task context');
    pass('duplicate coalescing; cancel with late response; clean new screen request');

    const menuButton = overlay.getByRole('button', { name: 'Меню', exact: true });
    await menuButton.click();
    const menu = overlay.getByRole('region', { name: 'Настройки оверлея' });
    await menu.waitFor();
    for (const name of ['Скрытность', 'Работать под панелью', 'Клики сквозь оверлей', 'Живой транскрипт']) {
      assert.equal(await menu.getByRole('switch', { name, exact: true }).count(), 1);
    }
    const avoidFocus = menu.getByRole('switch', { name: 'Работать под панелью', exact: true });
    await avoidFocus.click();
    await until(async () => (await nativeState()).focusable === false,
      'Do-not-take-focus setting must reach the native window');
    assert.equal((await nativeState()).top, true);
    await avoidFocus.click();
    await until(async () => (await nativeState()).focusable === true, 'Focus setting must be reversible');
    const stealth = menu.getByRole('switch', { name: 'Скрытность', exact: true });
    await stealth.click();
    await until(async () => (await nativeState()).calls.filter(call => call.method === 'setContentProtection')
      .at(-1)?.args[0] === true, 'Stealth setting must enable native capture protection');
    await stealth.click();
    await until(async () => (await nativeState()).calls.filter(call => call.method === 'setContentProtection')
      .at(-1)?.args[0] === false, 'Stealth setting must be reversible');
    const opacity = menu.getByRole('slider', { name: 'Прозрачность', exact: true });
    const oldOpacity = await opacity.inputValue();
    await opacity.focus();
    await overlay.keyboard.press('ArrowRight');
    assert.notEqual(await opacity.inputValue(), oldOpacity);
    await overlay.screenshot({ path: path.join(output, 'overlay-menu.png') });
    await menuButton.click();
    await trigger('CommandOrControl+Alt+0');
    await until(async () => (await nativeState()).ignore === true, 'Zero shortcut must enable native passthrough');
    await trigger('CommandOrControl+Alt+O');
    await until(async () => (await nativeState()).ignore === false, 'Letter shortcut must recover native controls');
    await menuButton.click();
    assert.equal(await menu.getByRole('switch', { name: 'Клики сквозь оверлей', exact: true }).getAttribute('aria-checked'), 'false');
    await menuButton.click();
    pass('menu focus/privacy/opacity controls; zero/letter shortcut callbacks toggle native passthrough');

    const { toggleOverlay } = await main.evaluate(() => window.electronAPI.keybinds.get());
    await trigger(toggleOverlay);
    await until(async () => !(await nativeState()).visible, 'Visibility shortcut must hide');
    await trigger(toggleOverlay);
    await until(async () => (await nativeState()).visible, 'Visibility shortcut must reopen');
    assert.equal((await nativeState()).top, true);
    assert.match(await overlay.locator('.ovl-answer-body').innerText(), /screen-answer-7/);
    pass('hide/show preserves answer and always-on-top');

    screenMode = 'hold';
    await trigger('CommandOrControl+Shift+Enter');
    await until(() => pending.length === 1, 'Pending answer must start before pause/resume');
    await overlay.getByRole('button', { name: 'Поставить запись на паузу', exact: true }).click();
    await until(() => sockets.size === 0, 'Pause during screen answer closes audio');
    await overlay.getByRole('button', { name: 'Продолжить запись', exact: true }).click();
    await until(() => sockets.size === 2, 'Resume during screen answer reconnects audio');
    await until(async () => await overlay.locator('.ovl-think-dot, .sc-caret').count() === 0,
      'Resume context reset must settle the cancelled screen answer');
    await pending.shift()();
    await sleep(150);
    assert.equal(await overlay.locator('.ovl-answer-body').filter({ hasText: 'screen-answer-8' }).count(), 0);
    pass('pause/resume context reset settles a pending screen answer and rejects late output');

    await trigger('CommandOrControl+Shift+Enter');
    await until(() => pending.length === 1, 'Pending answer must start before finish');
    await overlay.getByRole('button', { name: 'Завершить созвон и запись', exact: true }).click();
    await until(() => sockets.size === 0, 'Finish during a pending answer must close speech sockets');
    await until(async () => await overlay.locator('.ovl-think-dot, .sc-caret').count() === 0,
      'Finish must not leave a cancelled answer spinning');
    await pending.shift()();
    await sleep(150);
    assert.equal(await overlay.locator('.ovl-answer-body').filter({ hasText: 'screen-answer-9' }).count(), 0);
    screenMode = 'success';
    await overlay.getByRole('button', { name: 'Начать запись', exact: true }).click();
    await until(() => sockets.size === 2, 'New session after finish must reconnect audio');
    pass('finish cancels pending screen answer without an endless spinner or late response');

    // Exercise actual STT -> hook -> global shortcut -> HTTP -> rendered answer,
    // not a direct call to the answer hook. Microphone/system hardware and AI
    // contents are deliberately synthetic and are not quality claims.
    const questions = [
      'Как построить стратегию тестирования нового REST API?',
      'Чем отличается идемпотентный запрос от неидемпотентного?',
      'Как изолировать тестовые данные в параллельных тестах?',
      'Какие проверки нужны для пагинации списка заказов?',
      'Как обнаружить состояние гонки при изменении баланса?',
      'Зачем нужны фикстуры в Pytest и какие у них области действия?',
      'Как проверить авторизацию пользователя с разными ролями?',
      'Какие причины нестабильных тестов встречаются в CI?',
      'Как выбрать границы транзакции при записи в PostgreSQL?',
      'Как проверить повторную доставку события из очереди сообщений?',
    ];
    for (const [offset, question] of questions.entries()) {
      const index = offset + 1;
      sockets.get('other').send(JSON.stringify({ type: 'transcript',
        text: question, is_final: true, speech_final: true,
        utterance_id: `fixture-${index}`, captured_at_ms: Date.now(),
      }));
      await until(() => transcriptWrites.some(line => line.text === question && line.speaker === 'other'),
        'Interviewer transcript must reach the real hook before requesting its answer');
      await trigger('CommandOrControl+Enter');
      await overlay.locator('.ovl-answer-body').filter({ hasText: `interview-answer-${index}.` }).waitFor();
      assert.equal(interviews.length, index);
      assertInterviewQuestion(interviews[index - 1], question, `Interview request ${index}`);
    }
    pass('ten consecutive synthetic conversation questions with exact request-to-transcript association and rendered answers');

    const candidatePhrase = 'Объясни разницу между PUT и PATCH в HTTP API.';
    sockets.get('me').send(JSON.stringify({ type: 'transcript', text: candidatePhrase,
      is_final: true, speech_final: true, utterance_id: 'candidate-fixture', captured_at_ms: Date.now(),
    }));
    await until(() => transcriptWrites.some(line => line.speaker === 'me' && line.text === candidatePhrase),
      'Candidate transcript must reach the real hook');
    await trigger('CommandOrControl+\\');
    await overlay.locator('.ovl-answer-body').filter({ hasText: 'interview-answer-11.' }).waitFor();
    assert.ok(interviews[10], 'Candidate phrase request must be captured');
    assert.equal(interviews[10].question, interviews[10].raw_question,
      'Candidate phrase request question and raw_question must match exactly');
    assert.ok(interviews[10].question.includes(candidatePhrase),
      'Candidate phrase must be included in the contextual question field');
    pass('candidate phrase shortcut sends the exact captured question immediately');

    await overlay.getByRole('button', { name: 'Поставить запись на паузу', exact: true }).click();
    await until(() => sockets.size === 0, 'Pause closes both speech sockets');
    assert.equal(await overlay.evaluate(() => window.__overlaySyntheticTracks.every(t => t.readyState === 'ended')), true);
    await overlay.getByRole('button', { name: 'Продолжить запись', exact: true }).click();
    await until(() => sockets.size === 2, 'Resume reconnects both speech sockets');
    await trigger('CommandOrControl+Shift+Enter');
    await overlay.locator('.ovl-answer-body').filter({ hasText: 'screen-answer-10' }).waitFor();
    if (pythonDelivery) {
      screenMode = 'python';
      for (const [index, code] of pythonCodes.entries()) {
        const requestCount = screens.length;
        await trigger('CommandOrControl+Shift+Enter');
        await overlay.locator('.ovl-answer-body').filter({ hasText: `screen-answer-${requestCount + 1}` }).waitFor();
        const codeBlock = overlay.locator('.ovl-answer-body pre code');
        await codeBlock.waitFor();
        // NBSP is only the renderer's empty-line placeholder, not code mutation.
        const rendered = (await codeBlock.innerText()).replaceAll('\u00a0', '').trimEnd();
        assert.equal(rendered, code.trimEnd(), `Complete Python fixture ${index + 1} must render without truncation`);
        await overlay.getByRole('button', { name: 'Копировать код', exact: true }).click();
        assert.equal(await app.evaluate(() => globalThis.__overlayClipboard), code.trimEnd(),
          `Copied fixture ${index + 1} must preserve code and Russian comments without Markdown fences`);
        assert.equal(await overlay.locator('.ovl-think-dot, .sc-caret').count(), 0);
        assert.equal(await overlay.locator('.ovl-answer-issue').count(), 0);
        assert.equal(screens.length, requestCount + 1);
        await overlay.screenshot({ path: path.join(output, `python-delivery-${index + 1}.png`) });
      }
      pass('three consecutive Python code fixtures render and copy completely: pytest, Pydantic and decorator');

      const directCodeQuestion = 'Раз, раз, раз, раз. Вот сейчас мне нормальный код.';
      const sendCandidate = async (id, text) => {
        sockets.get('me').send(JSON.stringify({ type: 'transcript', text,
          is_final: true, speech_final: true, utterance_id: id, captured_at_ms: Date.now(),
        }));
        // Each clarification here is distinct. Consecutive equal text is
        // legitimately coalesced, and diagnostics flush only after an answer.
        await until(() => transcriptWrites.some(line => line.speaker === 'me' && line.text === text),
          'Owned code clarification must reach the real hook before its shortcut');
      };
      interviewMode = 'reject-code';
      const rejectedIndex = interviews.length;
      await sendCandidate('python-rejection', directCodeQuestion);
      await trigger('CommandOrControl+\\');
      await overlay.getByRole('alert').filter({ hasText: 'Тестовый отказ доставки кода.' }).waitFor();
      assert.equal(interviews.length, rejectedIndex + 1);
      assert.equal(await overlay.locator('.ovl-answer-body').filter({ hasText: rejectedPromise }).count(), 0);
      assert.equal(await overlay.locator('.ovl-think-dot, .sc-caret').count(), 0);
      const priorTask = interviews[rejectedIndex].active_screen_task;
      assert.ok(priorTask, 'Failure scenario must own a prior screen task');
      interviewMode = 'retry-code';
      const retryQuestion = 'Мне нужен готовый код декоратора.';
      await sendCandidate('python-retry', retryQuestion);
      await trigger('CommandOrControl+\\');
      await overlay.locator('.ovl-answer-body pre code').filter({ hasText: 'def timed(func):' }).waitFor();
      assert.equal(interviews.length, rejectedIndex + 2);
      assert.deepEqual(interviews[rejectedIndex + 1].active_screen_task, priorTask,
        'Rejected promise must not replace the previous active screen task');
      assert.ok(!JSON.stringify(interviews[rejectedIndex + 1].recent_turns).includes(rejectedPromise),
        'Rejected promise must not become successful conversation history');
      assert.ok(interviews[rejectedIndex + 1].question.includes(`Уточнение кандидата:\n${retryQuestion}`));
      await overlay.getByRole('button', { name: 'Копировать код', exact: true }).click();
      assert.equal(await app.evaluate(() => globalThis.__overlayClipboard), pythonCodes[2].trimEnd());
      assert.equal(await overlay.getByRole('alert').filter({ hasText: 'Тестовый отказ доставки кода.' }).count(), 0);
      await overlay.screenshot({ path: path.join(output, 'python-delivery-retry.png') });
      await until(() => diagnosticWrites.some(bundle => bundle.events?.some(event =>
        event.type === 'answer_done' && event.text?.includes('def timed(func):'))),
        'Successful code follow-up must reach the real diagnostics consumer');
      assert.ok(!diagnosticWrites.some(bundle => bundle.events?.some(event =>
        event.type === 'answer_done' && event.text?.includes(rejectedPromise))),
        'Rejected promise must not be diagnosed as a completed answer');
      pass('exact nominal code rejection followed by a distinct code clarification: promise cleared, context/history preserved, code renders and copies');
    }
    await overlay.screenshot({ path: path.join(output, 'overlay-answer.png') });
    await overlay.getByRole('button', { name: 'Завершить созвон и запись', exact: true }).click();
    await until(() => sockets.size === 0, 'Finish must close both speech sockets');
    assert.equal(await overlay.evaluate(() => window.__overlaySyntheticTracks.every(t => t.readyState === 'ended')), true);
    pass('pause/resume and finish release synthetic capture tracks and sockets');

    assert.deepEqual(errors, [], 'Packaged renderers must not throw');
    assert.equal(await app.evaluate(() => globalThis.__alphaSmokeUnexpectedBrowserCalls), 0);
    const nativeCaptureCalls = await app.evaluate(() => globalThis.__alphaSmokeCaptureCalls);
    assert.equal(nativeCaptureCalls, screens.length, 'Every screen request must own exactly one native capture');
    const report = { identity, checks, pythonDelivery, screenRequests: screens.length, interviewRequests: interviews.length,
      nativeCaptureCalls,
      rendererErrors: errors, tested: 'real packaged renderer, hooks, IPC, main shortcut callbacks and native window setters',
      boundaries: 'synthetic screen pixels/audio, intercepted LLM/STT/account transport, isolated clipboard; not physical global keyboard delivery, real speech recognition or model correctness' };
    fs.writeFileSync(path.join(output, 'overlay-smoke.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    await overlay.screenshot({ path: path.join(output, 'overlay-failure.png') }).catch(() => {});
    const state = { checks, screenRequests: screens.length, interviewRequests: interviews.length, errors,
      native: await nativeState(), text: await overlay.locator('body').innerText().catch(() => ''),
      windows: await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => ({
        id: w.id, url: w.webContents.getURL(), visible: w.isVisible(), top: w.isAlwaysOnTop(),
      }))),
      routedPaths,
      document: await overlay.evaluate(() => ({ ready: document.readyState,
        buttons: [...document.querySelectorAll('button')].map(b => ({ label: b.getAttribute('aria-label'), disabled: b.disabled })),
        tracks: window.__overlaySyntheticTracks?.length,
        html: document.body.outerHTML.slice(0, 3000) })),
      nativeControl: await app.evaluate(({ BrowserWindow }) => {
        const rows = [];
        for (const type of ['normal', 'toolbar']) {
          const win = new BrowserWindow({ show: false, ...(type === 'toolbar' ? { type } : {}) });
          for (const level of [undefined, 'floating', 'status', 'pop-up-menu', 'screen-saver']) {
            win.setAlwaysOnTop(true, level);
            rows.push({ type, level, top: win.isAlwaysOnTop() });
          }
          win.destroy();
        }
        return rows;
      }),
    };
    fs.writeFileSync(path.join(output, 'overlay-failure.json'), JSON.stringify(state, null, 2));
    console.error(JSON.stringify(state, null, 2));
    throw error;
  }
}
