import { useEffect, useState } from 'react';

export default function BrowserTaskConnection() {
  const api = window.electronAPI?.browserTask;
  const [state, setState] = useState<{ connected: boolean; registration: string } | null>(null);
  const [issue, setIssue] = useState('');
  useEffect(() => {
    if (!api) return;
    let mounted = true;
    const refresh = () => { void api.status().then(value => { if (mounted) { setState(value); setIssue(''); } }).catch(() => { if (mounted) setIssue('Не удалось проверить соединение'); }); };
    refresh(); const timer = setInterval(refresh, 3000);
    return () => { mounted = false; clearInterval(timer); };
  }, [api]);
  if (!api) return null;
  return <div className="sc-card mb-5 p-5">
    <div className="flex items-center justify-between gap-3"><h3 className="text-sm font-medium">Задание из Chrome</h3><span className="text-xs text-ink-muted">{state?.connected ? 'Подключено' : 'Не подключено'}</span></div>
    <p className="mt-2 text-xs leading-relaxed text-ink-muted">Один раз откройте chrome://extensions → Режим разработчика → Загрузить распакованное расширение. Выберите папку ниже, затем разрешите сайт задания в расширении.</p>
    <p className="mt-2 text-xs leading-relaxed text-ink-muted">Условие и открытые редакторы передаются только по вашему запросу снимка экрана.</p>
    <div className="mt-3 flex gap-2">
      <button className="btn-secondary btn-sm" onClick={() => { void api.openExtensionFolder().catch(() => setIssue('Папка расширения недоступна')); }}>Открыть папку расширения</button>
      <button className="btn-secondary btn-sm" disabled={!state?.connected} onClick={() => { void api.disconnect().then(() => api.status()).then(setState).catch(() => setIssue('Не удалось отключить расширение')); }}>Отключить</button>
    </div>
    {(issue || state?.registration === 'conflict' || state?.registration === 'unavailable') && <p role="status" className="mt-2 text-xs text-ink-muted">{issue || (state?.registration === 'conflict' ? 'Подключение занято другой установкой. Её регистрация сохранена.' : 'Подключение доступно в установленной Windows Alpha.')}</p>}
  </div>;
}
