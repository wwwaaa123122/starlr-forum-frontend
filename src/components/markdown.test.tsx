import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MarkdownView } from './markdown';

afterEach(() => cleanup());

describe('MarkdownView', () => {
  it('注册语言代码块会被高亮（const 关键字生成 hljs-keyword）', () => {
    const { container } = render(
      <MarkdownView content={'```js\nconst answer = 42;\n```'} />,
    );
    const keyword = container.querySelector('.hljs-keyword');
    expect(keyword?.textContent).toBe('const');
    expect(container.querySelector('code')?.className).toContain('hljs');
  });

  it('未注册语言回退为纯文本，不抛错', () => {
    const { container } = render(
      <MarkdownView content={'```unknownlang\nhello <world>\n```'} />,
    );
    const code = container.querySelector('code');
    expect(code?.textContent).toContain('hello <world>');
    expect(container.querySelector('.hljs-keyword')).toBeNull();
  });

  it('不执行内联 HTML / javascript: 链接（sanitize 白名单）', () => {
    const { container } = render(
      <MarkdownView content={'<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n![i](javascript:alert(1))'} />,
    );
    expect(container.querySelector('script')).toBeNull();
    const links = Array.from(container.querySelectorAll('a'));
    for (const a of links) expect(a.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
    expect(container.querySelector('img')?.getAttribute('src') ?? '').not.toMatch(/^javascript:/i);
  });
});
