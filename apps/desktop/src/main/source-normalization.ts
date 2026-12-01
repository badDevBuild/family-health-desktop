import type { SourceManifest } from '@contracts';
import { prepareOriginalSource, DIRECT_ORIGINAL_NORMALIZER_VERSION,
  type LegacyDocConverter } from '@ingestion';
import type { WorkspaceStore } from '@storage';

export { DIRECT_ORIGINAL_NORMALIZER_VERSION };

/** 新导入与全量重建共用技术准备；本机不识别文字，也不把准备覆盖当医学成功。 */
export async function normalizeStoredSource(input: {
  store: WorkspaceStore;
  documentId: string;
  sourceObjectId: string;
  sha256: string;
  displayName: string;
  bytes: Uint8Array;
  createdAt: string;
  legacyDocConverter?: LegacyDocConverter | null;
  /** 准备期间工作区可能已关闭；异步完成后不能再向旧工作区写入转换视图。 */
  validateBeforeCommit?: () => void;
}): Promise<SourceManifest> {
  // 正常重建/重新纳入保留原件及其受控转换视图。先读已核验哈希的完整PDF，
  // 避免重复转换造成页布局变化或重复登记；它始终不是新的原件对象。
  const cachedView = input.store.getDocumentConvertedView(input.documentId);
  const converterId: 'libreoffice-headless' | 'builtin-html-pdf' | null = cachedView
    ? cachedView.converterId === 'libreoffice-headless' ? 'libreoffice-headless'
      : cachedView.converterId === 'builtin-html-pdf' ? 'builtin-html-pdf' : null
    : null;
  if (cachedView && (cachedView.mediaType !== 'application/pdf' || converterId === null
    || !cachedView.converterVersion.trim() || !/^[a-f0-9]{64}$/u.test(cachedView.executableSha256))) {
    throw new Error('DIRECT_ORIGINAL_CONVERTED_VIEW_INVALID');
  }
  const { manifest, bundle } = await prepareOriginalSource({ ...input,
    ...(cachedView && converterId ? { convertedPdf: { ...cachedView, mediaType: 'application/pdf' as const,
      converterId } } : {}) });
  input.validateBeforeCommit?.();
  if (bundle.convertedView && !cachedView) {
    const converted = bundle.convertedView;
    const source = input.store.putSourceObject({ bytes: converted.bytes, mediaType: converted.mediaType,
      displayName: `${input.displayName}.converted.pdf` });
    input.store.registerDocumentConversion({ documentId: input.documentId, convertedSourceObjectId: source.id,
      converterId: converted.converterId, converterVersion: converted.converterVersion,
      executableSha256: converted.executableSha256, warnings: ['word_layout_may_differ_from_original'] });
  }
  return manifest;
}
