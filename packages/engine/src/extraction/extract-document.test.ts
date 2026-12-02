import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { type ChunkExtractionOutput } from '../contracts.js';
import { ModelError, type ModelClient, type StructuredRequest } from '../ai/model-client.js';
import { extractDocument, finalizeChunkOutputs, resolveDocumentIdentity } from './extract-document.js';
import { buildExtractionUserPrompt } from './prompts.js';
import type { PreparedDocument } from '../ingestion/prepare-document.js';

function makeChunk(overrides: Partial<ChunkExtractionOutput>): ChunkExtractionOutput {
  return {
    isMedicalDocument: true,
    nonMedicalReason: null,
    documentMeta: {
      docType: 'checkup',
      title: '综合报告',
      organization: null,
      department: null,
      examDate: '2026-03-10',
      reportDate: null,
      patientName: '张三',
      patientGender: null,
      patientAge: null
    },
    labResults: [],
    clinicalFindings: [],
    ...overrides
  };
}

describe('extractDocument 多页身份冲突、页码对齐、去重与子区间缓存', () => {
  it('跨页组混入不同姓名或同别名命中多位成员时均转入 needs_member', () => {
    const memberA = { id: 'a', displayName: '王明' };
    const memberB = { id: 'b', displayName: '王华' };

    // 跨页组出现不同人
    const crossPage = resolveDocumentIdentity(memberA, [memberA, memberB], ['王明', '王华']);
    expect(crossPage.status).toBe('needs_member');

    // 同别名撞车（两人都带别名“老王”）
    const sharedAlias = resolveDocumentIdentity(
      { id: 'a', displayName: '王明', aliases: ['老王'] },
      [{ id: 'a', displayName: '王明', aliases: ['老王'] }, { id: 'b', displayName: '王华', aliases: ['老王'] }],
      ['老王']
    );
    expect(sharedAlias.status).toBe('needs_member');

    // 英文大小写不误报冲突
    const caseDiff = resolveDocumentIdentity({ id: 'e', displayName: 'Zhang San' }, [], ['ZHANG SAN']);
    expect(caseDiff.status).toBe('matched');
  });

  it('支持中文脱敏姓名匹配，避免医疗截图掩码导致误报 needs_member', () => {
    const zhang = { id: 'member-zhang', displayName: '张小明' };
    const wang1 = { id: 'member-wang1', displayName: '王小明' };
    const wang2 = { id: 'member-wang2', displayName: '王小红' };
    const li = { id: 'member-li', displayName: '李小红' };

    expect(resolveDocumentIdentity(zhang, [zhang, li], ['张**']).status).toBe('matched');
    expect(resolveDocumentIdentity(zhang, [zhang, li], ['张*三']).status).toBe('needs_member');
    expect(resolveDocumentIdentity(zhang, [zhang, li], ['张*明']).status).toBe('matched');
    expect(resolveDocumentIdentity(zhang, [zhang, li], ['*明']).status).toBe('matched');
    expect(resolveDocumentIdentity(zhang, [zhang, li], ['***']).status).toBe('matched');

    // 同姓家族成员存在时，与已选成员一致的脱敏名仍放行
    expect(resolveDocumentIdentity(wang1, [wang1, wang2], ['王**']).status).toBe('matched');

    // 明确命中其他成员的脱敏名转 needs_member 并提示目标成员
    const cross = resolveDocumentIdentity(zhang, [zhang, li], ['李**']);
    expect(cross.status).toBe('needs_member');
    expect(cross.matchedMemberId).toBe('member-li');
  });

  it('修正相对页码偏移、保留非重叠同页独立项、按各自批次日期回退并命中子区间缓存', async () => {
    const prepared: PreparedDocument = {
      documentId: 'doc-multi',
      displayName: '私密姓名_多页报告.pdf',
      kind: 'pdf',
      sha256: 'sha-123',
      pageCount: 4,
      pages: [
        { pageNumber: 1, sourcePageNumber: 1, imagePath: '/tmp/p1.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 1000, isOverlapSlice: false },
        { pageNumber: 2, sourcePageNumber: 2, imagePath: '/tmp/p2.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 1000, isOverlapSlice: false },
        { pageNumber: 3, sourcePageNumber: 3, imagePath: '/tmp/p3.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 1000, isOverlapSlice: false },
        { pageNumber: 4, sourcePageNumber: 4, imagePath: '/tmp/p4.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 1000, isOverlapSlice: false }
      ],
      batches: [
        { batchIndex: 0, startPage: 1, endPage: 2, pages: [] },
        { batchIndex: 1, startPage: 3, endPage: 4, pages: [] }
      ],
      warnings: []
    };
    prepared.batches[0]!.pages = prepared.pages.slice(0, 2);
    prepared.batches[1]!.pages = prepared.pages.slice(2, 4);

    const capturedPrompts: string[] = [];
    const client: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 2,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        capturedPrompts.push(req.userPrompt);
        // 第 2 批故意返回相对页码 1,2 并带独立日期 2025-11-01，且同页双眼压同值
        const out = makeChunk({
          documentMeta: {
            docType: 'checkup', title: '年度体检', organization: null, department: null,
            examDate: '2025-11-01', reportDate: null, patientName: '张三', patientGender: null, patientAge: null
          },
          labResults: [
            {
              rawName: '眼压', valueText: '15', numericValue: 15, comparator: 'eq', unit: 'mmHg',
              refLow: 10, refHigh: 21, refText: '10-21', abnormalFlag: 'normal', examDate: null,
              specimen: '右眼', method: null, pageNumber: 1, regionHint: '右眼', needsAttention: false, attentionReason: null
            },
            {
              rawName: '眼压', valueText: '15', numericValue: 15, comparator: 'eq', unit: 'mmHg',
              refLow: 10, refHigh: 21, refText: '10-21', abnormalFlag: 'normal', examDate: null,
              specimen: '左眼', method: null, pageNumber: 1, regionHint: '左眼', needsAttention: false, attentionReason: null
            }
          ]
        });
        return { data: req.schema.parse(out), modelId: 'm', latencyMs: 1, httpCallsMade: 1 };
      }
    };

    // 第 1 批（1~2 页）由子区间缓存 [1,1] + [2,2] 直接拼合覆盖命中，仅发 1 次请求（第 2 批）
    const res = await extractDocument({
      prepared,
      documentRef: 'DOC-01',
      client,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      listCachedChunks: async () => [
        {
          startPage: 1,
          endPage: 1,
          output: makeChunk({
            documentMeta: {
              docType: 'checkup', title: '2024体检', organization: null, department: null,
              examDate: '2024-05-01', reportDate: null, patientName: '张三', patientGender: null, patientAge: null
            },
            labResults: [{
              rawName: '空腹血糖', valueText: '5.1', numericValue: 5.1, comparator: 'eq', unit: 'mmol/L',
              refLow: 3.9, refHigh: 6.1, refText: '3.9-6.1', abnormalFlag: 'normal', examDate: null,
              specimen: null, method: null, pageNumber: 1, regionHint: null, needsAttention: false, attentionReason: null
            }]
          })
        },
        { startPage: 2, endPage: 2, output: makeChunk({}) }
      ]
    });

    // Prompt 不得泄露真实文件名里的“私密姓名”
    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).not.toContain('私密姓名');
    expect(res.callsMade).toBe(1);
    expect(res.labResults).toHaveLength(3);
    // 第 2 批相对页码 1 已偏移修正为物理页 3，且保留 2025-11-01 而不是被 2024-05-01 污染
    expect(res.labResults[1]!.pageNumber).toBe(3);
    expect(res.labResults[2]!.pageNumber).toBe(3);
    expect(res.labResults[1]!.examDate).toBe('2025-11-01');
  });

  it('兄弟页组失败时立即传播取消信号并准确向上汇报已发出的 callsMade', async () => {
    const prepared: PreparedDocument = {
      documentId: 'doc-abort',
      displayName: 'abort.pdf',
      kind: 'pdf',
      sha256: 'sha-a',
      pageCount: 2,
      pages: [
        { pageNumber: 1, sourcePageNumber: 1, imagePath: '/tmp/p1.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 1000, isOverlapSlice: false },
        { pageNumber: 2, sourcePageNumber: 2, imagePath: '/tmp/p2.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 1000, isOverlapSlice: false }
      ],
      batches: [
        { batchIndex: 0, startPage: 1, endPage: 1, pages: [] },
        { batchIndex: 1, startPage: 2, endPage: 2, pages: [] }
      ],
      warnings: []
    };
    prepared.batches[0]!.pages = [prepared.pages[0]!];
    prepared.batches[1]!.pages = [prepared.pages[1]!];

    let siblingAborted = false;
    const client: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 2,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.userPrompt.includes('第 1～1 页')) {
          throw new ModelError({ code: 'auth_failed', retryable: false, httpCallsMade: 1, safeMessage: '401' });
        }
        return await new Promise<never>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            siblingAborted = true;
            reject(new ModelError({ code: 'fatal', retryable: false, httpCallsMade: 1, safeMessage: 'aborted' }));
          }, { once: true });
        });
      }
    };

    await expect(
      extractDocument({
        prepared,
        client,
        expectedMember: { id: 'm1', displayName: '张三' },
        allMembers: [{ id: 'm1', displayName: '张三' }]
      })
    ).rejects.toMatchObject({ code: 'auth_failed', callsMade: 2 });
    expect(siblingAborted).toBe(true);
  });

  it('单页纯图影像文档触发高阶视觉复核并纠偏年份，带文字层多页体检不额外复核，无复核模型时对年龄年份冲突标待核', async () => {
    const singlePhotoDoc: PreparedDocument = {
      documentId: 'doc-photo-gi',
      displayName: 'photo.jpg',
      kind: 'jpeg',
      sha256: 'sha-photo',
      pageCount: 1,
      pages: [
        { pageNumber: 1, sourcePageNumber: 1, imagePath: '/tmp/gi.jpg', mediaType: 'image/jpeg', width: 1200, height: 1600, byteSize: 50000, isOverlapSlice: false }
      ],
      batches: [{ batchIndex: 0, startPage: 1, endPage: 1, pages: [] }],
      warnings: []
    };
    singlePhotoDoc.batches[0]!.pages = [singlePhotoDoc.pages[0]!];

    const callsByModel: string[] = [];
    const client: ModelClient = {
      channelKey: 'gemini:flash',
      recipient: 'Mock',
      defaultConcurrency: 2,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'flash', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        const usedModel = req.modelOverride ?? 'flash';
        callsByModel.push(usedModel);
        const examDate = usedModel === 'pro' ? '2026-07-02' : '2020-07-02';
        return {
          data: req.schema.parse(makeChunk({
            documentMeta: {
              docType: 'imaging',
              title: '电子胃镜检查报告单',
              organization: '示例医院',
              department: '消化内镜中心',
              examDate,
              reportDate: examDate,
              patientName: '张三',
              patientGender: '男',
              patientAge: '37岁'
            },
            clinicalFindings: [{
              kind: 'imaging',
              title: '电子胃镜检查',
              department: '消化内镜中心',
              bodyPart: '胃',
              examDate,
              startPage: 1,
              endPage: 1,
              findings: '胃窦粘膜充血伴糜烂',
              impression: '慢性浅表性胃炎伴糜烂',
              recommendations: null,
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: false,
              attentionReason: null
            }]
          })),
          modelId: usedModel,
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    const verifiedRes = await extractDocument({
      prepared: singlePhotoDoc,
      client,
      verifyModelOverride: 'pro',
      expectedMember: { id: 'm1', displayName: '张三', birthYear: 1989 },
      allMembers: [{ id: 'm1', displayName: '张三' }]
    });
    expect(callsByModel).toEqual(['flash', 'pro']);
    expect(verifiedRes.callsMade).toBe(2);
    expect(verifiedRes.documentMeta.examDate).toBe('2026-07-02');
    expect(verifiedRes.clinicalFindings[0]!.examDate).toBe('2026-07-02');

    // 带 PDF 文字层的多页体检报告不额外触发 Pro 复核
    callsByModel.length = 0;
    const textPdfDoc: PreparedDocument = {
      documentId: 'doc-pdf-checkup',
      displayName: 'checkup.pdf',
      kind: 'pdf',
      sha256: 'sha-pdf',
      pageCount: 1,
      pages: [
        { pageNumber: 1, sourcePageNumber: 1, imagePath: '/tmp/c1.jpg', mediaType: 'image/jpeg', width: 1000, height: 1400, byteSize: 40000, isOverlapSlice: false, nativeText: '年度体检 血压 118/76' }
      ],
      batches: [{ batchIndex: 0, startPage: 1, endPage: 1, pages: [] }],
      warnings: []
    };
    textPdfDoc.batches[0]!.pages = [textPdfDoc.pages[0]!];
    const pdfRes = await extractDocument({
      prepared: textPdfDoc,
      client,
      verifyModelOverride: 'pro',
      expectedMember: { id: 'm1', displayName: '张三', birthYear: 1989 },
      allMembers: [{ id: 'm1', displayName: '张三' }]
    });
    expect(callsByModel).toEqual(['flash']);
    expect(pdfRes.callsMade).toBe(1);

    // 未配 verifyModelOverride 且 1989+37=2026 与 2020 相差 6 年时自动标待核对
    const unverifiedMismatch = await extractDocument({
      prepared: singlePhotoDoc,
      client,
      expectedMember: { id: 'm1', displayName: '张三', birthYear: 1989 },
      allMembers: [{ id: 'm1', displayName: '张三' }]
    });
    expect(unverifiedMismatch.clinicalFindings[0]!.needsAttention).toBe(true);
    expect(unverifiedMismatch.clinicalFindings[0]!.attentionReason).toContain('年份');
  });

  it('真实高分辨率纯图触发高阶复核时，附带页眉与页脚 22% 局部放大图共 3 张且保留原页码', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v4-crop-test-'));
    try {
      const imgPath = join(dir, 'page-001.jpg');
      const canvas = createCanvas(800, 1200);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 800, 1200);
      await writeFile(imgPath, canvas.toBuffer('image/jpeg', 90));

      const doc: PreparedDocument = {
        documentId: 'doc-real-img',
        displayName: 'gi.jpg',
        kind: 'jpeg',
        sha256: 'sha-real',
        pageCount: 1,
        pages: [
          { pageNumber: 1, sourcePageNumber: 1, imagePath: imgPath, mediaType: 'image/jpeg', width: 800, height: 1200, byteSize: 10_000, isOverlapSlice: false }
        ],
        batches: [{ batchIndex: 0, startPage: 1, endPage: 1, pages: [] }],
        warnings: []
      };
      doc.batches[0]!.pages = [doc.pages[0]!];

      const verifyImagePageNums: number[] = [];
      let verifyImageCount = 0;
      const client: ModelClient = {
        channelKey: 'gemini:flash',
        recipient: 'Mock',
        defaultConcurrency: 1,
        async checkConnection() {
          return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'flash', message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          if (req.modelOverride === 'pro') {
            verifyImageCount = req.images?.length ?? 0;
            for (const img of req.images ?? []) {
              if (img.pageNumber !== undefined) verifyImagePageNums.push(img.pageNumber);
            }
          }
          return {
            data: req.schema.parse(makeChunk({
              documentMeta: {
                docType: 'imaging',
                title: '胃镜检查报告单',
                organization: '示例医院',
                department: '消化内镜',
                examDate: req.modelOverride === 'pro' ? '2026-07-02' : '2020-07-02',
                reportDate: null,
                patientName: '张三',
                patientGender: null,
                patientAge: null
              },
              clinicalFindings: [{
                kind: 'imaging',
                title: '胃镜检查',
                department: '消化内镜',
                bodyPart: '胃',
                examDate: req.modelOverride === 'pro' ? '2026-07-02' : '2020-07-02',
                startPage: 1,
                endPage: 1,
                findings: '胃窦糜烂',
                impression: '慢性浅表性胃炎伴糜烂',
                recommendations: null,
                keyMetrics: {},
                severityHint: 'attention',
                needsAttention: false,
                attentionReason: null
              }]
            })),
            modelId: req.modelOverride ?? 'flash',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
      };

      const res = await extractDocument({
        prepared: doc,
        client,
        verifyModelOverride: 'pro',
        expectedMember: { id: 'm1', displayName: '张三' },
        allMembers: [{ id: 'm1', displayName: '张三' }]
      });

      expect(verifyImageCount).toBe(3);
      expect(verifyImagePageNums).toEqual([1, 1, 1]);
      expect(res.documentMeta.examDate).toBe('2026-07-02');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('过滤空白仅重复标题条目、自动合并跨页表头残片并生成跨批衔接末尾提示', () => {
    const merged = finalizeChunkOutputs({
      documentId: 'doc-cross-page',
      pageCount: 6,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [
            {
              kind: 'imaging',
              title: '腹部超声',
              department: '超声医学科',
              bodyPart: null,
              examDate: '2026-04-01',
              startPage: 5,
              endPage: 5,
              findings: '肝胆脾胰',
              impression: null,
              recommendations: null,
              keyMetrics: {},
              severityHint: 'unknown',
              needsAttention: true,
              attentionReason: '页面底部截断'
            },
            {
              kind: 'other',
              title: '骨密度检测',
              department: null,
              bodyPart: null,
              examDate: '2026-04-01',
              startPage: 5,
              endPage: 5,
              findings: '骨密度检测',
              impression: null,
              recommendations: null,
              keyMetrics: {},
              severityHint: 'unknown',
              needsAttention: true,
              attentionReason: '该临床条目结构不完整，请对照原图核对'
            }
          ]
        }),
        makeChunk({
          clinicalFindings: [
            {
              kind: 'imaging',
              title: '腹部超声检查（肝胆脾胰）',
              department: '超声医学科',
              bodyPart: '肝胆脾胰',
              examDate: '2026-04-01',
              startPage: 6,
              endPage: 6,
              findings: '肝脏形态大小正常，肝实质回声均匀，胆囊大小形态正常。',
              impression: '腹部超声未见明显异常',
              recommendations: null,
              keyMetrics: {},
              severityHint: 'normal',
              needsAttention: false,
              attentionReason: null
            }
          ]
        })
      ]
    });

    expect(merged.clinicalFindings).toHaveLength(1);
    expect(merged.clinicalFindings[0]!.title).toBe('腹部超声检查（肝胆脾胰）');
    expect(merged.clinicalFindings[0]!.startPage).toBe(5);
    expect(merged.clinicalFindings[0]!.endPage).toBe(6);
    expect(merged.needsAttentionCount).toBe(0);

    const promptWithTail = buildExtractionUserPrompt({
      documentRef: 'DOC-X',
      totalPages: 6,
      batch: {
        batchIndex: 1,
        startPage: 6,
        endPage: 6,
        pages: [{ pageNumber: 6, sourcePageNumber: 6, imagePath: '/tmp/p6.jpg', mediaType: 'image/jpeg', width: 100, height: 100, byteSize: 100, isOverlapSlice: false }]
      },
      previousPageTailHint: '腹部超声 | 检查医生：李明'
    });
    expect(promptWithTail).toContain('跨页衔接参考：第 5 页末尾文字');
    expect(promptWithTail).toContain('腹部超声 | 检查医生：李明');
  });
});
