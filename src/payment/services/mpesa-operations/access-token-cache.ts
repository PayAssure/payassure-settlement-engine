import { createHash } from 'node:crypto';

type AccessTokenResponse = {
  accessToken: string;
  expiresInSeconds?: number;
};

type CachedAccessToken = {
  accessToken: string;
  expiresAt: number;
};

export class MpesaAccessTokenCache {
  private readonly tokens = new Map<string, CachedAccessToken>();
  private readonly pendingRequests = new Map<string, Promise<string>>();

  async get(
    scope: string,
    fetchToken: () => Promise<AccessTokenResponse>,
    rejectedToken?: string,
  ): Promise<string> {
    const key = createHash('sha256').update(scope).digest('hex');
    const cached = this.tokens.get(key);
    if (cached?.accessToken === rejectedToken) {
      this.tokens.delete(key);
    } else if (cached && cached.expiresAt > Date.now()) {
      return cached.accessToken;
    }

    const pending = this.pendingRequests.get(key);
    if (pending) return pending;

    let request: Promise<string>;
    request = fetchToken()
      .then(({ accessToken, expiresInSeconds }) => {
        const expiryMs = Number(expiresInSeconds) * 1000;
        if (Number.isFinite(expiryMs) && expiryMs > 0) {
          const refreshAheadMs = Math.min(30_000, Math.floor(expiryMs * 0.1));
          const expiresAt = Date.now() + expiryMs - refreshAheadMs;
          if (expiresAt > Date.now()) {
            this.tokens.set(key, { accessToken, expiresAt });
          }
        }
        return accessToken;
      })
      .finally(() => {
        if (this.pendingRequests.get(key) === request) {
          this.pendingRequests.delete(key);
        }
      });
    this.pendingRequests.set(key, request);
    return request;
  }

  invalidate(scope: string, accessToken: string): void {
    const key = createHash('sha256').update(scope).digest('hex');
    if (this.tokens.get(key)?.accessToken === accessToken) {
      this.tokens.delete(key);
    }
  }
}

export const mpesaAccessTokenCache = new MpesaAccessTokenCache();
