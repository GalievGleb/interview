// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import InterviewCalendarPage from './InterviewCalendarPage';
import type { InterviewCalendarState } from '../types/electron';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([
  ['Europe/Moscow', 'Москва', '2026-09-28T07:00:00.000Z', '2026-09-28T08:00:00.000Z', '2026-09-28T08:30:00.000Z', '2026-09-28T09:30:00.000Z'],
  ['Asia/Krasnoyarsk', 'Красноярск', '2026-09-28T03:00:00.000Z', '2026-09-28T04:00:00.000Z', '2026-09-28T04:30:00.000Z', '2026-09-28T05:30:00.000Z'],
])('displays and saves %s wall time consistently with availability', async (timezone, city, startAt, endAt, savedStart, savedEnd) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-27T06:00:00Z'));
  const state: InterviewCalendarState = {
    settings: { availabilityConfigured: true, timezone, minimumNoticeMin: 0, defaultDurationMin: 60,
      availability: [{ id: 'm', weekday: 1, startMinutes: 600, endMinutes: 720 }] },
    scheduling: [],
    events: [{ id: 'event', vacancyTitle: 'QA', companyName: 'Example', type: 'hr', status: 'confirmed', source: 'manual',
      startAt, endAt, createdAt: '2026-09-27T00:00:00Z', updatedAt: '2026-09-27T00:00:00Z' }],
  };
  const saved: unknown[] = [];
  window.electronAPI = { interviewCalendar: { getState: async () => state, onState: () => () => {},
    upsertEvent: async (draft: unknown) => { saved.push(draft); return state; },
  } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter><InterviewCalendarPage /></MemoryRouter>);
  const edit = await screen.findByRole('button', { name: 'Изменить: Example, 10:00' });
  expect(screen.getByText('ЗАВТРА · 10:00')).toBeTruthy();
  expect(screen.getAllByText(new RegExp(city)).length).toBeGreaterThan(0);
  expect(edit.style.gridColumn).toBe('2');
  const availability = document.getElementById('availability-settings')!;
  fireEvent.click(within(availability).getByRole('button', { name: 'Изменить' }));
  expect(within(availability).getByText(new RegExp(city)).textContent).toContain(city);
  fireEvent.click(edit);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText(new RegExp(`понедельник, 28 сентября.*10:00.*${city}`))).toBeTruthy();
  const input = screen.getByLabelText('Начало') as HTMLInputElement;
  expect(input.value).toBe('2026-09-28T10:00');
  expect((screen.getByLabelText('Окончание') as HTMLSelectElement).selectedOptions[0].textContent).toBe('до 11:00');
  fireEvent.change(input, { target: { value: '2026-09-28T11:30' } });
  expect(within(dialog).getByText(new RegExp(`понедельник, 28 сентября.*11:30.*${city}`))).toBeTruthy();
  expect((screen.getByLabelText('Окончание') as HTMLSelectElement).selectedOptions[0].textContent).toBe('до 12:30');
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatchObject({ startAt: savedStart, endAt: savedEnd });
}, 15_000);

it('does not change an existing second-fold instant when saving unchanged wall time', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-31T06:00:00Z'));
  const state: InterviewCalendarState = {
    settings: { availabilityConfigured: true, timezone: 'America/New_York', minimumNoticeMin: 0, defaultDurationMin: 60, availability: [] },
    scheduling: [], events: [{ id: 'fold', vacancyTitle: 'QA', companyName: 'Fold', type: 'hr', status: 'confirmed', source: 'manual',
      startAt: '2026-11-01T06:30:00.000Z', endAt: '2026-11-01T07:30:00.000Z', createdAt: '2026-10-30T00:00:00Z', updatedAt: '2026-10-30T00:00:00Z' }],
  };
  const saved: unknown[] = [];
  window.electronAPI = { interviewCalendar: { getState: async () => state, onState: () => () => {}, upsertEvent: async (draft: unknown) => { saved.push(draft); return state; } } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter><InterviewCalendarPage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Изменить: Fold, 01:30' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText(/воскресенье, 1 ноября.*01:30.*UTC-5.*New York/)).toBeTruthy();
  expect(within(dialog).queryByText(/UTC-4/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatchObject({ startAt: '2026-11-01T06:30:00.000Z', endAt: '2026-11-01T07:30:00.000Z' });
  fireEvent.click(screen.getByRole('button', { name: 'Изменить: Fold, 01:30' }));
  fireEvent.change(screen.getByLabelText('Начало'), { target: { value: '2026-03-08T02:30' } });
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
  expect(screen.getByRole('alert').textContent).toContain('Такого местного времени нет');
  expect(saved).toHaveLength(1);
});

it('keeps the week zone date-independent when browsing beyond the daylight-saving transition', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-31T06:00:00Z'));
  const state: InterviewCalendarState = {
    settings: { availabilityConfigured: true, timezone: 'America/New_York', minimumNoticeMin: 0, defaultDurationMin: 60, availability: [] },
    scheduling: [], events: [],
  };
  window.electronAPI = { interviewCalendar: { getState: async () => state, onState: () => () => {} } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter><InterviewCalendarPage /></MemoryRouter>);
  await screen.findByText(/октябрь 2026.*Нажмите или протяните/);
  fireEvent.click(screen.getByRole('button', { name: 'Следующая неделя' }));
  const heading = screen.getByText(/ноябрь 2026.*Нажмите или протяните/);
  expect(heading.textContent).toContain('America/New_York');
  expect(heading.textContent).not.toMatch(/UTC[+-]/);
});
