import { createHash } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it, vi } from 'vitest';
import { sourceManifestSchema } from '@contracts';
import type { WorkspaceStore } from '@storage';
import { normalizeStoredSource } from './source-normalization.js';

function fixture() {
  const bytes = createCanvas(48, 64).toBuffer('image/png');
  const writes = vi.fn(() => { throw new Error('SYNTHETIC_STORE_SHOULD_NOT_WRITE'); });
  const store = { getDocumentConvertedView: () => null, putSourceObject: writes,
    registerDocumentConversion: writes } as unknown as WorkspaceStore;
  const common = { store, documentId: 'synthetic-document', sourceObjectId: 'synthetic-source',
    sha256: createHash('sha256').update(bytes).digest('hex'), displayName: '合成原件.png', bytes,
    createdAt: '2026-01-01T00:00:00Z' };
  return { common, writes };
}

describe('原件图像直接准备', () => {
  it('生成面向模型的空白页骨架，保留原件字节', async () => {
    const f = fixture();
    const before = Buffer.from(f.common.bytes);
    const manifest = await normalizeStoredSource(f.common);
    expect(manifest.normalizerVersion).toBe('direct-original-preparation-v1');
    expect(manifest.spans[0]).toMatchObject({ spanKind: 'image', page: 1, quote: null,
      readability: 'unreadable', blockId: 'direct-original-page:1' });
    expect(manifest.spans[0]?.visualEvidence).toBeUndefined();
    expect(Buffer.from(f.common.bytes)).toEqual(before);
    expect(f.writes).not.toHaveBeenCalled();
    expect(sourceManifestSchema.parse(manifest)).toEqual(manifest);
  });
});
