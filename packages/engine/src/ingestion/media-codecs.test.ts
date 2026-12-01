import { createCanvas } from '@napi-rs/canvas';
import iconv from 'iconv-lite';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  assertImagePixelLimit,
  assertSafeDocxArchive,
  computeTallImageSlices,
  decodeText,
  detectInput
} from './media-codecs.js';

function makePng(width: number, height: number): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  return canvas.toBuffer('image/png');
}

describe('media-codecs：文件魔数识别、编码解码、像素限制、长图切片与 DOCX 安全校验', () => {
  it('能正确识别 PNG、JPEG、PDF、TXT 并拒绝伪装后缀的脚本文件', async () => {
    const png = makePng(64, 48);
    await expect(detectInput('sample.png', png)).resolves.toMatchObject({ kind: 'png', mediaType: 'image/png' });

    const canvas = createCanvas(64, 48);
    const jpeg = canvas.toBuffer('image/jpeg');
    await expect(detectInput('sample.jpg', jpeg)).resolves.toMatchObject({ kind: 'jpeg', mediaType: 'image/jpeg' });

    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    await expect(detectInput('report.pdf', pdfBytes)).resolves.toMatchObject({ kind: 'pdf', mediaType: 'application/pdf' });

    await expect(detectInput('note.txt', Buffer.from('空腹血糖 5.4 mmol/L', 'utf8'))).resolves.toMatchObject({ kind: 'txt' });
    await expect(detectInput('spoof.pdf', Buffer.from('#!/bin/sh\necho bad'))).rejects.toThrow('FILE_TYPE_UNKNOWN');
  });

  it('正确解码 UTF-8 BOM 与 GB18030，拒绝不可读二进制序列', () => {
    expect(decodeText(Buffer.from('\uFEFF总胆固醇 4.8', 'utf8'))).toMatchObject({
      encoding: 'utf8-bom',
      warning: null,
      text: '总胆固醇 4.8'
    });

    const gbkBytes = iconv.encode('血清肌酐 78 umol/L', 'gb18030');
    expect(decodeText(gbkBytes)).toMatchObject({
      encoding: 'gb18030',
      warning: 'encoding_auto_detected_gb18030',
      text: '血清肌酐 78 umol/L'
    });

    expect(() => decodeText(Uint8Array.from([0x81, 0x81, 0x81]))).toThrow('TEXT_ENCODING_CONFIRMATION_REQUIRED');
  });

  it('校验证常与超大 PNG 像素头尺寸并按 15% 重叠切片超长截图', () => {
    const normalPng = makePng(32, 24);
    expect(assertImagePixelLimit('png', normalPng)).toEqual({ width: 32, height: 24 });

    // 伪造 IHDR 头为 20000 x 20000（4 亿像素 > 80M 上限）
    const oversized = Buffer.from(normalPng);
    oversized.writeUInt32BE(20_000, 16);
    oversized.writeUInt32BE(20_000, 20);
    expect(() => assertImagePixelLimit('png', oversized)).toThrow('IMAGE_PIXEL_LIMIT_EXCEEDED');

    // 超长竖图 (800 x 3600, height/width=4.5 > 2.4 && height > 2800)
    const slices = computeTallImageSlices(800, 3_600);
    expect(slices.length).toBeGreaterThanOrEqual(3);
    expect(slices[0]).toEqual({ page: 1, y: 0, height: 1_280 });
    // 相邻分片应存在 15%（192px）重叠
    expect(slices[1]!.y).toBe(1_280 - Math.round(1_280 * 0.15));
    expect(slices[slices.length - 1]!.y + slices[slices.length - 1]!.height).toBe(3_600);
  });

  it('拦截包含路径穿越或 VBA 宏的恶意 DOCX 压缩包', async () => {
    const traversalZip = new JSZip();
    traversalZip.file('../evil.txt', 'bad');
    const traversalBytes = await traversalZip.generateAsync({ type: 'uint8array' });
    await expect(assertSafeDocxArchive(traversalBytes)).rejects.toThrow('DOCX_ENTRY_PATH_REJECTED');

    const macroZip = new JSZip();
    macroZip.file('word/document.xml', '<w:document/>');
    macroZip.file('word/vbaProject.bin', 'macro-bytes');
    const macroBytes = await macroZip.generateAsync({ type: 'uint8array' });
    await expect(assertSafeDocxArchive(macroBytes)).rejects.toThrow('DOCX_MACRO_CONTENT_REJECTED');
  });
});
