import { contextBridge, ipcRenderer } from 'electron';

// Sandboxed Electron preloads may only require Electron and a small built-in
// module allowlist. Keep this startup queue self-contained: a relative require
// makes the whole preload abort before electronAPI is exposed.
class QueuedRendererSignal {
  private pending = false;
  private subscriber: (() => void) | null = null;

  constructor(channel: string) {
    ipcRenderer.on(channel, () => {
      if (this.subscriber) {
        this.subscriber();
        return;
      }
      this.pending = true;
    });
  }

  subscribe(callback: () => void): () => void {
    this.subscriber = callback;
    if (this.pending) {
      this.pending = false;
      callback();
    }
    return () => {
      if (this.subscriber === callback) this.subscriber = null;
    };
  }
}

const candidateFollowUpSignal = new QueuedRendererSignal(
  'overlay:candidate-follow-up',
);

const api = {
  ...(process.platform === 'win32' && process.argv.includes('--skillcue-alpha-browser-task') ? {
    browserTask: {
      status: () => ipcRenderer.invoke('browser-task:status'),
      openExtensionFolder: () => ipcRenderer.invoke('browser-task:open-folder'),
      disconnect: () => ipcRenderer.invoke('browser-task:disconnect'),
      cancelCapture: () => ipcRenderer.invoke('browser-task:cancel-capture'),
    },
  } : {}),
  platform: process.platform as 'darwin' | 'win32' | 'linux',
  getApiUrl: () => ipcRenderer.invoke('app:getApiUrl'),
  getApiToken: () => ipcRenderer.invoke('app:getApiToken'),
  getBuildChannel: () => ipcRenderer.invoke('app:getBuildChannel'),
  getVersion: () => ipcRenderer.invoke('app:getVersion'),
  writeClipboardText: (text: string) => ipcRenderer.invoke('app:writeClipboardText', text),
  getAutoLaunch: () => ipcRenderer.invoke('app:getAutoLaunch'),
  setAutoLaunch: (enable: boolean) => ipcRenderer.invoke('app:setAutoLaunch', enable),
  openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
  mediaPermissions: {
    getStatus: () => ipcRenderer.invoke('media-permissions:get-status'),
    requestMicrophone: () => ipcRenderer.invoke('media-permissions:request-microphone'),
    openSettings: (kind: 'microphone' | 'screen') =>
      ipcRenderer.invoke('media-permissions:open-settings', kind),
  },
  notifyReadinessFailure: (code: 'provider_unavailable') =>
    ipcRenderer.invoke('app:notifyReadinessFailure', code),
  operationalTelemetry: {
    getState: () => ipcRenderer.invoke('app:operationalTelemetry:getState'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('app:operationalTelemetry:setEnabled', enabled),
  },
  account: {
    getState: () => ipcRenderer.invoke('account:get-state'),
    refresh: () => ipcRenderer.invoke('account:refresh'),
    importLicense: (key: string) => ipcRenderer.invoke('account:import-license', key),
    googleLogin: () => ipcRenderer.invoke('account:google-login'),
    register: (email: string, password: string) => ipcRenderer.invoke('account:register', email, password),
    verifyEmail: (email: string, code: string) => ipcRenderer.invoke('account:verify-email', email, code),
    login: (email: string, password: string) => ipcRenderer.invoke('account:login', email, password),
    requestVerification: (email: string) => ipcRenderer.invoke('account:request-verification', email),
    requestPasswordReset: (email: string) => ipcRenderer.invoke('account:request-password-reset', email),
    confirmPasswordReset: (email: string, code: string, password: string) =>
      ipcRenderer.invoke('account:confirm-password-reset', email, code, password),
    listDevices: () => ipcRenderer.invoke('account:list-devices'),
    revokeDevice: (sessionId: string) => ipcRenderer.invoke('account:revoke-device', sessionId),
    createCheckout: (plan: 'BASIC' | 'PRO', provider: 'stripe' | 'yookassa', period: 'monthly' | 'yearly') =>
      ipcRenderer.invoke('account:create-checkout', plan, provider, period),
    logout: () => ipcRenderer.invoke('account:logout'),
    onState: (cb: (state: unknown) => void) => {
      const handler = (_e: unknown, state: unknown) => cb(state);
      ipcRenderer.on('account:state', handler);
      return () => ipcRenderer.removeListener('account:state', handler);
    },
  },
  backup: {
    keys: () => ipcRenderer.invoke('backup:keys'),
    export: (rendererStorage: Record<string, string>) => ipcRenderer.invoke('backup:export', rendererStorage),
    preview: () => ipcRenderer.invoke('backup:preview'),
    prepare: (token: string) => ipcRenderer.invoke('backup:prepare', token),
    cancel: (token: string) => ipcRenderer.invoke('backup:cancel', token),
    apply: (token: string, rendererStorage: Record<string, string>) =>
      ipcRenderer.invoke('backup:apply', token, rendererStorage),
    restart: () => ipcRenderer.invoke('backup:restart'),
  },
  quit: () => ipcRenderer.invoke('app:quit'),
  collectDiagnostics: (extra: Array<{ name: string; content: string }>) =>
    ipcRenderer.invoke('app:collectDiagnostics', extra),
  shareSessionReport: (input: {
    filename: string;
    content: string;
    message?: string;
    action?: 'telegram' | 'open';
  }) =>
    ipcRenderer.invoke('app:shareSessionReport', input),
  keybinds: {
    get: () => ipcRenderer.invoke('keybinds:get'),
    setToggleOverlay: (accelerator: string) =>
      ipcRenderer.invoke('keybinds:setToggleOverlay', accelerator),
  },
  hhAssistant: {
    getState: () => ipcRenderer.invoke('hh-assistant:get-state'),
    saveConfig: (config: unknown) =>
      ipcRenderer.invoke('hh-assistant:save-config', config),
    openBrowser: (platform?: 'hh' | 'linkedin' | 'avito') => ipcRenderer.invoke('hh-assistant:open-browser', platform),
    scan: (platform?: 'hh' | 'linkedin' | 'avito') => ipcRenderer.invoke('hh-assistant:scan', platform),
    runNow: () => ipcRenderer.invoke('hh-assistant:run-now'),
    applyVacancyUrl: (url: string) => ipcRenderer.invoke('hh-assistant:apply-vacancy-url', url),
    applyAll: () => ipcRenderer.invoke('hh-assistant:apply-all'),
    applyOne: (vacancyId: string) => ipcRenderer.invoke('hh-assistant:apply-one', vacancyId),
    answerScreeningQuestions: (vacancyId: string, answers: unknown) =>
      ipcRenderer.invoke('hh-assistant:answer-screening-questions', vacancyId, answers),
    suggestScreeningAnswer: (vacancyId: string, questionId: string, currentAnswer?: string) =>
      ipcRenderer.invoke('hh-assistant:suggest-screening-answer', vacancyId, questionId, currentAnswer),
    forgetScreeningFact: (factId: string) =>
      ipcRenderer.invoke('hh-assistant:forget-screening-fact', factId),
    skipScreeningVacancy: (vacancyId: string) =>
      ipcRenderer.invoke('hh-assistant:skip-screening-vacancy', vacancyId),
    restoreSkippedScreeningVacancy: (vacancyId: string) =>
      ipcRenderer.invoke('hh-assistant:restore-skipped-screening-vacancy', vacancyId),
    stopApply: () => ipcRenderer.invoke('hh-assistant:stop-apply'),
    setDailySchedule: (enabled: boolean) =>
      ipcRenderer.invoke('hh-assistant:set-daily-schedule', enabled),
    openVacancy: (vacancyId: string) =>
      ipcRenderer.invoke('hh-assistant:open-vacancy', vacancyId),
    fillLetter: (vacancyId: string) =>
      ipcRenderer.invoke('hh-assistant:fill-letter', vacancyId),
    mark: (vacancyId: string, status: 'sent' | 'skipped') =>
      ipcRenderer.invoke('hh-assistant:mark', vacancyId, status),
    closeBrowser: () => ipcRenderer.invoke('hh-assistant:close-browser'),
    logout: () => ipcRenderer.invoke('hh-assistant:logout'),
    login: (login: string, password: string) =>
      ipcRenderer.invoke('hh-assistant:login', login, password),
    requestLoginCode: (email: string) =>
      ipcRenderer.invoke('hh-assistant:request-login-code', email),
    confirmLoginCode: (code: string) =>
      ipcRenderer.invoke('hh-assistant:confirm-login-code', code),
    getResumes: () => ipcRenderer.invoke('hh-assistant:get-resumes'),
    getResumeContent: (resumeId: string) =>
      ipcRenderer.invoke('hh-assistant:get-resume-content', resumeId),
    inspectVacancyUrl: (url: string) =>
      ipcRenderer.invoke('hh-assistant:inspect-vacancy-url', url),
    onState: (cb: (state: unknown) => void) => {
      const handler = (_e: unknown, state: unknown) => cb(state);
      ipcRenderer.on('hh-assistant:state', handler);
      return () => ipcRenderer.removeListener('hh-assistant:state', handler);
    },
  },
  // ─── HH OAuth ────────────────────────────────────────────────────────
  hhOAuth: {
    getState: () => ipcRenderer.invoke('hh-oauth:get-state'),
    getConfig: () => ipcRenderer.invoke('hh-oauth:get-config'),
    saveConfig: (config: unknown) =>
      ipcRenderer.invoke('hh-oauth:save-config', config),
    startAuth: () => ipcRenderer.invoke('hh-oauth:start-auth'),
    exchangeCode: (code: string) => ipcRenderer.invoke('hh-oauth:exchange-code', code),
    logout: () => ipcRenderer.invoke('hh-oauth:logout'),
    getResumes: () => ipcRenderer.invoke('hh-oauth:get-resumes'),
    getMe: () => ipcRenderer.invoke('hh-oauth:get-me'),
  },
  // ─── HH Chat Browser ──────────────────────────────────────────────────
  hhChat: {
    getState: () => ipcRenderer.invoke('hh-chat:get-state'),
    getConfig: () => ipcRenderer.invoke('hh-chat:get-config'),
    saveConfig: (config: unknown) =>
      ipcRenderer.invoke('hh-chat:save-config', config),
    setEnabled: (enabled: boolean) =>
      ipcRenderer.invoke('hh-chat:set-enabled', enabled),
    pollNow: () => ipcRenderer.invoke('hh-chat:poll-now'),
    prepareDecisionDrafts: () => ipcRenderer.invoke('hh-chat:prepare-decision-drafts'),
    answerDecision: (decisionId: string, answer: string, remember = true) =>
      ipcRenderer.invoke('hh-chat:answer-decision', decisionId, answer, remember),
    declineDecision: (decisionId: string) =>
      ipcRenderer.invoke('hh-chat:decline-decision', decisionId),
    forgetFact: (factId: string) => ipcRenderer.invoke('hh-chat:forget-fact', factId),
  },
  interviewCalendar: {
    getState: () => ipcRenderer.invoke('interview-calendar:get-state'),
    saveSettings: (settings: unknown) =>
      ipcRenderer.invoke('interview-calendar:save-settings', settings),
    upsertEvent: (event: unknown) =>
      ipcRenderer.invoke('interview-calendar:upsert-event', event),
    removeEvent: (id: string) =>
      ipcRenderer.invoke('interview-calendar:remove-event', id),
    attachSession: (eventId: string, sessionId: string) =>
      ipcRenderer.invoke('interview-calendar:attach-session', eventId, sessionId),
    saveOutcome: (eventId: string, outcome: unknown) =>
      ipcRenderer.invoke('interview-calendar:save-outcome', eventId, outcome),
    dismissThread: (id: string) =>
      ipcRenderer.invoke('interview-calendar:dismiss-thread', id),
    onState: (cb: (state: unknown) => void) => {
      const handler = (_e: unknown, state: unknown) => cb(state);
      ipcRenderer.on('interview-calendar:state', handler);
      return () => ipcRenderer.removeListener('interview-calendar:state', handler);
    },
  },
  onBackendStatus: (cb: (status: unknown) => void) => {
    const handler = (_e: unknown, status: unknown) => cb(status);
    ipcRenderer.on('backend:status', handler);
    return () => ipcRenderer.removeListener('backend:status', handler);
  },
  overlay: {
    toggle: () => ipcRenderer.invoke('overlay:toggle'),
    getWindowState: () => ipcRenderer.invoke('overlay:get-window-state'),
    show: () => ipcRenderer.invoke('overlay:show'),
    showForInterviewEvent: (eventId: string) =>
      ipcRenderer.invoke('overlay:showForInterviewEvent', eventId),
    getInterviewContext: () => ipcRenderer.invoke('overlay:getInterviewContext'),
    clearInterviewContext: () => ipcRenderer.invoke('overlay:clearInterviewContext'),
    onInterviewContext: (cb: (event: unknown) => void) => {
      const handler = (_e: unknown, event: unknown) => cb(event);
      ipcRenderer.on('overlay:interview-context', handler);
      return () => ipcRenderer.removeListener('overlay:interview-context', handler);
    },
    onOpenRequested: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('overlay:open-requested', handler);
      return () => ipcRenderer.removeListener('overlay:open-requested', handler);
    },
    hide: () => ipcRenderer.invoke('overlay:hide'),
    openApp: () => ipcRenderer.invoke('overlay:openApp'),
    captureScreen: () => ipcRenderer.invoke('overlay:captureScreen'),
    ...(process.platform === 'win32' ? {
      captureScreenDetailed: () => ipcRenderer.invoke('overlay:captureScreenDetailed'),
    } : {}),
    openSettings: (section?: string) => ipcRenderer.invoke('overlay:openSettings', section),
    openSessionAnalysis: (sessionId: string) =>
      ipcRenderer.invoke('overlay:openSessionAnalysis', sessionId),
    setContentProtection: (enable: boolean) =>
      ipcRenderer.invoke('overlay:setContentProtection', enable),
    move: (dx: number, dy: number) => ipcRenderer.invoke('overlay:move', dx, dy),
    setFocusable: (focusable: boolean) =>
      ipcRenderer.invoke('overlay:setFocusable', focusable),
    // Клики «сквозь» оверлей: работать в приложении под панелью, не задевая её.
    setClickThrough: (enable: boolean) =>
      ipcRenderer.invoke('overlay:setClickThrough', enable),
    // Увеличить/уменьшить окно оверлея (dw/dh в px).
    resize: (dw: number, dh: number) => ipcRenderer.invoke('overlay:resize', dw, dh),
    // Оверлей → главное окно: live-сессия запущена/остановлена (сайдбар-таймер).
    setLiveState: (active: boolean) => ipcRenderer.invoke('overlay:liveState', active),
    onForceAnswer: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('overlay:force-answer', handler);
      return () => ipcRenderer.removeListener('overlay:force-answer', handler);
    },
    onForceScreenAnswer: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('overlay:force-screen-answer', handler);
      return () => ipcRenderer.removeListener('overlay:force-screen-answer', handler);
    },
    onCandidateFollowUp: (cb: () => void) => candidateFollowUpSignal.subscribe(cb),
    onToggleClickThrough: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('overlay:toggle-click-through', handler);
      return () => ipcRenderer.removeListener('overlay:toggle-click-through', handler);
    },
    onScroll: (cb: (direction: -1 | 1) => void) => {
      const handler = (_event: unknown, direction: -1 | 1) => cb(direction);
      ipcRenderer.on('overlay:scroll', handler);
      return () => ipcRenderer.removeListener('overlay:scroll', handler);
    },
    onNavigateHistory: (cb: (direction: -1 | 1) => void) => {
      const handler = (_event: unknown, direction: -1 | 1) => cb(direction);
      ipcRenderer.on('overlay:navigate-history', handler);
      return () => ipcRenderer.removeListener('overlay:navigate-history', handler);
    },
    onSelectViewTab: (cb: (tab: 'live' | 'screen') => void) => {
      const handler = (_event: unknown, tab: 'live' | 'screen') => cb(tab);
      ipcRenderer.on('overlay:select-view-tab', handler);
      return () => ipcRenderer.removeListener('overlay:select-view-tab', handler);
    },
  },
  window: {
    setSkipTaskbar: (skip: boolean) => ipcRenderer.invoke('window:setSkipTaskbar', skip),
    setTitleBarTheme: (theme: 'dark' | 'light') =>
      ipcRenderer.invoke('window:setTitleBarTheme', theme),
  },
  // Main-window navigation requested from the overlay (e.g. open Settings).
  onNavigate: (cb: (path: string) => void) => {
    const handler = (_e: unknown, path: string) => cb(path);
    ipcRenderer.on('app:navigate', handler);
    return () => ipcRenderer.removeListener('app:navigate', handler);
  },
  // Live-состояние из окна оверлея — чтобы главное окно показывало хронометр.
  onLiveState: (cb: (active: boolean) => void) => {
    const handler = (_e: unknown, active: boolean) => cb(active);
    ipcRenderer.on('app:live-state', handler);
    return () => ipcRenderer.removeListener('app:live-state', handler);
  },
  // Ключ лицензии из ссылки skillcue://activate?key=… (после оплаты на сайте).
  onActivateLicense: (cb: (key: string) => void) => {
    const handler = (_e: unknown, key: string) => cb(key);
    ipcRenderer.on('deeplink:activate', handler);
    return () => ipcRenderer.removeListener('deeplink:activate', handler);
  },
  updater: {
    onStatus: (cb: (status: unknown) => void) => {
      const handler = (_e: unknown, status: unknown) => cb(status);
      ipcRenderer.on('updater:status', handler);
      return () => ipcRenderer.removeListener('updater:status', handler);
    },
    install: () => ipcRenderer.invoke('updater:install'),
    check: () => ipcRenderer.invoke('updater:check'),
    getStatus: () => ipcRenderer.invoke('updater:get-status'),
  },
};

contextBridge.exposeInMainWorld('electronAPI', api);
