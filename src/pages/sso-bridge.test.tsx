/**
 * /sso-bridge 的契约测试：只验证「什么情况跳去哪」，不验证样式。
 *
 * 这里的重点是一次性 ticket 的交接格式 —— 一旦 #sso_ticket / #sso_challenge 的
 * 拼法变了，zako.mom 那边的兑换就会失败，而且线上很难复现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SsoBridgePage } from './sso-bridge';

const REDIRECT = 'https://zako.mom/';

function renderBridge(query: string) {
  return render(
    <MemoryRouter initialEntries={[`/sso-bridge${query}`]}>
      <SsoBridgePage />
    </MemoryRouter>,
  );
}

/** jsdom 不允许真的跳转，这里把 location.replace 换成可断言的 spy */
const replaceSpy = vi.fn();
const originalLocation = window.location;

beforeEach(() => {
  replaceSpy.mockReset();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, replace: replaceSpy, href: originalLocation.href },
  });
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  vi.restoreAllMocks();
  localStorage.clear();
});

function mockApi(handlers: {
  origins?: () => Response;
  me?: () => Response;
  issue?: () => Response;
}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/site-login/origins')) {
        return handlers.origins ? handlers.origins() : Response.json({ enabled: true, origins: ['https://zako.mom'] });
      }
      if (url.includes('/api/auth/site-login/issue')) {
        return handlers.issue ? handlers.issue() : Response.json({ ticket: 'TICKET-1' });
      }
      if (url.includes('/api/me')) {
        return handlers.me ? handlers.me() : Response.json({ user: { username: 'alice' } });
      }
      return new Response('{}', { status: 404 });
    }),
  );
}

describe('SsoBridgePage', () => {
  it('缺少参数时不跳转，并给出说明', async () => {
    mockApi({});
    renderBridge('');
    expect(await screen.findByText('这个同步链接不可用')).toBeTruthy();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('回跳地址不在白名单时不跳转（防开放跳转）', async () => {
    mockApi({});
    renderBridge(`?redirect=${encodeURIComponent('https://evil.example/')}&challenge=abc`);
    expect(await screen.findByText('这个同步链接不可用')).toBeTruthy();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('本机没有论坛登录态时带 sso=none 回去', async () => {
    mockApi({});
    renderBridge(`?redirect=${encodeURIComponent(REDIRECT)}&challenge=abc`);
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled(), { timeout: 3000 });
    expect(replaceSpy.mock.calls[0][0]).toBe(`${REDIRECT}#sso=none`);
  });

  it('有登录态时带一次性 ticket 与 challenge 回去', async () => {
    localStorage.setItem('xc.access', 'ACCESS-TOKEN');
    mockApi({});
    renderBridge(`?redirect=${encodeURIComponent(REDIRECT)}&challenge=CH-42`);
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled(), { timeout: 3000 });
    expect(replaceSpy.mock.calls[0][0]).toBe(`${REDIRECT}#sso_ticket=TICKET-1&sso_challenge=CH-42`);
  });

  it('后端关闭站点登录同步时不出票，直接报错', async () => {
    localStorage.setItem('xc.access', 'ACCESS-TOKEN');
    mockApi({ origins: () => Response.json({ enabled: false, origins: ['https://zako.mom'] }) });
    renderBridge(`?redirect=${encodeURIComponent(REDIRECT)}&challenge=abc`);
    expect(await screen.findByText('登录同步失败')).toBeTruthy();
    expect(replaceSpy.mock.calls.every(([url]) => !String(url).includes('sso_ticket'))).toBe(true);
  });
});
