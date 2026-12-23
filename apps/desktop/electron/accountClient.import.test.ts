import { describe, expect, it } from 'vitest';
import { AccountClient } from './accountClient';

const user = { id: 'u1', email: 'person@example.com', displayName: null, avatarUrl: null };
const trial = { plan: null, status: 'EXPIRED', currentPeriodEnd: null, sttMinutesUsed: 7, llmTokensUsed: 123, limits: null };
const paid = { ...trial, plan: 'PRO', status: 'ACTIVE', limits: { sttMinutesPerMonth: 1200, llmTokensPerMonth: 20_000_000, modes: ['GENERAL', 'TECHNICAL'] } };
const keyFor = (email = user.email) => `SKILLCUE-${Buffer.from(JSON.stringify({ email, plan: 'max' })).toString('base64url')}.signature`;
const managedKey = (plan = 'max', accountId = user.id) => `SKILLCUE-${Buffer.from(JSON.stringify({ email: user.email, plan, source: 'account', account_id: accountId })).toString('base64url')}.signature`;
function setup(options: { failure?: string; inactive?: boolean; installError?: boolean; registered?: boolean; managedPlan?: string; accountId?: string; subscriptionPlan?: string; onRegister?: () => Promise<void>; oldSubscription?: Promise<Response> } = {}) {
  const requests: string[] = [];
  const installed: string[] = [];
  let imported = false;
  let token: string | null = null;
  const client = new AccountClient({
    baseUrl: 'https://account.invalid', installationId: 'installation', deviceName: 'PC',
    loadRefreshToken: () => token, saveRefreshToken: (value) => { token = value; }, clearRefreshToken: () => { token = null; },
    installManagedLicense: async (key) => { if (options.installError && imported) throw new Error('LOCAL_INSTALL_FAILED'); installed.push(key); },
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path === '/auth/login') return Response.json({ user, subscription: trial, tokens: { accessToken: 'access', refreshToken: 'refresh' } });
      if (path === '/auth/logout') return Response.json({ ok: true });
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer access');
      if (path === '/subscriptions/issued-license') {
        await options.onRegister?.();
        expect(JSON.parse(String(init?.body))).toEqual({ key: keyFor() });
        if (options.failure === 'NETWORK_UNAVAILABLE') throw new TypeError('NETWORK_UNAVAILABLE');
        if (options.failure) return Response.json({ code: options.failure }, { status: 400 });
        imported = true;
        return Response.json({ registered: options.registered ?? true });
      }
      if (path === '/users/me') return Response.json(user);
      if (path === '/subscriptions/me') return !imported && options.oldSubscription ? options.oldSubscription : Response.json({ ...paid, plan: options.subscriptionPlan ?? paid.plan });
      if (path === '/subscriptions/license') return Response.json({ active: !options.inactive, key: imported ? managedKey(options.managedPlan, options.accountId) : 'trial', expiresAt: '2099-01-01' });
      throw new Error(`Unexpected request ${path}`);
    },
  });
  return { client, requests, installed };
}
describe('paid key import', () => {
  it('registers the signed key and installs a fresh paid entitlement before success; repeated import preserves usage', async () => {
    const { client, requests, installed } = setup();
    await client.login(user.email, 'password');
    requests.length = 0;
    for (let i = 0; i < 2; i++) {
      const state = await client.importLicense(keyFor());
      expect(state.subscription).toMatchObject({ plan: 'PRO', llmTokensUsed: 123, sttMinutesUsed: 7 });
    }
    expect(requests).toEqual(['/subscriptions/issued-license', '/subscriptions/me', '/subscriptions/license', '/subscriptions/issued-license', '/subscriptions/me', '/subscriptions/license']);
    expect(installed).toEqual(['trial', managedKey(), managedKey()]);
  });
  it('requires a signed-in matching account before sending the key', async () => {
    const { client, requests } = setup();
    await expect(client.importLicense(keyFor())).rejects.toThrow('ACCOUNT_AUTH_REQUIRED');
    await client.login(user.email, 'password');
    requests.length = 0;
    await expect(client.importLicense(keyFor('other@example.com'))).rejects.toThrow('LICENSE_ACCOUNT_MISMATCH');
    expect(requests).toEqual([]);
  });
  it.each(['INVALID_ISSUED_LICENSE', 'NETWORK_UNAVAILABLE'])('propagates %s without success or entitlement installation', async (failure) => {
    const { client, installed } = setup({ failure });
    await client.login(user.email, 'password');
    await expect(client.importLicense(keyFor())).rejects.toThrow(failure);
    expect(installed).toEqual(['trial']);
  });
  it.each([{ inactive: true }, { installError: true }, { registered: false }])('rejects incomplete registration or local synchronization: %j', async (options) => {
    const { client } = setup(options);
    await client.login(user.email, 'password');
    await expect(client.importLicense(keyFor())).rejects.toThrow();
  });
  it.each([{ managedPlan: 'trial' }, { accountId: 'other-user' }])('rejects a stale or wrong-owner managed license: %j', async (options) => {
    const { client, installed } = setup(options);
    await client.login(user.email, 'password');
    await expect(client.importLicense(keyFor())).rejects.toThrow('ACCOUNT_LICENSE_SYNC_FAILED');
    expect(installed).toEqual(['trial']);
  });
  it('rejects registration completing after logout without installing a paid license', async () => {
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const { client, installed } = setup({ onRegister: async () => { started(); await blocked; } });
    await client.login(user.email, 'password');
    const pending = client.importLicense(keyFor());
    const rejected = expect(pending).rejects.toThrow('ACCOUNT_SESSION_CHANGED');
    await entered;
    await client.logout();
    release();
    await rejected;
    expect(client.getState().authenticated).toBe(false);
    expect(installed).toEqual(['trial']);
  });
  it('does not let an older account refresh overwrite a completed paid import', async () => {
    let release!: (response: Response) => void;
    const oldSubscription = new Promise<Response>((resolve) => { release = resolve; });
    const { client, requests } = setup({ oldSubscription });
    await client.login(user.email, 'password');
    const refreshing = client.refreshAccount();
    while (!requests.includes('/subscriptions/me')) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await client.importLicense(keyFor());
    release(Response.json(trial));
    await refreshing;
    expect(client.getState().subscription).toMatchObject({ plan: 'PRO', llmTokensUsed: 123 });
  });
  it('rejects a stale Basic subscription after registering a Max key', async () => {
    const { client, installed } = setup({ subscriptionPlan: 'BASIC', managedPlan: 'basic' });
    await client.login(user.email, 'password');
    await expect(client.importLicense(keyFor())).rejects.toThrow('LICENSE_PAID_ENTITLEMENT_REQUIRED');
    expect(installed).toEqual(['trial']);
  });
});
