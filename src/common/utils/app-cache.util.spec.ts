import { TtlCache } from './app-cache.util';

describe('TtlCache', () => {
  it('caches values within TTL and deduplicates concurrent in-flight loads', async () => {
    const cache = new TtlCache<string>({ allowInTest: true });
    let calls = 0;
    const loader = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return `value-${calls}`;
    };

    const [a, b, c] = await Promise.all([
      cache.getOrSet('k1', 5000, loader),
      cache.getOrSet('k1', 5000, loader),
      cache.getOrSet('k1', 5000, loader),
    ]);

    expect(calls).toBe(1);
    expect([a, b, c]).toEqual(['value-1', 'value-1', 'value-1']);

    const cached = await cache.getOrSet('k1', 5000, loader);
    expect(calls).toBe(1);
    expect(cached).toBe('value-1');

    cache.delete('k1');
    const refreshed = await cache.getOrSet('k1', 5000, loader);
    expect(calls).toBe(2);
    expect(refreshed).toBe('value-2');
  });

  it('auto-bypasses cache in NODE_ENV=test by default for test determinism', async () => {
    const cache = new TtlCache<number>();
    let calls = 0;
    const v1 = await cache.getOrSet('k', 5000, async () => ++calls);
    const v2 = await cache.getOrSet('k', 5000, async () => ++calls);
    expect(v1).toBe(1);
    expect(v2).toBe(2);
  });
});
