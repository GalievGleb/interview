import type {
  AuthResponse,
  DeviceInfo,
  ManagedLicenseResponse,
  RegistrationPendingResponse,
  SubscriptionInfo,
  UserProfile,
} from '@interview/shared';
import type { BuildChannel } from './buildChannel';

export interface PublicAccountState {
  available: boolean;
  authenticated: boolean;
  user: UserProfile | null;
  subscription: SubscriptionInfo | null;
  error: string | null;
}

interface AccountClientOptions {
  baseUrl: string;
  installationId: string;
  deviceName: string;
  deepLinkProtocol?: string;
  loadRefreshToken: () => string | null;
  saveRefreshToken: (token: string) => void;
  clearRefreshToken: () => void;
  installManagedLicense?: (key: string) => Promise<void>;
  clearManagedLicense?: () => Promise<void>;
  fetchImpl?: typeof fetch;
}

export function resolveAccountApiUrl(
  channel: BuildChannel,
  configured: string | undefined,
): string | null {
  if (!configured?.trim()) return null;
  try {
    const url = new URL(configured.trim());
    const https = url.protocol === 'https:';
    const devLoopback = channel === 'dev' && url.protocol === 'http:' && url.hostname === '127.0.0.1';
    if (!https && !devLoopback) return null;
    return url.toString().replace(/\/$/u, '');
  } catch {
    return null;
  }
}

export class AccountClient {
  private readonly fetchImpl: typeof fetch;
  private accessToken: string | null = null;
  private generation = 0;
  private entitlementRevision = 0;
  private restoring: { generation: number; promise: Promise<PublicAccountState> } | null = null;
  private syncingLicense: { generation: number; promise: Promise<boolean> } | null = null;
  private licenseWrites: Promise<void> = Promise.resolve();
  private state: PublicAccountState = {
    available: true,
    authenticated: false,
    user: null,
    subscription: null,
    error: null,
  };

  constructor(private readonly options: AccountClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getState(): PublicAccountState {
    return { ...this.state };
  }

  register(email: string, password: string): Promise<RegistrationPendingResponse> {
    return this.post('/auth/register', {
      email, password,
      deviceId: this.options.installationId,
      deviceName: this.options.deviceName,
    });
  }

  async verifyEmail(email: string, code: string): Promise<PublicAccountState> {
    return this.authenticate('/auth/verify-email', {
      email, code,
      deviceId: this.options.installationId,
      deviceName: this.options.deviceName,
    });
  }

  async login(email: string, password: string): Promise<PublicAccountState> {
    return this.authenticate('/auth/login', {
      email, password,
      deviceId: this.options.installationId,
      deviceName: this.options.deviceName,
    });
  }

  async loginWithGoogle(idToken: string): Promise<PublicAccountState> {
    return this.authenticate('/auth/google', {
      idToken,
      deviceId: this.options.installationId,
      deviceName: this.options.deviceName,
    });
  }

  requestVerification(email: string): Promise<{ accepted: true }> {
    return this.post('/auth/verification/request', { email });
  }

  requestPasswordReset(email: string): Promise<{ accepted: true }> {
    return this.post('/auth/password-reset/request', { email });
  }

  confirmPasswordReset(email: string, code: string, password: string): Promise<{ changed: true }> {
    return this.post('/auth/password-reset/confirm', { email, code, password });
  }

  async restore(): Promise<PublicAccountState> {
    const generation = this.generation;
    await this.restoreSession();
    if (generation === this.generation) await this.trySyncManagedLicense();
    return this.getState();
  }

  // Refresh credentials independently of entitlement sync: a license request may
  // itself need a token refresh, so it must never await its own synchronization.
  private restoreSession(): Promise<PublicAccountState> {
    const generation = this.generation;
    if (this.restoring?.generation === generation) return this.restoring.promise;
    const promise = this.performRestore(generation).finally(() => {
      if (this.restoring?.promise === promise) this.restoring = null;
    });
    this.restoring = { generation, promise };
    return promise;
  }

  private async performRestore(generation: number): Promise<PublicAccountState> {
    const refreshToken = this.options.loadRefreshToken();
    if (!refreshToken) {
      return this.setSignedOut(null);
    }
    try {
      return this.consumeAuth(await this.post('/auth/refresh', { refreshToken }), generation);
    } catch (error) {
      if (generation !== this.generation) return this.getState();
      if (error instanceof AccountApiError && error.status === 401) {
        this.options.clearRefreshToken();
        this.generation += 1;
        this.setSignedOut(null);
        await this.trySyncManagedLicense();
        return this.getState();
      }
      this.state = { ...this.state, error: safeErrorCode(error) };
      return this.getState();
    }
  }

  async listDevices(): Promise<DeviceInfo[]> {
    return this.authorized<DeviceInfo[]>('/auth/devices');
  }

  async importLicense(rawKey: string): Promise<PublicAccountState> {
    const generation = this.generation;
    const user = this.state.user;
    if (!this.state.authenticated || !user) throw new AccountApiError(401, 'ACCOUNT_AUTH_REQUIRED');
    const key = rawKey.trim();
    // Identity preflight only. The account server verifies the issuer signature.
    let email: unknown;
    let requestedPlan: unknown;
    try {
      if (key.length > 4096 || !/^SKILLCUE-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(key)) throw new Error();
      const payload = JSON.parse(Buffer.from(key.slice(9).split('.')[0], 'base64url').toString('utf8'));
      email = payload.email;
      requestedPlan = payload.plan;
      if (typeof email !== 'string') throw new Error();
    } catch {
      throw new AccountApiError(400, 'INVALID_ISSUED_LICENSE');
    }
    if ((email as string).trim().toLowerCase() !== user.email.trim().toLowerCase()) {
      throw new AccountApiError(400, 'LICENSE_ACCOUNT_MISMATCH');
    }
    this.entitlementRevision += 1;
    const assertSession = () => {
      if (generation !== this.generation || !this.state.authenticated || this.state.user?.id !== user.id) {
        throw new AccountApiError(401, 'ACCOUNT_SESSION_CHANGED');
      }
    };
    const registration = await this.authorized<{ registered: boolean }>('/subscriptions/issued-license', {
      method: 'POST', body: JSON.stringify({ key }),
    });
    assertSession();
    if (registration?.registered !== true) throw new AccountApiError(502, 'LICENSE_REGISTRATION_FAILED');
    // Drain an older Trial refresh before requesting the post-registration key.
    if (this.syncingLicense) await this.syncingLicense.promise;
    assertSession();
    const subscription = await this.authorized<SubscriptionInfo>('/subscriptions/me');
    assertSession();
    if (subscription?.status !== 'ACTIVE' || !['BASIC', 'PRO'].includes(subscription.plan ?? '')
      || (requestedPlan === 'max' && subscription.plan !== 'PRO')) {
      throw new AccountApiError(409, 'LICENSE_PAID_ENTITLEMENT_REQUIRED');
    }
    const entitlement = await this.authorized<ManagedLicenseResponse>('/subscriptions/license');
    assertSession();
    if (!entitlement?.active || !entitlement.key || !this.options.installManagedLicense) {
      throw new AccountApiError(503, 'ACCOUNT_LICENSE_SYNC_FAILED');
    }
    try {
      const payload = JSON.parse(Buffer.from(entitlement.key.slice(9).split('.')[0], 'base64url').toString('utf8'));
      if (payload.source !== 'account' || payload.account_id !== user.id
        || typeof payload.email !== 'string' || payload.email.trim().toLowerCase() !== user.email.trim().toLowerCase()
        || payload.plan !== (subscription.plan === 'PRO' ? 'max' : 'basic')) throw new Error();
    } catch {
      throw new AccountApiError(503, 'ACCOUNT_LICENSE_SYNC_FAILED');
    }
    await this.writeManagedLicense(entitlement.key, generation);
    assertSession();
    this.entitlementRevision += 1;
    this.state = { ...this.state, subscription, error: null };
    return this.getState();
  }

  async refreshAccount(): Promise<PublicAccountState> {
    const generation = this.generation;
    const entitlementRevision = this.entitlementRevision;
    const [user, subscription] = await Promise.all([
      this.authorized<UserProfile>('/users/me'),
      this.authorized<SubscriptionInfo>('/subscriptions/me'),
    ]);
    if (generation !== this.generation || entitlementRevision !== this.entitlementRevision) return this.getState();
    this.state = {
      available: true,
      authenticated: true,
      user,
      subscription,
      error: null,
    };
    await this.trySyncManagedLicense();
    return this.getState();
  }

  syncManagedLicense(): Promise<boolean> {
    const generation = this.generation;
    if (this.syncingLicense?.generation === generation) return this.syncingLicense.promise;
    const promise = this.performLicenseSync(generation).finally(() => {
      if (this.syncingLicense?.promise === promise) this.syncingLicense = null;
    });
    this.syncingLicense = { generation, promise };
    return promise;
  }

  private async performLicenseSync(generation: number): Promise<boolean> {
    if (!this.accessToken && this.options.loadRefreshToken()) await this.restoreSession();
    if (generation !== this.generation) return false;
    if (!this.accessToken) {
      if (!this.options.loadRefreshToken()) await this.writeManagedLicense(null, generation);
      else throw new AccountApiError(503, 'ACCOUNT_REFRESH_UNAVAILABLE');
      return false;
    }
    const entitlement = await this.authorized<ManagedLicenseResponse>(
      '/subscriptions/license',
    );
    if (generation !== this.generation) return false;
    if (entitlement.active && entitlement.key) {
      await this.writeManagedLicense(entitlement.key, generation);
      return generation === this.generation;
    }
    await this.writeManagedLicense(null, generation);
    return false;
  }

  private writeManagedLicense(key: string | null, generation: number): Promise<void> {
    const write = this.licenseWrites.catch(() => undefined).then(async () => {
      if (generation !== this.generation) return;
      if (key) await this.options.installManagedLicense?.(key);
      else await this.options.clearManagedLicense?.();
    });
    this.licenseWrites = write;
    return write;
  }

  async revokeDevice(sessionId: string): Promise<{ revoked: true }> {
    return this.authorized(`/auth/devices/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  }

  async createCheckout(plan: 'BASIC' | 'PRO', provider: 'stripe' | 'yookassa', period: 'monthly' | 'yearly') {
    const channel = this.options.deepLinkProtocol === 'skillcue-alpha'
      ? 'alpha'
      : this.options.deepLinkProtocol === 'skillcue-dev'
        ? 'dev'
        : null;
    return this.authorized<{ checkoutUrl: string }>('/billing/checkout', {
      method: 'POST',
      body: JSON.stringify({
        plan,
        provider,
        period,
        ...(channel ? {
          successUrl: `https://skill-cue.ru/account-payment-success.html?channel=${channel}`,
          cancelUrl: `https://skill-cue.ru/account-payment-cancel.html?channel=${channel}`,
        } : {}),
      }),
    });
  }

  async logout(): Promise<PublicAccountState> {
    const accessToken = this.accessToken;
    const generation = ++this.generation;
    this.options.clearRefreshToken();
    this.setSignedOut(null);
    // Queue cleanup immediately, behind any already running local installation.
    // A remote timeout must not leave the UI or local entitlement signed in.
    await Promise.all([
      this.writeManagedLicense(null, generation).catch(() => {
        if (generation === this.generation) this.state.error = 'ACCOUNT_LICENSE_CLEAR_FAILED';
      }),
      (accessToken ? this.request('/auth/logout', {
        method: 'POST', headers: { Authorization: `Bearer ${accessToken}` },
      }) : Promise.resolve()).catch(() => {
        // Credentials are already removed locally. A disconnected device cannot
        // revoke the server session until online; never restore it as a result.
        if (generation === this.generation && !this.state.error) this.state.error = 'ACCOUNT_LOGOUT_REMOTE_FAILED';
      }),
    ]);
    return this.getState();
  }

  private async authenticate(path: string, body: unknown): Promise<PublicAccountState> {
    const generation = ++this.generation;
    this.consumeAuth(await this.post<AuthResponse>(path, body), generation);
    if (generation === this.generation) await this.trySyncManagedLicense();
    return this.getState();
  }

  private consumeAuth(response: AuthResponse, generation: number): PublicAccountState {
    if (generation !== this.generation) return this.getState();
    if (!response?.tokens?.accessToken || !response.tokens.refreshToken || !response.user) {
      throw new Error('ACCOUNT_RESPONSE_INVALID');
    }
    this.options.saveRefreshToken(response.tokens.refreshToken);
    this.accessToken = response.tokens.accessToken;
    this.state = {
      available: true,
      authenticated: true,
      user: response.user,
      subscription: response.subscription,
      error: null,
    };
    return this.getState();
  }

  private async trySyncManagedLicense(): Promise<void> {
    try {
      await this.syncManagedLicense();
    } catch {
      // Account login remains usable while the local backend is starting.
      // confirmBackendUp retries the entitlement sync once it is reachable.
    }
  }

  private setSignedOut(error: string | null): PublicAccountState {
    this.accessToken = null;
    this.state = {
      available: true, authenticated: false, user: null, subscription: null, error,
    };
    return this.getState();
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, { method: 'POST', body: JSON.stringify(body) });
  }

  private async authorized<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
    const generation = this.generation;
    if (!this.accessToken) {
      const restored = await this.restoreSession();
      if (!restored.authenticated) throw new AccountApiError(401, 'ACCOUNT_AUTH_REQUIRED');
    }
    if (generation !== this.generation) throw new AccountApiError(401, 'ACCOUNT_SESSION_CHANGED');
    const accessToken = this.accessToken;
    try {
      const result = await this.request<T>(path, {
        ...init,
        headers: { ...headersObject(init.headers), Authorization: `Bearer ${accessToken}` },
      });
      if (generation !== this.generation) throw new AccountApiError(401, 'ACCOUNT_SESSION_CHANGED');
      return result;
    } catch (error) {
      if (generation !== this.generation) throw new AccountApiError(401, 'ACCOUNT_SESSION_CHANGED');
      if (retry && error instanceof AccountApiError && error.status === 401) {
        // An old 401 may arrive after another request has already rotated the
        // credentials. Reuse that token rather than rotating/clearing it again.
        if (this.accessToken === accessToken) {
          this.accessToken = null;
          await this.restoreSession();
        } else if (!this.accessToken) {
          await this.restoreSession();
        }
        if (generation === this.generation && this.accessToken) return this.authorized<T>(path, init, false);
      }
      throw error;
    }
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...headersObject(init.headers) },
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
    const payload = await response.json().catch(() => null) as T | unknown;
    if (!response.ok) {
      throw new AccountApiError(response.status, extractErrorCode(payload));
    }
    return payload as T;
  }
}

function extractErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return 'ACCOUNT_REQUEST_FAILED';
  const value = payload as { code?: unknown; message?: unknown };
  if (typeof value.code === 'string') return value.code;
  if (typeof value.message === 'string') return value.message;
  if (value.message && typeof value.message === 'object') return extractErrorCode(value.message);
  return 'ACCOUNT_REQUEST_FAILED';
}

export class AccountApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function headersObject(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  return Object.fromEntries(new Headers(headers).entries());
}

function safeErrorCode(error: unknown): string {
  return error instanceof AccountApiError || error instanceof Error
    ? error.message
    : 'ACCOUNT_REQUEST_FAILED';
}
