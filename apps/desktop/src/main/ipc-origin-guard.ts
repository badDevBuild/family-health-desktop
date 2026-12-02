import { fileURLToPath, pathToFileURL } from 'node:url';

export interface RendererTrustOptions {
  allowedFileUrl: string;
  allowedDevOrigin: string | null;
}

/** 仅允许加载应用自身打包的 renderer/index.html（或明确配置的本地开发服务器源），阻断任意 file:// 页面接入 */
export function isAllowedRendererUrl(rawUrl: string, opts: RendererTrustOptions): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (opts.allowedDevOrigin && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.origin === opts.allowedDevOrigin;
  }
  if (parsed.protocol === 'file:') {
    try {
      const canonicalFileUrl = pathToFileURL(fileURLToPath(parsed)).href;
      return canonicalFileUrl === opts.allowedFileUrl;
    } catch {
      return false;
    }
  }
  return false;
}

/** 校验 IPC 调用来源必须来自主窗口主框架（精确核对 WebContents 与 processId/routingId 及入口页 URL） */
export function assertTrustedIpcSender(params: {
  mainWindowWebContentsId: number | null;
  mainFrameProcessId: number | null;
  mainFrameRoutingId: number | null;
  isMainFrame: boolean;
  senderWebContentsId: number;
  senderProcessId: number | null;
  senderFrameRoutingId: number | null;
  senderFrameUrl: string | null;
  allowedFileUrl: string;
  allowedDevOrigin: string | null;
}): void {
  if (
    params.mainWindowWebContentsId === null
    || params.senderWebContentsId !== params.mainWindowWebContentsId
  ) {
    throw new Error('IPC_SENDER_REJECTED');
  }
  if (!params.isMainFrame) {
    throw new Error('IPC_SENDER_REJECTED');
  }
  if (
    params.mainFrameProcessId === null
    || params.mainFrameRoutingId === null
    || params.senderProcessId === null
    || params.senderFrameRoutingId === null
    || params.senderProcessId !== params.mainFrameProcessId
    || params.senderFrameRoutingId !== params.mainFrameRoutingId
  ) {
    throw new Error('IPC_SENDER_REJECTED');
  }
  if (
    !params.senderFrameUrl
    || !isAllowedRendererUrl(params.senderFrameUrl, {
      allowedFileUrl: params.allowedFileUrl,
      allowedDevOrigin: params.allowedDevOrigin
    })
  ) {
    throw new Error('IPC_SENDER_REJECTED');
  }
}
