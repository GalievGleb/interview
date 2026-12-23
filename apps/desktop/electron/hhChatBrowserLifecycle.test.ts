import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHAT_CONFIG, HhChatBrowser } from './hhChatBrowser';

const directories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

class Locator {
  constructor(private readonly readNodes: () => Node[]) {}

  first() { return this.nth(0); }
  nth(index: number) { return new Locator(() => this.readNodes().slice(index, index + 1)); }
  async count() { return this.readNodes().length; }
  async isVisible() { return this.readNodes().length > 0; }
  async waitFor() {
    if (this.readNodes().length === 0) throw new Error('not visible');
  }
  async innerText() { return this.readNodes()[0]?.text ?? ''; }
  async getAttribute(name: string) { return this.readNodes()[0]?.attrs?.[name] ?? null; }
  async evaluate() { return this.readNodes()[0]?.isMine ? 'message_my' : ''; }
  locator(selector: string) {
    return new Locator(() => this.readNodes().flatMap((node) => node.children?.(selector) ?? []));
  }
  async click() { await this.readNodes()[0]?.click?.(); }
  async fill(value: string) { this.readNodes()[0].value = value; }
  async inputValue() { return this.readNodes()[0]?.value ?? ''; }
}

interface Node {
  text?: string;
  attrs?: Record<string, string>;
  isMine?: boolean;
  value?: string;
  click?: () => Promise<void> | void;
  children?: (selector: string) => Node[];
}

interface Message {
  text: string;
  isMine: boolean;
}

interface Negotiation {
  title: string;
  company: string;
  url: string;
  messages: Message[];
  unread?: boolean;
}

const selectors = {
  rows: '[data-qa="negotiations-item"]',
  vacancy: '[data-qa="negotiations-item-vacancy"]',
  company: '[data-qa="negotiations-item-company"]',
  open: '[data-qa="open_chat"]',
  header: '[data-qa="chatik-header-vacancy-link-text"]',
  messages: '[data-qa^="chatik-chat-message-"]',
  input: '[data-qa="chatik-new-message-text"]',
  send: '[data-qa="chatik-do-send-message"]',
};

function negotiation(index: number, messages: Message[] = [
  { text: 'Чем отличается HTTP от HTTPS?', isMine: false },
]): Negotiation {
  return {
    title: `QA ${index}`,
    company: `Company ${index}`,
    url: `https://hh.ru/vacancy/${index}`,
    messages,
  };
}

function fakeBrowser(pages: Negotiation[][]) {
  let url = 'https://hh.ru/applicant/negotiations';
  let selected: Negotiation | null = null;
  const opened: string[] = [];
  const sends: string[] = [];
  const input: Node = { value: '' };
  const pageIndex = () => Number(new URL(url).searchParams.get('page') ?? '0');
  const frame = {
    url: () => 'https://chatik.hh.ru/chat/offline',
    locator(selector: string) {
      return new Locator(() => {
        if (selector === 'body') return [{ text: `${selected?.title ?? ''} HR` }];
        if (selector === selectors.header) return [{ text: selected?.title ?? '' }];
        if (selector === selectors.input) return [input];
        if (selector === selectors.send) return [{ click: async () => {
          sends.push(input.value ?? '');
          selected?.messages.push({ text: input.value ?? '', isMine: true });
        } }];
        if (selector === selectors.messages) {
          return (selected?.messages ?? []).map((message, index) => {
            const dataQa = `chatik-chat-message-${index + 1}`;
            return {
              ...message,
              attrs: { 'data-qa': dataQa },
              children: (child: string) => {
                if (child === `[data-qa="${dataQa}-text"]`) return [{ text: message.text }];
                if (child.includes('message_my') && message.isMine) return [{}];
                return [];
              },
            };
          });
        }
        return [];
      });
    },
  };
  const page = {
    isClosed: () => false,
    url: () => url,
    goto: async (next: string) => { url = next; },
    frames: () => selected ? [frame] : [],
    locator(selector: string) {
      return new Locator(() => selector !== selectors.rows ? [] : (pages[pageIndex()] ?? []).map((row) => ({
        text: `${row.title} ${row.company}`,
        children: (child: string) => {
          if (child === selectors.vacancy) return [{ text: row.title, attrs: { href: row.url } }];
          if (child === selectors.company) return [{ text: row.company }];
          if (child.includes('[data-qa*="new-message"]') && row.unread) return [{}];
          if (child === selectors.open) return [{ click: async () => {
            selected = row;
            opened.push(row.company);
          } }];
          return [];
        },
      })));
    },
  };
  return { page, opened, sends };
}

function fixture(
  pages: Negotiation[][],
  llm: (prompt: string) => Promise<string>,
  pendingNegotiationKey?: string,
  afterBackgroundAction?: () => Promise<void>,
) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-hh-lifecycle-'));
  directories.push(userDataDir);
  const pendingDecisions = pendingNegotiationKey ? [{
    id: 'pending-1',
    negotiationKey: pendingNegotiationKey,
    messageId: `${pendingNegotiationKey}:chatik-chat-message-1`,
    vacancyTitle: pendingNegotiationKey.split('\u0000')[0],
    companyName: pendingNegotiationKey.split('\u0000')[1],
    recruiterMessage: 'Нужен ответ',
    question: 'Уточните ответ',
    kind: 'candidate_fact',
    createdAt: new Date(0).toISOString(),
  }] : [];
  fs.writeFileSync(path.join(userDataDir, 'hh-chat-browser.json'), JSON.stringify({
    config: { ...DEFAULT_CHAT_CONFIG, enabled: true, replyDelaySec: 0 },
    replyHistoryVersion: 1,
    seenMessageIds: [],
    pendingDecisions,
  }));
  const external = fakeBrowser(pages);
  return {
    chat: new HhChatBrowser(userDataDir, async () => external.page as never, llm,
      undefined, undefined, undefined, afterBackgroundAction),
    external,
  };
}

describe('HH chat lifecycle ownership', () => {
  it('keeps the shared page locked until restoring the user tab finishes', async () => {
    const restoring = deferred<void>();
    const restored = deferred<void>();
    const { chat, external } = fixture([[negotiation(1, [
      { text: 'Already answered', isMine: true },
    ])]], async () => '', undefined, async () => {
      restoring.resolve();
      await restored.promise;
    });
    const first = chat.pollNow();
    await restoring.promise;
    const opened = external.opened.length;
    const locked = chat.getState().polling;
    const overlap = chat.pollNow();
    await new Promise((done) => setImmediate(done));
    const openedDuringRestore = external.opened.length;
    restored.resolve();
    await Promise.all([first, overlap]);
    chat.dispose();
    expect(locked).toBe(true);
    expect(openedDuringRestore).toBe(opened);
  });

  it.each(['dispose', 'disable-enable'] as const)(
    'does not resurrect an old scheduling chain after %s during a timer poll', async (action) => {
      vi.useFakeTimers();
      const started = deferred<void>();
      const page = deferred<null>();
      let reads = 0;
      const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-hh-timer-'));
      directories.push(userDataDir);
      const chat = new HhChatBrowser(userDataDir, async () => {
        reads += 1;
        if (reads === 1) { started.resolve(); return page.promise; }
        return null;
      }, async () => '');
      chat.saveConfig({ pollIntervalSec: 30, enabled: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await started.promise;
      if (action === 'dispose') chat.dispose();
      else { chat.setEnabled(false); chat.setEnabled(true); }
      page.resolve(null);
      await vi.advanceTimersByTimeAsync(30_000);
      chat.dispose();
      expect(reads).toBe(action === 'dispose' ? 1 : 2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('keeps the original poll owner locked and cancelled across disable then enable', async () => {
    const started = deferred<void>();
    const result = deferred<string>();
    let calls = 0;
    const { chat, external } = fixture([[negotiation(1)]], async () => {
      calls += 1;
      started.resolve();
      return result.promise;
    });

    const first = chat.pollNow();
    await started.promise;
    chat.setEnabled(false);
    chat.setEnabled(true);
    const overlap = chat.pollNow();
    await new Promise((done) => setImmediate(done));

    expect(chat.getState().polling).toBe(true);
    expect(calls).toBe(1);
    result.resolve('HTTPS шифрует соединение, HTTP передаёт данные без шифрования.');
    await Promise.all([first, overlap]);
    expect(external.sends).toEqual([]);
    expect(chat.getState().polling).toBe(false);
    chat.dispose();
  });

  it('invalidates a generated answer when the account is reset without releasing its owner early', async () => {
    const started = deferred<void>();
    const result = deferred<string>();
    const { chat, external } = fixture([[negotiation(1)]], async () => {
      started.resolve();
      return result.promise;
    });

    const polling = chat.pollNow();
    await started.promise;
    chat.resetAccountSession();
    expect(chat.getState().polling).toBe(true);
    result.resolve('HTTPS шифрует соединение, HTTP передаёт данные без шифрования.');
    await polling;

    expect(external.sends).toEqual([]);
    expect(chat.getState()).toMatchObject({ enabled: false, polling: false, conversations: [] });
    chat.dispose();
  });

  it('invalidates a generated answer when disposed and releases the owner only after completion', async () => {
    const started = deferred<void>();
    const result = deferred<string>();
    const { chat, external } = fixture([[negotiation(1)]], async () => {
      started.resolve();
      return result.promise;
    });

    const polling = chat.pollNow();
    await started.promise;
    chat.dispose();
    expect(chat.getState().polling).toBe(true);
    result.resolve('HTTPS шифрует соединение, HTTP передаёт данные без шифрования.');
    await polling;

    expect(external.sends).toEqual([]);
    expect(chat.getState().polling).toBe(false);
  });
});

describe('HH bounded negotiation discovery', () => {
  it('discovers a later-page chat even while a first-page pending chat remains prioritized', async () => {
    const pending = negotiation(1, [{ text: 'Ожидаю уточнения.', isMine: true }]);
    const later = negotiation(21);
    const { chat, external } = fixture(
      [[pending], [later]],
      async () => 'HTTPS шифрует соединение, HTTP передаёт данные без шифрования.',
      `${pending.title}\u0000${pending.company}`,
    );

    for (let pass = 0; pass < 4; pass += 1) await chat.pollNow();

    expect(external.opened).toContain(later.company);
    expect(external.sends).toHaveLength(1);
    expect(chat.getState().repliesToday).toBe(1);
    chat.dispose();
  });

  it('continues beyond the three-page recovery window and wraps only after an empty page', async () => {
    const answered = (index: number) => negotiation(index, [{ text: 'Уже отвечено.', isMine: true }]);
    const fourthPage = negotiation(61);
    const { chat, external } = fixture([
      [answered(1)],
      [answered(21)],
      [answered(41)],
      [fourthPage],
    ], async () => 'HTTPS шифрует соединение, HTTP передаёт данные без шифрования.');

    for (let pass = 0; pass < 5; pass += 1) await chat.pollNow();

    expect(external.opened).toContain(fourthPage.company);
    expect(external.sends).toHaveLength(1);
    chat.dispose();
  });

  it('checks an unread later-page row before older rows while preserving its page-relative index', async () => {
    const unread = { ...negotiation(25), unread: true };
    const { chat, external } = fixture([
      [negotiation(1, [{ text: 'Уже отвечено.', isMine: true }])],
      [
        negotiation(21, [{ text: 'Уже отвечено.', isMine: true }]),
        negotiation(22, [{ text: 'Уже отвечено.', isMine: true }]),
        negotiation(23, [{ text: 'Уже отвечено.', isMine: true }]),
        negotiation(24, [{ text: 'Уже отвечено.', isMine: true }]),
        unread,
      ],
    ], async () => 'HTTPS шифрует соединение, HTTP передаёт данные без шифрования.');

    await chat.pollNow();
    await chat.pollNow();

    expect(external.opened[1]).toBe(unread.company);
    expect(external.sends).toHaveLength(1);
    chat.dispose();
  });
});

describe('HH newest message scraping', () => {
  it('keeps the newest 150 exact message roots in chronological order despite nested matches', async () => {
    const roots: Node[] = Array.from({ length: 151 }, (_, index) => {
      const dataQa = `chatik-chat-message-${index + 1}`;
      return {
        text: `Сообщение ${index + 1}`,
        attrs: { 'data-qa': dataQa },
        children: (selector: string) => selector === `[data-qa="${dataQa}-text"]`
          ? [{ text: `Сообщение ${index + 1}` }]
          : [],
      };
    });
    const candidates = roots.flatMap((root) => [
      root,
      { text: 'вложенный узел', attrs: { 'data-qa': `${root.attrs?.['data-qa']}-text` } },
    ]);
    const frame = {
      locator: () => new Locator(() => candidates),
    };
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-hh-scrape-'));
    directories.push(userDataDir);
    const chat = new HhChatBrowser(userDataDir, async () => null, async () => '');
    const internal = chat as unknown as {
      scrapeMessages: (currentFrame: unknown) => Promise<Array<{ id: string; text: string }>>;
    };

    const messages = await internal.scrapeMessages(frame);

    expect(messages).toHaveLength(150);
    expect(messages[0]).toMatchObject({ id: 'chatik-chat-message-2', text: 'Сообщение 2' });
    expect(messages.at(-1)).toMatchObject({ id: 'chatik-chat-message-151', text: 'Сообщение 151' });
    chat.dispose();
  });
});
