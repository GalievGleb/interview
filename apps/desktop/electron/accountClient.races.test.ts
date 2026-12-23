import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { AccountClient } from './accountClient';

const user = { id: 'test-user', email: 'account@example.test', displayName: null, avatarUrl: null };
const subscription = {
  plan: 'PRO', status: 'ACTIVE', currentPeriodEnd: '2099-01-01T00:00:00.000Z',
  sttMinutesUsed: 0, llmTokensUsed: 0, limits: null,
};
const auth = (version = 1) => ({
  user, subscription, tokens: { accessToken: `access-${version}`, refreshToken: `refresh-${version}` },
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(
  request: (url: string, init: RequestInit) => Promise<Response>,
  refreshToken: string | null = null,
  installDelay?: () => Promise<void>,
) {
  const storage = { refreshToken, license: null as string | null };
  const client = new AccountClient({
    baseUrl: 'https://account.invalid', installationId: 'test-installation', deviceName: 'Test PC',
    loadRefreshToken: () => storage.refreshToken,
    saveRefreshToken: (token) => { storage.refreshToken = token; },
    clearRefreshToken: () => { storage.refreshToken = null; },
    installManagedLicense: async (key) => { await installDelay?.(); storage.license = key; },
    clearManagedLicense: async () => { storage.license = null; },
    fetchImpl: (url, init) => request(String(url), init ?? {}),
  });
  return { client, storage };
}
const license = () => json({ active: true, key: 'test-account-license', expiresAt: '2099-01-01T00:00:00Z' });

describe('account asynchronous lifecycle', () => {
  it('shares a single-use refresh across parallel expired requests', async () => {
    let expired = false;
    let refreshes = 0;
    const { client, storage } = fixture(async (url, init) => {
      if (url.endsWith('/auth/google')) return json(auth());
      if (url.endsWith('/auth/refresh')) {
        refreshes += 1;
        await nextTurn();
        return refreshes === 1 ? json(auth(2)) : json({ code: 'SESSION_INVALID' }, 401);
      }
      if (expired && new Headers(init.headers).get('Authorization') !== 'Bearer access-2') {
        return json({ code: 'TOKEN_EXPIRED' }, 401);
      }
      if (url.endsWith('/users/me')) return json(user);
      if (url.endsWith('/subscriptions/me')) return json(subscription);
      if (url.endsWith('/subscriptions/license')) return license();
      throw new Error(`Unexpected URL: ${url}`);
    });
    await client.loginWithGoogle('test-google-token');
    expired = true;
    await expect(client.refreshAccount()).resolves.toMatchObject({ authenticated: true, user });
    expect(storage.refreshToken).toBe('refresh-2');
    expect(storage.license).toBe('test-account-license');
    expect(refreshes).toBe(1);
  });

  it('retries a delayed old 401 using the already rotated access token', async () => {
    const oldResponse = deferred<Response>();
    let refreshes = 0;
    const { client, storage } = fixture(async (url, init) => {
      if (url.endsWith('/auth/google')) return json(auth());
      if (url.endsWith('/auth/refresh')) { refreshes += 1; return json(auth(2)); }
      if (url.endsWith('/subscriptions/license')) return license();
      if (url.endsWith('/auth/devices')) {
        return new Headers(init.headers).get('Authorization') === 'Bearer access-1'
          ? oldResponse.promise : json([{ id: 'current-device' }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    await client.loginWithGoogle('test-google-token');
    const devices = client.listDevices();
    await client.restore();
    oldResponse.resolve(json({ code: 'TOKEN_EXPIRED' }, 401));
    await expect(devices).resolves.toEqual([{ id: 'current-device' }]);
    expect(refreshes).toBe(1);
    expect(storage.refreshToken).toBe('refresh-2');
  });

  it('signs out locally even if the remote logout is offline', async () => {
    const { client, storage } = fixture(async (url) => {
      if (url.endsWith('/auth/logout')) throw new TypeError('network offline');
      return url.endsWith('/subscriptions/license') ? license() : json(auth());
    });
    await client.loginWithGoogle('test-google-token');
    await expect(client.logout()).resolves.toMatchObject({ authenticated: false });
    expect(storage).toEqual({ refreshToken: null, license: null });
    expect(client.getState().user).toBeNull();
  });

  it.each(['/auth/refresh', '/auth/google'])('ignores %s completing after logout', async (authPath) => {
    const response = deferred<Response>();
    const { client, storage } = fixture(async (url) => (
      url.endsWith(authPath) ? response.promise : license()
    ), authPath === '/auth/refresh' ? 'refresh-1' : null);
    const pending = authPath === '/auth/refresh' ? client.restore() : client.loginWithGoogle('test-google-token');
    await client.logout();
    response.resolve(json(auth(2)));
    await pending;
    expect({ authenticated: client.getState().authenticated, ...storage }).toEqual({
      authenticated: false, refreshToken: null, license: null,
    });
  });

  it('does not restore the profile when an old refreshAccount finishes after logout', async () => {
    const profile = deferred<Response>();
    const { client, storage } = fixture(async (url) => {
      if (url.endsWith('/users/me')) return profile.promise;
      if (url.endsWith('/subscriptions/me')) return json(subscription);
      return url.endsWith('/subscriptions/license') ? license() : json(auth());
    });
    await client.loginWithGoogle('test-google-token');
    const refreshing = client.refreshAccount().catch(() => undefined);
    await client.logout();
    profile.resolve(json(user));
    await refreshing;
    expect(client.getState().authenticated).toBe(false);
    expect(storage).toEqual({ refreshToken: null, license: null });
  });

  it('does not install a managed license response that arrived after logout', async () => {
    const response = deferred<Response>();
    const { client, storage } = fixture(async (url) => (
      url.endsWith('/subscriptions/license') ? response.promise : json(auth())
    ));
    const signingIn = client.loginWithGoogle('test-google-token');
    await nextTurn();
    await client.logout();
    response.resolve(license());
    await signingIn;
    expect(storage).toEqual({ refreshToken: null, license: null });
  });

  it('orders logout cleanup after an already running local license install', async () => {
    const started = deferred<void>();
    const finishInstall = deferred<void>();
    const { client, storage } = fixture(async (url) => (
      url.endsWith('/subscriptions/license') ? license() : json(auth())
    ), null, () => { started.resolve(); return finishInstall.promise; });
    const signingIn = client.loginWithGoogle('test-google-token');
    await started.promise;
    const signingOut = client.logout();
    expect(client.getState().authenticated).toBe(false);
    expect(storage.refreshToken).toBeNull();
    finishInstall.resolve();
    await Promise.all([signingIn, signingOut]);
    expect(storage).toEqual({ refreshToken: null, license: null });
  });

  it('keeps credentials and the installed license during a temporary refresh outage', async () => {
    const { client, storage } = fixture(async (url) => {
      if (url.endsWith('/auth/refresh')) throw new TypeError('network offline');
      return url.endsWith('/subscriptions/license') ? license() : json(auth());
    });
    await client.loginWithGoogle('test-google-token');
    await client.restore();
    expect(client.getState().authenticated).toBe(true);
    expect(storage).toEqual({ refreshToken: 'refresh-1', license: 'test-account-license' });
  });
});
