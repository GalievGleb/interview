import { beforeEach, expect, it } from 'vitest';
import { api } from './api';

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { value: {}, writable: true, configurable: true });
});

it('routes account-enabled activation through managed import and never falls back after failure', async () => {
  const calls: string[] = [];
  window.electronAPI = { account: {
    getState: async () => ({ available: true }),
    importLicense: async (key: string) => { calls.push(key); throw new Error('LICENSE_ACCOUNT_MISMATCH'); },
  } } as never;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('LOCAL_FALLBACK_FORBIDDEN'); };
  try {
    await expect(api.activateLicense('private-key')).rejects.toThrow('LICENSE_ACCOUNT_MISMATCH');
    expect(calls).toEqual(['private-key']);
  } finally { globalThis.fetch = original; }
});

it('returns the locally installed paid status only after managed import completes', async () => {
  const calls: string[] = [];
  window.electronAPI = { account: {
    getState: async () => ({ available: true }),
    importLicense: async () => { calls.push('import'); return { subscription: { plan: 'PRO' }, user: { email: 'person@example.com' } }; },
  } } as never;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); return Response.json({ status: 'active', plan: 'max', licensed_to: 'person@example.com' }); };
  try {
    await expect(api.activateLicense('private-key')).resolves.toMatchObject({ plan: 'max' });
    expect(calls[0]).toBe('import');
    expect(calls[1]).toContain('/license/status');
  } finally { globalThis.fetch = original; }
});

it('keeps local activation for builds without an account service', async () => {
  const requests: Array<{ url: string; body: unknown }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ status: 'active', plan: 'basic' });
  };
  try {
    await expect(api.activateLicense('legacy-key')).resolves.toMatchObject({ plan: 'basic' });
    expect(requests).toEqual([{ url: 'http://127.0.0.1:8000/license/activate', body: { key: 'legacy-key' } }]);
  } finally { globalThis.fetch = original; }
});

it('does not report Max activation if the effective local entitlement is still Basic', async () => {
  window.electronAPI = { account: {
    getState: async () => ({ available: true }),
    importLicense: async () => ({ subscription: { plan: 'PRO' }, user: { email: 'person@example.com' } }),
  } } as never;
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ status: 'active', plan: 'basic', licensed_to: 'person@example.com' });
  try {
    await expect(api.activateLicense('private-key')).rejects.toThrow('ACCOUNT_LICENSE_SYNC_FAILED');
  } finally { globalThis.fetch = original; }
});
