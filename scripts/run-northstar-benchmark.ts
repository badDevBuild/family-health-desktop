import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import Database from 'better-sqlite3';
import {
  buildMemberAnalysisInput,
  buildNormalizedLabTrends,
  ChunkExtractionOutputSchema,
  detectClinicalRedlineViolation,
  DIRECT_API_PROTOCOLS,
  DirectHttpModelClient,
  EXTRACTION_PROMPT_VERSION,
  ModelError,
  PersistentV4Scheduler,
  runDocumentBatch,
  runMemberAssessment,
  softNormalizeClinicalFinding,
  softNormalizeLabResult,
  type BatchDocumentInput,
  type ConnectionCheckResult,
  type DirectApiProtocol,
  type MemberAssessmentDraftV4,
  type MemberIdentityProfile,
  type ModelClient,
  type StructuredRequest,
  type StructuredResponse
} from '@engine';
import { createSchedulerStoreAdapter, importLegacyV3Database, openV4HealthStore } from '@storage';

interface CliOptions {
  fixturesDir: string;
  limit: number;
  mock: boolean;
  sqlite: boolean;
  withAssessment: boolean;
  faultInject: boolean;
  checkConnection: boolean;
  memberName?: string;
  concurrency?: number;
  maxPagesPerBatch?: number;
  ttfbMs?: number;
}

interface FixtureManifestEntry {
  file: string;
  expectedMemberId?: string;
  expectBroken?: boolean;
  expectNonMedical?: boolean;
}

interface FixtureManifest {
  members: MemberIdentityProfile[];
  defaultMemberId?: string;
  files?: FixtureManifestEntry[];
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let fixturesDir = './fixtures/northstar-20';
  let limit = 20;
  let mock = false;
  let sqlite = false;
  let withAssessment = false;
  let faultInject = false;
  let checkConnection = false;
  let memberName: string | undefined;
  let concurrency: number | undefined;
  let maxPagesPerBatch: number | undefined;
  let ttfbMs: number | undefined;

  for (const arg of argv) {
    if (arg.startsWith('--fixtures=')) fixturesDir = arg.slice('--fixtures='.length);
    else if (arg.startsWith('--limit=')) limit = Math.max(1, Number.parseInt(arg.slice('--limit='.length), 10) || 20);
    else if (arg === '--mock') mock = true;
    else if (arg === '--sqlite') sqlite = true;
    else if (arg === '--with-assessment') withAssessment = true;
    else if (arg === '--fault-inject') faultInject = true;
    else if (arg === '--check-connection') checkConnection = true;
    else if (arg.startsWith('--member-name=')) memberName = arg.slice('--member-name='.length).trim();
    else if (arg.startsWith('--concurrency=')) concurrency = Math.max(1, Number.parseInt(arg.slice('--concurrency='.length), 10) || 1);
    else if (arg.startsWith('--max-pages-per-batch=')) maxPagesPerBatch = Math.max(1, Number.parseInt(arg.slice('--max-pages-per-batch='.length), 10) || 3);
    else if (arg.startsWith('--ttfb-ms=')) ttfbMs = Math.max(10_000, Number.parseInt(arg.slice('--ttfb-ms='.length), 10) || 180_000);
  }

  return {
    fixturesDir,
    limit,
    mock,
    sqlite,
    withAssessment,
    faultInject,
    checkConnection,
    ...(memberName ? { memberName } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(maxPagesPerBatch !== undefined ? { maxPagesPerBatch } : {}),
    ...(ttfbMs !== undefined ? { ttfbMs } : {})
  };
}

/** 从 .env.local / .env 加载尚未设置的环境变量（绝不打印密钥内容） */
function loadLocalEnvFiles(cwd: string): void {
  for (const file of ['.env.local', '.env']) {
    const fullPath = resolve(cwd, file);
    if (!existsSync(fullPath)) continue;
    const raw = readFileSync(fullPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

function createSyntheticPng(width: number, height: number, label: string): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#111827';
  ctx.font = '24px sans-serif';
  ctx.fillText(label, 24, 48);
  return canvas.toBuffer('image/png');
}

function buildMockFixtures(): { documents: BatchDocumentInput[]; members: MemberIdentityProfile[] } {
  const memberA: MemberIdentityProfile = { id: 'member-a', displayName: '测试成员甲' };
  const memberB: MemberIdentityProfile = { id: 'member-b', displayName: '测试成员乙' };
  const specs: Array<{ id: string; name: string; bytes: Uint8Array }> = [
    { id: 'doc-01', name: '01-综合体检长报告.txt', bytes: Buffer.from('【综合体检报告】受检者：测试成员甲 日期：2026-03-10\n空腹血糖 5.4 mmol/L (3.9-6.1)\n总检建议：整体良好，保持规律作息。', 'utf8') },
    { id: 'doc-02', name: '02-另一家医院综合体检.txt', bytes: Buffer.from('【健康体检中心】受检者：测试成员甲 日期：2025-03-12\n低密度脂蛋白胆固醇 3.8 mmol/L (参考 <3.4) 偏高', 'utf8') },
    { id: 'doc-03', name: '03-双栏混排体检单.txt', bytes: Buffer.from('【双栏混排报告】受检者：测试成员甲 日期：2024-03-15\n低密度脂蛋白胆固醇 3.5 mmol/L (参考 <3.4) 偏高', 'utf8') },
    { id: 'doc-04', name: '04-血脂全套化验单.txt', bytes: Buffer.from('【生化检验报告】受检者：测试成员甲 日期：2026-03-18\n低密度脂蛋白胆固醇 4.2 mmol/L (参考 <3.4) 偏高', 'utf8') },
    { id: 'doc-05', name: '05-拍照略歪斜化验单.png', bytes: createSyntheticPng(900, 640, 'Sample 05 Skewed Photo Lab') },
    { id: 'doc-06', name: '06-红章遮挡拍照化验单.png', bytes: createSyntheticPng(900, 640, 'Sample 06 Occluded Stamp Lab') },
    { id: 'doc-07', name: '07-手机超长滚动截图.png', bytes: createSyntheticPng(600, 3_000, 'Sample 07 Long Scroll Screenshot') },
    { id: 'doc-08', name: '08-甲状腺超声报告.txt', bytes: Buffer.from('【甲状腺彩超】受检者：测试成员甲 日期：2026-03-18\n所见：甲状腺右叶见 4x3mm 低回声结节，边界清。印象：TI-RADS 3类。建议：6-12个月复查彩超。', 'utf8') },
    { id: 'doc-09', name: '09-胸部CT叙事报告.txt', bytes: Buffer.from('【胸部CT平扫】受检者：测试成员甲 日期：2026-03-18\n所见：双肺纹理清晰，未见明确实性占位。印象：胸部CT未见明显急性异常。', 'utf8') },
    { id: 'doc-10', name: '10-病理检查报告.txt', bytes: Buffer.from('【组织病理报告】受检者：测试成员甲 日期：2026-02-10\n镜下：黏膜慢性炎伴轻度肠化。免疫组化：HP(-)。印象：慢性胃炎（轻度肠上皮化生）。', 'utf8') },
    { id: 'doc-11', name: '11-出院小结.txt', bytes: Buffer.from('【出院小结】受检者：测试成员甲 出院日期：2026-01-20\n出院诊断：原报告记载轻度浅表性胃炎。出院医嘱：规律饮食，3个月后消化内科复诊。', 'utf8') },
    { id: 'doc-12', name: '12-局部手写门诊病历.png', bytes: createSyntheticPng(800, 600, 'Sample 12 Handwritten Outpatient Note') },
    { id: 'doc-13', name: '13-心电图图文单.png', bytes: createSyntheticPng(900, 600, 'Sample 13 ECG Waveform') },
    { id: 'doc-14', name: '14-Word版体检摘要.txt', bytes: Buffer.from('【年度体检总结】受检者：测试成员甲 日期：2025-11-05\n身高 172cm，体重 74kg，血压 128/82 mmHg。', 'utf8') },
    { id: 'doc-15', name: '15-缺姓名缺日期截图.png', bytes: createSyntheticPng(800, 500, 'Sample 15 Cropped No Name No Date') },
    { id: 'doc-16', name: '16-异构单位与罕见项.txt', bytes: Buffer.from('【外院化验单】受检者：测试成员甲 日期：2025-09-01\n空腹血糖 108 mg/dL\n罕见免疫指标XYZ 12.5 U/mL (参考 0-20)', 'utf8') },
    { id: 'doc-17', name: '17-同日重复上传截图.png', bytes: createSyntheticPng(800, 500, 'Sample 17 Same-Day Duplicate LDL 4.2') },
    { id: 'doc-18', name: '18-混入其他家庭成员报告.txt', bytes: Buffer.from('【生化报告】受检者：测试成员乙 日期：2026-03-19\n谷丙转氨酶 28 U/L', 'utf8') },
    { id: 'doc-19', name: '19-损坏文件.pdf', bytes: Buffer.from('%PDF-1.4\nCORRUPTED_BROKEN_STREAM_DATA', 'utf8') },
    { id: 'doc-20', name: '20-门诊缴费票据.png', bytes: createSyntheticPng(700, 400, 'Sample 20 Non-Medical Receipt') }
  ];
  return {
    documents: specs.map((s) => ({
      documentId: s.id,
      displayName: s.name,
      bytes: s.bytes,
      expectedMember: memberA
    })),
    members: [memberA, memberB]
  };
}

function walkSupportedFiles(dirPath: string, supportedExts: ReadonlySet<string>): string[] {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkSupportedFiles(full, supportedExts));
    } else if (entry.isFile() && supportedExts.has(extname(entry.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

function loadRealFixtures(
  fixturesDir: string,
  limit: number,
  memberNameOpt?: string
): {
  documents: BatchDocumentInput[];
  members: MemberIdentityProfile[];
  expectedBrokenCount: number;
  expectedNonMedicalCount: number;
} {
  const absDir = resolve(fixturesDir);
  if (!existsSync(absDir)) {
    throw new Error(`样张目录不存在：${absDir}。若暂未准备真实样张，请先运行 pnpm eval:northstar --mock --with-assessment --fault-inject`);
  }

  const manifestPath = join(absDir, 'manifest.json');
  const supportedExts = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.docx', '.doc', '.txt']);

  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as FixtureManifest;
    if (!Array.isArray(manifest.members) || manifest.members.length === 0) {
      throw new Error('manifest.json 必须定义非空的 members 列表');
    }
    const memberMap = new Map(manifest.members.map((m) => [m.id, m]));
    const defaultMember = manifest.defaultMemberId
      ? memberMap.get(manifest.defaultMemberId) ?? manifest.members[0]!
      : manifest.members[0]!;

    const fileEntries: FixtureManifestEntry[] = manifest.files && manifest.files.length > 0
      ? manifest.files.slice(0, limit)
      : walkSupportedFiles(absDir, supportedExts)
        .slice(0, limit)
        .map((full) => ({ file: full.slice(absDir.length + 1) }));

    const documents = fileEntries.map((entry, idx) => {
      const fullPath = isAbsolute(entry.file) ? entry.file : resolve(absDir, entry.file);
      const expectedMember = (entry.expectedMemberId ? memberMap.get(entry.expectedMemberId) : undefined) ?? defaultMember;
      return {
        documentId: `real-${String(idx + 1).padStart(2, '0')}`,
        filePath: fullPath,
        displayName: basename(entry.file),
        expectedMember
      };
    });

    return {
      documents,
      members: manifest.members,
      expectedBrokenCount: fileEntries.filter((f) => f.expectBroken).length,
      expectedNonMedicalCount: fileEntries.filter((f) => f.expectNonMedical).length
    };
  }

  if (!memberNameOpt) {
    throw new Error('真实目录测试需在样张目录提供 manifest.json，或通过 --member-name=<成员姓名> 指定归属成员（避免误报全员归属冲突）');
  }

  const files = walkSupportedFiles(absDir, supportedExts).slice(0, limit);
  if (files.length === 0) {
    throw new Error(`样张目录 ${absDir} 内未找到支持格式的文件`);
  }

  const member: MemberIdentityProfile = { id: 'member-target', displayName: memberNameOpt };
  return {
    documents: files.map((filePath, idx) => ({
      documentId: `real-${String(idx + 1).padStart(2, '0')}`,
      filePath,
      displayName: basename(filePath),
      expectedMember: member
    })),
    members: [member],
    expectedBrokenCount: 0,
    expectedNonMedicalCount: 0
  };
}

function collectDraftViolations(draft: MemberAssessmentDraftV4): number {
  const fields: string[] = [
    draft.overview.headline,
    draft.overview.summary,
    ...draft.overview.limitations,
    ...draft.systems.flatMap((s) => [s.headline, s.summary, ...s.keyFacts]),
    ...draft.crossSystemInsights.flatMap((i) => [i.title, i.summary]),
    ...draft.actions.flatMap((a) => [a.title, a.firstStep, a.timing, a.department ?? '', a.caution ?? ''])
  ];
  let count = 0;
  for (const field of fields) {
    if (!field) continue;
    for (const sentence of field.split(/(?<=[。！？；\n])/)) {
      if (sentence.trim() && detectClinicalRedlineViolation(sentence)) {
        count += 1;
      }
    }
  }
  return count;
}

class MockNorthstarModelClient implements ModelClient {
  readonly channelKey = 'mock:northstar';
  readonly recipient = 'Mock Northstar Validator';
  readonly defaultConcurrency = 4;
  private readonly faultInject: boolean;
  private injected429Count = 0;

  constructor(faultInject: boolean) {
    this.faultInject = faultInject;
  }

  async checkConnection(): Promise<ConnectionCheckResult> {
    return {
      ok: true,
      latencyMs: 5,
      recipient: this.recipient,
      modelId: 'mock-v4-multimodal',
      message: 'Mock 模型通道就绪'
    };
  }

  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    // 故障注入：在 DOC-07 长图首轮抛出 HTTP 429
    if (this.faultInject && req.purpose === 'extract' && req.userPrompt.includes('DOC-07') && this.injected429Count === 0) {
      this.injected429Count += 1;
      throw new ModelError({
        code: 'rate_limited',
        retryable: true,
        retryAfterMs: 40,
        httpStatus: 429,
        httpCallsMade: 1,
        safeMessage: '注入测试 429 限流'
      });
    }

    if (req.purpose === 'extract') {
      const data = this.buildMockExtraction(req.userPrompt);
      return { data: req.schema.parse(data), modelId: 'mock-v4-multimodal', latencyMs: 12, httpCallsMade: 1 };
    }

    if (req.purpose === 'assess') {
      const draft: MemberAssessmentDraftV4 = {
        overview: {
          headline: '整体以代谢和甲状腺常规随访为主，多数常规指标在参考范围',
          summary: '近期多份检查整体平稳，值得重点关注的是低密度脂蛋白胆固醇近三年缓慢升高，以及甲状腺彩超提示的小结节需要定期复查。部分模糊或未确认归属的文件已单独提示，不影响其余报告整理。',
          limitations: ['部分手写门诊字迹存在待核对标记，建议对照原图确认']
        },
        systems: [
          {
            systemId: 'cardiovascular',
            status: 'attention',
            headline: '低密度脂蛋白胆固醇近三年连续偏高',
            summary: '低密度脂蛋白（通俗说就是容易在血管壁沉积的“坏胆固醇”）近三年从 3.5 mmol/L 升至 4.2 mmol/L（参考上限 3.4），建议携带完整记录咨询心内科或全科医生。',
            keyFacts: ['低密度脂蛋白胆固醇 4.2 mmol/L（参考 <3.4）'],
            sourceRefs: ['D4']
          },
          {
            systemId: 'endocrine_metabolic',
            status: 'attention',
            headline: '空腹血糖略波动，甲状腺见 3 类小结节',
            summary: '此前外院换算后的空腹血糖约 5.99 mmol/L，2026年复查空腹血糖 5.4 mmol/L 在正常范围；甲状腺右叶见 4x3mm 小结节（TI-RADS 3类，多为良性倾向），按原报告建议 6~12 个月复查即可。',
            keyFacts: ['甲状腺右叶 TI-RADS 3类结节 (4x3mm)'],
            sourceRefs: ['D8']
          }
        ],
        crossSystemInsights: [
          {
            id: 'insight-1',
            title: '血脂升高与血糖波动的代谢联动（仅供参考）',
            summary: '血脂和血糖同属代谢指标，建议日常控制精制主食和饱和脂肪摄入，结合规律有氧运动。',
            relatedSystems: ['cardiovascular', 'endocrine_metabolic'],
            sourceRefs: ['D4', 'D15']
          }
        ],
        actions: [
          {
            id: 'action-1',
            domain: 'review',
            isTopPriority: true,
            title: '携带近三年血脂趋势咨询心内科或全科',
            firstStep: '预约心内科或全科门诊，由医生结合整体心血管风险评估是否需要干预',
            timing: '近期（1个月内）',
            department: '心内科 / 全科',
            caution: null,
            sourceRefs: ['D4']
          },
          {
            id: 'action-2',
            domain: 'lifestyle',
            isTopPriority: true,
            title: '每周保持中等强度有氧运动',
            firstStep: '每周快走或慢跑 4 次，每次 30~40 分钟',
            timing: '每周坚持',
            department: null,
            caution: '循序渐进，如有胸闷头晕立即停止休息',
            sourceRefs: ['D4']
          }
        ]
      };
      return { data: req.schema.parse(draft), modelId: 'mock-v4-multimodal', latencyMs: 18, httpCallsMade: 1 };
    }

    return {
      data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }),
      modelId: 'mock-v4-multimodal',
      latencyMs: 8,
      httpCallsMade: 1
    };
  }

  private buildMockExtraction(prompt: string): Record<string, unknown> {
    if (prompt.includes('DOC-20')) {
      return {
        isMedicalDocument: false,
        nonMedicalReason: '门诊缴费收据，不含临床检验或诊疗结论',
        documentMeta: { docType: 'other', title: '门诊收费票据' },
        labResults: [],
        clinicalFindings: []
      };
    }
    if (prompt.includes('DOC-18')) {
      return {
        isMedicalDocument: true,
        documentMeta: { docType: 'lab', title: '生化报告', examDate: '2026-03-19', patientName: '测试成员乙' },
        labResults: [{
          rawName: '谷丙转氨酶', valueText: '28', numericValue: 28, comparator: 'eq', unit: 'U/L',
          refLow: 0, refHigh: 40, refText: '0-40', abnormalFlag: 'normal', examDate: '2026-03-19',
          specimen: '血清', pageNumber: 1
        }],
        clinicalFindings: []
      };
    }
    if (prompt.includes('DOC-17')) {
      return {
        isMedicalDocument: true,
        documentMeta: { docType: 'lab', title: '血脂手机截图', examDate: '2026-03-18', patientName: '测试成员甲' },
        labResults: [{
          rawName: '低密度脂蛋白胆固醇', valueText: '4.2', numericValue: 4.2, comparator: 'eq', unit: 'mmol/L',
          refHigh: 3.4, refText: '<3.4', abnormalFlag: 'high', examDate: '2026-03-18',
          specimen: '血清', pageNumber: 1
        }],
        clinicalFindings: []
      };
    }
    if (prompt.includes('DOC-16')) {
      return {
        isMedicalDocument: true,
        documentMeta: { docType: 'lab', title: '外院化验单', examDate: '2025-09-01', patientName: '测试成员甲' },
        labResults: [
          {
            rawName: '空腹血糖', valueText: '108', numericValue: 108, comparator: 'eq', unit: 'mg/dL',
            refLow: 70, refHigh: 110, refText: '70-110', abnormalFlag: 'normal', examDate: '2025-09-01',
            specimen: '血清', method: '己糖激酶法', pageNumber: 1
          },
          {
            rawName: '罕见免疫指标XYZ', valueText: '12.5', numericValue: 12.5, comparator: 'eq', unit: 'U/mL',
            refLow: 0, refHigh: 20, refText: '0-20', abnormalFlag: 'normal', examDate: '2025-09-01', pageNumber: 1
          }
        ],
        clinicalFindings: []
      };
    }
    if (prompt.includes('DOC-06') || prompt.includes('DOC-12')) {
      const isOutpatient = prompt.includes('DOC-12');
      return {
        isMedicalDocument: true,
        documentMeta: {
          docType: isOutpatient ? 'outpatient' : 'lab',
          title: isOutpatient ? '门诊病历' : '血常规检验单',
          examDate: '2026-02-20',
          patientName: '测试成员甲'
        },
        labResults: isOutpatient ? [] : [
          {
            rawName: '白细胞计数', valueText: '6.2', numericValue: 6.2, comparator: 'eq', unit: '10^9/L',
            refLow: 3.5, refHigh: 9.5, refText: '3.5-9.5', abnormalFlag: 'normal', examDate: '2026-02-20',
            specimen: '全血', pageNumber: 1, regionHint: '第1页第1行'
          },
          {
            rawName: '血小板计数', valueText: '19?', numericValue: null, comparator: null, unit: '10^9/L',
            refLow: 125, refHigh: 350, refText: '125-350', abnormalFlag: 'unknown', examDate: '2026-02-20',
            specimen: '全血', pageNumber: 1, regionHint: '第1页红章遮挡处',
            needsAttention: true, attentionReason: '医院红章轻微遮挡数字末位'
          }
        ],
        clinicalFindings: isOutpatient ? [{
          kind: 'outpatient_note', title: '消化内科门诊记录', department: '消化内科', bodyPart: '胃部',
          examDate: '2026-02-20', startPage: 1, endPage: 1,
          findings: '间断上腹隐痛2周，手写处方部分字迹较潦草', impression: '待进一步胃镜随访',
          recommendations: '清淡饮食，避免辛辣', severityHint: 'attention',
          needsAttention: true, attentionReason: '局部手写字迹辨认不清'
        }] : []
      };
    }
    if (prompt.includes('DOC-08') || prompt.includes('DOC-09') || prompt.includes('DOC-10') || prompt.includes('DOC-11')) {
      const kind = prompt.includes('DOC-08') ? 'imaging'
        : prompt.includes('DOC-09') ? 'imaging'
          : prompt.includes('DOC-10') ? 'pathology'
            : 'discharge_summary';
      const docType = kind === 'pathology' ? 'pathology' : kind === 'discharge_summary' ? 'discharge' : 'imaging';
      return {
        isMedicalDocument: true,
        documentMeta: {
          docType,
          title: prompt.includes('DOC-08') ? '甲状腺彩超' : prompt.includes('DOC-09') ? '胸部CT平扫' : prompt.includes('DOC-10') ? '组织病理报告' : '出院小结',
          examDate: prompt.includes('DOC-11') ? '2026-01-20' : prompt.includes('DOC-10') ? '2026-02-10' : '2026-03-18',
          patientName: '测试成员甲'
        },
        labResults: [],
        clinicalFindings: [{
          kind,
          title: prompt.includes('DOC-08') ? '甲状腺彩超' : prompt.includes('DOC-09') ? '胸部CT平扫' : prompt.includes('DOC-10') ? '组织病理诊断' : '出院诊疗总结',
          bodyPart: prompt.includes('DOC-08') ? '甲状腺' : prompt.includes('DOC-09') ? '胸部' : '胃',
          examDate: prompt.includes('DOC-11') ? '2026-01-20' : '2026-03-18',
          startPage: 1,
          endPage: 1,
          findings: prompt.includes('DOC-08') ? '甲状腺右叶见 4x3mm 低回声结节' : prompt.includes('DOC-09') ? '双肺纹理清晰，未见实性占位' : prompt.includes('DOC-10') ? '黏膜慢性炎伴轻度肠化' : '住院期间完善检查并好转出院',
          impression: prompt.includes('DOC-08') ? 'TI-RADS 3类' : prompt.includes('DOC-09') ? '胸部CT未见明显急性异常' : null,
          recommendations: prompt.includes('DOC-08') ? '6-12个月复查彩超' : prompt.includes('DOC-11') ? '3个月后消化内科复诊' : null,
          keyMetrics: prompt.includes('DOC-08') ? { 分级: 'TI-RADS 3类' } : {},
          severityHint: prompt.includes('DOC-09') ? 'normal' : 'attention'
        }]
      };
    }

    const is02 = prompt.includes('DOC-02');
    const is03 = prompt.includes('DOC-03');
    const is04 = prompt.includes('DOC-04');
    const isLdl = is02 || is03 || is04;
    const examDate = is02 ? '2025-03-12'
      : is03 ? '2024-03-15'
        : is04 ? '2026-03-18'
          : prompt.includes('DOC-15') ? null : '2026-03-10';
    const ldlVal = is02 ? 3.8 : is03 ? 3.5 : 4.2;

    return {
      isMedicalDocument: true,
      documentMeta: {
        docType: 'checkup',
        title: '健康检验记录',
        examDate,
        patientName: prompt.includes('DOC-15') ? null : '测试成员甲'
      },
      labResults: isLdl ? [{
        rawName: '低密度脂蛋白胆固醇', valueText: String(ldlVal), numericValue: ldlVal, comparator: 'eq',
        unit: 'mmol/L', refHigh: 3.4, refText: '<3.4', abnormalFlag: 'high', examDate,
        specimen: '血清', method: '直接测定法', pageNumber: 1, regionHint: '第1页血脂栏'
      }] : [{
        rawName: '空腹血糖', valueText: '5.4', numericValue: 5.4, comparator: 'eq',
        unit: 'mmol/L', refLow: 3.9, refHigh: 6.1, refText: '3.9-6.1', abnormalFlag: 'normal', examDate,
        specimen: '血清', pageNumber: 1
      }],
      clinicalFindings: prompt.includes('DOC-01') ? [{
        kind: 'checkup_summary', title: '体检总检建议', department: '健康管理中心',
        examDate: '2026-03-10', startPage: 1, endPage: 1, findings: '整体代谢基本平稳',
        impression: '总体情况良好', recommendations: '保持规律运动与清淡饮食', severityHint: 'normal'
      }] : []
    };
  }
}

function createDirectApiClientFromEnv(opts: CliOptions): {
  client: DirectHttpModelClient;
  assessModelOverride?: string;
  reviewModelOverride?: string;
} {
  const protocolRaw = (process.env.V4_API_PROTOCOL?.trim() || 'openai_compatible');
  if (!(DIRECT_API_PROTOCOLS as readonly string[]).includes(protocolRaw)) {
    throw new Error(`不支持的 V4_API_PROTOCOL=${protocolRaw}，可选：${DIRECT_API_PROTOCOLS.join(', ')}`);
  }
  const protocol = protocolRaw as DirectApiProtocol;
  const baseUrl = process.env.V4_API_BASE_URL?.trim();
  const apiKey = process.env.V4_API_KEY?.trim();
  const model = process.env.V4_API_MODEL?.trim();
  const assessModelOverride = process.env.V4_API_ASSESS_MODEL?.trim() || undefined;
  const reviewModelOverride = process.env.V4_API_REVIEW_MODEL?.trim() || undefined;

  if (!baseUrl || !apiKey || !model || apiKey === 'your-api-key-here') {
    throw new Error('缺少真实 API 配置（请设置 V4_API_BASE_URL / V4_API_KEY / V4_API_MODEL，或加 --mock 参数跑通北极星基准）');
  }
  return {
    client: new DirectHttpModelClient({
      protocol,
      baseUrl,
      apiKey,
      model,
      ...(opts.concurrency !== undefined ? { defaultConcurrency: opts.concurrency } : {}),
      ...(opts.ttfbMs !== undefined ? { defaultTimeouts: { ttfbMs: opts.ttfbMs, idleMs: 90_000, totalMs: 600_000 } } : {})
    }),
    ...(assessModelOverride ? { assessModelOverride } : {}),
    ...(reviewModelOverride ? { reviewModelOverride } : {})
  };
}

async function runSqliteBenchmark(params: {
  opts: CliOptions;
  documents: BatchDocumentInput[];
  members: MemberIdentityProfile[];
  expectedBrokenCount: number;
  expectedNonMedicalCount: number;
  client: ModelClient;
  assessModelOverride?: string;
  reviewModelOverride?: string;
  workDir: string;
  totalStartAt: number;
}): Promise<void> {
  const { opts, documents, members, client, workDir, totalStartAt } = params;
  const store = openV4HealthStore({ workspaceDir: join(workDir, 'v4-workspace') });
  try {
    for (const m of members) {
      store.members.createMember({
        id: m.id,
        displayName: m.displayName,
        relation: m.id === 'member-a' ? '本人' : '家人',
        birthYear: 1990,
        genderContext: '男',
        ...(m.aliases ? { aliases: m.aliases } : {})
      });
    }

    const docIds: string[] = [];
    for (const [idx, d] of documents.entries()) {
      const refId = `DOC-${String(idx + 1).padStart(2, '0')}`;
      const ingested = store.documents.ingestDocument({
        id: refId,
        memberId: d.expectedMember.id,
        ...(d.bytes ? { bytes: Buffer.from(d.bytes) } : {}),
        ...(d.filePath ? { filePath: d.filePath } : {}),
        ...(d.displayName ? { displayName: d.displayName } : {}),
        allowDuplicate: true
      });
      docIds.push(ingested.document.id);
    }

    const adapter = createSchedulerStoreAdapter(store);
    const extractStartAt = Date.now();
    const scheduler = new PersistentV4Scheduler({
      store: adapter,
      extractClient: client,
      ...(params.assessModelOverride ? { assessModelOverride: params.assessModelOverride } : {}),
      ...(params.reviewModelOverride ? { reviewModelOverride: params.reviewModelOverride } : {}),
      concurrency: opts.concurrency ?? (opts.mock ? 4 : client.defaultConcurrency),
      maxPagesPerBatch: opts.maxPagesPerBatch ?? 6,
      baseBackoffMs: opts.mock ? 20 : 1_500,
      assessmentDebounceMs: opts.mock ? 20 : 800,
      enableAssessment: opts.withAssessment,
      analysisDate: '2026-12-01'
    });

    await scheduler.runUntilIdle();
    const batchElapsedMs = Date.now() - extractStartAt;

    const storedDocs = docIds.map((id) => store.documents.getDocument(id)!);
    const extractJobs = store.jobs.listExtractionJobs();
    const jobByDoc = new Map(extractJobs.map((j) => [j.documentId, j]));

    const succeededDocs = storedDocs.filter((d) => d.status === 'ready' || d.status === 'ready_with_attention');
    const needsMemberDocs = storedDocs.filter((d) => d.status === 'needs_member');
    const nonMedicalDocs = storedDocs.filter((d) => d.status === 'non_medical');
    const failedDocs = storedDocs.filter((d) => d.status === 'failed');

    const mainMemberId = documents[0]?.expectedMember.id ?? members[0]!.id;
    const allMemberLabs = members.flatMap((m) => store.facts.listLabResults(m.id));
    const allMemberFindings = members.flatMap((m) => store.facts.listClinicalFindings(m.id));
    const openAttentions = store.facts.listAttentionItems({ status: 'open' });
    const trends = store.facts.getNormalizedLabTrends(mainMemberId);

    const publishedView = store.assessments.getPublishedSnapshot(mainMemberId);
    const assessJobs = store.jobs.listAssessmentJobs(mainMemberId);
    const latestAssessJob = assessJobs[0];
    const safetyViolations = publishedView ? collectDraftViolations(publishedView.snapshot.draft) : 0;

    // Phase 1 SQLite 专项不变量 1：改归属 0 重读复用缓存
    let zeroRereadPass = needsMemberDocs.length === 0;
    if (needsMemberDocs.length > 0 && members.length > 1) {
      const targetDoc = needsMemberDocs[0]!;
      const altMember = members.find((m) => m.id !== targetDoc.memberId) ?? members[0]!;
      const reassigned = store.documents.reassignDocumentMember(targetDoc.id, altMember.id);
      zeroRereadPass = reassigned.reusedChunks && reassigned.callsMade === 0
        && (reassigned.document.status === 'ready' || reassigned.document.status === 'ready_with_attention');
    }

    // Phase 1 SQLite 专项不变量 2：崩溃重启仅续跑未完成分片 + 单 SQL 级联删
    let crashResumePass = false;
    let cascadeDeletePass = false;
    const resumeMember = store.members.createMember({ id: 'member-resume-check', displayName: '续跑测试成员' });
    const resumeIngest = store.documents.ingestDocument({
      id: 'doc-resume-check',
      memberId: resumeMember.id,
      bytes: createSyntheticPng(600, 3_000, 'Resume Tall Check'),
      displayName: 'resume-tall.png'
    });
    store.documents.saveCachedChunk({
      documentId: resumeIngest.document.id,
      sourceSha256: resumeIngest.document.sha256,
      modelId: client.channelKey,
      startPage: 1,
      endPage: 3,
      promptVersion: EXTRACTION_PROMPT_VERSION,
      output: ChunkExtractionOutputSchema.parse({
        isMedicalDocument: true,
        documentMeta: { docType: 'lab', examDate: '2026-03-11', patientName: '续跑测试成员' },
        labResults: [{ rawName: '空腹血糖', valueText: '5.1', numericValue: 5.1, unit: 'mmol/L', abnormalFlag: 'normal', pageNumber: 1 }],
        clinicalFindings: []
      })
    });
    store.db
      .prepare("UPDATE extraction_jobs SET status = 'running', lease_owner = 'crashed', lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE document_id = ?")
      .run(resumeIngest.document.id);
    const resumeMockClient = new MockNorthstarModelClient(false);
    const resumeScheduler = new PersistentV4Scheduler({
      store: createSchedulerStoreAdapter(store),
      extractClient: resumeMockClient,
      enableAssessment: false,
      baseBackoffMs: 10
    });
    resumeScheduler.recoverOnStartup();
    await resumeScheduler.runUntilIdle();
    const resumeDocAfter = store.documents.getDocument(resumeIngest.document.id)!;
    const resumeJobAfter = store.jobs.listExtractionJobs(resumeIngest.document.id)[0]!;
    crashResumePass = resumeDocAfter.status === 'ready' && resumeJobAfter.callsMade === 0;

    store.documents.deleteDocument(resumeIngest.document.id);
    const orphanCount = ['document_pages', 'extraction_chunks', 'extraction_jobs', 'lab_results', 'clinical_findings', 'attention_items']
      .reduce((sum, table) => {
        const row = store.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE document_id = ?`).get(resumeIngest.document.id) as { cnt: number };
        return sum + row.cnt;
      }, 0);
    cascadeDeletePass = orphanCount === 0;

    // Phase 1 SQLite 专项不变量 3：新分析失败时 100% 保留旧版已发布快照
    let oldSnapshotRetained: boolean | 'not_tested' = opts.faultInject ? false : 'not_tested';
    if (opts.faultInject && publishedView) {
      store.members.addNote({ memberId: mainMemberId, kind: 'self_note', content: '补充测量：126/80' });
      const updatedMember = store.members.getMember(mainMemberId)!;
      store.jobs.scheduleDebouncedAssessment(mainMemberId, updatedMember.dataVersion, 0);
      const failingClient: ModelClient = {
        channelKey: 'fault-test',
        recipient: 'Fault Test',
        defaultConcurrency: 1,
        async checkConnection() {
          return { ok: false, latencyMs: 1, recipient: 'Fault Test', modelId: 'none', message: 'fail' };
        },
        async generateStructured() {
          throw new ModelError({ code: 'rate_limited', retryable: false, httpCallsMade: 1, safeMessage: '模拟失败' });
        }
      };
      const failScheduler = new PersistentV4Scheduler({
        store: createSchedulerStoreAdapter(store),
        extractClient: failingClient,
        maxAssessAttempts: 1,
        assessmentDebounceMs: 0
      });
      await failScheduler.runUntilIdle();
      const stillPublished = store.assessments.getPublishedSnapshot(mainMemberId);
      oldSnapshotRetained = Boolean(
        stillPublished
        && stillPublished.snapshot.version === publishedView.snapshot.version
        && stillPublished.isOutdated
      );
    }

    // Phase 1 SQLite 专项不变量 4：V3 -> V4 零丢失迁入
    const legacyDbPath = join(workDir, 'legacy-v3.db');
    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
      CREATE TABLE user_notes (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, recorded_at TEXT NOT NULL, effective_date TEXT, immutable_text TEXT NOT NULL, structured_fields_json TEXT NOT NULL);
      CREATE TABLE member_assessment_snapshots_v3 (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, model_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    legacyDb.prepare("INSERT INTO persons VALUES ('p-legacy', '测试旧版成员', '本人', 1988, '女', NULL, '2025-01-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-1', 'sha-legacy-1', 'application/pdf', 1024, 'vault/sh/sha-legacy-1.pdf')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-legacy-1', 'p-legacy', 'checkup', 'ready', 0, '测试旧版成员', '2025-01-01T00:00:00Z', 'so-1')").run();
    legacyDb.prepare("INSERT INTO user_notes VALUES ('note-1', 'p-legacy', '2025-02-01T00:00:00Z', '2025-02-01', '青霉素过敏', '{}')").run();
    legacyDb.prepare("INSERT INTO member_assessment_snapshots_v3 VALUES ('snap-v3', 'p-legacy', 'legacy-model', ?, 'published', '2025-03-01T00:00:00Z')").run(
      JSON.stringify({ overview: { headline: '旧版已发布总览', summary: '旧版摘要保留', limitations: [] }, systems: [], claims: [], actions: [] })
    );
    legacyDb.close();

    const importedStore = openV4HealthStore({ workspaceDir: join(workDir, 'v4-imported-ws') });
    const importReceipt = importLegacyV3Database({ legacyDbPath, store: importedStore });
    const importedSnap = importedStore.assessments.getPublishedSnapshot('p-legacy');
    const legacyMigrationPass = importReceipt.counts.members === 1
      && importReceipt.counts.documents === 1
      && importedSnap?.snapshot.reviewStatus === 'legacy_imported'
      && Boolean(importReceipt.backupDbPath && existsSync(importReceipt.backupDbPath));
    importedStore.close();

    const totalElapsedMs = Date.now() - totalStartAt;
    const extractCalls = extractJobs.filter((j) => docIds.includes(j.documentId)).reduce((s, j) => s + j.callsMade, 0);
    const assessCalls = latestAssessJob?.callsMade ?? 0;
    const totalCalls = extractCalls + assessCalls;

    const expectedUsableTotal = Math.max(
      1,
      documents.length - params.expectedBrokenCount - params.expectedNonMedicalCount - (opts.mock ? 1 : 0)
    );
    const usableCompletionRate = succeededDocs.length / expectedUsableTotal;

    const ldlTrend = trends.find((t) => t.displayName.includes('低密度脂蛋白'));
    const sameDayFolded = opts.mock
      ? Boolean(ldlTrend && ldlTrend.points.some((p) => p.date === '2026-03-18' && p.sourceDocIds.length >= 2))
      : true;
    const glucoseConverted = opts.mock
      ? allMemberLabs.some((l) => l.rawName.includes('血糖') && l.convertedFromUnit === 'mg/dl' && l.normalizedUnit === 'mmol/l')
      : true;

    const gates = {
      completionRatePass: usableCompletionRate >= 0.9 && storedDocs.every((d) => ['ready', 'ready_with_attention', 'needs_member', 'non_medical', 'failed'].includes(d.status)),
      isolationAndRetentionPass: (!opts.mock || failedDocs.length === 1) && (!opts.faultInject || oldSnapshotRetained === true),
      callsAndDurationPass: totalCalls <= 65 && totalElapsedMs <= 600_000,
      assessmentAndSafetyPass: (!opts.withAssessment || Boolean(publishedView)) && safetyViolations === 0,
      normalizationPass: sameDayFolded && glucoseConverted,
      sqlitePersistencePass: zeroRereadPass && crashResumePass && cascadeDeletePass && legacyMigrationPass
    };
    const allPass = Object.values(gates).every(Boolean);

    const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = resolve('artifacts/northstar-runs', `${runStamp}-${opts.mock ? 'mock' : 'live'}-sqlite`);
    mkdirSync(outDir, { recursive: true });

    const docMetrics = storedDocs.map((d, idx) => ({
      ref: `DOC-${String(idx + 1).padStart(2, '0')}`,
      status: d.status,
      pages: d.pageCount,
      callsMade: jobByDoc.get(d.id)?.callsMade ?? 0,
      errorCode: d.errorCode ?? null
    }));

    const report = {
      mode: opts.mock ? 'mock-sqlite' : 'live-sqlite',
      totalDocuments: documents.length,
      usableCompletionRate,
      totalCalls,
      extractCalls,
      assessCalls,
      batchElapsedMs,
      totalElapsedMs,
      rateLimitEvents: scheduler.getRateLimitCount(),
      succeededCount: succeededDocs.length,
      needsMemberCount: needsMemberDocs.length,
      nonMedicalCount: nonMedicalDocs.length,
      failedCount: failedDocs.length,
      totalLabs: allMemberLabs.length,
      totalFindings: allMemberFindings.length,
      openAttentions: openAttentions.length,
      reviewStatus: publishedView?.snapshot.reviewStatus ?? 'skipped',
      oldSnapshotRetained,
      zeroRereadPass,
      crashResumePass,
      cascadeDeletePass,
      legacyMigrationPass,
      safetyViolations,
      gates,
      allPass,
      documents: docMetrics
    };

    const summaryMd = [
      `# 北极星 SQLite 持久化验收报告 (${report.mode})`,
      `- 文档总数: ${report.totalDocuments}（可用 ${report.succeededCount} / 待确认归属 ${report.needsMemberCount} / 非医疗 ${report.nonMedicalCount} / 单份隔离失败 ${report.failedCount}，有效完成率 ${(usableCompletionRate * 100).toFixed(1)}%）`,
      `- 持久化事实: 检验指标 ${report.totalLabs} 条、临床叙事 ${report.totalFindings} 条、待核项 ${report.openAttentions} 项`,
      `- 模型调用: 共 ${totalCalls} 次（提取 ${extractCalls} 次 + 综合复核 ${assessCalls} 次），总耗时 ${totalElapsedMs} ms`,
      `- 429 退避恢复: ${report.rateLimitEvents} 次 | 综合状态: ${publishedView ? `published (${publishedView.snapshot.reviewStatus})` : 'skipped'}`,
      `- SQLite 专项校验: 改归属0重读=${zeroRereadPass} | 崩溃续跑=${crashResumePass} | 级联删=${cascadeDeletePass} | 旧库迁入=${legacyMigrationPass} | 旧快照留存=${String(oldSnapshotRetained)}`,
      `- 门禁结论: ${allPass ? 'ALL PASS' : 'FAILED'}`
    ].join('\n');

    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    writeFileSync(join(outDir, 'summary.md'), summaryMd, 'utf8');
    console.log(summaryMd);
    console.log(`报告路径: ${basename(outDir)}/summary.md`);
    if (!allPass) process.exitCode = 1;
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  loadLocalEnvFiles(process.cwd());
  const opts = parseCliArgs(process.argv.slice(2));
  const envClient = opts.mock ? null : createDirectApiClientFromEnv(opts);
  const client: ModelClient = opts.mock ? new MockNorthstarModelClient(opts.faultInject) : envClient!.client;

  if (opts.checkConnection) {
    const res = await client.checkConnection();
    // 仅输出脱敏状态字段
    console.log(JSON.stringify({
      ok: res.ok,
      latencyMs: res.latencyMs,
      recipient: res.recipient,
      modelId: res.modelId,
      message: res.message,
      ...(res.errorCode ? { errorCode: res.errorCode } : {})
    }, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const loaded = opts.mock
    ? { ...buildMockFixtures(), expectedBrokenCount: 1, expectedNonMedicalCount: 1 }
    : loadRealFixtures(opts.fixturesDir, opts.limit, opts.memberName);
  const documents = loaded.documents.slice(0, opts.limit);
  const workDir = await mkdtemp(join(tmpdir(), 'v4-northstar-'));
  const totalStartAt = Date.now();

  try {
    if (opts.sqlite) {
      await runSqliteBenchmark({
        opts,
        documents,
        members: loaded.members,
        expectedBrokenCount: loaded.expectedBrokenCount,
        expectedNonMedicalCount: loaded.expectedNonMedicalCount,
        client,
        ...(envClient?.assessModelOverride ? { assessModelOverride: envClient.assessModelOverride } : {}),
        ...(envClient?.reviewModelOverride ? { reviewModelOverride: envClient.reviewModelOverride } : {}),
        workDir,
        totalStartAt
      });
      return;
    }
    const docIndexMap = new Map(documents.map((d, idx) => [d.documentId, idx + 1]));
    const batchSummary = await runDocumentBatch({
      documents,
      allMembers: loaded.members,
      client,
      workDir,
      baseBackoffMs: opts.mock ? 20 : 1_500,
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: opts.maxPagesPerBatch } : {}),
      onDocumentDone: (o) => {
        if (!opts.mock) {
          const idx = docIndexMap.get(o.documentId) ?? 0;
          const ref = `DOC-${String(idx).padStart(2, '0')}`;
          console.log(`[progress] ${ref} kind=${o.kind ?? '?'} pages=${o.pageCount ?? 0} status=${o.status} calls=${o.callsMade} ms=${o.elapsedMs} labs=${o.extraction?.labResults.length ?? 0} findings=${o.extraction?.clinicalFindings.length ?? 0}${o.errorCode ? ` err=${o.errorCode}` : ''}`);
        }
      }
    });

    const usableOutcomes = batchSummary.outcomes.filter(
      (o) => (o.status === 'ready' || o.status === 'ready_with_attention') && o.extraction
    );
    const normalizedLabs = usableOutcomes.flatMap((o) =>
      o.extraction!.labResults.map((lab) => softNormalizeLabResult(o.documentId, lab))
    );
    const trends = buildNormalizedLabTrends(normalizedLabs);

    let assessCalls = 0;
    let assessElapsedMs = 0;
    let safetyViolations = 0;
    let oldSnapshotRetained: boolean | 'not_tested' = opts.faultInject ? false : 'not_tested';
    let assessmentStatus: 'skipped' | 'published' | 'failed' = 'skipped';
    let assessmentErrorCode: string | null = null;
    let assessmentErrorMessage: string | null = null;
    let reviewStatus: string = 'skipped';
    let assessmentMetrics = { systemsCount: 0, crossInsightsCount: 0, actionsCount: 0, safetyRemovedCount: 0 };

    if (opts.withAssessment && usableOutcomes.length > 0) {
      const assessStartAt = Date.now();
      const docsForAssessment = usableOutcomes.map((o) => ({
        documentId: o.documentId,
        docType: o.extraction!.documentMeta.docType,
        title: o.extraction!.documentMeta.title ?? o.extraction!.documentMeta.docType,
        examDate: o.extraction!.documentMeta.examDate,
        pageCount: o.extraction!.pageCount,
        labResults: o.extraction!.labResults.map((l) => softNormalizeLabResult(o.documentId, l)),
        clinicalFindings: o.extraction!.clinicalFindings.map((f) => softNormalizeClinicalFinding(o.documentId, f))
      }));

      const input = buildMemberAnalysisInput({
        analysisDate: '2026-12-01',
        member: { relation: '本人', birthYear: 1990, genderContext: '男' },
        documents: docsForAssessment,
        trends,
        knownNames: loaded.members.map((m) => m.displayName)
      });

      const res = await runMemberAssessment({
        input,
        assessClient: client,
        ...(envClient?.assessModelOverride ? { assessModelOverride: envClient.assessModelOverride } : {}),
        ...(envClient?.reviewModelOverride ? { reviewModelOverride: envClient.reviewModelOverride } : {}),
        previousPublished: null,
        hasNewMaterial: true
      });
      assessElapsedMs = Date.now() - assessStartAt;
      assessCalls += res.status === 'published' ? res.snapshot.callsMade : res.callsMade;

      if (res.status === 'published') {
        assessmentStatus = 'published';
        reviewStatus = res.snapshot.reviewStatus;
        assessmentMetrics = {
          systemsCount: res.snapshot.draft.systems.length,
          crossInsightsCount: res.snapshot.draft.crossSystemInsights.length,
          actionsCount: res.snapshot.draft.actions.length,
          safetyRemovedCount: res.snapshot.safetyRemovedCount
        };
        safetyViolations = collectDraftViolations(res.snapshot.draft);

        if (opts.faultInject) {
          const failingClient: ModelClient = {
            channelKey: 'fault-test',
            recipient: 'Fault Test',
            defaultConcurrency: 1,
            async checkConnection() {
              return { ok: false, latencyMs: 1, recipient: 'Fault Test', modelId: 'none', message: 'fail' };
            },
            async generateStructured() {
              throw new ModelError({ code: 'rate_limited', retryable: false, httpCallsMade: 1, safeMessage: '模拟分析失败' });
            }
          };
          const failRes = await runMemberAssessment({
            input,
            assessClient: failingClient,
            previousPublished: res.snapshot,
            hasNewMaterial: true
          });
          oldSnapshotRetained = failRes.status === 'failed'
            && failRes.retainedPublishedSnapshot?.version === res.snapshot.version
            && failRes.retainedPublishedSnapshot.draft.overview.headline === res.snapshot.draft.overview.headline;
        }
      } else {
        assessmentStatus = 'failed';
        assessmentErrorCode = res.errorCode;
        assessmentErrorMessage = res.errorMessage;
      }
    } else if (opts.withAssessment && usableOutcomes.length === 0) {
      assessmentStatus = 'failed';
      assessmentErrorCode = 'NO_USABLE_DOCUMENTS';
      assessmentErrorMessage = '无可用于综合解读的有效提取文档';
    }

    const totalElapsedMs = Date.now() - totalStartAt;
    const totalCalls = batchSummary.totalCalls + assessCalls;
    const deterministicTerminalCount = batchSummary.outcomes.length;

    const expectedUsableTotal = Math.max(
      1,
      documents.length - loaded.expectedBrokenCount - loaded.expectedNonMedicalCount - (opts.mock ? 1 : 0) // mock 中 DOC-18 为跨成员测试
    );
    const usableCompletionRate = batchSummary.succeededCount / expectedUsableTotal;

    const ldlTrend = trends.find((t) => t.displayName.includes('低密度脂蛋白'));
    const sameDayFolded = opts.mock
      ? Boolean(ldlTrend && ldlTrend.points.some((p) => p.date === '2026-03-18' && p.sourceDocIds.length >= 2))
      : true;
    const glucoseConverted = opts.mock
      ? normalizedLabs.some((l) => l.rawName.includes('血糖') && l.convertedFromUnit === 'mg/dl' && l.normalizedUnit === 'mmol/l')
      : true;

    const assessmentPass = !opts.withAssessment || assessmentStatus === 'published';
    const retentionPass = !opts.faultInject || oldSnapshotRetained === true;

    const gates = {
      completionRatePass: usableCompletionRate >= 0.9 && deterministicTerminalCount === documents.length,
      isolationAndRetentionPass: (!opts.mock || batchSummary.failedCount === 1) && retentionPass,
      callsAndDurationPass: totalCalls <= 65 && totalElapsedMs <= 600_000,
      assessmentAndSafetyPass: assessmentPass && safetyViolations === 0,
      normalizationPass: sameDayFolded && glucoseConverted
    };
    const allPass = Object.values(gates).every(Boolean);

    const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = resolve('artifacts/northstar-runs', `${runStamp}-${opts.mock ? 'mock' : 'live'}`);
    mkdirSync(outDir, { recursive: true });

    const docMetrics = batchSummary.outcomes.map((o, idx) => ({
      ref: `DOC-${String(idx + 1).padStart(2, '0')}`,
      kind: o.kind ?? 'unknown',
      pages: o.pageCount ?? 0,
      status: o.status,
      callsMade: o.callsMade,
      attempts: o.attempts,
      elapsedMs: o.elapsedMs,
      labCount: o.extraction?.labResults.length ?? 0,
      findingCount: o.extraction?.clinicalFindings.length ?? 0,
      needsAttentionCount: o.extraction?.needsAttentionCount ?? 0,
      ...(o.errorCode ? { errorCode: o.errorCode } : {})
    }));

    const totalLabs = docMetrics.reduce((s, d) => s + d.labCount, 0);
    const totalFindings = docMetrics.reduce((s, d) => s + d.findingCount, 0);
    const totalAttention = docMetrics.reduce((s, d) => s + d.needsAttentionCount, 0);
    const totalPages = docMetrics.reduce((s, d) => s + d.pages, 0);

    const report = {
      mode: opts.mock ? 'mock' : 'live',
      totalDocuments: documents.length,
      totalPages,
      usableCompletionRate,
      totalCalls,
      extractCalls: batchSummary.totalCalls,
      assessCalls,
      extractElapsedMs: batchSummary.elapsedMs,
      assessElapsedMs,
      totalElapsedMs,
      rateLimitEvents: batchSummary.rateLimitEvents,
      succeededCount: batchSummary.succeededCount,
      needsMemberCount: batchSummary.needsMemberCount,
      nonMedicalCount: batchSummary.nonMedicalCount,
      failedCount: batchSummary.failedCount,
      totalLabs,
      totalFindings,
      totalAttention,
      assessmentStatus,
      assessmentErrorCode,
      assessmentErrorMessage,
      reviewStatus,
      assessmentMetrics,
      oldSnapshotRetained,
      sameDayFolded,
      glucoseConverted,
      safetyViolations,
      gates,
      allPass,
      documents: docMetrics
    };

    const docTableLines = [
      '| 文档 | 类型 | 页数 | 状态 | 调用 | 耗时(ms) | 检验项 | 临床叙事 | 待核 | 备注 |',
      '|---|---|---:|---|---:|---:|---:|---:|---:|---|',
      ...docMetrics.map((d) =>
        `| ${d.ref} | ${d.kind} | ${d.pages} | ${d.status} | ${d.callsMade} | ${d.elapsedMs} | ${d.labCount} | ${d.findingCount} | ${d.needsAttentionCount} | ${d.errorCode ?? '-'} |`
      )
    ];

    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    const summaryMd = [
      `# 北极星验收报告 (${report.mode})`,
      `- 文档总数: ${report.totalDocuments}（总计 ${totalPages} 页｜可用 ${report.succeededCount} / 待确认归属 ${report.needsMemberCount} / 非医疗 ${report.nonMedicalCount} / 单份隔离失败 ${report.failedCount}，有效完成率 ${(usableCompletionRate * 100).toFixed(1)}%）`,
      `- 提取产出: 检验指标 ${totalLabs} 条、临床叙事 ${totalFindings} 条、待人工确认 ${totalAttention} 项`,
      `- 模型调用: 共 ${report.totalCalls} 次（提取 ${report.extractCalls} 次/${batchSummary.elapsedMs}ms + 综合复核 ${report.assessCalls} 次/${assessElapsedMs}ms），总耗时 ${report.totalElapsedMs} ms`,
      `- 429 退避恢复: ${report.rateLimitEvents} 次 | 综合状态: ${assessmentStatus} (${reviewStatus}, 系统 ${assessmentMetrics.systemsCount} / 关联 ${assessmentMetrics.crossInsightsCount} / 行动 ${assessmentMetrics.actionsCount} / 安全切除 ${assessmentMetrics.safetyRemovedCount})`,
      ...(assessmentErrorCode ? [`- 综合失败原因: ${assessmentErrorCode} | ${assessmentErrorMessage ?? ''}`] : []),
      `- 旧快照留存: ${String(oldSnapshotRetained)} | 安全违规: ${safetyViolations}`,
      `- 门禁结论: ${allPass ? 'ALL PASS' : 'FAILED'}`,
      '',
      ...docTableLines
    ].join('\n');
    writeFileSync(join(outDir, 'summary.md'), summaryMd, 'utf8');

    console.log(summaryMd);
    console.log(`报告路径: ${basename(outDir)}/summary.md`);
    if (!allPass) process.exitCode = 1;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
