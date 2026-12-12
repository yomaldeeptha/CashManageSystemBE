/**
 * Lightweight in-memory TTL cache with in-flight Promise deduplication.
 *
 * - Automatically bypassed when NODE_ENV === 'test' unless explicitly enabled,
 *   keeping Jest unit tests 100% deterministic with zero cross-test state leakage.
 * - Deduplicates concurrent identical reads so parallel HTTP requests share one DB round-trip.
 * - Exposes instant targeted/global invalidation hooks for write paths.
 */
export class TtlCache<T = unknown> {
  private readonly store = new Map<string, { value: T; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(private readonly options: { allowInTest?: boolean } = {}) {}

  private isDisabled(): boolean {
    return !this.options.allowInTest && process.env.NODE_ENV === 'test';
  }

  get(key: string): T | undefined {
    if (this.isDisabled()) return undefined;
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    if (this.isDisabled() || ttlMs <= 0) return;
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  async getOrSet(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    if (this.isDisabled() || ttlMs <= 0) {
      return loader();
    }
    const existing = this.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }

    const promise = loader()
      .then((value) => {
        if (value !== undefined) {
          this.set(key, value, ttlMs);
        }
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise);
    return promise;
  }

  delete(key: string): void {
    this.store.delete(key);
    this.inflight.delete(key);
  }

  deletePrefix(prefix: string): void {
    for (const k of this.store.keys()) {
      if (k.startsWith(prefix)) this.store.delete(k);
    }
    for (const k of this.inflight.keys()) {
      if (k.startsWith(prefix)) this.inflight.delete(k);
    }
  }

  clear(): void {
    this.store.clear();
    this.inflight.clear();
  }
}

export const userAuthCache = new TtlCache<unknown>();
export const scopeCache = new TtlCache<unknown>();
export const fxCache = new TtlCache<unknown>();
export const masterBundleCache = new TtlCache<unknown>();
export const approvalTemplatesCache = new TtlCache<unknown>();

export function invalidateUserAuthCache(userId?: number): void {
  if (userId !== undefined && userId !== null) {
    userAuthCache.delete(`user:${userId}`);
  } else {
    userAuthCache.clear();
  }
}

export function invalidateScopeCache(): void {
  scopeCache.clear();
}

export function invalidateFxCache(): void {
  fxCache.clear();
}

export function invalidateMasterBundleCache(): void {
  masterBundleCache.clear();
}

export function invalidateApprovalTemplatesCache(): void {
  approvalTemplatesCache.clear();
}

export function clearAllAppCaches(): void {
  userAuthCache.clear();
  scopeCache.clear();
  fxCache.clear();
  masterBundleCache.clear();
  approvalTemplatesCache.clear();
}
