import { extractTask } from './extract-task.js';
const HOST = 'com.skillcue.alpha.task_document';
let port = null;
let epoch = 0;
let attempts = 0;
let stopped = true;
let reconnectTimer;
let activeLease = null;
let controlGeneration = 0;
let persistence = Promise.resolve();
function persistEnabled(enabled) {
  const write = persistence.then(() => chrome.storage.local.set({ enabled }));
  persistence = write.catch(() => {});
  return write;
}
function dropLease(lease = activeLease) {
  if (!lease) return;
  if (activeLease === lease) activeLease = null;
  for (const dispose of lease.disposers.splice(0)) dispose();
  if (lease.documentId) void chrome.scripting.executeScript({ target: { tabId: lease.tabId, documentIds: [lease.documentId] }, world: 'MAIN', func: extractTask, args: [{ phase: 'release', leaseId: lease.id }] }).catch(() => {});
}
function createLease(request, connection) {
  dropLease();
  const lease = { id: request.captureId, requestEpoch: request.epoch, connection, tabId: undefined, documentId: undefined, disposers: [] };
  activeLease = lease;
  const changed = () => dropLease(lease);
  const listen = (event, listener) => { event.addListener(listener); lease.disposers.push(() => event.removeListener(listener)); };
  // These callbacks inspect identity/status only; they never read another tab's contents.
  listen(chrome.tabs.onActivated, changed);
  listen(chrome.windows.onFocusChanged, changed);
  listen(chrome.tabs.onRemoved, tabId => { if (tabId === lease.tabId) changed(); });
  listen(chrome.tabs.onReplaced, (_added, removed) => { if (removed === lease.tabId) changed(); });
  listen(chrome.tabs.onUpdated, (tabId, change) => { if (tabId === lease.tabId && change.status === 'loading') changed(); });
  listen(chrome.permissions.onRemoved, changed);
  const timer = setTimeout(changed, 10000); lease.disposers.push(() => clearTimeout(timer));
  return lease;
}
function assertLease(lease) {
  if (!lease || activeLease !== lease || port !== lease.connection) throw new Error('Захват отменён или задание изменилось');
}
async function activeTaskTab(lease) {
  const window = await chrome.windows.getLastFocused();
  assertLease(lease);
  if (!window.focused) throw new Error('Chrome не на переднем плане');
  const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
  assertLease(lease);
  if (!tab?.id || !/^https?:\/\//.test(tab.url || '')) throw new Error('Откройте страницу задания');
  if (lease.tabId !== undefined && lease.tabId !== tab.id) throw new Error('Вкладка изменилась');
  lease.tabId = tab.id;
  const pattern = new URL(tab.url).origin + '/*';
  if (!await chrome.permissions.contains({ origins: [pattern] })) throw new Error('Разрешите доступ к этому сайту');
  assertLease(lease);
  return tab;
}
async function capture(request, connection, generation) {
  const reply = { requestId: request.requestId, epoch: request.epoch };
  let lease;
  try {
    if (!['capture', 'validate'].includes(request.type) || typeof request.captureId !== 'string') return;
    lease = request.type === 'capture' ? createLease(request, connection) : activeLease;
    assertLease(lease);
    if (lease.id !== request.captureId || lease.requestEpoch !== request.epoch) throw new Error('Захват не совпадает');
    if (request.type === 'validate' && (!request.expected || request.expected.documentId !== lease.documentId || request.expected.revision !== lease.revision)) throw new Error('Документ не совпадает');
    const tab = await activeTaskTab(lease);
    if (request.expected && tab.id !== request.expected.tabId) throw new Error('Вкладка изменилась');
    if (request.type === 'capture') {
      // Resolve Chrome document identity without accessing a pane or model. Extraction is then document-bound.
      const [probe] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world: 'MAIN', func: extractTask, args: [{ phase: 'arm', leaseId: lease.id, expectedUrl: tab.url }] });
      if (!probe?.result?.armed || !probe.documentId) throw new Error('Документ неактивен');
      lease.documentId = probe.documentId;
      assertLease(lease);
    }
    assertLease(lease);
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [lease.documentId] }, world: 'MAIN', func: extractTask, args: [{ phase: request.type, leaseId: lease.id, expectedUrl: tab.url }] });
    assertLease(lease);
    if (!result?.documentId || !result.result) throw new Error('Документ недоступен');
    const active = await activeTaskTab(lease);
    if (active.id !== tab.id || active.url !== tab.url) throw new Error('Вкладка изменилась');
    const data = result.result;
    if (result.documentId !== lease.documentId) throw new Error('Документ изменился');
    if (data.url !== tab.url || (request.expected && (result.documentId !== request.expected.documentId || data.revision !== request.expected.revision))) throw new Error('Задание изменилось');
    const document = { version: 1, captureId: request.captureId, tabId: tab.id, documentId: result.documentId, capturedAtMs: Date.now(), ...data };
    lease.revision = data.revision;
    const message = { ...reply, type: 'result', document };
    // Reserve room for the native host's foreground metadata within the same frame limit.
    const wireBytes = () => new TextEncoder().encode(JSON.stringify(message)).length;
    if (wireBytes() > 524288 - 1024) {
      document.completeness = 'partial';
      document.issues = document.issues.slice(0, 31).concat('Часть текста не передана: предел 524288 байт');
      while (wireBytes() > 524288 - 1024) {
        const largest = document.documents.reduce((a, b) => !a || b.text.length > a.text.length ? b : a, null);
        if (!largest?.text.length) throw new Error('Метаданные превышают предел передачи');
        largest.text = largest.text.slice(0, Math.floor(largest.text.length / 2));
      }
    }
    if (generation === epoch && port === connection) connection.postMessage(message);
  } catch {
    dropLease(lease);
    if (generation === epoch && port === connection) connection.postMessage({ ...reply, type: 'error' });
  } finally {
    if (request.type === 'validate') dropLease(lease);
  }
}
function connect() {
  if (port || stopped) return;
  const connection = chrome.runtime.connectNative(HOST);
  port = connection; const generation = ++epoch;
  connection.onMessage.addListener(request => {
    if (port !== connection || generation !== epoch || stopped) return;
    attempts = 0;
    if (request.type === 'cancel') dropLease(); else void capture(request, connection, generation);
  });
  connection.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port !== connection || generation !== epoch) return;
    dropLease();
    port = null; epoch++;
    if (!stopped && attempts < 6) {
      const commandGeneration = controlGeneration;
      reconnectTimer = setTimeout(() => {
        if (commandGeneration === controlGeneration) connect();
      }, Math.min(30000, 1000 * 2 ** attempts++));
    }
  });
}
function stopConnection() {
  dropLease();
  stopped = true; epoch++; clearTimeout(reconnectTimer);
  const old = port; port = null; old?.disconnect();
}
async function enable(generation, respond) {
  try {
    await persistEnabled(true);
    if (generation === controlGeneration) {
      chrome.alarms.create('skillcue-reconnect', { periodInMinutes: 1 });
      connect();
    }
  } catch {
    if (generation === controlGeneration) {
      stopConnection();
      await chrome.alarms.clear('skillcue-reconnect').catch(() => {});
    }
  }
  respond({ connected: !!port });
}
async function disconnect(generation, respond) {
  stopConnection();
  await persistEnabled(false).catch(() => {});
  if (generation === controlGeneration) await chrome.alarms.clear('skillcue-reconnect').catch(() => {});
  respond({ connected: !!port });
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  if (message.type === 'status') { respond({ connected: !!port }); return; }
  if (message.type === 'connect') {
    const generation = ++controlGeneration;
    stopped = false; attempts = 0;
    clearTimeout(reconnectTimer);
    void enable(generation, respond);
    return true;
  }
  if (message.type === 'disconnect') { void disconnect(++controlGeneration, respond); return true; }
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== 'skillcue-reconnect' || stopped || port) return;
  attempts = 0;
  clearTimeout(reconnectTimer);
  connect();
});
const bootstrapGeneration = controlGeneration;
void chrome.storage.local.get('enabled').then(value => {
  if (bootstrapGeneration !== controlGeneration) return;
  stopped = value.enabled !== true;
  if (!stopped) connect();
}).catch(() => {
  if (bootstrapGeneration === controlGeneration) stopped = true;
});
