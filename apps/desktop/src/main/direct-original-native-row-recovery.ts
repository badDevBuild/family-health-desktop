import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { directOriginalReadingResultSchema, observationStructuredSlotEvidence,
  type DirectOriginalReadingResult, type PdfTextLocation } from '@contracts';
import { stableHash } from '@core';
import type { DirectOriginalImageMapping } from '@ingestion';
import { buildDirectOriginalReadPrompt } from './prompts/direct-original.js';
import type { NativePdfRowRegion, bindNativePdfRowRegion } from './direct-original-native-row-region.js';

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function buildNativeRowRegionTurn(image: DirectOriginalImageMapping, region: NativePdfRowRegion,
  documentId: string, sourceObjectId: string, totalUnits: number, directory: string) {
  if (image.rowBand || image.mediaType !== 'image/png' || image.page !== region.page) return;
  const original = await readFile(image.path);
  if (digest(original) !== image.sha256) return;
  const pixels = await loadImage(original);
  if (pixels.width !== image.width || pixels.height !== image.height) return;
  const { bounds } = region;
  const left = Math.floor(bounds.left * image.width), top = Math.floor(bounds.top * image.height);
  const right = Math.ceil(bounds.right * image.width), bottom = Math.ceil(bounds.bottom * image.height);
  if (![left, top, right, bottom].every(Number.isSafeInteger) || left < 0 || top < 0 || right > image.width
    || bottom > image.height || right <= left || bottom <= top) return;
  const width = right - left, height = bottom - top;
  if (width * height >= image.width * image.height / 2) return;
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(pixels, left, top, width, height, 0, 0, width, height);
  const bytes = canvas.toBuffer('image/png');
  if (bytes.length >= original.length) return;
  const sha256 = digest(bytes);
  const path = join(directory, `p03-native-rows-${image.page}-${sha256}.png`);
  await writeFile(path, bytes, { mode: 0o600 });
  const crop = { ...image, path, width, height, sha256 };
  const { path: _path, ...metadata } = crop;
  const sourcePackage = { documentId, sourceObjectId, originalSha256: region.originalSha256, totalUnits,
    completeOriginal: false, readingScope: 'native_row_region', allowedPageSourceSpanIds: [image.sourceSpanId],
    units: [{ page: image.page, sourceSpanId: image.sourceSpanId, inputKind: 'image' }],
    images: [{ ...metadata, imageIndex: 0 }] };
  const proof = { version: 1, documentId, originalSha256: region.originalSha256, physicalPage: image.page,
    pageSourceSpanId: image.sourceSpanId, originalImageSha256: image.sha256, sourceImageSha256: sha256,
    imageIndex: 0, left, top, right, bottom, originalImageWidth: image.width, originalImageHeight: image.height };
  const prompt = buildDirectOriginalReadPrompt(sourcePackage).replace('# DIRECT_ORIGINAL_P01\n',
    '# DIRECT_ORIGINAL_P03\n只读这张完整原页的紧裁区域。按图中的相对位置逐行列出左侧项目和同一行的右侧实印结果。'
    + '各行给出独立的同行 finding 摘录，保留准确的字、单位和否定。相同的结果词仍按不同原行分别给出处。'
    + '空格或不能辨认的字保留待核，不推测身份、日期、单位、参考值和临床标准。不借同一列其他行补值。'
    + '这里的独立行只返回图中可辨的项目和结果。没有独立的字段证据时，单位、参考范围、异常标志、日期、标本、方法和部位都留空。'
    + '表头未显示时不要用结果行当列头。\n')
    + `\nP03_NATIVE_ROW_REGION_PROOF=${JSON.stringify(proof)}`;
  return { prompt, image: crop, proof };
}

/** 只把裁图回包中具有原格证明的部分接入原读稿。原候选及其摘录继续留在账本。 */
export function mergeNativeRowRegionRecovery(base: DirectOriginalReadingResult,
  checked: NonNullable<ReturnType<typeof bindNativePdfRowRegion>>, pageId: string, expectedRows: number) {
  const keys = new Set(checked.candidateKeys);
  const page = checked.reading.pageReadings.find(item => item.sourceSpanId === pageId);
  if (!page?.resultInventory) return;
  const sources = checked.reading.sourceExcerpts.filter(source => source.pageSourceSpanId === pageId && checked.locations.has(source.localKey));
  const prefix = `native_rows_${stableHash(pageId).slice(0, 20)}_`;
  const sourceKeys = new Map(sources.map(({ localKey }, index) => [localKey, `${prefix}e${index+1}`]));
  const candidates = checked.reading.extraction.candidates.filter(candidate => {
    if (!keys.has(candidate.localKey)) return false;
    const references = [...candidate.evidence, ...candidate.sourceBinding?.headingEvidence ?? [],
      ...candidate.sourceBinding?.findingEvidence ?? [], ...observationStructuredSlotEvidence(candidate),
      ...candidate.clinicalContext?.conditions ?? []];
    return references.length > 0 && references.every(ref => sourceKeys.has(ref.sourceSpanId));
  });
  if (!candidates.length) return;
  const candidateKeys = new Map(candidates.map(({ localKey }, index) => [localKey, `${prefix}c${index+1}`]));
  if (base.sourceExcerpts.some(source => [...sourceKeys.values()].includes(source.localKey))
    || base.extraction.candidates.some(candidate => [...candidateKeys.values()].includes(candidate.localKey))) return;
  let unknown = false;
  const rename = (value: unknown, field?: string): unknown => {
    if (typeof value === 'string') {
      if (field === 'localKey') return sourceKeys.get(value) ?? candidateKeys.get(value);
      if (field === 'sourceSpanId' || field === 'duplicateSourceSpanId') {
        if (value === pageId) return pageId;
        const stored = sourceKeys.get(value);
        if (!stored) unknown = true;
        return stored;
      }
      if (field === 'candidateKeys') return candidateKeys.get(value);
      return value;
    }
    if (Array.isArray(value)) return value.map(item => rename(item, field));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .map(([name, item]) => [name, rename(item, name)]));
    return value;
  };
  const inventory = page.resultInventory.filter(item => sourceKeys.has(item.sourceSpanId) && item.candidateKeys.length > 0
    && item.candidateKeys.every(key => candidateKeys.has(key)));
  if (new Set(inventory.flatMap(item => item.candidateKeys)).size !== candidates.length) return;
  const recoveredPage = { ...page, status: candidates.length === expectedRows && page.status === 'read' ? 'read' : 'partial',
    resultInventory: rename(inventory) };
  const pages = base.pageReadings.some(item => item.sourceSpanId === pageId)
    ? base.pageReadings.map(item => item.sourceSpanId === pageId ? recoveredPage : item) : [...base.pageReadings, recoveredPage];
  const next = directOriginalReadingResultSchema.safeParse({ ...base,
    sourceExcerpts: [...base.sourceExcerpts, ...sources.map(source => rename(source))],
    pageReadings: pages,
    extraction: { ...base.extraction, coveredSourceSpanIds: [...new Set([...base.extraction.coveredSourceSpanIds, pageId])],
      candidates: [...base.extraction.candidates, ...candidates.map(candidate => rename(candidate))] } });
  if (!next.success || unknown) return;
  return { reading: next.data, candidateKeys: [...candidateKeys.values()],
    locations: new Map([...sourceKeys].map(([prior, next]) => [next, checked.locations.get(prior)!] as [string, PdfTextLocation])) };
}
