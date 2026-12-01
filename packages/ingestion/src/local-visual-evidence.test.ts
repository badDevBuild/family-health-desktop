import { describe, expect, it } from 'vitest';
import { sourceManifestSchema, type SourceVisualEvidence } from '@contracts';
import { buildImageManifest } from './index.js';
import { selectLocalVisualRegion } from './local-visual-evidence.js';

function savedManifest() {
  const manifest = buildImageManifest({ sourceObjectId: 'source-test', documentId: 'document-test',
    sha256: 'a'.repeat(64), mediaType: 'image/png', displayName: '合成资料.png', createdAt: '2026-10-13T00:00:00Z' });
  const visibleBox = { text: '合成记录', confidence: 0.99, bounds: [0.2, 0.4, 0.3, 0.05] } satisfies SourceVisualEvidence['omittedBoxes'][number];
  const visualEvidence = {
    version: 1, engine: 'apple-vision-local-v1', layoutVersion: 'local-visual-layout-v2',
    coordinateSystem: 'normalized-bottom-left', imageSize: { width: 1200, height: 1600 }, recognitionRevision: 3,
    reading: { mode: 'full_image', fallbackUsed: true },
    rows: [{ line: 1, text: visibleBox.text, bounds: visibleBox.bounds, boxes: [visibleBox] }],
    omittedBoxes: [{ text: '未见', confidence: 0.1, bounds: [0.08, 0.39, 0.08, 0.06] }]
  } satisfies SourceVisualEvidence;
  return { ...manifest, normalizerVersion: 'image-evidence-v1+local-visual-evidence-v1+local-visual-layout-v2+local-visual-geometry-v1',
    spans: [{ ...manifest.spans[0]!, blockId: 'local-vision-page-v3', lineStart: 1, lineEnd: 1,
      quote: visibleBox.text, readability: 'partial' as const, visualEvidence }] };
}

describe('历史图像文字证据只读兼容', () => {
  it('历史证据保留原页、原句、行框和遗漏框', () => {
    const saved = savedManifest();
    const restored = sourceManifestSchema.parse(JSON.parse(JSON.stringify(saved)));
    expect(restored).toEqual(saved);
    expect(restored.spans[0]?.readability).toBe('partial');
    expect(restored.spans[0]?.visualEvidence?.omittedBoxes[0]?.text).toBe('未见');
  });

  it('只用保存的坐标，保留同行遗漏框且不猜缺失行', () => {
    const span = savedManifest().spans[0]!;
    const before = structuredClone(span);
    const area = selectLocalVisualRegion(span, 1, 1);
    expect(area).not.toBeNull();
    const [left, bottom, width, height] = area!;
    expect(left).toBeLessThan(0.08);
    expect(bottom).toBeLessThan(0.39);
    expect(left + width).toBeGreaterThan(0.5);
    expect(bottom + height).toBeGreaterThan(0.45);
    expect(selectLocalVisualRegion(span, 1, 2)).toBeNull();
    expect(selectLocalVisualRegion(span, 0, 1)).toBeNull();
    expect(span).toEqual(before);
  });
});
