/**
 * 读取「本域（论坛第一方）」的网页登录态。
 *
 * 浏览器里 localStorage 是按源隔离的：只有跑在 starlr.tech 上的页面才能读到用户
 * 在这里登录后留下的 token。所以任何「把登录状态交给别的站点」的页面（/app-auth、
 * /sso-bridge）都必须在论坛自己的源上运行，再通过后端签发一次性 ticket 交接。
 *
 * 顺序：xc.access → /api/me 校验 → 失效则用 xc.refresh 续期并写回 → 再校验一次。
 */
export async function readWebSession(): Promise<{ access: string } | null> {
  const access = localStorage.getItem('xc.access');
  const refresh = localStorage.getItem('xc.refresh');
  if (!access && !refresh) return null;

  let token = access || '';
  let me = token
    ? await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
    : null;

  if ((!me || !me.ok) && refresh) {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: refresh }),
    }).catch(() => null);
    if (res && res.ok) {
      const tokens = (await res.json().catch(() => null)) as { accessToken?: string; refreshToken?: string } | null;
      if (tokens?.accessToken) {
        token = tokens.accessToken;
        localStorage.setItem('xc.access', token);
        if (tokens.refreshToken) localStorage.setItem('xc.refresh', tokens.refreshToken);
        me = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
      }
    }
  }

  return me && me.ok && token ? { access: token } : null;
}

/** 当前登录用户在论坛的展示名（拿不到就返回 null，用于桥接页文案） */
export async function readWebSessionUser(): Promise<{ access: string; username: string | null } | null> {
  const session = await readWebSession();
  if (!session) return null;
  const me = await fetch('/api/me', { headers: { Authorization: `Bearer ${session.access}` } })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const user = (me && (me.user || me)) as { username?: string; nickname?: string } | null;
  return { access: session.access, username: user?.nickname || user?.username || null };
}
