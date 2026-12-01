import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { proveDirectOriginalPdfPageText } from '@ingestion';
import { auditDirectOriginalCandidatePageEvidence, type DirectOriginalCandidatePageEvidence } from './direct-original-page-evidence.js';

function pdf(commands: string) {
  const page2 = 'BT /F1 10 Tf 30 160 Td (Delta 90 mg) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 200] /Resources << /Font << /F1 4 0 R >> /XObject << /IMG 6 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`,
    '<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 9 >>\nstream\nFF0000FF>\nendstream',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 8 0 R >>',
    `<< /Length ${page2.length} >>\nstream\n${page2}\nendstream`
  ];
  let document = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const tableOffset = document.length;
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  document += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  document += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${tableOffset}\n%%EOF`;
  return Buffer.from(document, 'ascii');
}

const print = (text: string, x: number, y: number) => `BT /F1 11 Tf ${x} ${y} Td (${text}) Tj ET`;
const finding = 'Delta 12.50 mg';
const narrative = [print('Instrument card M-4162', 30, 164), print(finding, 45, 120), print('Sheet 1', 410, 22)].join('\n');
const withResult = (bytes: Buffer, rawText: string, findingQuotes: string[], originalName = 'Delta'):
  DirectOriginalCandidatePageEvidence => ({
  originalSha256: createHash('sha256').update(bytes).digest('hex'), page: 1, originalName, findingQuotes, unitRaw: 'mg',
  value: { kind: 'numeric', rawText, decimal: String(Number(rawText.replace(/^</u, ''))), comparator: rawText.startsWith('<') ? 'lt' : 'eq' }
});

describe('以物理原页可见内容否证数值', () => {
  it('同时拒绝虚构摘录和真实摘录支撑不了的数值，保留实际同页原值和可等价排版', async () => {
    const bytes = pdf(narrative);
    const proof = await proveDirectOriginalPdfPageText(bytes, 1);
    expect(proof?.layout.rows).toHaveLength(3);
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '90', ['Delta 90 mg']))).toBe('contradicted');
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '90', [finding]))).toBe('contradicted');
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '12.50', [finding]))).toBe('unproven');
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '12.5', ['Delta 12.5 mg']))).toBe('unproven');
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '4162', ['Delta 4162 mg']))).toBe('unproven');
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '90', []))).toBe('unproven');
    const page2 = await proveDirectOriginalPdfPageText(bytes, 2);
    expect(page2?.page).toBe(2);
    expect(auditDirectOriginalCandidatePageEvidence(page2, withResult(bytes, '90', [finding]))).toBe('unproven');
    expect(auditDirectOriginalCandidatePageEvidence(proof, { ...withResult(bytes, '90', [finding]),
      originalSha256: '0'.repeat(64) })).toBe('unproven');
  });

  it('在列序重排时按唯一已印结果格核对同页同值，不借用相邻参考栏或项目', async () => {
    const x = [24, 151, 269, 364];
    const header = ['Reference Range', 'Item', 'Result', 'Unit'];
    const table = [header, ['23.5', 'Delta', '12.5', 'mg'], ['1-30', 'Omega', '23.5', 'mg']];
    const commands = table.flatMap((row, index) => row.map((text, column) => print(text, x[column]!, 159 - index * 20)));
    const lines = ['0.75 G 0.5 w', ...[171, 151, 131, 111].map(y => `16 ${y} m 485 ${y} l S`),
      ...[16, 143, 261, 356, 485].map(x => `${x} 111 m ${x} 171 l S`)];
    const bytes = pdf([...commands, ...lines].join('\n'));
    const proof = await proveDirectOriginalPdfPageText(bytes, 1);
    expect(proof?.layout.rows).toHaveLength(3);
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '23.5', ['Delta 23.5 mg']))).toBe('contradicted');
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '23.5', ['Omega 23.5 mg'], 'Omega'))).toBe('unproven');
    const duplicate = pdf([...commands, print('Delta', 151, 70), print('23.5', 290, 70), ...lines].join('\n'));
    const duplicateProof = await proveDirectOriginalPdfPageText(duplicate, 1);
    expect(duplicateProof).toBeDefined();
    expect(auditDirectOriginalCandidatePageEvidence(duplicateProof, withResult(duplicate, '23.5', ['Delta 23.5 mg']))).toBe('unproven');
  });

  it.each([
    ['图片与原生字混排', 'q 75 0 0 55 30 42 cm /IMG Do Q'],
    ['独立坐标轴', '0 G 0.5 w 30 45 m 360 45 l S 30 45 m 30 86 l S'],
    ['矢量标注', '0 g 42 52 m 45 47 61 35 76 69 c S'],
    ['白色遮挡', '1 g 43 115 115 18 re f'],
    ['隐藏文字', 'BT /F1 11 Tf 3 Tr 22 40 Td (Quantitative 90) Tj ET'],
    ['部分裁切', 'q 30 32 7 16 re W n BT /F1 11 Tf 30 36 Td (90 mg) Tj ET Q']
  ])('遇到%s，仅保留原图核对路径', async (_label, drawing) => {
    const bytes = pdf(`${narrative}\n${drawing}`);
    const proof = await proveDirectOriginalPdfPageText(bytes, 1);
    expect(proof).toBeUndefined();
    expect(auditDirectOriginalCandidatePageEvidence(proof, withResult(bytes, '90', ['Delta 90 mg']))).toBe('unproven');
  });
});
