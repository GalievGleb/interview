import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HhBrowserAssistant } from './hhBrowserAssistant';

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
it('freezes late HH writes and timer rescheduling until explicit resume without changing saved configuration', async () => {
  vi.useFakeTimers();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-hh-backup-')); roots.push(root);
  const assistant = new HhBrowserAssistant(root, () => {});
  assistant.saveConfig({ autoRunDaily: true, query: 'qa' });
  const file = path.join(root, 'hh-browser-assistant.json');
  const saved = fs.readFileSync(file, 'utf8');
  assistant.suspendForBackup();
  fs.writeFileSync(file, 'imported-data');
  await Promise.resolve().then(() => assistant.saveConfig({ query: 'stale-callback' }));
  assistant.startDailySchedule();
  expect(fs.readFileSync(file, 'utf8')).toBe('imported-data');
  expect(vi.getTimerCount()).toBe(0);
  expect(JSON.parse(saved).config.autoRunDaily).toBe(true);
  assistant.resumeAfterBackup();
  assistant.saveConfig({ query: 'resumed' });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).config.query).toBe('resumed');
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  assistant.suspendForBackup();
});

it('late completion of an already running search cannot write or schedule after import', async () => {
  vi.useFakeTimers();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-hh-backup-')); roots.push(root);
  const assistant = new HhBrowserAssistant(root, () => {});
  assistant.saveConfig({ autoRunDaily: true, query: 'qa' });
  let release!: () => void;
  const scan = new Promise<void>(resolve => { release = resolve; });
  const internal = assistant as unknown as { scan: () => Promise<void> };
  internal.scan = () => scan; // Browser network boundary only; runNow/finally/persist stay real.
  const running = assistant.runNow('manual');
  assistant.suspendForBackup();
  const file = path.join(root, 'hh-browser-assistant.json');
  fs.writeFileSync(file, 'imported-data');
  release(); await running;
  expect(fs.readFileSync(file, 'utf8')).toBe('imported-data');
  expect(vi.getTimerCount()).toBe(0);
});
