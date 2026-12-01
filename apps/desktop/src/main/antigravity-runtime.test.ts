import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_MODEL_OPTIONS,
  isAntigravityModelId,
  isSupportedDirectOriginalExtractionModel,
  resolveAntigravityCliModel,
  type AccountState,
  type AssessmentRequestV3,
  type DirectOriginalReadingResult,
  type MemberAssessmentCandidateV3,
  type MemberEvidencePackageV3
} from '@contracts';
import { buildAntigravityPrompt, buildAntigravitySafeEnv } from './antigravity-runtime.js';
import { CodexRuntimeManager } from './codex-runtime.js';
import { decodeDirectOriginalInput } from './direct-original-input.js';
import { encodeDirectOriginalReading, encodeDirectOriginalRepair } from './direct-original-wire.js';
import { ProcessingJobRunner } from './job-runner.js';
import { expandMemberEvidence } from './member-evidence-transport.js';
import { PersonalWorkspaceService } from './workspace-service.js';
import { healthAccountFingerprint, stableHash } from '@core';
import { CodexTurnFailure } from './codex-turn-failure.js';

const directories: string[] = [];
const services: PersonalWorkspaceService[] = [];

afterEach(() => {
  services.splice(0).forEach((service) => service.close());
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

class FakeCodexClient extends EventEmitter {
  authenticated = true;
  usedPercent = 10;
  requests: string[] = [];
  async initialize() {
    return {};
  }
  async request<T>(method: string): Promise<T> {
    this.requests.push(method);
    if (method === 'account/logout') { this.authenticated = false; return {} as T; }
    if (method === 'account/read') {
      return {
        account: this.authenticated ? { type: 'chatgpt', email: 'masked@example.com', planType: 'plus' } : null,
        requiresOpenaiAuth: true
      } as T;
    }
    if (method === 'account/rateLimits/read') {
      return { rateLimits: { primary: { usedPercent: this.usedPercent, resetsAt: 2_000_000_000 }, secondary: null } } as T;
    }
    if (method === 'model/list') {
      return {
        data: [
          {
            id: 'gpt-5.6-sol',
            model: 'gpt-5.6-sol',
            displayName: 'GPT-5.6-Sol',
            description: '测试模型',
            hidden: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: '快速' },
              { reasoningEffort: 'medium', description: '平衡' }
            ],
            defaultReasoningEffort: 'low',
            inputModalities: ['text', 'image'],
            isDefault: true
          }
        ],
        nextCursor: null
      } as T;
    }
    return {} as T;
  }
  shutdown() {}
}

const agyModel = 'gemini-3.8-flash';
const agyResult = { threadId: 'synthetic-agy', turnId: 'one', rawOutput: '{"ok":true}', parsedOutput: { ok: true },
  inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
const agyTurn = { prompt: '合成测试，不含真实健康数据', aiPreferences: { modelId: agyModel, reasoningEffort: 'high' as const },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } };
function providerRuntime(overrides: Partial<ConstructorParameters<typeof CodexRuntimeManager>[0]> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-provider-regression-'));
  directories.push(root);
  const executable = join(root, 'codex');
  writeFileSync(executable, '#!/bin/sh\n', { mode: 0o700 });
  const client = new FakeCodexClient();
  const runner = vi.fn(async () => agyResult);
  const manager = new CodexRuntimeManager({ executable, runtimeVersion: 'synthetic-codex-version',
    codexHome: join(root, 'codex-home'), workingDirectory: join(root, 'work'),
    createClient: () => client as never, runAntigravityTurn: runner, ...overrides });
  return { manager, client, runner };
}

function promptValue<T>(prompt: string, key: string, nextKey?: string): T {
  const value = prompt.split(`${key}=`)[1]!;
  return JSON.parse(nextKey ? value.split('\n')[0]! : value) as T;
}

function readingFor(prompt: string): DirectOriginalReadingResult {
  const source = promptValue<{ documentId: string; nativeText: string; units: Array<{ sourceSpanId: string }> }>(
    prompt,
    'ORIGINAL_SOURCE_PACKAGE'
  );
  const decimal = /LDL-C ([\d.]+)/u.exec(source.nativeText)![1]!;
  const dateQuote = '检查日期：2024-01-02';
  const findingEvidence = [{ sourceSpanId: 'e_result', quote: source.nativeText }];
  const dateEvidence = [{ sourceSpanId: 'e_date', quote: dateQuote }];
  return {
    schemaVersion: 1,
    documentId: source.documentId,
    pageReadings: source.units.map((unit) => ({
      sourceSpanId: unit.sourceSpanId,
      status: 'read',
      resultInventory: [{ sourceSpanId: 'e_result', candidateKeys: ['c_result'] }]
    })),
    sourceExcerpts: [
      {
        localKey: 'e_result',
        pageSourceSpanId: source.units[0]!.sourceSpanId,
        quote: source.nativeText,
        role: 'finding',
        clarity: 'clear'
      },
      {
        localKey: 'e_date',
        pageSourceSpanId: source.units[0]!.sourceSpanId,
        quote: dateQuote,
        role: 'date',
        clarity: 'clear'
      }
    ],
    extraction: {
      schemaVersion: 1,
      documentId: source.documentId,
      subject: { reportedName: null, confidence: 'absent', evidence: [] },
      reportMetadata: {
        reportKind: null,
        title: null,
        organization: null,
        campus: null,
        department: null,
        reportNumber: null,
        examItems: [],
        times: [{ value: '2024-01-02', precision: 'day', role: 'examined', evidence: dateEvidence }],
        primaryClinicalTimeIndex: 0
      },
      coveredSourceSpanIds: source.units.map((unit) => unit.sourceSpanId),
      candidates: [
        {
          localKey: 'c_result',
          originalName: 'LDL-C',
          standardNameCandidate: 'LDL-C',
          value: { kind: 'numeric', rawText: decimal, decimal, comparator: 'eq' },
          unitRaw: 'mmol/L',
          referenceRangeRaw: null,
          reportedAbnormalFlag: null,
          specimen: null,
          method: null,
          bodySite: null,
          clinicalDate: '2024-01-02',
          evidence: [...findingEvidence, ...dateEvidence],
          sourceBinding: { headingEvidence: [], findingEvidence },
          clinicalContext: { version: 1, status: 'complete', conditions: [] },
          issues: []
        }
      ]
    }
  };
}

function assessmentFor(prompt: string): MemberAssessmentCandidateV3 {
  const request = promptValue<AssessmentRequestV3>(prompt, 'ASSESSMENT_REQUEST', 'MEMBER_EVIDENCE_PACKAGE');
  const packet = expandMemberEvidence(promptValue(prompt, 'MEMBER_EVIDENCE_PACKAGE')) as MemberEvidencePackageV3;
  return {
    schemaVersion: 3,
    personId: request.personId,
    inputSignature: request.inputSignature,
    mode: request.mode,
    requestedSystemIds: request.requestedSystemIds,
    overview: {
      id: 'overview',
      headline: '血脂结果已记录',
      summary: '当前资料提供血脂测量结果。',
      claimIds: ['claim_result'],
      actionIds: [],
      limitations: []
    },
    systems: request.requestedSystemIds.map((systemId) => ({
      id: `system:${systemId}`,
      systemId,
      status: 'insufficient',
      headline: '现有血脂测量记录',
      summary: '参考范围未提供。',
      claimIds: ['claim_result'],
      actionIds: [],
      limitations: []
    })),
    claims: [
      {
        id: 'claim_result',
        topicKey: 'lipid-record',
        systemIds: request.requestedSystemIds,
        kind: 'source_fact',
        text: '报告提供 LDL-C 测量结果。',
        diseaseName: null,
        diagnosticStatus: null,
        temporalStatus: 'current',
        evidenceIds: [packet.facts[0]!.observationId],
        counterEvidenceIds: [],
        trendIds: [],
        knowledgeBasis: 'not_applicable',
        knowledgeSourceIds: [],
        criteriaBasis: null,
        rationale: '原报告测量记录。',
        materialUncertainty: '参考范围未提供。',
        consequenceLevel: 'routine',
        changeAssessment: {
          direction: 'uncertain',
          basis: 'insufficient',
          summary: '单次测量记录。',
          reason: '仅有单次记录。',
          currentEvidenceIds: [packet.facts[0]!.observationId],
          previousEvidenceIds: []
        }
      }
    ],
    actions: [],
    questions: [],
    knowledgeSources: []
  };
}

function reviewFor(prompt: string) {
  const request = promptValue<{ personId: string; inputSignature: string; targets: string[]; reasons: string[] }>(
    prompt,
    'REVIEW_REQUEST',
    'SOURCE_CONTEXT'
  );
  return {
    schemaVersion: 1,
    personId: request.personId,
    inputSignature: request.inputSignature,
    results: request.targets.map((targetId) => ({
      targetId,
      verdict: 'pass',
      reason: '合成来源核对通过。',
      replacement: null
    }))
  };
}

describe('Antigravity 全链路双 Provider 运行时与契约', () => {
  it('正确识别 Antigravity 模型族并校验原件提取受支持模型白名单', () => {
    expect(ANTIGRAVITY_MODEL_OPTIONS.map((item) => item.id)).toEqual([
      'gemini-3.8-flash',
      'gemini-4-argon',
      'claude-sonnet-5-5',
      'claude-opus-5-5'
    ]);
    expect(isAntigravityModelId('gemini-3.8-flash')).toBe(true);
    expect(isAntigravityModelId('gemini-4-argon-high')).toBe(true);
    expect(isAntigravityModelId('gpt-6.1-sol')).toBe(false);
    expect(resolveAntigravityCliModel('gemini-4-argon-high', 'low')).toEqual({
      cliModel: 'gemini-4-argon-high',
      cliEffort: 'high'
    });

    expect(isSupportedDirectOriginalExtractionModel('gpt-6.1-sol', 'medium')).toBe(true);
    expect(isSupportedDirectOriginalExtractionModel('gpt-6.1-sol', 'high')).toBe(false);
    expect(isSupportedDirectOriginalExtractionModel('gemini-3.8-flash', 'high')).toBe(true);
    expect(isSupportedDirectOriginalExtractionModel('claude-sonnet-5-5', 'low')).toBe(true);
    expect(isSupportedDirectOriginalExtractionModel('unknown-model', 'medium')).toBe(false);
  });

  it('构造 Antigravity Prompt 时包含页面图像读取说明与联网限制', () => {
    const prompt = buildAntigravityPrompt(
      '# DIRECT_ORIGINAL_P01\n请提取原件内容',
      ['/tmp/page-0.png', '/tmp/page-1.png'],
      false
    );
    expect(prompt).toContain('[imageIndex=0] /tmp/page-0.png');
    expect(prompt).toContain('[imageIndex=1] /tmp/page-1.png');
    expect(prompt).toContain('你必须使用只读文件读取工具（如 view_file / read_file）按下列 imageIndex 顺序查看对应的原页图片文件');

    const textOnlyPrompt = buildAntigravityPrompt('# P02\n请综合分析', [], false);
    expect(textOnlyPrompt).toContain('除系统内置的结构化输出提交外，本轮严禁调用任何文件读写、终端命令或网页搜索工具。');
  });

  it('构造 Antigravity 子进程环境变量时仅保留必要系统与代理白名单，过滤其它宿主私钥与令牌', () => {
    const safeEnv = buildAntigravitySafeEnv({
      HOME: '/Users/test',
      PATH: '/usr/local/bin:/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      AGY_ACCOUNT: 'work',
      OPENAI_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws_secret'
    });
    expect(safeEnv).toEqual({
      HOME: '/Users/test',
      PATH: '/usr/local/bin:/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      AGY_ACCOUNT: 'work',
      NO_COLOR: '1'
    });
    expect(safeEnv.OPENAI_API_KEY).toBeUndefined();
    expect(safeEnv.GITHUB_TOKEN).toBeUndefined();
    expect(safeEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it('CodexRuntimeManager 合并 Antigravity 模型列表并将 Antigravity 模型路由至 CLI 执行器', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-runtime-test-'));
    directories.push(root);
    const codexExec = join(root, 'codex');
    const agyExec = join(root, 'agy');
    writeFileSync(codexExec, '#!/bin/sh\n', { mode: 0o700 });
    writeFileSync(agyExec, '#!/bin/sh\n', { mode: 0o700 });

    const agyCalls: Array<{ modelId: string; reasoningEffort: string; imagePaths?: readonly string[] | undefined }> = [];
    const manager = new CodexRuntimeManager({
      executable: codexExec,
      antigravityExecutable: agyExec,
      runtimeVersion: 'test',
      codexHome: join(root, 'codex-home'),
      workingDirectory: join(root, 'runtime-work'),
      now: () => new Date('2026-10-14T00:00:00Z'),
      createClient: () => new FakeCodexClient() as never,
      runAntigravityTurn: async (input) => {
        agyCalls.push({
          modelId: input.aiPreferences.modelId,
          reasoningEffort: input.aiPreferences.reasoningEffort,
          imagePaths: input.imagePaths
        });
        return {
          threadId: 'agy-session-1',
          turnId: 'agy-turn-1',
          rawOutput: '{"requiredField":"ok","optionalField":null}',
          parsedOutput: { requiredField: 'ok', optionalField: null },
          inputTokens: 120,
          outputTokens: 45,
          cachedInputTokens: 10
        };
      }
    });

    await manager.start();
    const models = await manager.listModels();
    expect(models.map((item) => item.id)).toEqual([
      'gpt-5.6-sol',
      'gemini-3.8-flash',
      'gemini-4-argon',
      'claude-sonnet-5-5',
      'claude-opus-5-5'
    ]);

    const completedResponses: Array<{ threadId: string; turnId: string; rawOutput: string }> = [];
    const turn = await manager.runStructuredTurn<{ requiredField: string; optionalField?: string }>({
      prompt: '测试结构化输出',
      imagePaths: ['/tmp/sample.png'],
      aiPreferences: { modelId: 'gemini-3.8-flash', reasoningEffort: 'high' },
      outputSchema: {
        type: 'object',
        properties: {
          requiredField: { type: 'string' },
          optionalField: { type: 'string' }
        },
        required: ['requiredField'],
        additionalProperties: false
      },
      onCompletedResponse: (response) => {
        completedResponses.push(response);
      }
    });

    expect(agyCalls).toEqual([
      {
        modelId: 'gemini-3.8-flash',
        reasoningEffort: 'high',
        imagePaths: ['/tmp/sample.png']
      }
    ]);
    expect(turn.threadId).toBe('agy-session-1');
    expect(turn.turnId).toBe('agy-turn-1');
    expect(turn.output).toEqual({ requiredField: 'ok' });
    expect(turn.metrics).toMatchObject({
      inputTokens: 120,
      outputTokens: 45,
      cachedInputTokens: 10
    });
    expect(completedResponses).toHaveLength(1);
  });

  it.each([100, 10, null])('Codex 额度=%s 时，Antigravity 独立授权后完成 P01/P03/P02/P04 入库发布', async (codexQuota) => {
    const root = mkdtempSync(join(tmpdir(), 'family-health-agy-e2e-'));
    directories.push(root);
    const service = new PersonalWorkspaceService(root, 'Antigravity全链路工作区', () => new Date('2026-10-14T00:00:00Z'),
      undefined, null, () => 'Google/Antigravity');
    services.push(service);
    const personId = service.ensurePrimaryMember({ displayName: '测试成员', relation: '本人' });

    const account: AccountState = {
      provider: 'antigravity',
      status: 'connected',
      displayLabel: 'Antigravity CLI',
      quota: { status: 'unknown', primaryUsedPercent: null, secondaryUsedPercent: null, resetsAt: null },
      runtimeVersion: 'antigravity-cli',
      lastCheckedAt: '2026-10-14T00:00:00Z'
    };

    await service.importFilesAndProcess(
      [
        {
          path: '/tmp/合成体检报告.txt',
          bytes: Buffer.from('检查日期：2024-01-02\nLDL-C 3.6 mmol/L')
        }
      ],
      personId,
      { accountState: account, consentVersion: 1 }
    );

    const stages: Array<{ stage: string; modelId: string; reasoningEffort: string }> = [];
    const runtime = {
      getState: () => account,
      runStructuredTurn: async (input: {
        prompt: string;
        imagePaths?: string[];
        allowWebSearch?: boolean;
        aiPreferences: { modelId: string; reasoningEffort: string };
      }) => {
        const original = input.prompt.startsWith('# DIRECT_ORIGINAL_P01\n');
        const repair = input.prompt.startsWith('# DIRECT_ORIGINAL_P03\n');
        const review = input.prompt.includes('\nREVIEW_REQUEST=');
        const stage = original ? 'P01' : repair ? 'P03' : review ? 'P04' : 'P02';
        stages.push({
          stage,
          modelId: input.aiPreferences.modelId,
          reasoningEffort: input.aiPreferences.reasoningEffort
        });

        if (repair) {
          const wire = promptValue<{ inputVersion: string }>(input.prompt, 'REPAIR_REQUEST', 'ORIGINAL_SOURCE_PACKAGE');
          const request = decodeDirectOriginalInput('REPAIR_REQUEST', wire) as {
            documentId: string;
            originalReadingHash: string;
            targets: Array<{ targetId: string }>;
          };
          return {
            threadId: `agy-thread-${stages.length}`,
            turnId: `agy-turn-${stages.length}`,
            output: encodeDirectOriginalRepair({
              schemaVersion: 1,
              documentId: request.documentId,
              originalReadingHash: request.originalReadingHash,
              results: request.targets.map((target) => ({
                targetId: target.targetId,
                action: 'unchanged',
                replacement: null
              }))
            })
          };
        }

        return {
          threadId: `agy-thread-${stages.length}`,
          turnId: `agy-turn-${stages.length}`,
          output: original
            ? encodeDirectOriginalReading(readingFor(input.prompt))
            : review
              ? reviewFor(input.prompt)
              : assessmentFor(input.prompt)
        };
      }
    } as unknown as CodexRuntimeManager;

    const { manager, client } = providerRuntime({ runAntigravityTurn: async input => {
      const { imagePaths, ...rest } = input;
      const result = await runtime.runStructuredTurn({ ...rest, ...(imagePaths ? { imagePaths: [...imagePaths] } : {}) });
      return { ...agyResult, threadId: result.threadId, turnId: result.turnId,
        parsedOutput: result.output, rawOutput: JSON.stringify(result.output) };
    } });
    client.authenticated = codexQuota !== null;
    client.usedPercent = codexQuota ?? 0;
    await manager.start();
    expect(manager.getState(agyModel)).toMatchObject({ provider: 'antigravity', status: 'connected', quota: { status: 'unknown' } });
    await new ProcessingJobRunner(manager, () => ({
      modelId: 'gemini-3.8-flash',
      reasoningEffort: 'high',
      webSearchEnabled: false
    })).runAvailableJobs(service.store);
    manager.shutdown();

    expect(stages).toEqual([
      { stage: 'P01', modelId: 'gemini-3.8-flash', reasoningEffort: 'high' },
      { stage: 'P03', modelId: 'gemini-3.8-flash', reasoningEffort: 'high' },
      { stage: 'P02', modelId: 'gemini-3.8-flash', reasoningEffort: 'high' },
      { stage: 'P04', modelId: 'gemini-3.8-flash', reasoningEffort: 'high' }
    ]);

    const jobs = service.store.listStoredJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: 'succeeded', stage: 'publish' });

    const observations = service.store.listAcceptedObservations(personId);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ originalName: 'LDL-C' });

    const snapshots = service.store.listMemberAssessmentSnapshots(personId, true);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.modelId).toBe('gemini-3.8-flash');

    const db = new Database(service.store.databasePath, { readonly: true });
    try {
      const attempts = db
        .prepare('SELECT model, reasoning_effort FROM job_attempts ORDER BY rowid')
        .all() as Array<{ model: string; reasoning_effort: string }>;
      expect(attempts.length).toBeGreaterThan(0);
      expect(attempts.every((attempt) => attempt.model === 'gemini-3.8-flash' && attempt.reasoning_effort === 'high')).toBe(
        true
      );
    } finally {
      db.close();
    }
  });

  it('授权确认的接收方是 OpenAI/Codex 时，切换到 Antigravity 模型不会发送任何资料', async () => {
    const root = mkdtempSync(join(tmpdir(), 'family-health-agy-consent-'));
    directories.push(root);
    // 缺省接收方解析器：授权时界面确认的是 OpenAI/Codex。
    const service = new PersonalWorkspaceService(root, '接收方核对工作区', () => new Date('2026-10-14T00:00:00Z'));
    services.push(service);
    const personId = service.ensurePrimaryMember({ displayName: '测试成员', relation: '本人' });
    const account: AccountState = {
      provider: 'antigravity',
      status: 'connected', displayLabel: 'Antigravity CLI',
      quota: { status: 'unknown', primaryUsedPercent: null, secondaryUsedPercent: null, resetsAt: null },
      runtimeVersion: 'antigravity-cli', lastCheckedAt: '2026-10-14T00:00:00Z'
    };
    await service.importFilesAndProcess([{ path: '/tmp/合成体检报告.txt', bytes: Buffer.from('检查日期：2024-01-02\nLDL-C 3.6 mmol/L') }],
      personId, { accountState: account, consentVersion: 1 });
    let turns = 0;
    const runtime = { getState: () => account, runStructuredTurn: async () => { turns += 1; throw new Error('不应调用模型'); } } as unknown as CodexRuntimeManager;
    await new ProcessingJobRunner(runtime, () => ({ modelId: 'gemini-4-argon', reasoningEffort: 'medium', webSearchEnabled: false }))
      .runAvailableJobs(service.store);
    expect(turns).toBe(0);
    expect(service.store.listStoredJobs()[0]).toMatchObject({ status: 'waiting_user' });
    const db = new Database(service.store.databasePath, { readonly: true });
    try {
      const attempts = db.prepare('SELECT error_code FROM job_attempts').all() as Array<{ error_code: string | null }>;
      expect(attempts.map((attempt) => attempt.error_code)).toContain('CONSENT_RECIPIENT_MISMATCH');
    } finally { db.close(); }
  });
});


describe('服务方账户与操作隔离', () => {
  it('授权指纹区分服务方，并保留旧 Codex 指纹兼容性', () => {
    const { manager } = providerRuntime();
    const agy = manager.getState(agyModel);
    const codex = { ...agy, provider: 'codex' as const };
    expect(healthAccountFingerprint(agy)).not.toBe(healthAccountFingerprint(codex));
    expect(healthAccountFingerprint(codex)).toBe(stableHash({ provider: 'codex-chatgpt', displayLabel: codex.displayLabel }));
    const { provider: _provider, ...legacy } = codex;
    expect(healthAccountFingerprint(legacy)).toBe(healthAccountFingerprint(codex));
    manager.shutdown();
  });

  it('没有 Codex 运行时也可调用 Antigravity；不能伪造 Codex 登录或剩余额度', async () => {
    const { manager, runner, client } = providerRuntime({ executable: null });
    expect(manager.getState()).toMatchObject({ provider: 'codex', status: 'error' });
    expect(await manager.refreshAccount(agyModel)).toMatchObject({ provider: 'antigravity', status: 'connected', quota: { status: 'unknown' } });
    await expect(manager.runStructuredTurn(agyTurn)).resolves.toMatchObject({ output: { ok: true } });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(client.requests).toEqual([]);
    manager.shutdown();
  });

  it('暂停、刷新及重新启用 Antigravity 均不调用 Codex 登录/退出接口', async () => {
    const { manager, client, runner } = providerRuntime();
    await manager.start();
    const codex = manager.getState();
    client.requests = [];
    expect(await manager.logout(agyModel)).toMatchObject({ status: 'disconnected', provider: 'antigravity' });
    expect(await manager.refreshAccount(agyModel)).toMatchObject({ status: 'disconnected' });
    await expect(manager.runStructuredTurn(agyTurn)).rejects.toThrow('CODEX_AUTH_REQUIRED');
    expect(runner).not.toHaveBeenCalled();
    expect(await manager.startLogin(agyModel)).toBeNull();
    await expect(manager.runStructuredTurn(agyTurn)).resolves.toMatchObject({ output: { ok: true } });
    expect(manager.getState()).toEqual(codex);
    expect(client.requests).toEqual([]);
    manager.shutdown();
  });

  it('已持久化的本应用暂停状态在下次启动仍然生效', async () => {
    const { manager, runner } = providerRuntime({ antigravityEnabled: false });
    expect(await manager.refreshAccount(agyModel)).toMatchObject({ status: 'disconnected' });
    await expect(manager.runStructuredTurn(agyTurn)).rejects.toThrow('CODEX_AUTH_REQUIRED');
    expect(runner).not.toHaveBeenCalled();
    manager.shutdown();
  });

  it.each(['logout', 'closed'] as const)('Codex %s 不取消正在运行的 Antigravity 请求', async event => {
    let complete!: (value: typeof agyResult) => void;
    const runner = vi.fn(() => new Promise<typeof agyResult>(resolve => { complete = resolve; }));
    const { manager, client } = providerRuntime({ runAntigravityTurn: runner });
    await manager.start();
    const pending = manager.runStructuredTurn(agyTurn);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    if (event === 'closed') client.emit('closed', new Error('CODEX_RUNTIME_EXITED'));
    else await manager.logout();
    complete(agyResult);
    await expect(pending).resolves.toMatchObject({ output: { ok: true } });
    expect(manager.getState(agyModel)).toMatchObject({ status: 'connected', quota: { status: 'unknown' } });
    manager.shutdown();
  });

  it.each([
    { code: 'CODEX_TURN_FAILED', serviceCode: 'authentication_error', httpStatus: 401, status: 'expired', quota: 'unknown' },
    { code: 'CODEX_QUOTA_EXHAUSTED', serviceCode: 'quota_exceeded', httpStatus: 429, status: 'connected', quota: 'exhausted' },
    { code: 'CODEX_RATE_LIMITED', serviceCode: 'rate_limit_exceeded', httpStatus: 429, status: 'connected', quota: 'unknown' }
  ])('Antigravity $serviceCode 只更新自己的状态，刷新不能伪造恢复', async failure => {
    const { manager, client } = providerRuntime({ runAntigravityTurn: async () => { throw new CodexTurnFailure(failure); } });
    await manager.start();
    const codex = manager.getState();
    await expect(manager.runStructuredTurn(agyTurn)).rejects.toMatchObject({ message: failure.code });
    client.requests = [];
    expect(await manager.refreshAccount(agyModel)).toMatchObject({ status: failure.status, quota: { status: failure.quota } });
    expect(manager.getState()).toEqual(codex);
    expect(client.requests).toEqual([]);
    manager.shutdown();
  });

  it('Antigravity 拒绝带有 Codex 授权指纹的请求', async () => {
    const { manager, runner } = providerRuntime();
    await manager.start();
    await expect(manager.runStructuredTurn({ ...agyTurn, expectedAccountFingerprint: healthAccountFingerprint(manager.getState()) }))
      .rejects.toThrow('JOB_AUTH_ACCOUNT_CHANGED');
    expect(runner).not.toHaveBeenCalled();
    manager.shutdown();
  });
});
