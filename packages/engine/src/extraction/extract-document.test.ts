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

  it('Layer 2：跨页长段截断正文无损拼接，并自动去重长图重叠片段字符', () => {
    const merged = finalizeChunkOutputs({
      documentId: 'doc-narrative-split',
      pageCount: 8,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [
            {
              kind: 'imaging',
              title: '头颅 MRI 平扫检查',
              department: '放射科',
              bodyPart: '颅脑',
              examDate: '2026-04-12',
              startPage: 7,
              endPage: 7,
              findings: '双侧半卵圆中心见少许点状高信号，脑室系统未见明显扩',
              impression: null,
              recommendations: null,
              keyMetrics: {},
              severityHint: 'unknown',
              needsAttention: true,
              attentionReason: '本页底部检查所见截断未完，诊断结论在后续页面'
            },
            {
              kind: 'checkup_summary',
              title: '右侧甲状腺结节评估',
              department: '体检总检',
              bodyPart: '甲状腺',
              examDate: '2026-04-12',
              startPage: 5,
              endPage: 5,
              findings: 'TI-RADS 3 类结节，由异常增生的平滑肌与血管组成',
              impression: '甲状腺结节',
              recommendations: null,
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: true,
              attentionReason: '页面末尾内容被截断，需结合后续页面'
            }
          ]
        }),
        makeChunk({
          clinicalFindings: [
            {
              kind: 'imaging',
              title: '头颅核磁（接上页）',
              department: '放射科',
              bodyPart: '颅脑',
              examDate: '2026-04-12',
              startPage: 8,
              endPage: 8,
              findings: '张，中线结构居中，颅内未见明确占位征象。',
              impression: '双侧脑白质少许缺血灶，建议半年随访',
              recommendations: '神经内科门诊随访',
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: false,
              attentionReason: null
            },
            {
              kind: 'other',
              title: '临床记录（待核对）',
              department: null,
              bodyPart: null,
              examDate: '2026-04-12',
              startPage: 6,
              endPage: 6,
              findings: '滑肌与血管组成，属于良性占位，建议 6-12 个月复查超声。',
              impression: null,
              recommendations: '定期超声随诊',
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: true,
              attentionReason: '该临床条目结构不完整，请对照原图核对'
            }
          ]
        })
      ]
    });

    expect(merged.clinicalFindings).toHaveLength(2);
    const mri = merged.clinicalFindings.find((f) => f.title === '头颅 MRI 平扫检查')!;
    expect(mri.startPage).toBe(7);
    expect(mri.endPage).toBe(8);
    expect(mri.findings).toBe('双侧半卵圆中心见少许点状高信号，脑室系统未见明显扩张，中线结构居中，颅内未见明确占位征象。');
    expect(mri.impression).toBe('双侧脑白质少许缺血灶，建议半年随访');
    expect(mri.recommendations).toBe('神经内科门诊随访');
    expect(mri.severityHint).toBe('attention');
    expect(mri.needsAttention).toBe(false);

    const thyroid = merged.clinicalFindings.find((f) => f.title === '右侧甲状腺结节评估')!;
    expect(thyroid.startPage).toBe(5);
    expect(thyroid.endPage).toBe(6);
    expect(thyroid.findings).toBe('TI-RADS 3 类结节，由异常增生的平滑肌与血管组成，属于良性占位，建议 6-12 个月复查超声。');
    expect(thyroid.recommendations).toBe('定期超声随诊');
    expect(thyroid.needsAttention).toBe(false);
    expect(merged.needsAttentionCount).toBe(0);
  });

  it('Layer 1：仅对存在跨批截断的 2 页边界触发定点融合，完整保留跨出边界的既有条目且干净批次 0 额外调用', async () => {
    const make4PageDoc = (id: string): PreparedDocument => {
      const doc: PreparedDocument = {
        documentId: id,
        displayName: 'multi.pdf',
        kind: 'pdf',
        sha256: `sha-${id}`,
        pageCount: 4,
        pages: [1, 2, 3, 4].map((p) => ({
          pageNumber: p,
          sourcePageNumber: p,
          imagePath: `/tmp/p${p}.jpg`,
          mediaType: 'image/jpeg',
          width: 1000,
          height: 1400,
          byteSize: 20_000,
          isOverlapSlice: false
        })),
        batches: [
          { batchIndex: 0, startPage: 1, endPage: 2, pages: [] },
          { batchIndex: 1, startPage: 3, endPage: 4, pages: [] }
        ],
        warnings: []
      };
      doc.batches[0]!.pages = doc.pages.slice(0, 2);
      doc.batches[1]!.pages = doc.pages.slice(2, 4);
      return doc;
    };

    const promptLog: string[] = [];
    const clientWithSeam: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 2,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        promptLog.push(req.userPrompt);
        if (req.userPrompt.includes('跨批衔接定点融合')) {
          return {
            data: req.schema.parse(makeChunk({
              clinicalFindings: [
                {
                  kind: 'imaging',
                  title: '核磁共振检查',
                  department: '放射科',
                  bodyPart: '脊柱',
                  examDate: '2026-05-01',
                  startPage: 2,
                  endPage: 3,
                  findings: '腰椎顺列整齐，L4/5 椎间盘轻度膨出。',
                  impression: 'L4/5 椎间盘膨出',
                  recommendations: '避免久坐负重',
                  keyMetrics: {},
                  severityHint: 'attention',
                  needsAttention: false,
                  attentionReason: null
                }
              ]
            })),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        if (req.userPrompt.includes('第 1～2 页')) {
          return {
            data: req.schema.parse(makeChunk({
              clinicalFindings: [
                {
                  kind: 'imaging',
                  title: '上腹超声',
                  department: '超声科',
                  bodyPart: '肝胆',
                  examDate: '2026-05-01',
                  startPage: 1,
                  endPage: 2,
                  findings: '肝脏形态大小正常，实质回声均匀。',
                  impression: '未见异常',
                  recommendations: null,
                  keyMetrics: {},
                  severityHint: 'normal',
                  needsAttention: false,
                  attentionReason: null
                },
                {
                  kind: 'imaging',
                  title: '核磁共振检查',
                  department: '放射科',
                  bodyPart: '脊柱',
                  examDate: '2026-05-01',
                  startPage: 2,
                  endPage: 2,
                  findings: '腰椎顺列整齐，L4/5 椎间盘',
                  impression: null,
                  recommendations: null,
                  keyMetrics: {},
                  severityHint: 'unknown',
                  needsAttention: true,
                  attentionReason: '本页底部截断未完'
                }
              ]
            })),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return {
          data: req.schema.parse(makeChunk({
            clinicalFindings: [
              {
                kind: 'imaging',
                title: '核磁（接上页）',
                department: '放射科',
                bodyPart: '脊柱',
                examDate: '2026-05-01',
                startPage: 3,
                endPage: 3,
                findings: '轻度膨出。',
                impression: 'L4/5 椎间盘膨出',
                recommendations: '避免久坐负重',
                keyMetrics: {},
                severityHint: 'attention',
                needsAttention: false,
                attentionReason: null
              },
              {
                kind: 'ecg_or_function',
                title: '十二导联心电图',
                department: '心电图室',
                bodyPart: '心脏',
                examDate: '2026-05-01',
                startPage: 3,
                endPage: 4,
                findings: '窦性心律，心率 68 次/分，各波段未见明显异常。',
                impression: '正常心电图',
                recommendations: null,
                keyMetrics: {},
                severityHint: 'normal',
                needsAttention: false,
                attentionReason: null
              }
            ]
          })),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    const fusedRes = await extractDocument({
      prepared: make4PageDoc('doc-seam'),
      client: clientWithSeam,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }]
    });

    // 共 3 次调用：Batch 1 + Batch 2 + 定点融合 [2,3]
    expect(fusedRes.callsMade).toBe(3);
    expect(promptLog.filter((p) => p.includes('跨批衔接定点融合'))).toHaveLength(1);
    // 跨出 [2,3] 边界的 [1,2] 上腹超声与 [3,4] 心电图必须原样保留，[2,3] 核磁合并为完整 1 条
    expect(fusedRes.clinicalFindings.map((f) => f.title)).toEqual(['上腹超声', '十二导联心电图', '核磁共振检查']);
    expect(fusedRes.clinicalFindings[2]!.startPage).toBe(2);
    expect(fusedRes.clinicalFindings[2]!.endPage).toBe(3);
    expect(fusedRes.needsAttentionCount).toBe(0);

    // 对照：干净多批文档触发 0 次额外定点融合调用
    let cleanCalls = 0;
    const cleanClient: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 2,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        cleanCalls += 1;
        const pageNum = req.userPrompt.includes('第 1～2 页') ? 1 : 3;
        return {
          data: req.schema.parse(makeChunk({
            clinicalFindings: [{
              kind: 'imaging',
              title: `独立检查-${pageNum}`,
              department: null,
              bodyPart: null,
              examDate: null,
              startPage: pageNum,
              endPage: pageNum,
              findings: '所见正常。',
              impression: '未见异常',
              recommendations: null,
              keyMetrics: {},
              severityHint: 'normal',
              needsAttention: false,
              attentionReason: null
            }]
          })),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };
    const cleanRes = await extractDocument({
      prepared: make4PageDoc('doc-clean'),
      client: cleanClient,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }]
    });
    expect(cleanCalls).toBe(2);
    expect(cleanRes.callsMade).toBe(2);
  });

  it('seam 融合保留未被重读涵盖的完整条目、不混替相似化验项、保留精确绝对页码并拒合不同日期/左右侧检查', async () => {
    const { mergeSeamFusionChunk, reconcileCrossPageClinicalFindings } = await import('./extract-document.js');

    // 1. seamOutput 仅补回其一或为空时，同页已完整提取的超声记录绝不丢失
    const origChunks: ChunkExtractionOutput[] = [
      makeChunk({
        labResults: [
          {
            rawName: '乙肝表面抗原',
            valueText: '待核对',
            numericValue: null,
            comparator: null,
            unit: null,
            refLow: null,
            refHigh: null,
            refText: null,
            abnormalFlag: 'unknown',
            examDate: '2026-03-10',
            specimen: '血清',
            method: null,
            pageNumber: 2,
            regionHint: null,
            needsAttention: true,
            attentionReason: '跨页遮挡'
          }
        ],
        clinicalFindings: [
          {
            kind: 'imaging',
            title: '甲状腺彩超',
            department: '超声科',
            bodyPart: '甲状腺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '甲状腺双叶回声均匀。',
            impression: '甲状腺未见明显异常',
            recommendations: null,
            keyMetrics: {},
            severityHint: 'normal',
            needsAttention: false,
            attentionReason: null
          }
        ]
      })
    ];
    const seamRes: ChunkExtractionOutput = makeChunk({
      labResults: [
        {
          rawName: '乙肝表面抗体',
          valueText: '阴性',
          numericValue: null,
          comparator: null,
          unit: null,
          refLow: null,
          refHigh: null,
          refText: null,
          abnormalFlag: 'negative',
          examDate: '2026-03-10',
          specimen: '血清',
          method: null,
          pageNumber: 3,
          regionHint: null,
          needsAttention: false,
          attentionReason: null
        }
      ],
      clinicalFindings: []
    });
    const merged = mergeSeamFusionChunk({
      chunkOutputs: origChunks,
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: seamRes
    });
    expect(merged.flatMap((c) => c.clinicalFindings).map((f) => f.title)).toEqual(['甲状腺彩超']);
    // “乙肝表面抗体”不能顶掉待核的“乙肝表面抗原”
    expect(merged.flatMap((c) => c.labResults).map((l) => l.rawName)).toEqual(['乙肝表面抗原', '乙肝表面抗体']);

    // 2. 相邻页不同日期或左侧/右侧不同侧别检查绝不误并
    const separated = reconcileCrossPageClinicalFindings([
      {
        kind: 'imaging',
        title: '左侧乳腺超声',
        department: '超声科',
        bodyPart: '左侧乳腺',
        examDate: '2026-01-10',
        startPage: 1,
        endPage: 1,
        findings: '左侧乳腺低回声 5mm',
        impression: null,
        recommendations: null,
        keyMetrics: {},
        severityHint: 'attention',
        needsAttention: true,
        attentionReason: '右侧数字待核对'
      },
      {
        kind: 'imaging',
        title: '右侧乳腺超声',
        department: '超声科',
        bodyPart: '右侧乳腺',
        examDate: '2026-04-12',
        startPage: 2,
        endPage: 2,
        findings: '右侧乳腺囊肿 8mm。',
        impression: '右乳囊肿',
        recommendations: null,
        keyMetrics: {},
        severityHint: 'attention',
        needsAttention: false,
        attentionReason: null
      }
    ]);
    expect(separated).toHaveLength(2);
    expect(separated[0]!.examDate).toBe('2026-01-10');
    expect(separated[1]!.examDate).toBe('2026-04-12');

    // 3. seam 返回第 2 页绝对页码 2（位于 [2,3]）不得误移成 3，且保留同页完整超声
    const doc4: PreparedDocument = {
      documentId: 'doc-abs-page',
      displayName: 'abs.pdf',
      kind: 'pdf',
      sha256: 'sha-abs',
      pageCount: 4,
      pages: [1, 2, 3, 4].map((n) => ({
        pageNumber: n,
        sourcePageNumber: n,
        imagePath: `/tmp/p${n}.jpg`,
        mediaType: 'image/jpeg' as const,
        width: 1000,
        height: 1400,
        byteSize: 20_000,
        isOverlapSlice: false
      })),
      batches: [
        { batchIndex: 0, startPage: 1, endPage: 2, pages: [] },
        { batchIndex: 1, startPage: 3, endPage: 4, pages: [] }
      ],
      warnings: []
    };
    doc4.batches[0]!.pages = doc4.pages.slice(0, 2);
    doc4.batches[1]!.pages = doc4.pages.slice(2, 4);

    const absSeamClient: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 1,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.userPrompt.includes('第 1～2 页')) {
          return {
            data: req.schema.parse(makeChunk({
              labResults: [{
                rawName: '乙肝表面抗原',
                valueText: '待核对',
                numericValue: null,
                comparator: null,
                unit: null,
                refLow: null,
                refHigh: null,
                refText: null,
                abnormalFlag: 'unknown',
                examDate: '2026-03-10',
                specimen: '血清',
                method: null,
                pageNumber: 2,
                regionHint: null,
                needsAttention: true,
                attentionReason: '跨页遮挡'
              }],
              clinicalFindings: [{
                kind: 'imaging',
                title: '甲状腺彩超',
                department: '超声科',
                bodyPart: '甲状腺',
                examDate: '2026-03-10',
                startPage: 2,
                endPage: 2,
                findings: '双叶回声均匀。',
                impression: '未见异常',
                recommendations: null,
                keyMetrics: {},
                severityHint: 'normal',
                needsAttention: false,
                attentionReason: null
              }]
            })),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        if (req.userPrompt.includes('第 3～4 页')) {
          return {
            data: req.schema.parse(makeChunk({
              clinicalFindings: [{
                kind: 'imaging',
                title: '临床记录（待核对）',
                department: null,
                bodyPart: '肺部',
                examDate: '2026-03-10',
                startPage: 3,
                endPage: 3,
                findings: '，右肺小结节 3mm。',
                impression: '定期复查',
                recommendations: null,
                keyMetrics: {},
                severityHint: 'attention',
                needsAttention: false,
                attentionReason: null
              }]
            })),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        // seam 仅返回第 2 页绝对页码的干净乙肝表面抗原 + 完整胸部 CT
        return {
          data: req.schema.parse(makeChunk({
            labResults: [{
              rawName: '乙肝表面抗原',
              valueText: '阴性',
              numericValue: null,
              comparator: null,
              unit: null,
              refLow: null,
              refHigh: null,
              refText: null,
              abnormalFlag: 'negative',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }],
            clinicalFindings: [{
              kind: 'imaging',
              title: '胸部CT平扫',
              department: '放射科',
              bodyPart: '肺部',
              examDate: '2026-03-10',
              startPage: 2,
              endPage: 3,
              findings: '右肺上叶微小结节，余未见明显异常。',
              impression: '随访观察',
              recommendations: null,
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: false,
              attentionReason: null
            }]
          })),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    const absRes = await extractDocument({
      prepared: doc4,
      client: absSeamClient,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }]
    });
    expect(absRes.labResults.map((l) => [l.rawName, l.pageNumber, l.valueText])).toEqual([['乙肝表面抗原', 2, '阴性']]);
    expect(absRes.clinicalFindings.map((f) => f.title)).toEqual(['甲状腺彩超', '胸部CT平扫']);

    // 4. seam 融合阶段被取消时必须向上传播异常，不能静默返回成功
    const cancelController = new AbortController();
    const cancelClient: ModelClient = {
      ...absSeamClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.userPrompt.includes('跨批衔接定点融合')) {
          cancelController.abort();
          throw new ModelError({ code: 'timeout', retryable: true, httpCallsMade: 1, safeMessage: '用户取消' });
        }
        return await absSeamClient.generateStructured(req);
      }
    };
    await expect(
      extractDocument({
        prepared: doc4,
        client: cancelClient,
        expectedMember: { id: 'm1', displayName: '张三' },
        allMembers: [{ id: 'm1', displayName: '张三' }],
        signal: cancelController.signal
      })
    ).rejects.toMatchObject({ code: 'ABORTED', callsMade: 3 });

    // 5. 同标题第 3 页待核片段不得删掉第 2 页已有完整印象的记录；无日期不同指标同名检查不误合并；同页不同日化验不互相错删
    const seamKeepRes = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '甲状腺彩超',
            department: '超声科',
            bodyPart: '甲状腺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '右叶低回声结节 5mm。',
            impression: 'TI-RADS 3类',
            recommendations: '半年复查',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }],
          labResults: [
            {
              rawName: '空腹血糖',
              valueText: '5.1',
              numericValue: 5.1,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'normal',
              examDate: '2026-01-01',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            {
              rawName: '空腹血糖',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'unknown',
              examDate: '2026-02-01',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页遮挡'
            }
          ]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '甲状腺彩超',
          department: '超声科',
          bodyPart: '甲状腺',
          examDate: '2026-03-10',
          startPage: 3,
          endPage: 3,
          findings: '补充描述待核对',
          impression: null,
          recommendations: null,
          keyMetrics: {},
          severityHint: 'unknown',
          needsAttention: true,
          attentionReason: '未见全页'
        }],
        labResults: [{
          rawName: '空腹血糖',
          valueText: '5.4',
          numericValue: 5.4,
          comparator: null,
          unit: 'mmol/L',
          refLow: 3.9,
          refHigh: 6.1,
          refText: '3.9-6.1',
          abnormalFlag: 'normal',
          examDate: '2026-02-01',
          specimen: '血清',
          method: null,
          pageNumber: 2,
          regionHint: null,
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const mergedFindings = seamKeepRes.flatMap((c) => c.clinicalFindings);
    expect(mergedFindings.some((f) => f.startPage === 2 && f.impression === 'TI-RADS 3类')).toBe(true);
    const mergedLabs = seamKeepRes.flatMap((c) => c.labResults);
    expect(mergedLabs.map((l) => `${l.examDate}:${l.valueText}`).sort()).toEqual(['2026-01-01:5.1', '2026-02-01:5.4']);

    const undatedDistinct = reconcileCrossPageClinicalFindings([
      {
        kind: 'imaging',
        title: '双侧甲状腺超声',
        department: '超声科',
        bodyPart: '甲状腺',
        examDate: null,
        startPage: 1,
        endPage: 1,
        findings: '右叶见实质性结节 6mm',
        impression: null,
        recommendations: null,
        keyMetrics: { 结节径线: '6mm' },
        severityHint: 'attention',
        needsAttention: false,
        attentionReason: null
      },
      {
        kind: 'imaging',
        title: '双侧甲状腺超声',
        department: '超声科',
        bodyPart: '甲状腺',
        examDate: null,
        startPage: 2,
        endPage: 2,
        findings: '右叶见囊实性结节 9mm。',
        impression: '复查随访',
        recommendations: null,
        keyMetrics: { 结节径线: '9mm' },
        severityHint: 'attention',
        needsAttention: false,
        attentionReason: null
      }
    ]);
    expect(undatedDistinct).toHaveLength(2);

    // 6. 混合页码 [1(越界), 2(合法)] 在 seam=[2,3] 下仅钳制 1->2，保留 2 不偏移到 3；seam 重试计入全部调用次数；saveCachedChunk 期间取消仍抛 ABORTED
    let seamTries = 0;
    const mixedAndRetryAbort = new AbortController();
    const mixedRetryClient: ModelClient = {
      ...absSeamClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.userPrompt.includes('跨批衔接定点融合')) {
          seamTries += 1;
          if (seamTries === 1) {
            throw new ModelError({ code: 'rate_limited', retryable: true, httpCallsMade: 2, safeMessage: '429' });
          }
          return {
            data: req.schema.parse(makeChunk({
              labResults: [
                {
                  rawName: '总胆固醇',
                  valueText: '4.8',
                  numericValue: 4.8,
                  comparator: null,
                  unit: 'mmol/L',
                  refLow: null,
                  refHigh: 5.2,
                  refText: '<5.2',
                  abnormalFlag: 'normal',
                  examDate: '2026-03-10',
                  specimen: '血清',
                  method: null,
                  pageNumber: 1,
                  regionHint: null,
                  needsAttention: false,
                  attentionReason: null
                },
                {
                  rawName: '乙肝表面抗原',
                  valueText: '阴性',
                  numericValue: null,
                  comparator: null,
                  unit: null,
                  refLow: null,
                  refHigh: null,
                  refText: null,
                  abnormalFlag: 'negative',
                  examDate: '2026-03-10',
                  specimen: '血清',
                  method: null,
                  pageNumber: 2,
                  regionHint: null,
                  needsAttention: false,
                  attentionReason: null
                }
              ]
            })),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return await absSeamClient.generateStructured(req);
      }
    };

    const retryRes = await extractDocument({
      prepared: doc4,
      client: mixedRetryClient,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      schedule: async (fn) => {
        try {
          return { value: await fn(), attempts: 1 };
        } catch {
          return { value: await fn(), attempts: 2 };
        }
      }
    });
    expect(retryRes.callsMade).toBe(5);
    const tc = retryRes.labResults.find((l) => l.rawName === '总胆固醇')!;
    const hbsag = retryRes.labResults.find((l) => l.rawName === '乙肝表面抗原')!;
    expect(tc.pageNumber).toBe(2);
    expect(tc.needsAttention).toBe(true);
    expect(hbsag.pageNumber).toBe(2);
    expect(hbsag.needsAttention).toBe(false);

    await expect(
      extractDocument({
        prepared: doc4,
        client: mixedRetryClient,
        expectedMember: { id: 'm1', displayName: '张三' },
        allMembers: [{ id: 'm1', displayName: '张三' }],
        saveCachedChunk: async () => {
          mixedAndRetryAbort.abort();
        },
        signal: mixedAndRetryAbort.signal
      })
    ).rejects.toMatchObject({ code: 'ABORTED' });

    // 7. 同页 seam 候选若丢弃关键测量值或复查建议，不得替换完整原临床条目；跨页已去重化验不得误删原页待核行；重叠断点缓存 [1,3]+[3,4] 拒绝拼入
    const noDropRes = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '肝胆超声',
            department: '超声科',
            bodyPart: '肝胆',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '肝脏形态大小正常，胆囊壁光滑，内未见明显结石影。',
            impression: '肝胆未见明显异常',
            recommendations: '每年常规复查',
            keyMetrics: { 门静脉: '10mm', 胆总管: '4mm' },
            severityHint: 'normal',
            needsAttention: false,
            attentionReason: null
          }],
          labResults: [
            {
              rawName: '谷丙转氨酶',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'U/L',
              refLow: 0,
              refHigh: 40,
              refText: '0-40',
              abnormalFlag: 'unknown',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页遮挡'
            },
            {
              rawName: '谷丙转氨酶',
              valueText: '28',
              numericValue: 28,
              comparator: null,
              unit: 'U/L',
              refLow: 0,
              refHigh: 40,
              refText: '0-40',
              abnormalFlag: 'normal',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 3,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }
          ]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '肝胆超声',
          department: '超声科',
          bodyPart: '肝胆',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 2,
          findings: '肝脏形态大小正常，胆囊壁光滑。',
          impression: '肝胆未见明显异常',
          recommendations: null,
          keyMetrics: {},
          severityHint: 'normal',
          needsAttention: false,
          attentionReason: null
        }],
        labResults: [{
          rawName: '谷丙转氨酶',
          valueText: '28',
          numericValue: 28,
          comparator: null,
          unit: 'U/L',
          refLow: 0,
          refHigh: 40,
          refText: '0-40',
          abnormalFlag: 'normal',
          examDate: '2026-03-10',
          specimen: '血清',
          method: null,
          pageNumber: 3,
          regionHint: null,
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const liver = noDropRes.flatMap((c) => c.clinicalFindings).find((f) => f.title === '肝胆超声')!;
    expect(liver.recommendations).toBe('每年常规复查');
    expect(liver.keyMetrics).toEqual({ 门静脉: '10mm', 胆总管: '4mm' });
    expect(noDropRes.flatMap((c) => c.labResults).some((l) => l.pageNumber === 2 && l.rawName === '谷丙转氨酶')).toBe(true);

    // 断点重续拒绝交叠子区间 [1,3]+[3,4]，必须退回整批重抽而不让第 3 页重复入账
    const doc4SingleBatch: PreparedDocument = {
      ...doc4,
      batches: [{ batchIndex: 0, startPage: 1, endPage: 4, pages: doc4.pages }]
    };
    let overlapFallbackCalls = 0;
    const overlapCheckClient: ModelClient = {
      ...absSeamClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        overlapFallbackCalls += 1;
        return {
          data: req.schema.parse(makeChunk({
            labResults: [{
              rawName: '肌酐',
              valueText: '72',
              numericValue: 72,
              comparator: null,
              unit: 'umol/L',
              refLow: null,
              refHigh: 104,
              refText: '<104',
              abnormalFlag: 'normal',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 3,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }]
          })),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };
    const overlapRes = await extractDocument({
      prepared: doc4SingleBatch,
      client: overlapCheckClient,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      listCachedChunks: async () => [
        { startPage: 1, endPage: 3, output: makeChunk({ labResults: [{ rawName: '肌酐', valueText: '72', numericValue: 72, comparator: null, unit: 'umol/L', refLow: null, refHigh: 104, refText: '<104', abnormalFlag: 'normal', examDate: '2026-03-10', specimen: '血清', method: null, pageNumber: 3, regionHint: null, needsAttention: false, attentionReason: null }] }) },
        { startPage: 3, endPage: 4, output: makeChunk({ labResults: [{ rawName: '肌酐', valueText: '72', numericValue: 72, comparator: null, unit: 'umol/L', refLow: null, refHigh: 104, refText: '<104', abnormalFlag: 'normal', examDate: '2026-03-10', specimen: '血清', method: null, pageNumber: 3, regionHint: null, needsAttention: false, attentionReason: null }] }) }
      ]
    });
    expect(overlapFallbackCalls).toBe(1);
    expect(overlapRes.labResults).toHaveLength(1);

    // 3) 临床同页候选即使保留 metrics 数量与非空 recommendations，也不得替换同页既有完整记录；化验缺日期候选不得误删有日期待核项；换端点/模型不命中旧缓存
    const samePageNoOverwrite = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '肝胆超声',
            department: '超声科',
            bodyPart: '肝胆',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '肝内回声均匀，胆囊壁光滑，未见结石影。',
            impression: '肝胆未见明显异常。',
            recommendations: '每年体检复查肝胆超声。',
            keyMetrics: { 门静脉: '10mm', 胆总管: '4mm' },
            severityHint: 'normal',
            needsAttention: false,
            attentionReason: null
          }],
          labResults: [{
            rawName: '谷丙转氨酶',
            valueText: '待核对',
            numericValue: null,
            comparator: null,
            unit: 'U/L',
            refLow: 0,
            refHigh: 40,
            refText: '0-40',
            abnormalFlag: 'unknown',
            examDate: '2026-01-16',
            specimen: '血清',
            method: null,
            pageNumber: 2,
            regionHint: '第2页',
            needsAttention: true,
            attentionReason: '跨页遮挡'
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '肝胆超声',
          department: '超声科',
          bodyPart: '肝胆',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 2,
          findings: '肝内回声均匀，胆囊壁光滑，未见结石影。',
          impression: '肝胆未见明显异常。',
          recommendations: '观察。',
          keyMetrics: { 门静脉: '10mm', 占位项: '1' },
          severityHint: 'normal',
          needsAttention: false,
          attentionReason: null
        }],
        labResults: [{
          rawName: '谷丙转氨酶',
          valueText: '18',
          numericValue: 18,
          comparator: null,
          unit: 'U/L',
          refLow: 0,
          refHigh: 40,
          refText: '0-40',
          abnormalFlag: 'normal',
          examDate: null,
          specimen: '血清',
          method: null,
          pageNumber: 3,
          regionHint: '第3页',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const keptClinical = samePageNoOverwrite.flatMap((c) => c.clinicalFindings);
    expect(keptClinical).toHaveLength(1);
    expect(keptClinical[0]!.keyMetrics).toEqual({ 门静脉: '10mm', 胆总管: '4mm' });
    expect(keptClinical[0]!.recommendations).toBe('每年体检复查肝胆超声。');
    expect(samePageNoOverwrite.flatMap((c) => c.labResults).some((l) => l.pageNumber === 2 && l.valueText === '待核对')).toBe(true);

    // 换模型（即使同 channelKey 且无 modelOverride）不复用旧缓存
    const cachedKeySeen: string[] = [];
    const clientM1: ModelClient = {
      channelKey: 'direct_api:openai_compatible:https://same.example/v1',
      modelId: 'model-1',
      recipient: 'M1',
      defaultConcurrency: 1,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'M1', modelId: 'model-1', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        return { data: req.schema.parse(makeChunk({})), modelId: 'model-1', latencyMs: 1, httpCallsMade: 1 };
      }
    };
    const clientM2: ModelClient = { ...clientM1, modelId: 'model-2' };
    const singleBatchDoc: PreparedDocument = {
      ...doc4,
      pageCount: 1,
      pages: [doc4.pages[0]!],
      batches: [{ batchIndex: 0, startPage: 1, endPage: 1, pages: [doc4.pages[0]!] }]
    };
    await extractDocument({
      prepared: singleBatchDoc,
      client: clientM1,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      listCachedChunks: async (f) => {
        cachedKeySeen.push(f.modelId);
        return [];
      }
    });
    await extractDocument({
      prepared: singleBatchDoc,
      client: clientM2,
      expectedMember: { id: 'm1', displayName: '张三' },
      allMembers: [{ id: 'm1', displayName: '张三' }],
      listCachedChunks: async (f) => {
        cachedKeySeen.push(f.modelId);
        return [];
      }
    });
    expect(cachedKeySeen[0]).toBe('direct_api:openai_compatible:https://same.example/v1::model-1');
    expect(cachedKeySeen[1]).toBe('direct_api:openai_compatible:https://same.example/v1::model-2');

    // 4) 跨页扩页候选若改写 keyMetrics 值（4mm -> 9mm）或改写建议用语（三个月 -> 十二个月）绝不替换完整原记录；缺标本化验也不得替掉多标本待核项
    const noMutationCrossPage = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '甲状腺彩超',
            department: '超声科',
            bodyPart: '甲状腺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '甲状腺右叶可见低回声结节，边界尚清。',
            impression: '甲状腺结节（TI-RADS 3类）。',
            recommendations: '三个月复查',
            keyMetrics: { 结节大小: '4 mm' },
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }],
          labResults: [
            {
              rawName: '肌酐',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'umol/L',
              refLow: null,
              refHigh: 104,
              refText: '<104',
              abnormalFlag: 'unknown',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页'
            },
            {
              rawName: '肌酐',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'mmol/L',
              refLow: null,
              refHigh: null,
              refText: null,
              abnormalFlag: 'unknown',
              examDate: '2026-03-10',
              specimen: '尿液',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页'
            }
          ]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '甲状腺彩超',
          department: '超声科',
          bodyPart: '甲状腺',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '甲状腺右叶可见低回声结节，边界尚清，余未见明显异常。',
          impression: '甲状腺结节（TI-RADS 3类）。',
          recommendations: '十二个月复查',
          keyMetrics: { 结节大小: '9 mm' },
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }],
        labResults: [{
          rawName: '肌酐',
          valueText: '75',
          numericValue: 75,
          comparator: null,
          unit: 'umol/L',
          refLow: null,
          refHigh: 104,
          refText: '<104',
          abnormalFlag: 'normal',
          examDate: '2026-03-10',
          specimen: null,
          method: null,
          pageNumber: 3,
          regionHint: null,
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const keptThyroid = noMutationCrossPage.flatMap((c) => c.clinicalFindings)[0]!;
    expect(keptThyroid.keyMetrics).toEqual({ 结节大小: '4 mm' });
    expect(keptThyroid.recommendations).toBe('三个月复查');
    const keptPendingLabs = noMutationCrossPage.flatMap((c) => c.labResults).filter((l) => l.valueText === '待核对');
    expect(keptPendingLabs).toHaveLength(2);

    // 5) keyMetrics 为空时，仅在 findings 正文里的测量值（如 4 mm）也不得被跨页候选（9 mm）覆盖；同页已有干净同名化验时，seam 重读该干净值不得删掉另一条待核记录
    const proseGuardMerged = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '右肺上叶',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '右肺上叶见 4 mm 磨玻璃结节，边界清晰。',
            impression: '右肺微小结节。',
            recommendations: '年度随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }],
          labResults: [
            {
              rawName: '葡萄糖',
              valueText: '5.2',
              numericValue: 5.2,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'normal',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            {
              rawName: '葡萄糖',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'unknown',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页遮挡'
            }
          ]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '右肺上叶',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '右肺上叶见 9 mm 磨玻璃结节，边界清晰，纵隔未见肿大淋巴结。',
          impression: '右肺微小结节。',
          recommendations: '年度随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }],
        labResults: [{
          rawName: '葡萄糖',
          valueText: '5.2',
          numericValue: 5.2,
          comparator: null,
          unit: 'mmol/L',
          refLow: 3.9,
          refHigh: 6.1,
          refText: '3.9-6.1',
          abnormalFlag: 'normal',
          examDate: '2026-03-10',
          specimen: '血清',
          method: null,
          pageNumber: 2,
          regionHint: null,
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    expect(proseGuardMerged.flatMap((c) => c.clinicalFindings)[0]!.findings).toContain('4 mm');
    expect(proseGuardMerged.flatMap((c) => c.labResults).map((l) => l.valueText)).toEqual(['5.2', '待核对']);

    // 当接缝同时读出既有 5.2 与补充结果 7.8 时，待核被替换为 7.8 且两条均保留不丢
    const withDedicatedReplacement = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          labResults: [
            {
              rawName: '葡萄糖',
              valueText: '5.2',
              numericValue: 5.2,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'normal',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            {
              rawName: '葡萄糖',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'unknown',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页遮挡'
            }
          ]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        labResults: [
          {
            rawName: '葡萄糖',
            valueText: '5.2',
            numericValue: 5.2,
            comparator: null,
            unit: 'mmol/L',
            refLow: 3.9,
            refHigh: 6.1,
            refText: '3.9-6.1',
            abnormalFlag: 'normal',
            examDate: '2026-03-10',
            specimen: '血清',
            method: null,
            pageNumber: 2,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          },
          {
            rawName: '葡萄糖',
            valueText: '7.8',
            numericValue: 7.8,
            comparator: null,
            unit: 'mmol/L',
            refLow: 3.9,
            refHigh: 6.1,
            refText: '3.9-6.1',
            abnormalFlag: 'high',
            examDate: '2026-03-10',
            specimen: '血清',
            method: null,
            pageNumber: 2,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          }
        ]
      })
    });
    expect(withDedicatedReplacement.flatMap((c) => c.labResults).map((l) => l.valueText).sort()).toEqual(['5.2', '7.8']);

    // 6) 正文中出现 4 mmHg 不得被误认为保留了 4 mm；同页已有 5.2 且接缝重读为等价 5.20 时也不得替换掉待核行
    const boundaryAndTrailingZero = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '右肺上叶',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '右肺上叶见 4 mm 结节。',
            impression: '微小结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }],
          labResults: [
            {
              rawName: '葡萄糖',
              valueText: '5.2',
              numericValue: 5.2,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'normal',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            {
              rawName: '葡萄糖',
              valueText: '待核对',
              numericValue: null,
              comparator: null,
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'unknown',
              examDate: '2026-03-10',
              specimen: '血清',
              method: null,
              pageNumber: 2,
              regionHint: null,
              needsAttention: true,
              attentionReason: '跨页遮挡'
            }
          ]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '右肺上叶',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '右肺上叶见 9 mm 结节，血压压差 4 mmHg。',
          impression: '微小结节。',
          recommendations: '随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }],
        labResults: [{
          rawName: '葡萄糖',
          valueText: '5.20',
          numericValue: 5.2,
          comparator: null,
          unit: 'mmol/L',
          refLow: 3.9,
          refHigh: 6.1,
          refText: '3.9-6.1',
          abnormalFlag: 'normal',
          examDate: '2026-03-10',
          specimen: '血清',
          method: null,
          pageNumber: 2,
          regionHint: null,
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    expect(boundaryAndTrailingZero.flatMap((c) => c.clinicalFindings)[0]!.findings).toContain('4 mm');
    expect(boundaryAndTrailingZero.flatMap((c) => c.labResults).map((l) => l.valueText)).toEqual(['5.2', '待核对']);

    // 7) 复合单位校验与多病灶绑定：mg/dL 不得改写为 mg/L；多病灶数值交换或重排必须拒绝；合法英文/中文扩展保留原绑定则放行
    const compoundUnitRewrite = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'outpatient_note',
            title: '复诊摘要',
            department: '内分泌科',
            bodyPart: null,
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '复测血钙 4 mg/dL，继续观察。',
            impression: '血钙提示复查。',
            recommendations: null,
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'outpatient_note',
          title: '复诊摘要',
          department: '内分泌科',
          bodyPart: null,
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '复测血钙 4 mg/L，继续观察第3页。',
          impression: '血钙提示复查。',
          recommendations: null,
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    expect(compoundUnitRewrite.flatMap((c) => c.clinicalFindings)[0]!.findings).toContain('4 mg/dL');

    for (const swappedCandidate of [
      '右肺上叶结节 9 mm，左肺下叶结节 4 mm，边界清。',
      '左肺下叶结节 4 mm，右肺上叶结节 9 mm，边界清。',
      '右肺上叶结节 9 mm（既往 4 mm），左肺下叶结节 4 mm（既往 9 mm），边界清晰。',
      '左肺下叶与右肺上叶各见结节，直径分别为 4 mm 和 9 mm。',
      '右肺上叶结节与左肺下叶结节直径分别为 4 mm 和 9 mm，边界清晰。',
      '两肺各见结节 4 mm 和 9 mm，边界清。'
    ]) {
      const lesionSwap = mergeSeamFusionChunk({
        chunkOutputs: [
          makeChunk({
            clinicalFindings: [{
              kind: 'imaging',
              title: '胸部CT',
              department: '放射科',
              bodyPart: '双肺',
              examDate: '2026-03-10',
              startPage: 2,
              endPage: 2,
              findings: '右肺上叶结节 4 mm，左肺下叶结节 9 mm。',
              impression: '双肺结节。',
              recommendations: '随访。',
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: false,
              attentionReason: null
            }]
          })
        ],
        seamLeftPage: 2,
        seamRightPage: 3,
        seamOutput: makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '双肺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 3,
            findings: swappedCandidate,
            impression: '双肺结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      });
      expect(lesionSwap.flatMap((c) => c.clinicalFindings)[0]!.findings).toBe('右肺上叶结节 4 mm，左肺下叶结节 9 mm。');
    }

    // 单句并列连词多病灶原文：互换反例必须拒绝，合法后补历史则放行
    const singleSentenceOrig = '右肺上叶结节 4 mm 与左肺下叶结节 9 mm。';
    const singleSentenceSwap = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '双肺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: singleSentenceOrig,
            impression: '双肺结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '双肺',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '左肺下叶结节 4 mm 与右肺上叶结节 9 mm，边界清晰。',
          impression: '双肺结节。',
          recommendations: '随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    expect(singleSentenceSwap.flatMap((c) => c.clinicalFindings)[0]!.findings).toBe(singleSentenceOrig);

    const singleSentenceValidHistory = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '双肺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: singleSentenceOrig,
            impression: '双肺结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '双肺',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '右肺上叶结节 4 mm（既往 3 mm）与左肺下叶结节 9 mm，第3页续：边缘光滑。',
          impression: '双肺结节，建议随访。',
          recommendations: '随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const validHistoryFindings = singleSentenceValidHistory.flatMap((c) => c.clinicalFindings);
    expect(validHistoryFindings).toHaveLength(1);
    expect(validHistoryFindings[0]!.endPage).toBe(3);

    // 括号含逗号改写主值 & 后句提旧值：均不得放行覆盖原记录
    for (const rewrittenCand of [
      '右肺上叶结节 9 mm（对照前片，右肺上叶结节原为 4 mm）。',
      '右肺上叶结节 9 mm。对照前片，右肺上叶结节原为 4 mm。'
    ]) {
      const bracketRewrite = mergeSeamFusionChunk({
        chunkOutputs: [
          makeChunk({
            clinicalFindings: [{
              kind: 'imaging',
              title: '胸部CT',
              department: '放射科',
              bodyPart: '右肺上叶',
              examDate: '2026-03-10',
              startPage: 2,
              endPage: 2,
              findings: '右肺上叶结节 4 mm。',
              impression: '右肺上叶结节。',
              recommendations: '随访。',
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: false,
              attentionReason: null
            }]
          })
        ],
        seamLeftPage: 2,
        seamRightPage: 3,
        seamOutput: makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '右肺上叶',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 3,
            findings: rewrittenCand,
            impression: '右肺上叶结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      });
      expect(bracketRewrite.flatMap((c) => c.clinicalFindings)[0]!.findings).toBe('右肺上叶结节 4 mm。');
    }

    // 共用同一部位锚点的双病灶：保留顺序与主值时允许合法扩页，互换顺序则拒绝
    const sameAnchorValid = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '右肺上叶',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '右肺上叶结节 4 mm，右肺上叶结节 9 mm。',
            impression: '右肺上叶多发结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '右肺上叶',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '右肺上叶结节 4 mm（对照前片，原为 3 mm），右肺上叶结节 9 mm，第3页续：边界清晰。',
          impression: '右肺上叶多发结节，建议半年复查。',
          recommendations: '随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const sameAnchorValidFindings = sameAnchorValid.flatMap((c) => c.clinicalFindings);
    expect(sameAnchorValidFindings).toHaveLength(1);
    expect(sameAnchorValidFindings[0]!.endPage).toBe(3);

    const sameAnchorSwapped = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '右肺上叶',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '右肺上叶结节 4 mm，右肺上叶结节 9 mm。',
            impression: '右肺上叶多发结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '右肺上叶',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '右肺上叶结节 9 mm，右肺上叶结节 4 mm，第3页续：边界清晰。',
          impression: '右肺上叶多发结节，建议半年复查。',
          recommendations: '随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    expect(sameAnchorSwapped.flatMap((c) => c.clinicalFindings)[0]!.findings).toBe('右肺上叶结节 4 mm，右肺上叶结节 9 mm。');

    // 保留各自病灶分句绑定与顺序的正向多病灶跨页扩展仍正常放行
    const validMultiLesionMerge = mergeSeamFusionChunk({
      chunkOutputs: [
        makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '双肺',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 2,
            findings: '右肺上叶结节 4 mm，左肺下叶结节 9 mm。',
            impression: '双肺结节。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      ],
      seamLeftPage: 2,
      seamRightPage: 3,
      seamOutput: makeChunk({
        clinicalFindings: [{
          kind: 'imaging',
          title: '胸部CT',
          department: '放射科',
          bodyPart: '双肺',
          examDate: '2026-03-10',
          startPage: 2,
          endPage: 3,
          findings: '右肺上叶结节 4 mm，左肺下叶结节 9 mm，边界清晰，第3页续：建议半年复查。',
          impression: '双肺结节，建议随访。',
          recommendations: '随访。',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      })
    });
    const validMultiFindings = validMultiLesionMerge.flatMap((c) => c.clinicalFindings);
    expect(validMultiFindings).toHaveLength(1);
    expect(validMultiFindings[0]!.endPage).toBe(3);

    for (const validCase of [
      { orig: '右肺上叶见 4 mm 结节。', cand: '右肺上叶见 4 mm. 边界清，下页续。' },
      { orig: 'Right upper lobe nodule 4 mm.', cand: 'Right upper lobe nodule 4 mm in diameter across page 3.' }
    ]) {
      const validPunctuatedMerge = mergeSeamFusionChunk({
        chunkOutputs: [
          makeChunk({
            clinicalFindings: [{
              kind: 'imaging',
              title: '胸部CT',
              department: '放射科',
              bodyPart: '右肺上叶',
              examDate: '2026-03-10',
              startPage: 2,
              endPage: 2,
              findings: validCase.orig,
              impression: '微小结节。',
              recommendations: '随访。',
              keyMetrics: {},
              severityHint: 'attention',
              needsAttention: false,
              attentionReason: null
            }]
          })
        ],
        seamLeftPage: 2,
        seamRightPage: 3,
        seamOutput: makeChunk({
          clinicalFindings: [{
            kind: 'imaging',
            title: '胸部CT',
            department: '放射科',
            bodyPart: '右肺上叶',
            examDate: '2026-03-10',
            startPage: 2,
            endPage: 3,
            findings: validCase.cand,
            impression: '微小结节，建议半年复查。',
            recommendations: '随访。',
            keyMetrics: {},
            severityHint: 'attention',
            needsAttention: false,
            attentionReason: null
          }]
        })
      });
      const mergedFindings = validPunctuatedMerge.flatMap((c) => c.clinicalFindings);
      expect(mergedFindings).toHaveLength(1);
      expect(mergedFindings[0]!.endPage).toBe(3);
      expect(mergedFindings[0]!.findings).toBe(validCase.cand);
    }
  });

  it('同文档内部去重：总检/对比摘要页让位给更完整明细页，单页独立摘要仍 100% 保留', () => {
    const out = finalizeChunkOutputs({
      documentId: 'doc-checkup-dedupe',
      pageCount: 28,
      expectedMember: { id: 'm1', displayName: '测试成员甲', aliases: [] },
      allMembers: [{ id: 'm1', displayName: '测试成员甲', aliases: [] }],
      chunkOutputs: [
        makeChunk({
          documentMeta: {
            docType: 'checkup',
            title: '年度体检报告',
            organization: '测试医院',
            department: null,
            examDate: '2026-01-26',
            reportDate: '2026-02-03',
            patientName: '测试成员甲',
            patientGender: null,
            patientAge: null
          },
          labResults: [
            // 第4页总检摘要（落于报告日且缺参考区间）
            {
              rawName: '胃泌素17测定',
              valueText: '9.82',
              numericValue: 9.82,
              comparator: 'eq',
              unit: 'pmol/L',
              refLow: null,
              refHigh: null,
              refText: null,
              abnormalFlag: 'high',
              examDate: '2026-02-03',
              specimen: null,
              method: null,
              sourceRole: 'summary',
              pageNumber: 4,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            // 第25页科室明细表（完整参考区间与实际检查日）
            {
              rawName: '胃泌素 17 测定',
              valueText: '9.82',
              numericValue: 9.82,
              comparator: 'eq',
              unit: 'pmol/L',
              refLow: null,
              refHigh: 5.7,
              refText: '≤5.70',
              abnormalFlag: 'high',
              examDate: '2026-01-26',
              specimen: null,
              method: null,
              sourceRole: 'detail',
              pageNumber: 25,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            // 仅出现在总检/体格页且无明细重复的项目必须保留
            {
              rawName: '腰围',
              valueText: '88',
              numericValue: 88,
              comparator: 'eq',
              unit: null,
              refLow: null,
              refHigh: null,
              refText: null,
              abnormalFlag: 'normal',
              examDate: '2026-01-26',
              specimen: null,
              method: null,
              sourceRole: 'summary',
              pageNumber: 4,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }
          ]
        })
      ]
    });

    expect(out.labResults.map((l) => `${l.rawName}@p${l.pageNumber}`)).toEqual([
      '胃泌素 17 测定@p25',
      '腰围@p4'
    ]);
  });
});
