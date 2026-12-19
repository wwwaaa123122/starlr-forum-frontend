/**
 * React Query 客户端持久化缓存（localStorage）。
 *
 * 作用：页面刷新 / 重新打开后，先同步恢复上一次成功响应，首屏直接有内容，
 * React Query 再按自身 staleTime 在后台刷新（stale-while-revalidate）。
 *
 * 边界：
 * - 只持久化公共、与当前登录用户无关的 query key（白名单），避免把
 *   「我的通知 / 点赞收藏 / 管理后台 / 帖子详情里的 liked、canModerate」
 *   等用户态数据写进浏览器存储或泄漏给下一个登录账号。
 * - 带版本号与 TTL；JSON 损坏、版本不符、localStorage 不可用/写满时静默降级。
 * - 以 dataUpdatedAt 原样恢复，不伪造新鲜度；是否重新请求仍由 React Query 决定。
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';

export const QUERY_CACHE_STORAGE_KEY = 'xc.query-cache.v1';
export const QUERY_CACHE_VERSION = 1;

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 100;
/** 单份缓存最多占用的 JSON 字符数（防止挤爆 localStorage 5MB 配额） */
const DEFAULT_MAX_CHARS = 400_000;
const DEFAULT_DEBOUNCE_MS = 400;
const CLOCK_SKEW_MS = 60_000;

/** 可跨会话复用的公共数据（均为与登录身份无关的响应） */
const PERSISTABLE_QUERY_ROOTS = new Set([
  'categories',
  'posts',
  'search',
  'user',
  'user-posts',
  'user-replies',
  'user-likes',
]);

export interface PersistedCacheEntry {
  key: QueryKey;
  data: unknown;
  dataUpdatedAt: number;
}

export interface PersistedCacheEnvelope {
  version: number;
  savedAt: number;
  entries: PersistedCacheEntry[];
}

export type CacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface QueryCachePersistenceOptions {
  storageKey?: string;
  /** 传 null 可显式禁用存储（测试/隐私模式） */
  storage?: CacheStorage | null;
  maxAgeMs?: number;
  maxEntries?: number;
  maxChars?: number;
  debounceMs?: number;
  now?: () => number;
}

function resolveStorage(storage?: CacheStorage | null): CacheStorage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function isPersistableQueryKey(queryKey: QueryKey): boolean {
  const root = queryKey[0];
  return typeof root === 'string' && PERSISTABLE_QUERY_ROOTS.has(root);
}

function isValidEntry(value: unknown): value is PersistedCacheEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<PersistedCacheEntry>;
  return (
    Array.isArray(entry.key) &&
    entry.key.length > 0 &&
    entry.data !== undefined &&
    typeof entry.dataUpdatedAt === 'number' &&
    Number.isFinite(entry.dataUpdatedAt) &&
    isPersistableQueryKey(entry.key)
  );
}

function freshEnough(updatedAt: number, now: number, maxAgeMs: number): boolean {
  const age = now - updatedAt;
  return age >= -CLOCK_SKEW_MS && age <= maxAgeMs;
}

function parseEnvelope(raw: string | null): PersistedCacheEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedCacheEnvelope> | null;
    if (!parsed || parsed.version !== QUERY_CACHE_VERSION || !Array.isArray(parsed.entries)) return null;
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null;
    if (!parsed.entries.every(isValidEntry)) return null;
    return {
      version: parsed.version,
      savedAt: parsed.savedAt,
      entries: parsed.entries,
    };
  } catch {
    return null;
  }
}

function readEnvelope(storage: CacheStorage, storageKey: string): { envelope: PersistedCacheEnvelope | null; corrupt: boolean } {
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return { envelope: null, corrupt: false };
    const envelope = parseEnvelope(raw);
    return { envelope, corrupt: envelope === null };
  } catch {
    return { envelope: null, corrupt: false };
  }
}

function removeQuietly(storage: CacheStorage, storageKey: string) {
  try {
    storage.removeItem(storageKey);
  } catch {
    /* ignore */
  }
}

/**
 * 把 localStorage 中的缓存灌回 QueryClient（同步执行，首屏渲染前即可读到）。
 * 返回实际恢复的 query 数。
 */
export function hydrateQueryCache(queryClient: QueryClient, options: QueryCachePersistenceOptions = {}): number {
  const storage = resolveStorage(options.storage);
  if (!storage) return 0;
  const storageKey = options.storageKey ?? QUERY_CACHE_STORAGE_KEY;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options.now?.() ?? Date.now();

  const { envelope, corrupt } = readEnvelope(storage, storageKey);
  if (corrupt) {
    removeQuietly(storage, storageKey);
    return 0;
  }
  if (!envelope) return 0;

  const seen = new Set<string>();
  let restored = 0;
  for (const entry of envelope.entries) {
    if (!freshEnough(entry.dataUpdatedAt, now, maxAgeMs)) continue;
    const signature = JSON.stringify(entry.key);
    if (seen.has(signature)) continue;
    seen.add(signature);
    // 保留原始更新时间：过期的缓存仍可先展示，但 React Query 会按 staleTime 触发后台刷新
    queryClient.setQueryData(entry.key, entry.data, { updatedAt: entry.dataUpdatedAt });
    restored++;
  }
  return restored;
}

function collectEntries(queryClient: QueryClient, options: QueryCachePersistenceOptions): PersistedCacheEntry[] {
  const now = options.now?.() ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  const entries: PersistedCacheEntry[] = [];
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.state.status !== 'success') continue;
    if (query.state.data === undefined) continue;
    if (!isPersistableQueryKey(query.queryKey)) continue;
    if (!freshEnough(query.state.dataUpdatedAt, now, maxAgeMs)) continue;
    entries.push({
      key: query.queryKey,
      data: query.state.data,
      dataUpdatedAt: query.state.dataUpdatedAt,
    });
  }

  // 只保留最新的一批，避免长期使用后缓存无限膨胀
  entries.sort((a, b) => b.dataUpdatedAt - a.dataUpdatedAt);
  return entries.slice(0, maxEntries);
}

/**
 * 将当前 QueryClient 中可持久化的成功查询写入 localStorage。
 * 返回是否成功写入（存储不可用/写满时返回 false，不抛错）。
 */
export function persistQueryCache(queryClient: QueryClient, options: QueryCachePersistenceOptions = {}): boolean {
  const storage = resolveStorage(options.storage);
  if (!storage) return false;
  const storageKey = options.storageKey ?? QUERY_CACHE_STORAGE_KEY;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const now = options.now?.() ?? Date.now();

  let entries = collectEntries(queryClient, options);

  const buildEnvelope = (): PersistedCacheEnvelope => ({
    version: QUERY_CACHE_VERSION,
    savedAt: now,
    entries,
  });

  try {
    let serialized = JSON.stringify(buildEnvelope());
    // 超出体积预算：按更新时间从旧到新丢弃，直到压进预算
    while (serialized.length > maxChars && entries.length > 0) {
      entries = entries.slice(0, Math.max(0, Math.floor(entries.length / 2)));
      serialized = JSON.stringify(buildEnvelope());
    }

    if (entries.length === 0) {
      removeQuietly(storage, storageKey);
      return true;
    }

    try {
      storage.setItem(storageKey, serialized);
      return true;
    } catch {
      // 配额不足：尝试减半后再写，仍失败则放弃本次持久化（不影响内存缓存）
      const half = entries.slice(0, Math.floor(entries.length / 2));
      if (half.length > 0) {
        try {
          storage.setItem(storageKey, JSON.stringify({ version: QUERY_CACHE_VERSION, savedAt: now, entries: half }));
          return true;
        } catch {
          /* fallthrough */
        }
      }
      removeQuietly(storage, storageKey);
      return false;
    }
  } catch {
    // 序列化失败（例如 query 数据里混入不可序列化值）：跳过持久化，不影响页面
    return false;
  }
}

export function clearPersistedQueryCache(options: QueryCachePersistenceOptions = {}) {
  const storage = resolveStorage(options.storage);
  if (!storage) return;
  removeQuietly(storage, options.storageKey ?? QUERY_CACHE_STORAGE_KEY);
}

/**
 * 启动持久化：先恢复缓存，再订阅 QueryCache 变化做防抖写入，
 * 页面隐藏/离开时立即落盘。返回停止函数（主要用于测试清理）。
 */
export function setupQueryCachePersistence(
  queryClient: QueryClient,
  options: QueryCachePersistenceOptions = {},
): () => void {
  hydrateQueryCache(queryClient, options);

  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const flush = () => persistQueryCache(queryClient, options);

  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (debounceMs <= 0) {
      flush();
      return;
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, debounceMs);
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    // 只有数据集合本身变化才需要落盘；observer 挂载/卸载不改变数据
    if (event.type === 'added' || event.type === 'removed' || event.type === 'updated') schedule();
  });

  const onPageHide = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    flush();
  };

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') onPageHide();
  };

  const hasWindow = typeof window !== 'undefined';
  const hasDocument = typeof document !== 'undefined';
  if (hasWindow) window.addEventListener('pagehide', onPageHide);
  if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    unsubscribe();
    if (hasWindow) window.removeEventListener('pagehide', onPageHide);
    if (hasDocument) document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
