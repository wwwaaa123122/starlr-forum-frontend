/**
 * /sso-bridge — 给「第三方站点」用的论坛登录状态桥接页。
 *
 * 背景：localStorage 按源隔离，别的站点（例如 zako.mom）读不到用户在本站登录后留下的
 * token。所以第三方站点把用户送到这里，本页在**论坛自己的源**上读取登录态，再向后端
 * 换一张一次性 ticket，最后跳回第三方站点完成登录。
 *
 * 契约（与 zako.mom 前端对齐，不要单方面改）：
 *   进入：/sso-bridge?redirect=<第三方页面绝对地址>&challenge=<随机串>
 *   返回：<redirect>#sso_ticket=<ticket>&sso_challenge=<challenge>  成功
 *         <redirect>#sso=none                                        本机没有登录态
 *         <redirect>#sso=error&reason=<原因>                          失败
 *
 * 安全：回跳地址必须命中后端维护的白名单（/api/auth/site-login/origins），否则本页拒绝跳转，
 * 避免变成任意站点的开放跳板。challenge 由第三方生成，原样带回，用于它自己的一次性校验。
 */
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Loader2, ShieldAlert, TriangleAlert } from 'lucide-react';
import { api, ApiClientError } from '@/lib/api';
import { readWebSessionUser } from '@/lib/web-session';
import { usePageTitle } from '@/lib/use-page-title';
import { AuthShell } from '@/components/layout/auth-shell';
import { Button } from '@/components/ui/button';

/** 后端白名单拉不到时的兜底（与后端 SSO_ALLOWED_ORIGINS 保持一致） */
const FALLBACK_ORIGINS = ['https://zako.mom', 'http://127.0.0.1:8788', 'http://localhost:8788'];

interface TicketResponse {
  ticket: string;
}

interface OriginsResponse {
  enabled?: boolean;
  origins?: string[];
}

type Phase = 'checking' | 'issuing' | 'done' | 'none' | 'error' | 'invalid';

const trimOrigin = (value: string) => value.replace(/\/+$/, '');

/** 只允许 http(s) 绝对地址，且 origin 命中白名单 */
function parseRedirect(raw: string): { url: string; origin: string; host: string } | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return { url: url.toString(), origin: trimOrigin(url.origin), host: url.host };
  } catch {
    return null;
  }
}

function back(redirect: string, fragment: string) {
  window.location.replace(`${redirect}#${fragment}`);
}

export function SsoBridgePage() {
  const [params] = useSearchParams();
  const redirect = params.get('redirect') || '';
  const challenge = params.get('challenge') || '';
  const target = parseRedirect(redirect);

  const [phase, setPhase] = useState<Phase>('checking');
  const [message, setMessage] = useState('');
  const [username, setUsername] = useState<string | null>(null);
  // StrictMode 下 effect 会跑两遍，用 ref 防止重复签发（ticket 是一次性的）
  const startedRef = useRef(false);

  const title =
    phase === 'done' ? '正在返回应用' : phase === 'none' ? '未登录论坛' : phase === 'error' || phase === 'invalid' ? '登录同步失败' : '正在同步登录状态';
  usePageTitle(title);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    let alive = true;

    void (async () => {
      if (!target || !challenge) {
        if (alive) setPhase('invalid');
        return;
      }

      // 1) 白名单：后端 /admin/sso 维护，拉不到就用兜底，不阻塞主流程
      let origins = FALLBACK_ORIGINS;
      let enabled = true;
      try {
        const cfg = await api<OriginsResponse>('/api/auth/site-login/origins', { retryOn401: false });
        if (cfg && Array.isArray(cfg.origins) && cfg.origins.length > 0) {
          origins = cfg.origins.map((o) => trimOrigin(String(o)));
        }
        if (cfg && cfg.enabled === false) enabled = false;
      } catch {
        // 忽略：用兜底白名单继续
      }

      if (!alive) return;
      if (!enabled) {
        setPhase('error');
        setMessage('论坛当前已关闭站点登录同步，请直接用账号密码登录。');
        return;
      }
      if (!origins.includes(target.origin)) {
        setPhase('invalid');
        return;
      }

      // 2) 读取本域登录态（含 refresh 续期）
      const session = await readWebSessionUser();
      if (!alive) return;
      if (!session) {
        setPhase('none');
        // 给用户看一眼发生了什么，再带着 sso=none 回去
        window.setTimeout(() => back(target.url, 'sso=none'), 900);
        return;
      }

      setUsername(session.username);

      // 3) 换一次性 ticket
      setPhase('issuing');
      try {
        const issued = await api<TicketResponse>('/api/auth/site-login/issue', {
          method: 'POST',
          body: { origin: target.origin, challenge },
          token: session.access,
          retryOn401: false,
        });
        if (!alive) return;
        if (!issued || !issued.ticket) throw new Error('服务器未返回登录凭证');
        setPhase('done');
        const fragment = `sso_ticket=${encodeURIComponent(issued.ticket)}&sso_challenge=${encodeURIComponent(challenge)}`;
        // 立刻跳走；同时保留手动按钮，防止个别浏览器拦截 replace
        window.setTimeout(() => back(target.url, fragment), 400);
      } catch (err) {
        if (!alive) return;
        const text = err instanceof ApiClientError ? err.message : '登录同步失败，请稍后重试';
        setPhase('error');
        setMessage(text);
        window.setTimeout(() => back(target.url, `sso=error&reason=${encodeURIComponent(text)}`), 1600);
      }
    })();

    return () => {
      alive = false;
    };
    // redirect / challenge 在一次访问里不会变，故意只跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const host = target?.host || '';

  if (phase === 'invalid') {
    return (
      <AuthShell
        icon={<ShieldAlert className="size-6" />}
        title="这个同步链接不可用"
        description="回跳地址缺失、没有通过白名单校验，或者缺少校验参数。"
      >
        <p className="text-muted-foreground text-xs leading-relaxed">
          如果你是从别的站点点过来的，请回到那个站点重新发起一次「用论坛账号登录」。
        </p>
        <Button asChild variant="outline" className="w-full">
          <Link to="/">回论坛首页</Link>
        </Button>
      </AuthShell>
    );
  }

  if (phase === 'error') {
    return (
      <AuthShell
        icon={<TriangleAlert className="size-6" />}
        title="登录同步失败"
        description={message || '请稍后重试'}
        footer={host ? `正在返回 ${host}…` : undefined}
      >
        <div className="flex flex-col gap-2">
          {target && (
            <Button asChild variant="outline" className="w-full">
              <a href={target.url}>直接返回 {host}</a>
            </Button>
          )}
          <Button asChild variant="ghost" className="w-full">
            <Link to="/">回论坛首页</Link>
          </Button>
        </div>
      </AuthShell>
    );
  }

  if (phase === 'none') {
    return (
      <AuthShell
        icon={<TriangleAlert className="size-6" />}
        title="这个浏览器上还没有登录论坛"
        description={`正在返回 ${host}，你可以直接在那里登录，或登录论坛后再点一次同步。`}
      >
        <div className="flex flex-col gap-2">
          <Button asChild className="w-full">
            <Link to="/login">登录论坛账号</Link>
          </Button>
          {target && (
            <Button asChild variant="ghost" className="w-full">
              <a href={target.url}>直接返回 {host}</a>
            </Button>
          )}
        </div>
      </AuthShell>
    );
  }

  if (phase === 'done') {
    return (
      <AuthShell
        icon={<CheckCircle2 className="text-success size-6" />}
        title="验证通过，正在返回"
        description={username ? `已用 @${username} 的论坛登录状态签发一次性凭证。` : '已签发一次性登录凭证。'}
        footer={host ? `如果没有自动跳转，请点下面的按钮回到 ${host}` : undefined}
      >
        {target && (
          <Button asChild className="w-full">
            <a href={target.url}>返回 {host}</a>
          </Button>
        )}
      </AuthShell>
    );
  }

  return (
    <AuthShell
      icon={<Loader2 className="size-6 animate-spin" />}
      title={phase === 'issuing' ? '正在签发登录凭证' : '正在读取论坛登录状态'}
      description={host ? `同步完成后会自动回到 ${host}` : '正在校验回跳地址…'}
    >
      <p className="text-muted-foreground text-center text-xs leading-relaxed">
        本页只在 starlr.tech 域内读取你的论坛登录状态，再把一次性凭证交给发起同步的站点；
        你的密码不会离开论坛。
      </p>
    </AuthShell>
  );
}
