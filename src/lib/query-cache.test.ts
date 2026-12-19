/**
 * query-cache 单测：白名单、过期/损坏兜底、体积裁剪、配额失败降级、
 * 以及订阅 QueryCache 后的防抖落盘与 pagehide 立即落盘。
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUERY_CACHE_STORAGE_KEY,
  QUERY_CACHE_VERSION,
  clearPersistedQueryCache,
  hydrateQueryCache,
  isPersistableQueryKey,
  persistQueryCache,
  setupQueryCachePersistence,
  type CacheStorage,
} from './query-cache';

function createStorage(options: { failWrites?: boolean } = {}) {
  const data = new Map<string, string>();
  let failWrites = options.failWrites ?? false;
  const storage: CacheStorage & { data: Map<string, string>; setFailWrites: (v: boolean) => void } = {
    data,
    setFailWrites: (v) => {
      failWrites = v;
    },
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      if (failWrites) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
  return storage;
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('isPersistableQueryKey 白名单', () => {
  it('允许公共列表/分类/搜索/用户主页相关查询', () => {
    expect(isPersistableQueryKey(['categories'])).toBe(true);
    expect(isPersistableQueryKey(['posts', { page: 1 }])).toBe(true);
    expect(isPersistableQueryKey(['search', 'posts', 'q'])).toBe(true);
    expect(isPersistableQueryKey(['user', 'alice'])).toBe(true);
  });

  it('拒绝含当前用户态或管理端数据的查询', () => {
    for (const key of [
      ['post', 'p1'],
      ['replies', 'p1', 1],
      ['me'],
      ['notifications', 'unread-count'],
      ['admin', 'stats'],
      ['my-sessions'],
      ['likes', 1],
      ['favorites', 1],
      [],
      [123],
    ]) {
      expect(isPersistableQueryKey(key)).toBe(false);
    }
  });
});

describe('persistQueryCache / hydrateQueryCache', () => {
  it('成功查询写入存储，新客户端恢复数据并保留原始 dataUpdatedAt', () => {
    const storage = createStorage();
    const qc1 = newClient();
    qc1.setQueryData(['posts', { page: 1 }], { posts: [{ id: 'p1' }] }, { updatedAt: 1_000 });
    expect(persistQueryCache(qc1, { storage, now: () => 2_000 })).toBe(true);

    const raw = storage.getItem(QUERY_CACHE_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toMatchObject({ version: QUERY_CACHE_VERSION, savedAt: 2_000 });

    const qc2 = newClient();
    expect(hydrateQueryCache(qc2, { storage, now: () => 2_000 })).toBe(1);
    expect(qc2.getQueryData(['posts', { page: 1 }])).toEqual({ posts: [{ id: 'p1' }] });
    expect(qc2.getQueryState(['posts', { page: 1 }])?.dataUpdatedAt).toBe(1_000);
    expect(qc2.getQueryState(['posts', { page: 1 }])?.status).toBe('success');
  });

  it('只缓存白名单查询，不写入帖子详情/通知/管理后台等用户态数据', () => {
    const storage = createStorage();
    const qc = newClient();
    qc.setQueryData(['categories'], { categories: [] }, { updatedAt: 1_000 });
    qc.setQueryData(['post', 'p1'], { post: { liked: true } }, { updatedAt: 1_000 });
    qc.setQueryData(['notifications', 'list'], { notifications: [] }, { updatedAt: 1_000 });
    qc.setQueryData(['admin', 'stats'], { users: 1 }, { updatedAt: 1_000 });
    qc.setQueryData(['likes', 1], { posts: [] }, { updatedAt: 1_000 });

    persistQueryCache(qc, { storage, now: () => 2_000 });
    const envelope = JSON.parse(storage.getItem(QUERY_CACHE_STORAGE_KEY)!) as { entries: { key: unknown[] }[] };
    expect(envelope.entries.map((e) => e.key)).toEqual([['categories']]);
  });

  it('超过 maxAgeMs 的缓存既不写入也不恢复', () => {
    const storage = createStorage();
    const qc = newClient();
    qc.setQueryData(['categories'], { categories: [] }, { updatedAt: 1_000 });
    persistQueryCache(qc, { storage, now: () => 1_000 + 10_000, maxAgeMs: 5_000 });
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();

    storage.setItem(
      QUERY_CACHE_STORAGE_KEY,
      JSON.stringify({
        version: QUERY_CACHE_VERSION,
        savedAt: 1_000,
        entries: [{ key: ['categories'], data: { categories: [] }, dataUpdatedAt: 1_000 }],
      }),
    );
    const qc2 = newClient();
    expect(hydrateQueryCache(qc2, { storage, now: () => 1_000 + 10_000, maxAgeMs: 5_000 })).toBe(0);
    expect(qc2.getQueryData(['categories'])).toBeUndefined();
  });

  it('JSON 损坏或版本不匹配：静默忽略并清理坏缓存', () => {
    const storage = createStorage();
    storage.setItem(QUERY_CACHE_STORAGE_KEY, '{not-json');
    const qc = newClient();
    expect(hydrateQueryCache(qc, { storage })).toBe(0);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();

    storage.setItem(QUERY_CACHE_STORAGE_KEY, JSON.stringify({ version: 999, savedAt: 1, entries: [] }));
    expect(hydrateQueryCache(qc, { storage })).toBe(0);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('旧缓存里混入非白名单/非法条目时整体按损坏处理，不恢复', () => {
    const storage = createStorage();
    storage.setItem(
      QUERY_CACHE_STORAGE_KEY,
      JSON.stringify({
        version: QUERY_CACHE_VERSION,
        savedAt: 1_000,
        entries: [{ key: ['me'], data: { user: { email: 'a@b.c' } }, dataUpdatedAt: 1_000 }],
      }),
    );
    const qc = newClient();
    expect(hydrateQueryCache(qc, { storage, now: () => 2_000 })).toBe(0);
    expect(qc.getQueryData(['me'])).toBeUndefined();
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('maxEntries 只保留最新的若干条', () => {
    const storage = createStorage();
    const qc = newClient();
    qc.setQueryData(['categories'], { v: 'old' }, { updatedAt: 1_000 });
    qc.setQueryData(['search', 'a'], { v: 'newer' }, { updatedAt: 3_000 });
    qc.setQueryData(['user', 'bob'], { v: 'newest' }, { updatedAt: 5_000 });
    persistQueryCache(qc, { storage, maxEntries: 2, now: () => 6_000 });

    const qc2 = newClient();
    expect(hydrateQueryCache(qc2, { storage, now: () => 6_000 })).toBe(2);
    expect(qc2.getQueryData(['categories'])).toBeUndefined();
    expect(qc2.getQueryData(['search', 'a'])).toEqual({ v: 'newer' });
    expect(qc2.getQueryData(['user', 'bob'])).toEqual({ v: 'newest' });
  });

  it('超过 maxChars 时丢弃较旧条目以压进体积预算', () => {
    const storage = createStorage();
    const qc = newClient();
    qc.setQueryData(['search', 'old'], { blob: 'a'.repeat(200) }, { updatedAt: 1_000 });
    qc.setQueryData(['search', 'new'], { blob: 'b'.repeat(200) }, { updatedAt: 2_000 });
    persistQueryCache(qc, { storage, maxChars: 420, now: () => 3_000 });

    const raw = storage.getItem(QUERY_CACHE_STORAGE_KEY)!;
    expect(raw.length).toBeLessThanOrEqual(420);
    const qc2 = newClient();
    hydrateQueryCache(qc2, { storage, now: () => 3_000 });
    expect(qc2.getQueryData(['search', 'new'])).toEqual({ blob: 'b'.repeat(200) });
    expect(qc2.getQueryData(['search', 'old'])).toBeUndefined();
  });

  it('localStorage 写满/抛错时静默降级，不影响内存查询缓存', () => {
    const storage = createStorage({ failWrites: true });
    const qc = newClient();
    qc.setQueryData(['categories'], { categories: [] }, { updatedAt: 1_000 });
    expect(() => persistQueryCache(qc, { storage, now: () => 2_000 })).not.toThrow();
    expect(persistQueryCache(qc, { storage, now: () => 2_000 })).toBe(false);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
    expect(qc.getQueryData(['categories'])).toEqual({ categories: [] });
  });

  it('存储被禁用（storage: null）时读写均安全返回', () => {
    const qc = newClient();
    qc.setQueryData(['categories'], { categories: [] }, { updatedAt: 1_000 });
    expect(persistQueryCache(qc, { storage: null })).toBe(false);
    expect(hydrateQueryCache(newClient(), { storage: null })).toBe(0);
    expect(() => clearPersistedQueryCache({ storage: null })).not.toThrow();
  });

  it('清理缓存会移除存储键', () => {
    const storage = createStorage();
    storage.setItem(QUERY_CACHE_STORAGE_KEY, '{}');
    clearPersistedQueryCache({ storage });
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });
});

describe('setupQueryCachePersistence', () => {
  it('启动时恢复缓存；查询更新后防抖落盘；pagehide 时立即落盘', () => {
    vi.useFakeTimers();
    const storage = createStorage();
    storage.setItem(
      QUERY_CACHE_STORAGE_KEY,
      JSON.stringify({
        version: QUERY_CACHE_VERSION,
        savedAt: 1_000,
        entries: [{ key: ['categories'], data: { categories: [{ id: 'c1' }] }, dataUpdatedAt: 1_000 }],
      }),
    );

    const qc = newClient();
    const stop = setupQueryCachePersistence(qc, { storage, debounceMs: 100, now: () => 2_000 });
    expect(qc.getQueryData(['categories'])).toEqual({ categories: [{ id: 'c1' }] });

    qc.setQueryData(['posts', { page: 1 }], { posts: [] }, { updatedAt: 2_000 });
    // 防抖期间尚未写入
    expect(JSON.parse(storage.getItem(QUERY_CACHE_STORAGE_KEY)!).entries.map((e: { key: unknown[] }) => e.key)).toEqual([
      ['categories'],
    ]);

    vi.advanceTimersByTime(100);
    const afterDebounce = JSON.parse(storage.getItem(QUERY_CACHE_STORAGE_KEY)!) as { entries: { key: unknown[] }[] };
    expect(afterDebounce.entries.map((e) => e.key).sort()).toEqual([['categories'], ['posts', { page: 1 }]].sort());

    qc.setQueryData(['search', 'q'], { posts: [] }, { updatedAt: 2_500 });
    window.dispatchEvent(new Event('pagehide'));
    const afterHide = JSON.parse(storage.getItem(QUERY_CACHE_STORAGE_KEY)!) as { entries: { key: unknown[] }[] };
    expect(afterHide.entries.map((e) => e.key)).toContainEqual(['search', 'q']);

    stop();
  });

  it('停止后不再监听缓存变化', () => {
    vi.useFakeTimers();
    const storage = createStorage();
    const qc = newClient();
    const stop = setupQueryCachePersistence(qc, { storage, debounceMs: 50, now: () => 1_000 });
    stop();
    qc.setQueryData(['categories'], { categories: [] }, { updatedAt: 1_000 });
    vi.advanceTimersByTime(100);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });
});
