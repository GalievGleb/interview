// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import HhHrProfilePage from './HhHrProfilePage';

afterEach(() => { cleanup(); localStorage.clear(); });

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const questionState = (prompt: string) => ({
  screeningFacts: [], queue: [{ key: 'hh:1', id: '1', platform: 'hh',
    title: 'QA', company: 'Example', status: 'needs_input',
    pendingQuestions: [{ id: prompt, prompt, kind: 'text', required: true, options: [] }],
  }],
});

it('keeps a live question when the initial snapshot arrives late', async () => {
  const initial = deferred<ReturnType<typeof questionState>>();
  let emit!: (state: ReturnType<typeof questionState>) => void;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { hhAssistant: {
    getState: () => initial.promise,
    onState: (listener: typeof emit) => { emit = listener; return () => {}; },
    suggestScreeningAnswer: vi.fn(() => new Promise(() => {})),
  } } });
  render(<MemoryRouter><HhHrProfilePage /></MemoryRouter>);

  await act(async () => emit(questionState('Новый вопрос?')));
  expect(screen.getByRole('textbox', { name: 'Новый вопрос?' })).toBeTruthy();
  await act(async () => initial.resolve(questionState('Устаревший вопрос?')));
  expect(screen.getByRole('textbox', { name: 'Новый вопрос?' })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Устаревший вопрос?' })).toBeNull();
});

it('ignores an initial rejection after a live state and unsubscribes on unmount', async () => {
  const initial = deferred<ReturnType<typeof questionState>>();
  let emit!: (state: ReturnType<typeof questionState>) => void;
  const unsubscribe = vi.fn();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { hhAssistant: {
    getState: () => initial.promise,
    onState: (listener: typeof emit) => { emit = listener; return unsubscribe; },
    suggestScreeningAnswer: vi.fn(() => new Promise(() => {})),
  } } });
  const view = render(<MemoryRouter><HhHrProfilePage /></MemoryRouter>);

  await act(async () => emit(questionState('Актуальный вопрос?')));
  await act(async () => initial.reject(new Error('old bootstrap failed')));
  expect(screen.getByRole('textbox', { name: 'Актуальный вопрос?' })).toBeTruthy();
  expect(screen.queryByText('old bootstrap failed')).toBeNull();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
  await act(async () => emit(questionState('После размонтирования?')));
});

it('keeps a failed screening submission visible after an unrelated queue event', async () => {
  let emit!: (state: ReturnType<typeof questionState>) => void;
  const answerScreeningQuestions = vi.fn().mockRejectedValue(new Error('submit failed'));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { hhAssistant: {
    getState: async () => questionState('Опыт?'),
    onState: (listener: typeof emit) => { emit = listener; return () => {}; },
    suggestScreeningAnswer: vi.fn(() => new Promise(() => {})),
    answerScreeningQuestions,
  } } });
  render(<MemoryRouter><HhHrProfilePage /></MemoryRouter>);
  const field = await screen.findByRole('textbox', { name: 'Опыт?' });
  fireEvent.change(field, { target: { value: 'Три года' } });
  fireEvent.click(screen.getByRole('button', { name: /Отправить ответы/ }));
  expect(await screen.findByText('submit failed')).toBeTruthy();
  await act(async () => emit(questionState('Опыт?')));
  expect(screen.getByText('submit failed')).toBeTruthy();
});

it('clears an obsolete initialization failure and finishes loading on a live event', async () => {
  let emit!: (state: ReturnType<typeof questionState>) => void;
  const initial = deferred<ReturnType<typeof questionState>>();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { hhAssistant: {
    getState: () => initial.promise,
    onState: (listener: typeof emit) => { emit = listener; return () => {}; },
    suggestScreeningAnswer: vi.fn(() => new Promise(() => {})),
  } } });
  render(<MemoryRouter><HhHrProfilePage /></MemoryRouter>);
  await act(async () => initial.reject(new Error('initial failed')));
  expect(await screen.findByText('initial failed')).toBeTruthy();
  await act(async () => emit(questionState('Recovered question?')));
  expect(screen.queryByText('initial failed')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Recovered question?' })).toBeTruthy();
});

it('prefetches unseen questions with bounded concurrency and preserves edits', async () => {
  const resolves = new Map<string, (value: unknown) => void>();
  const state = { screeningFacts: [], queue: [{ key: 'hh:1', id: '1', platform: 'hh',
    title: 'QA', company: 'Example', status: 'needs_input',
    pendingQuestions: ['Первый вопрос?', 'Второй вопрос?', 'Третий вопрос?'].map((prompt, i) =>
      ({ id: String(i), prompt, kind: 'text', required: true, options: [] })),
  }] };
  const suggest = vi.fn((_vacancy, id: string) => new Promise((resolve) => resolves.set(id, resolve)));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { hhAssistant: {
    getState: async () => state, onState: () => () => {}, suggestScreeningAnswer: suggest,
  } } });
  render(React.createElement(MemoryRouter, null, React.createElement(HhHrProfilePage)));
  const field = await screen.findByRole('textbox', { name: 'Первый вопрос?' });
  await waitFor(() => expect(suggest).toHaveBeenCalledTimes(2));
  expect(resolves.has('1')).toBe(true); // Not yet visited, already preparing.
  expect(resolves.has('2')).toBe(false); // Only two requests in flight.
  fireEvent.change(field, { target: { value: 'Мой собственный ответ' } });
  await act(async () => resolves.get('0')!({ answer: 'Запоздалый черновик', selectedOptions: [], source: 'ai' }));
  expect((field as HTMLTextAreaElement).value).toBe('Мой собственный ответ');
  await waitFor(() => expect(resolves.has('2')).toBe(true));
  await act(async () => {
    resolves.get('1')!({ answer: 'Готовый второй ответ', selectedOptions: [], source: 'ai' });
    resolves.get('2')!({ answer: 'Готовый третий ответ', selectedOptions: [], source: 'ai' });
  });
  fireEvent.click(screen.getByRole('button', { name: /Сохранить и дальше/ }));
  const second = await screen.findByRole('textbox', { name: 'Второй вопрос?' });
  expect((second as HTMLTextAreaElement).value).toBe('Готовый второй ответ');
  expect(suggest).toHaveBeenCalledTimes(3);
});
