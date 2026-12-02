import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertTrustedIpcSender, isAllowedRendererUrl } from './ipc-origin-guard.js';

describe('IPC 来源与窗口导航白名单守卫', () => {
  const allowedFileUrl = pathToFileURL(resolve('/app/dist/renderer/index.html')).href;

  it('仅放行本应用 renderer 入口页或开发服务源，拒绝任意 file:// 与跨源页面', () => {
    expect(isAllowedRendererUrl(allowedFileUrl, { allowedFileUrl, allowedDevOrigin: null })).toBe(true);
    expect(isAllowedRendererUrl(`${allowedFileUrl}?tab=overview#top`, { allowedFileUrl, allowedDevOrigin: null })).toBe(true);
    expect(isAllowedRendererUrl('file:///etc/passwd', { allowedFileUrl, allowedDevOrigin: null })).toBe(false);
    expect(isAllowedRendererUrl('file:///var/tmp/evil.html', { allowedFileUrl, allowedDevOrigin: null })).toBe(false);
    expect(isAllowedRendererUrl('https://evil.example/app', { allowedFileUrl, allowedDevOrigin: null })).toBe(false);

    expect(
      isAllowedRendererUrl('http://localhost:5173/index.html', {
        allowedFileUrl,
        allowedDevOrigin: 'http://localhost:5173'
      })
    ).toBe(true);
    expect(
      isAllowedRendererUrl('http://localhost:5174/index.html', {
        allowedFileUrl,
        allowedDevOrigin: 'http://localhost:5173'
      })
    ).toBe(false);
  });

  it('严格校验窗口 ID、主框架对象、processId/routingId 与 frame URL，缺失或任一不符立即拒绝 IPC', () => {
    const baseValid = {
      mainWindowWebContentsId: 10,
      mainFrameProcessId: 100,
      mainFrameRoutingId: 1,
      isMainFrame: true,
      senderWebContentsId: 10,
      senderProcessId: 100,
      senderFrameRoutingId: 1,
      senderFrameUrl: allowedFileUrl,
      allowedFileUrl,
      allowedDevOrigin: null
    };

    expect(() => assertTrustedIpcSender(baseValid)).not.toThrow();

    expect(() =>
      assertTrustedIpcSender({ ...baseValid, senderFrameUrl: 'file:///var/tmp/malicious.html' })
    ).toThrow('IPC_SENDER_REJECTED');

    expect(() =>
      assertTrustedIpcSender({ ...baseValid, senderFrameRoutingId: 2 })
    ).toThrow('IPC_SENDER_REJECTED');

    expect(() =>
      assertTrustedIpcSender({ ...baseValid, senderProcessId: 200 })
    ).toThrow('IPC_SENDER_REJECTED');

    expect(() =>
      assertTrustedIpcSender({ ...baseValid, isMainFrame: false })
    ).toThrow('IPC_SENDER_REJECTED');

    expect(() =>
      assertTrustedIpcSender({
        ...baseValid,
        isMainFrame: false,
        senderProcessId: null,
        senderFrameRoutingId: null,
        senderFrameUrl: null
      })
    ).toThrow('IPC_SENDER_REJECTED');
  });
});
