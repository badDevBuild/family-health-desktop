import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { fileTypeFromBuffer } from 'file-type';
import iconv from 'iconv-lite';
import JSZip from 'jszip';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const require = createRequire(import.meta.url);

export function resolvePdfJsAssetPaths(resourcesPathOverride?: string): {
  cMapUrl: string;
  standardFontDataUrl: string;
} {
  const toTrailingSlashUrl = (dirPath: string): string => `${dirPath.replaceAll('\\', '/')}/`;
  const resolvedPkgRoot = dirname(require.resolve('pdfjs-dist/package.json'));
  const unpackedCandidate = resolvedPkgRoot.includes('app.asar') && !resolvedPkgRoot.includes('app.asar.unpacked')
    ? resolvedPkgRoot.replace('app.asar', 'app.asar.unpacked')
    : null;
  const resourcesRoot = resourcesPathOverride ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const cMapCandidates = [
    ...(resourcesRoot
      ? [
          join(resourcesRoot, 'pdfjs-cmaps'),
          join(resourcesRoot, 'app.asar.unpacked', 'node_modules', 'pdfjs-dist', 'cmaps'),
          join(resourcesRoot, 'pdfjs-dist', 'cmaps'),
          join(resourcesRoot, 'node_modules', 'pdfjs-dist', 'cmaps')
        ]
      : []),
    ...(unpackedCandidate ? [join(unpackedCandidate, 'cmaps')] : []),
    join(resolvedPkgRoot, 'cmaps')
  ];
  const standardFontCandidates = [
    ...(resourcesRoot
      ? [
          join(resourcesRoot, 'pdfjs-standard-fonts'),
          join(resourcesRoot, 'app.asar.unpacked', 'node_modules', 'pdfjs-dist', 'standard_fonts'),
          join(resourcesRoot, 'pdfjs-dist', 'standard_fonts'),
          join(resourcesRoot, 'node_modules', 'pdfjs-dist', 'standard_fonts')
        ]
      : []),
    ...(unpackedCandidate ? [join(unpackedCandidate, 'standard_fonts')] : []),
    join(resolvedPkgRoot, 'standard_fonts')
  ];
  const hitCMap = cMapCandidates.find((candidate) => existsSync(candidate)) ?? join(resolvedPkgRoot, 'cmaps');
  const hitStandardFont = standardFontCandidates.find((candidate) => existsSync(candidate)) ?? join(resolvedPkgRoot, 'standard_fonts');
  return {
    cMapUrl: toTrailingSlashUrl(hitCMap),
    standardFontDataUrl: toTrailingSlashUrl(hitStandardFont)
  };
}

// pdf.js 要求资源根路径以正斜杠结尾；Node 的本地文件读取在 Windows
// 同样接受正斜杠路径，因此这里保留文件系统路径而不是转换成 file:// URL。
const defaultPdfAssetPaths = resolvePdfJsAssetPaths();
const pdfCMapsPath = defaultPdfAssetPaths.cMapUrl;
const pdfStandardFontsPath = defaultPdfAssetPaths.standardFontDataUrl;

function isPdfPasswordException(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown; code?: unknown };
  if (candidate.name === 'PasswordException') return true;
  if (typeof candidate.message === 'string' && /password/i.test(candidate.message) && (candidate.code === 1 || candidate.code === 2)) {
    return true;
  }
  return false;
}

export async function openPdfDocument(bytes: Uint8Array) {
  const loadingTask = getDocument({
    data: Uint8Array.from(bytes),
    useSystemFonts: false,
    cMapUrl: pdfCMapsPath,
    cMapPacked: true,
    standardFontDataUrl: pdfStandardFontsPath
  });
  try {
    const pdf = await loadingTask.promise;
    return { pdf, loadingTask };
  } catch (error) {
    await loadingTask.destroy().catch(() => {});
    if (isPdfPasswordException(error)) {
      throw new Error('PDF_PASSWORD_REQUIRED', { cause: error });
    }
    throw error;
  }
}

export const INGESTION_LIMITS = {
  maxFileBytes: 100 * 1024 * 1024,
  maxBatchFiles: 100,
  maxPdfPages: 200,
  maxRenderedPdfPagePixels: 6_000_000,
  maxHeicImages: 20,
  maxHeicTotalPixels: 160_000_000,
  maxImagePixels: 80_000_000,
  maxTallImagePixels: 240_000_000,
  maxDocxEntries: 2_000,
  maxDocxUncompressedBytes: 256 * 1024 * 1024,
  maxDocxImages: 50,
  maxDocxImageBytes: 25 * 1024 * 1024,
  maxNormalizedTextBytes: 8 * 1024 * 1024,
  maxSourceSpans: 10_000,
  maxSpanQuoteBytes: 64 * 1024,
  maxSourcePackageBytes: 256 * 1024,
  maxSpansPerTurn: 40,
  maxVisualPagesPerTurn: 8,
  stableForMs: 5_000
} as const;

export interface RenderedHeicImage {
  imageIndex: number;
  path: string;
  width: number;
  height: number;
}

export interface TallImageSlice {
  page: number;
  y: number;
  height: number;
}

interface ZipObjectWithCompressedMetadata extends JSZip.JSZipObject {
  _data?: { uncompressedSize?: number };
}

interface HeifDecodedImage {
  get_width(): number;
  get_height(): number;
  display(target: { data: Uint8ClampedArray; width: number; height: number }, callback: (result: unknown) => void): void;
  free(): void;
}

interface HeifModule {
  HeifDecoder: new () => { decode(bytes: Uint8Array): HeifDecodedImage[] };
}

export type SupportedKind = 'pdf' | 'jpeg' | 'png' | 'heic' | 'docx' | 'doc' | 'txt';

export interface DetectedInput {
  kind: SupportedKind;
  mediaType: string;
  extension: string;
  bytes: Uint8Array;
  sha256: string;
}

const extensionKinds: Record<string, SupportedKind | 'unsupported'> = {
  '.pdf': 'pdf', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'png',
  '.heic': 'heic', '.heif': 'heic', '.docx': 'docx', '.doc': 'doc', '.txt': 'txt',
  '.docm': 'unsupported', '.dcm': 'unsupported', '.html': 'unsupported', '.htm': 'unsupported'
};

const detectedKindByMime: Record<string, SupportedKind | undefined> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'png',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc'
};

function isCompatibleRasterImageKind(expected: SupportedKind, detected: SupportedKind, detectedMime?: string): boolean {
  const isExpectedRaster = expected === 'jpeg' || expected === 'png';
  const isDetectedRaster = detected === 'jpeg' || detected === 'png' || detectedMime === 'image/webp';
  return isExpectedRaster && isDetectedRaster;
}

export async function detectInput(displayName: string, bytes: Uint8Array): Promise<DetectedInput> {
  if (bytes.byteLength === 0) throw new Error('FILE_EMPTY');
  if (bytes.byteLength > INGESTION_LIMITS.maxFileBytes) throw new Error('INPUT_LIMIT_EXCEEDED');
  const extension = extname(displayName).toLowerCase();
  const expectedKind = extensionKinds[extension];
  if (!expectedKind || expectedKind === 'unsupported') throw new Error('UNSUPPORTED_FORMAT');

  const detected = await fileTypeFromBuffer(bytes);
  let detectedKind = detected ? detectedKindByMime[detected.mime] : undefined;
  if (!detectedKind && expectedKind === 'txt' && looksLikeText(bytes)) detectedKind = 'txt';
  if (!detectedKind && expectedKind === 'doc' && hasCompoundFileBinarySignature(bytes)) detectedKind = 'doc';
  if (!detectedKind && (expectedKind === 'jpeg' || expectedKind === 'png')) {
    if (hasPngSignature(bytes)) detectedKind = 'png';
    else if (hasJpegSignature(bytes)) detectedKind = 'jpeg';
    else if (hasWebpSignature(bytes)) detectedKind = 'png';
  }
  if (!detectedKind) throw new Error('FILE_TYPE_UNKNOWN');
  if (detectedKind !== expectedKind && !isCompatibleRasterImageKind(expectedKind, detectedKind, detected?.mime)) {
    throw new Error('FILE_TYPE_MISMATCH');
  }
  if (detectedKind === 'jpeg' || detectedKind === 'png') assertImagePixelLimit(detectedKind, bytes);

  const resolvedMediaType = detectedKind === 'doc'
    ? 'application/msword'
    : detected?.mime ?? (hasWebpSignature(bytes)
      ? 'image/webp'
      : detectedKind === 'png'
        ? 'image/png'
        : detectedKind === 'jpeg'
          ? 'image/jpeg'
          : 'text/plain');

  return {
    kind: detectedKind,
    mediaType: resolvedMediaType,
    extension,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex')
  };
}

function openValidatedHeic(
  bytes: Uint8Array,
  maxPixels?: number
): {
  decoder: { decode(bytes: Uint8Array): HeifDecodedImage[] };
  images: HeifDecodedImage[];
  metadata: Array<{ imageIndex: number; width: number; height: number }>;
} {
  const libheif = require('libheif-js') as HeifModule;
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(Uint8Array.from(bytes));
  if (images.length === 0) throw new Error('HEIC_DECODE_FAILED');
  const effectiveMaxPixels = maxPixels !== undefined
    ? Math.min(maxPixels, INGESTION_LIMITS.maxImagePixels)
    : INGESTION_LIMITS.maxImagePixels;
  try {
    if (images.length > INGESTION_LIMITS.maxHeicImages) throw new Error('HEIC_IMAGE_COUNT_LIMIT_EXCEEDED');
    let totalPixels = 0;
    const metadata = images.map((image, index) => {
      const width = image.get_width();
      const height = image.get_height();
      const pixels = width * height;
      if (!Number.isSafeInteger(pixels) || width <= 0 || height <= 0) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
      if (pixels > effectiveMaxPixels) throw new Error('IMAGE_PIXEL_LIMIT_EXCEEDED');
      totalPixels += pixels;
      if (totalPixels > INGESTION_LIMITS.maxHeicTotalPixels) throw new Error('HEIC_TOTAL_PIXEL_LIMIT_EXCEEDED');
      return { imageIndex: index + 1, width, height };
    });
    return { decoder, images, metadata };
  } catch (error) {
    for (const image of images) image.free();
    throw error;
  }
}

function inspectHeicImages(bytes: Uint8Array, maxPixels?: number): Array<{ imageIndex: number; width: number; height: number }> {
  const opened = openValidatedHeic(bytes, maxPixels);
  try {
    return opened.metadata;
  } finally {
    for (const image of opened.images) image.free();
  }
}

export async function renderHeicImagesToPngs(input: {
  bytes: Uint8Array;
  outputDirectory: string;
  imageIndexes?: number[];
  maxPixels?: number;
}): Promise<RenderedHeicImage[]> {
  mkdirSync(input.outputDirectory, { recursive: true, mode: 0o700 });
  const selected = input.imageIndexes ? new Set(input.imageIndexes) : null;
  const metadata = inspectHeicImages(input.bytes, input.maxPixels);
  if (selected && [...selected].some((index) => !Number.isInteger(index) || index < 1 || index > metadata.length)) {
    throw new Error('HEIC_IMAGE_INDEX_INVALID');
  }
  const opened = openValidatedHeic(input.bytes, input.maxPixels);
  const rendered: RenderedHeicImage[] = [];
  try {
    for (const [index, image] of opened.images.entries()) {
      const frame = opened.metadata[index]!;
      if (selected && !selected.has(frame.imageIndex)) continue;
      const rgba = new Uint8ClampedArray(frame.width * frame.height * 4);
      await new Promise<void>((resolvePromise, rejectPromise) => {
        image.display({ data: rgba, width: frame.width, height: frame.height }, (result) => {
          if (!result) rejectPromise(new Error('HEIC_DECODE_FAILED'));
          else resolvePromise();
        });
      });
      const canvas = createCanvas(frame.width, frame.height);
      const context = canvas.getContext('2d');
      const imageData = context.createImageData(frame.width, frame.height);
      imageData.data.set(rgba);
      context.putImageData(imageData, 0, 0);
      const path = join(input.outputDirectory, `image-${String(frame.imageIndex).padStart(3, '0')}.png`);
      writeFileSync(path, canvas.toBuffer('image/png'), { mode: 0o600 });
      rendered.push({ imageIndex: frame.imageIndex, path, width: frame.width, height: frame.height });
    }
  } finally {
    for (const image of opened.images) image.free();
  }
  return rendered;
}

export function hasPngSignature(bytes: Uint8Array): boolean {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.byteLength >= sig.length && sig.every((byte, idx) => bytes[idx] === byte);
}

export function hasJpegSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export function hasWebpSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (!hasWebpSignature(bytes)) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const fourCC = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadOffset = offset + 8;
    if (payloadOffset + chunkSize > bytes.byteLength) break;
    if (fourCC === 'VP8X' && chunkSize >= 10) {
      const width = 1 + (bytes[payloadOffset + 4]! | (bytes[payloadOffset + 5]! << 8) | (bytes[payloadOffset + 6]! << 16));
      const height = 1 + (bytes[payloadOffset + 7]! | (bytes[payloadOffset + 8]! << 8) | (bytes[payloadOffset + 9]! << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (fourCC === 'VP8L' && chunkSize >= 5 && bytes[payloadOffset] === 0x2f) {
      const b1 = bytes[payloadOffset + 1]!;
      const b2 = bytes[payloadOffset + 2]!;
      const b3 = bytes[payloadOffset + 3]!;
      const b4 = bytes[payloadOffset + 4]!;
      const width = 1 + (b1 | ((b2 & 0x3f) << 8));
      const height = 1 + (((b2 & 0xc0) >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10));
      if (width > 0 && height > 0) return { width, height };
    } else if (fourCC === 'VP8 ' && chunkSize >= 10
      && (bytes[payloadOffset]! & 1) === 0
      && bytes[payloadOffset + 3] === 0x9d && bytes[payloadOffset + 4] === 0x01 && bytes[payloadOffset + 5] === 0x2a) {
      const width = (bytes[payloadOffset + 6]! | (bytes[payloadOffset + 7]! << 8)) & 0x3fff;
      const height = (bytes[payloadOffset + 8]! | (bytes[payloadOffset + 9]! << 8)) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
    offset = payloadOffset + chunkSize + (chunkSize % 2);
  }
  throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
}

export function isTallScrollImageDimensions(dimensions: { width: number; height: number }): boolean {
  return dimensions.width > 0
    && dimensions.width <= 4_500
    && dimensions.height > 2_800
    && dimensions.height / dimensions.width > 2.4;
}

export function readRasterDimensions(kind: 'jpeg' | 'png', bytes: Uint8Array): { width: number; height: number } {
  if (hasWebpSignature(bytes)) return readWebpDimensions(bytes);
  const actualKind: 'jpeg' | 'png' = hasPngSignature(bytes) ? 'png' : hasJpegSignature(bytes) ? 'jpeg' : kind;

  if (actualKind === 'png') {
    if (bytes.byteLength < 24 || !hasPngSignature(bytes)) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width === 0 || height === 0) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
    return { width, height };
  }

  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
  const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset + 3 < bytes.byteLength) {
    while (offset < bytes.byteLength && bytes[offset] !== 0xff) offset += 1;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= bytes.byteLength) break;
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
    if (sofMarkers.has(marker)) {
      if (segmentLength < 7) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      if (width === 0 || height === 0) throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
      return { width, height };
    }
    offset += segmentLength;
  }
  throw new Error('IMAGE_DIMENSIONS_UNAVAILABLE');
}

export function assertImagePixelLimit(kind: 'jpeg' | 'png', bytes: Uint8Array): { width: number; height: number } {
  const dimensions = readRasterDimensions(kind, bytes);
  const pixelBudget = isTallScrollImageDimensions(dimensions)
    ? INGESTION_LIMITS.maxTallImagePixels
    : INGESTION_LIMITS.maxImagePixels;
  if (dimensions.width * dimensions.height > pixelBudget) {
    throw new Error('IMAGE_PIXEL_LIMIT_EXCEEDED');
  }
  return dimensions;
}

/**
 * 手机微信超长截图自动纵向重叠切片规划：
 * 当 height / width > 2.4 && height > 2800 时，按 sliceHeight ≈ width * 1.6 切分，
 * 相邻分片保留 15% 纵向重叠（overlap），防止单行文字或表格行被腰斩。
 */
export function computeTallImageSlices(width: number, height: number): TallImageSlice[] {
  if (!isTallScrollImageDimensions({ width, height })) {
    return [{ page: 1, y: 0, height }];
  }
  const sliceHeight = Math.max(1_200, Math.round(width * 1.6));
  if (height <= sliceHeight) {
    return [{ page: 1, y: 0, height }];
  }
  const overlap = Math.max(1, Math.round(sliceHeight * 0.15));
  const stride = Math.max(1, sliceHeight - overlap);
  const slices: TallImageSlice[] = [];
  let y = 0;
  while (y < height) {
    const currentHeight = Math.min(sliceHeight, height - y);
    slices.push({ page: slices.length + 1, y, height: currentHeight });
    if (y + currentHeight >= height) break;
    y += stride;
    if (slices.length >= INGESTION_LIMITS.maxPdfPages) {
      throw new Error('PDF_PAGE_COUNT_LIMIT_EXCEEDED');
    }
  }
  return slices;
}

function isReadableDecodedText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0 || (code < 9 && code !== 0) || (code > 13 && code < 32)) return false;
  }
  return true;
}

export function decodeText(bytes: Uint8Array, encodingHint?: string): { text: string; encoding: string; warning: string | null } {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: iconv.decode(Buffer.from(bytes.slice(3)), 'utf8'), encoding: 'utf8-bom', warning: null };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: iconv.decode(Buffer.from(bytes.slice(2)), 'utf16-le'), encoding: 'utf16-le', warning: null };
  }
  if (encodingHint) {
    if (!iconv.encodingExists(encodingHint)) throw new Error('TEXT_ENCODING_UNSUPPORTED');
    return { text: iconv.decode(Buffer.from(bytes), encodingHint), encoding: encodingHint, warning: 'encoding_selected_by_user' };
  }
  const buffer = Buffer.from(bytes);
  const utf8 = iconv.decode(buffer, 'utf8');
  if (!utf8.includes('\uFFFD')) {
    return { text: utf8, encoding: 'utf8', warning: null };
  }
  const gb18030 = iconv.decode(buffer, 'gb18030');
  if (!gb18030.includes('\uFFFD') && isReadableDecodedText(gb18030) && iconv.encode(gb18030, 'gb18030').equals(buffer)) {
    return { text: gb18030, encoding: 'gb18030', warning: 'encoding_auto_detected_gb18030' };
  }
  throw new Error('TEXT_ENCODING_CONFIRMATION_REQUIRED');
}

function unsafeArchivePath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/');
  return normalized.startsWith('/') || normalized.split('/').some((part) => part === '..');
}

export async function assertSafeDocxArchive(bytes: Uint8Array): Promise<void> {
  const archive = await JSZip.loadAsync(Buffer.from(bytes), { createFolders: false });
  const entries = Object.values(archive.files).filter((entry) => !entry.dir);
  if (entries.length > INGESTION_LIMITS.maxDocxEntries) throw new Error('DOCX_ENTRY_COUNT_LIMIT_EXCEEDED');
  let uncompressedBytes = 0;
  let imageCount = 0;
  for (const entry of entries) {
    const originalName = entry.unsafeOriginalName ?? entry.name;
    if (unsafeArchivePath(originalName)) throw new Error('DOCX_ENTRY_PATH_REJECTED');
    const normalized = entry.name.replaceAll('\\', '/').toLowerCase();
    if (normalized === 'word/vbaproject.bin') throw new Error('DOCX_MACRO_CONTENT_REJECTED');
    const size = (entry as ZipObjectWithCompressedMetadata)._data?.uncompressedSize;
    if (!Number.isSafeInteger(size) || size === undefined || size < 0) throw new Error('DOCX_ENTRY_SIZE_INVALID');
    uncompressedBytes += size;
    if (uncompressedBytes > INGESTION_LIMITS.maxDocxUncompressedBytes) throw new Error('DOCX_UNCOMPRESSED_LIMIT_EXCEEDED');
    if (normalized.startsWith('word/media/')) {
      imageCount += 1;
      if (imageCount > INGESTION_LIMITS.maxDocxImages) throw new Error('DOCX_IMAGE_COUNT_LIMIT_EXCEEDED');
      if (size > INGESTION_LIMITS.maxDocxImageBytes) throw new Error('DOCX_IMAGE_SIZE_LIMIT_EXCEEDED');
    }
  }
}

function looksLikeText(bytes: Uint8Array): boolean {
  const sample = bytes.slice(0, Math.min(bytes.byteLength, 4096));
  let controlCharacters = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) controlCharacters += 1;
  }
  return controlCharacters / Math.max(sample.byteLength, 1) < 0.02;
}

function hasCompoundFileBinarySignature(bytes: Uint8Array): boolean {
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return signature.every((byte, index) => bytes[index] === byte);
}
