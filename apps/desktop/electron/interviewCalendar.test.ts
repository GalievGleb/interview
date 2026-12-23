import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InterviewCalendarStore,
  analyzeInterviewMessage,
  canLinkSessionToInterview,
  chooseThreadSlot,
  findNextInterviewSlots,
  findNearestCurrentInterview,
  findRecruiterInterviewSlots,
  formatRecruiterInterviewSlotRu,
  isInterviewSlotAvailable,
  parseInterviewSlots,
  requestsCandidateInterviewAvailability,
  type InterviewCalendarEvent,
  type InterviewCalendarSettings,
  type InterviewCalendarState,
} from './interviewCalendar';

describe('overlay interview association', () => {
  it('selects the nearest confirmed call inside the live window', () => {
    const now = new Date('2026-08-20T16:00:00+07:00');
    const base = {
      vacancyTitle: 'QA', companyName: 'Acme', type: 'hr' as const,
      status: 'confirmed' as const, source: 'manual' as const,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
    const events: InterviewCalendarEvent[] = [
      { ...base, id: 'later', startAt: '2026-08-20T16:40:00+07:00', endAt: '2026-08-20T17:10:00+07:00' },
      { ...base, id: 'now', startAt: '2026-08-20T16:00:00+07:00', endAt: '2026-08-20T16:30:00+07:00' },
      { ...base, id: 'cancelled', status: 'cancelled', startAt: '2026-08-20T16:00:00+07:00', endAt: '2026-08-20T16:30:00+07:00' },
    ];
    expect(findNearestCurrentInterview(events, now)?.id).toBe('now');
  });
});

const tempRoots: string[] = [];

describe('saved calendar timezone', () => {
  const now = new Date('2026-09-28T00:00:00Z');
  it.each([
    ['Europe/Moscow', '2026-09-28T07:00:00.000Z'],
    ['Asia/Krasnoyarsk', '2026-09-28T03:00:00.000Z'],
    ['America/Los_Angeles', '2026-09-28T17:00:00.000Z'],
  ])('uses %s wall time for generation, validation and parsing', (timezone, expected) => {
    const config = settings({ timezone, availability: [{ id: 'm', weekday: 1, startMinutes: 600, endMinutes: 720 }] });
    expect(findNextInterviewSlots(config, [], now, 1)[0]?.toISOString()).toBe(expected);
    expect(isInterviewSlotAvailable(new Date(expected), config, [], 60, now)).toBe(true);
    expect(parseInterviewSlots('28 сентября 2026 в 10:00', now, timezone).map(d => d.toISOString())).toEqual([expected]);
    expect(findRecruiterInterviewSlots(config, [], now, 1)[0]?.toISOString()).toBe(expected);
  });
  it('allows a window ending exactly at midnight in its own timezone', () => {
    const config = settings({ timezone: 'America/Los_Angeles', availability: [{ id: 'm', weekday: 1, startMinutes: 1380, endMinutes: 1440 }] });
    expect(isInterviewSlotAvailable(new Date('2026-09-29T06:00:00Z'), config, [], 60, now)).toBe(true);
    expect(findNextInterviewSlots(config, [], now, 1)[0]?.toISOString()).toBe('2026-09-29T06:00:00.000Z');
  });
  it('bases relative dates on the saved date across UTC midnight', () => {
    expect(parseInterviewSlots('завтра в 10:00', new Date('2026-09-28T22:00:00Z'), 'Europe/Moscow')[0]?.toISOString()).toBe('2026-09-30T07:00:00.000Z');
  });
  it('rejects DST gaps and chooses the first fold instant', () => {
    expect(parseInterviewSlots('8 марта 2026 в 02:30', new Date('2026-03-01T00:00:00Z'), 'America/New_York')).toEqual([]);
    expect(parseInterviewSlots('1 ноября 2026 в 01:30', new Date('2026-10-30T00:00:00Z'), 'America/New_York')[0]?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
  it('keeps a valid duration spanning the repeated hour available at its earliest instant', () => {
    const config = settings({ timezone: 'America/New_York', availability: [{ id: 'fold', weekday: 0, startMinutes: 60, endMinutes: 180 }] });
    const before = new Date('2026-11-01T00:00:00Z');
    expect(isInterviewSlotAvailable(new Date('2026-11-01T05:00:00Z'), config, [], 60, before)).toBe(true);
    expect(findNextInterviewSlots(config, [], before, 1)[0]?.toISOString()).toBe('2026-11-01T05:00:00.000Z');
  });
  it('rejects a fold interval whose endpoints fit but whose interior leaves availability', () => {
    const config = settings({ timezone: 'America/New_York', defaultDurationMin: 60,
      availability: [{ id: 'short-fold', weekday: 0, startMinutes: 90, endMinutes: 105 }] });
    const before = new Date('2026-11-01T00:00:00Z');
    // 05:30Z = 01:30 EDT; 06:30Z = 01:30 EST. The intervening 01:50 EDT
    // and 01:00 EST both fall outside the configured 01:30–01:45 window.
    expect(isInterviewSlotAvailable(new Date('2026-11-01T05:30:00Z'), config, [], 60, before)).toBe(false);
    expect(findNextInterviewSlots(config, [], before, 1)).toEqual([]);
  });
  it('allows a short call in either fold occurrence and an end exactly at the transition', () => {
    const config = settings({ timezone: 'America/New_York',
      availability: [{ id: 'fold-end', weekday: 0, startMinutes: 90, endMinutes: 120 }] });
    const before = new Date('2026-11-01T00:00:00Z');
    expect(isInterviewSlotAvailable(new Date('2026-11-01T05:30:00Z'), config, [], 30, before)).toBe(true);
    expect(isInterviewSlotAvailable(new Date('2026-11-01T06:30:00Z'), config, [], 30, before)).toBe(true);
  });
  it('falls back safely for invalid stored zones', () => {
    expect(() => formatRecruiterInterviewSlotRu(now, now, 'Not/AZone')).not.toThrow();
  });
});

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function settings(overrides: Partial<InterviewCalendarSettings> = {}): InterviewCalendarSettings {
  return {
    availabilityConfigured: true,
    availability: [
      { id: 'mon-am', weekday: 1, startMinutes: 10 * 60, endMinutes: 14 * 60 },
      { id: 'mon-pm', weekday: 1, startMinutes: 16 * 60, endMinutes: 19 * 60 },
    ],
    defaultDurationMin: 60,
    minimumNoticeMin: 0,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...overrides,
  };
}

describe('interview message parsing', () => {
  it.each(['31 февраля 2027 в 15:00', '31.02.2027 в 15:00', '29 февраля в 15:00'])(
    'rejects an impossible calendar day: %s', (text) => {
      expect(parseInterviewSlots(`Встреча ${text}`, new Date(2026, 8, 27))).toEqual([]);
    },
  );

  it.each(['Не подходит первый вариант', 'Не подтверждаю встречу 28 сентября 2026 в 11:00'])(
    'does not classify a rejection as confirmation: %s', (text) => {
      expect(analyzeInterviewMessage(text, new Date(2026, 8, 27)).isConfirmation).toBe(false);
    },
  );
  it('extracts a relative Russian date, time and technical stage', () => {
    const now = new Date(2026, 7, 6, 10, 0);
    const analysis = analyzeInterviewMessage(
      'Приглашаем на техническое интервью завтра в 15:30. Вам удобно?',
      now,
    );

    expect(analysis.isSchedulingMessage).toBe(true);
    expect(analysis.type).toBe('technical');
    expect(analysis.slots).toHaveLength(1);
    expect(analysis.slots[0].getDate()).toBe(7);
    expect(analysis.slots[0].getHours()).toBe(15);
    expect(analysis.slots[0].getMinutes()).toBe(30);
  });

  it('understands several recruiter alternatives', () => {
    const now = new Date(2026, 7, 6, 10, 0);
    const slots = parseInterviewSlots(
      'Можем в понедельник в 11:00 или во вторник в 17:00',
      now,
    );

    expect(slots).toHaveLength(2);
    expect(slots.map((slot) => slot.getHours())).toEqual([11, 17]);
  });

  it('does not confuse a dotted date with a time', () => {
    const now = new Date(2026, 7, 6, 10, 0);
    const slots = parseInterviewSlots('Встреча 10.08 в 15:00', now);
    expect(slots).toHaveLength(1);
    expect(slots[0].getDate()).toBe(10);
    expect(slots[0].getHours()).toBe(15);
    expect(slots[0].getMinutes()).toBe(0);
  });

  it('recognizes an ordinal answer as confirmation of a previous option', () => {
    const analysis = analyzeInterviewMessage('Отлично, давайте второй вариант');
    expect(analysis.isSchedulingMessage).toBe(true);
    expect(analysis.isConfirmation).toBe(true);
  });

  it('does not treat an ordinary recruiter question as scheduling', () => {
    const analysis = analyzeInterviewMessage('Расскажите, пожалуйста, о вашем опыте с Playwright.');
    expect(analysis.isSchedulingMessage).toBe(false);
  });

  it('offers own slots only after an explicit request for candidate availability', () => {
    expect(requestsCandidateInterviewAvailability(
      'Приглашаем вас на техническое интервью. Будем рады знакомству!',
    )).toBe(false);
    expect(requestsCandidateInterviewAvailability(
      'Приглашаем вас на техническое интервью. Подскажите, пожалуйста, удобные дату и время.',
    )).toBe(true);
    expect(analyzeInterviewMessage(
      'Приглашаем вас на техническое интервью. Будем рады знакомству!',
    ).requestsCandidateAvailability).toBe(false);
  });
});

describe('availability and conflicts', () => {
  const offered = ['2026-09-28T04:00:00.000Z', '2026-09-28T09:00:00.000Z'];
  it.each(['Первый вариант не устраивает', 'Первый вариант — не сейчас', 'Не против первого варианта'])(
    'requires clarification for standalone negation instead of choosing a slot: %s', (text) => {
      expect(chooseThreadSlot(text, offered)).toBeNull();
    },
  );
  it.each(['Не подходит первый вариант', 'Нет, первый вариант', 'Не первый вариант', 'Отлично', 'Давайте первый или второй вариант', 'Давайте третий вариант'])(
    'does not guess a rejected or ambiguous choice: %s', (text) => {
      expect(chooseThreadSlot(text, offered)).toBeNull();
    },
  );
  it.each(['Не подходит', 'Подумаю', 'Не могу в это время'])(
    'requires positive confirmation even for a single slot: %s', (text) => {
      expect(chooseThreadSlot(text, offered.slice(0, 1))).toBeNull();
    },
  );
  it.each(['invalid', '2027-02-31T04:00:00.000Z'])(
    'does not select an invalid offered date: %s', (slot) => {
      expect(chooseThreadSlot('Давайте первый вариант', [slot])).toBeNull();
    },
  );
  it('keeps unambiguous ordinal and single-slot positive confirmations', () => {
    expect(chooseThreadSlot('Давайте второй вариант', offered)?.toISOString()).toBe(offered[1]);
    expect(chooseThreadSlot('Отлично', [offered[0]])?.toISOString()).toBe(offered[0]);
  });
  const monday = new Date(2026, 7, 10, 10, 0);

  it('accepts only slots fully inside a configured interval', () => {
    expect(isInterviewSlotAvailable(new Date(2026, 7, 10, 10, 0), settings(), [], 60, monday)).toBe(true);
    expect(isInterviewSlotAvailable(new Date(2026, 7, 10, 13, 30), settings(), [], 60, monday)).toBe(false);
    expect(isInterviewSlotAvailable(new Date(2026, 7, 10, 15, 0), settings(), [], 60, monday)).toBe(false);
  });

  it('rejects collisions with a proposed or confirmed interview', () => {
    const event: InterviewCalendarEvent = {
      id: 'existing',
      vacancyTitle: 'QA',
      companyName: 'Acme',
      type: 'hr',
      status: 'confirmed',
      startAt: new Date(2026, 7, 10, 11, 0).toISOString(),
      endAt: new Date(2026, 7, 10, 12, 0).toISOString(),
      source: 'manual',
      createdAt: monday.toISOString(),
      updatedAt: monday.toISOString(),
    };

    expect(isInterviewSlotAvailable(new Date(2026, 7, 10, 11, 30), settings(), [event], 60, monday)).toBe(false);
    expect(isInterviewSlotAvailable(new Date(2026, 7, 10, 12, 0), settings(), [event], 60, monday)).toBe(true);
  });

  it('offers the next non-conflicting windows instead of a rejected HR slot', () => {
    const event: InterviewCalendarEvent = {
      id: 'busy',
      vacancyTitle: 'Backend',
      companyName: 'Busy Co',
      type: 'technical',
      status: 'proposed',
      startAt: new Date(2026, 7, 10, 10, 0).toISOString(),
      endAt: new Date(2026, 7, 10, 11, 0).toISOString(),
      source: 'hh',
      createdAt: monday.toISOString(),
      updatedAt: monday.toISOString(),
    };

    const slots = findNextInterviewSlots(settings(), [event], new Date(2026, 7, 10, 9, 10), 3);
    expect(slots).toHaveLength(3);
    expect(slots[0].getHours()).toBe(11);
    expect(slots[1].getHours()).toBe(16);
    expect(slots[2].getDate()).toBe(17);
  });

  it('prefers concrete free alternatives today and tomorrow for a recruiter', () => {
    const now = new Date(2026, 7, 10, 9, 10);
    const recruiterSettings = settings({
      availability: [
        { id: 'mon', weekday: 1, startMinutes: 10 * 60, endMinutes: 14 * 60 },
        { id: 'tue', weekday: 2, startMinutes: 11 * 60, endMinutes: 14 * 60 },
      ],
    });

    const slots = findRecruiterInterviewSlots(recruiterSettings, [], now, 3);
    expect(slots).toHaveLength(3);
    expect(slots.map((slot) => [slot.getDate(), slot.getHours()])).toEqual([
      [10, 10],
      [10, 11],
      [11, 11],
    ]);
    expect(formatRecruiterInterviewSlotRu(slots[0], now)).toBe('сегодня в 10:00');
    expect(formatRecruiterInterviewSlotRu(slots[2], now)).toBe('завтра в 11:00');
  });

  it('adds the configured timezone to recruiter-facing slots', () => {
    const value = new Date('2026-08-10T04:00:00.000Z');
    const now = new Date('2026-08-09T04:00:00.000Z');
    expect(formatRecruiterInterviewSlotRu(value, now, 'Asia/Krasnoyarsk'))
      .toContain('UTC+7, Красноярск');
  });

  it('offers several times on the nearest later workday when the weekend is unavailable', () => {
    const saturday = new Date(2026, 7, 8, 18, 30);
    const weekdaySettings = settings({
      availability: [
        { id: 'mon', weekday: 1, startMinutes: 7 * 60, endMinutes: 14 * 60 },
      ],
      defaultDurationMin: 30,
      minimumNoticeMin: 24 * 60,
    });

    const slots = findRecruiterInterviewSlots(weekdaySettings, [], saturday, 3);
    expect(slots.map((slot) => [slot.getDate(), slot.getHours()])).toEqual([
      [10, 7],
      [10, 8],
      [10, 9],
    ]);
  });

  it('matches an ordinal confirmation to the alternatives previously sent by the bot', () => {
    const offered = [
      new Date(2026, 7, 10, 11, 0).toISOString(),
      new Date(2026, 7, 10, 16, 0).toISOString(),
    ];
    expect(chooseThreadSlot('Отлично, давайте второй вариант', offered)?.toISOString()).toBe(offered[1]);
  });
});

describe('InterviewCalendarStore', () => {
  it('retains a completed HH stage and its outcome when rescheduling and cancelling the next stage', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-calendar-history-'));
    tempRoots.push(root);
    const store = new InterviewCalendarStore(root);
    const base = { negotiationKey: 'QA\u0000Acme', vacancyTitle: 'QA', companyName: 'Acme' };
    const old = store.scheduleFromNegotiation({ ...base, type: 'hr', status: 'confirmed', start: new Date('2026-09-25T04:00:00Z') }).events[0];
    store.saveOutcome(old.id, {
      sessionId: 'hr-session', headline: 'HR complete', facts: ['role'], conditions: [], nextSteps: ['technical'], openQuestions: [], createdAt: '2026-09-25T05:00:00Z',
    }, new Date('2026-09-25T05:00:00Z'));
    const completed = store.getEvent(old.id);
    store.scheduleFromNegotiation({ ...base, type: 'technical', status: 'confirmed', start: new Date('2026-09-28T04:00:00Z') });
    expect(store.getState().events).toHaveLength(2);
    const next = store.getState().events.find((event) => event.id !== old.id)!;
    expect(next.journeyId).toBe(completed?.journeyId);
    expect(next.sessionId).toBeUndefined();
    expect(next.completedAt).toBeUndefined();
    expect(next.outcome).toBeUndefined();
    store.scheduleFromNegotiation({ ...base, type: 'technical', status: 'confirmed', start: new Date('2026-09-29T04:00:00Z') });
    expect(store.getState().events).toHaveLength(2);
    expect(store.getEvent(next.id)?.startAt).toBe('2026-09-29T04:00:00.000Z');
    store.cancelNegotiation(base.negotiationKey);
    const restored = new InterviewCalendarStore(root);
    expect(restored.getEvent(old.id)).toEqual(completed);
    expect(restored.getEvent(next.id)?.status).toBe('cancelled');
    restored.upsertEvent({ ...completed!, notes: 'Explicit history correction' });
    expect(restored.getEvent(old.id)?.notes).toBe('Explicit history correction');
    expect(restored.getState().events).toHaveLength(2);
  });
  it('persists availability and deduplicates an HH event by negotiation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-calendar-'));
    tempRoots.push(root);
    const store = new InterviewCalendarStore(root);
    store.saveSettings(settings());
    store.scheduleFromNegotiation({
      negotiationKey: 'QA\u0000Acme',
      vacancyTitle: 'QA',
      companyName: 'Acme',
      type: 'hr',
      start: new Date(2026, 7, 10, 11, 0),
      status: 'proposed',
    });
    store.scheduleFromNegotiation({
      negotiationKey: 'QA\u0000Acme',
      vacancyTitle: 'QA',
      companyName: 'Acme',
      type: 'hr',
      start: new Date(2026, 7, 10, 11, 0),
      status: 'confirmed',
    });

    const restored = new InterviewCalendarStore(root).getState();
    expect(restored.settings.availabilityConfigured).toBe(true);
    expect(restored.events).toHaveLength(1);
    expect(restored.events[0].status).toBe('confirmed');
  });

  it('deletes an event and keeps a linked session outcome on the same event', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-calendar-link-'));
    tempRoots.push(root);
    const store = new InterviewCalendarStore(root);
    const created = store.upsertEvent({
      vacancyTitle: 'QA Automation',
      companyName: 'Acme',
      type: 'hr',
      status: 'confirmed',
      startAt: new Date(2026, 7, 10, 11, 0).toISOString(),
      endAt: new Date(2026, 7, 10, 12, 0).toISOString(),
      source: 'manual',
    }).events[0];

    const sessionTime = new Date(2026, 7, 10, 10, 30);
    store.attachSession(created.id, 'session-one', sessionTime);
    store.saveOutcome(created.id, {
      sessionId: 'session-one',
      headline: 'Обсудили роль и следующий этап.',
      facts: ['Команда из пяти человек'],
      conditions: ['Удалённая работа'],
      nextSteps: ['Техническое интервью'],
      openQuestions: ['Вилка зарплаты'],
      createdAt: sessionTime.toISOString(),
    }, sessionTime);

    const restored = new InterviewCalendarStore(root);
    expect(restored.getEvent(created.id)?.sessionId).toBe('session-one');
    expect(restored.getEvent(created.id)?.outcome?.conditions).toEqual(['Удалённая работа']);
    expect(restored.removeEvent(created.id).events).toHaveLength(0);
  });

  it('links later stages to one vacancy journey without reusing the previous recording', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-calendar-journey-'));
    tempRoots.push(root);
    const store = new InterviewCalendarStore(root);
    const hr = store.upsertEvent({
      vacancyTitle: 'QA Automation',
      companyName: 'Acme',
      type: 'hr',
      status: 'confirmed',
      completedAt: '2026-08-10T04:30:00.000Z',
      startAt: '2026-08-10T04:00:00.000Z',
      endAt: '2026-08-10T04:30:00.000Z',
      source: 'manual',
      vacancyUrl: 'https://hh.ru/vacancy/136064787',
      vacancyDescription: 'Python, Playwright, API testing',
      sessionId: 'hr-session',
    }).events[0];

    const technical = store.upsertEvent({
      vacancyTitle: 'QA Automation',
      companyName: 'Acme',
      type: 'technical',
      status: 'confirmed',
      startAt: '2026-08-12T04:00:00.000Z',
      endAt: '2026-08-12T05:00:00.000Z',
      source: 'manual',
      vacancyUrl: 'https://hh.ru/vacancy/136064787',
    }).events.find((event) => event.type === 'technical');

    expect(technical).toMatchObject({
      journeyId: hr.journeyId,
      vacancyDescription: 'Python, Playwright, API testing',
      vacancyUrl: 'https://hh.ru/vacancy/136064787',
    });
    expect(technical?.sessionId).toBeUndefined();
  });

  it('does not let an early practice session complete tomorrow\'s interview', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-calendar-practice-'));
    tempRoots.push(root);
    const store = new InterviewCalendarStore(root);
    const scheduled = store.upsertEvent({
      vacancyTitle: 'QA AUTO',
      companyName: 'MTC',
      type: 'technical',
      status: 'confirmed',
      startAt: '2026-08-10T04:00:00.000Z',
      endAt: '2026-08-10T05:00:00.000Z',
      source: 'manual',
    }).events[0];
    const practiceTime = new Date('2026-08-09T11:22:00.635Z');

    expect(canLinkSessionToInterview(scheduled, practiceTime)).toBe(false);
    store.attachSession(scheduled.id, 'practice-session', practiceTime);
    store.saveOutcome(scheduled.id, {
      sessionId: 'practice-session',
      headline: 'Проверка оверлея',
      facts: [],
      conditions: [],
      nextSteps: [],
      openQuestions: [],
      createdAt: practiceTime.toISOString(),
    }, practiceTime);

    expect(store.getEvent(scheduled.id)).toMatchObject({
      startAt: scheduled.startAt,
      status: 'confirmed',
    });
    expect(store.getEvent(scheduled.id)?.sessionId).toBeUndefined();
    expect(store.getEvent(scheduled.id)?.completedAt).toBeUndefined();
    expect(store.getEvent(scheduled.id)?.outcome).toBeUndefined();
  });

  it('repairs a prematurely completed future interview while loading persisted data', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-calendar-repair-'));
    tempRoots.push(root);
    const store = new InterviewCalendarStore(root);
    const state = store.upsertEvent({
      vacancyTitle: 'QA AUTO',
      companyName: 'MTC',
      type: 'technical',
      status: 'confirmed',
      startAt: '2026-08-10T04:00:00.000Z',
      endAt: '2026-08-10T05:00:00.000Z',
      source: 'manual',
    });
    state.events[0] = {
      ...state.events[0],
      sessionId: 'practice-session',
      completedAt: '2026-08-09T11:22:00.635Z',
      outcome: {
        sessionId: 'practice-session',
        headline: 'Проверка оверлея',
        facts: [],
        conditions: [],
        nextSteps: [],
        openQuestions: [],
        createdAt: '2026-08-09T11:22:00.635Z',
      },
    };
    const persistedPath = path.join(root, 'interview-calendar.json');
    fs.writeFileSync(persistedPath, JSON.stringify(state, null, 2), 'utf8');

    const restored = new InterviewCalendarStore(root);
    expect(restored.getEvent(state.events[0].id)?.sessionId).toBeUndefined();
    expect(restored.getEvent(state.events[0].id)?.completedAt).toBeUndefined();
    expect(restored.getEvent(state.events[0].id)?.outcome).toBeUndefined();

    const repairedOnDisk = JSON.parse(fs.readFileSync(persistedPath, 'utf8')) as InterviewCalendarState;
    expect(repairedOnDisk.events[0].completedAt).toBeUndefined();
    expect(repairedOnDisk.events[0].outcome).toBeUndefined();
  });
});
