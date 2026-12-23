const status = document.getElementById('status');
const allow = document.getElementById('allow');
let pattern;
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
try {
  const url = new URL(tab.url);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
  pattern = url.origin + '/*'; document.getElementById('site').textContent = url.origin;
} catch { allow.disabled = true; document.getElementById('site').textContent = 'Откройте страницу задания'; }
const refresh = async () => {
  const state = await chrome.runtime.sendMessage({ type: 'status' });
  status.textContent = state.connected ? 'Соединение с Alpha открыто' : 'Нет соединения с Alpha';
};
allow.addEventListener('click', async () => {
  try {
    // User gesture grants one exact origin; never request blanket host access.
    if (await chrome.permissions.request({ origins: [pattern] })) await chrome.runtime.sendMessage({ type: 'connect' });
    await refresh();
  } catch { status.textContent = 'Запустите Alpha и попробуйте ещё раз'; }
});
document.getElementById('disconnect').addEventListener('click', async () => { await chrome.runtime.sendMessage({ type: 'disconnect' }); await refresh(); });
await refresh();
