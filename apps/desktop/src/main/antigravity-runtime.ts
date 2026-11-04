import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAntigravityCliModel, type AiPreferences } from '@contracts';
import { HEALTH_MODEL_TURN_TIMEOUT_MS } from './ai-runtime-policy.js';
import { CodexTurnFailure } from './codex-turn-failure.js';
import { toCodexOutputSchema } from './structured-output-schema.js';

export const DEFAULT_ANTIGRAVITY_EXECUTABLE = join(homedir(), '.local', 'bin', 'agy');

export interface AntigravityCliTurnInput {
  executable: string;
  workingDirectory: string;
  prompt: string;
  imagePaths?: readonly string[];
  outputSchema: Record<string, unknown>;
  aiPreferences: AiPreferences;
  allowWebSearch?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AntigravityCliTurnResult {
  threadId: string;
  turnId: string;
  rawOutput: string;
  parsedOutput: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}

interface AntigravityCliEnvelope {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  structured_output?: unknown;
  error?: unknown;
  usage?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    cache_read_tokens?: unknown;
    total_tokens?: unknown;
  } | null;
}

export function resolveAntigravityExecutable(explicitPath?: string | null): string | null {
  if (explicitPath !== undefined) {
    return explicitPath && existsSync(explicitPath) ? explicitPath : null;
  }
  const envPath = process.env.FAMILY_HEALTH_AGY_EXECUTABLE;
  if (envPath && existsSync(envPath)) return envPath;
  return existsSync(DEFAULT_ANTIGRAVITY_EXECUTABLE) ? DEFAULT_ANTIGRAVITY_EXECUTABLE : null;
}

export function buildAntigravityPrompt(
  prompt: string,
  imagePaths?: readonly string[],
  allowWebSearch = false
): string {
  const rules: string[] = [
    '【Antigravity CLI 结构化执行规范】',
    '- 严禁创建、修改或删除任何本地文件（包括严禁创建 implementation_plan.md、task.md 或任何临时文件）。',
    '- 请直接输出符合给定 JSON Schema 的最终 JSON，不要输出多余说明。'
  ];
  if (imagePaths && imagePaths.length > 0) {
    rules.push(
      `- 本次任务提供 ${imagePaths.length} 张报告原页图片文件。上文若提及“不调用工具”，在本运行时中特指不调用联网或写文件工具；你必须使用只读文件读取工具（如 view_file / read_file）按下列 imageIndex 顺序查看对应的原页图片文件（严禁列出目录或读取其他任何路径）：`,
      ...imagePaths.map((imgPath, index) => `  [imageIndex=${index}] ${imgPath}`)
    );
  } else if (!allowWebSearch) {
    rules.push('- 本轮严禁调用任何工具（包括文件读写、终端命令和网页搜索）。');
  } else {
    rules.push('- 本轮仅在核实通用医学常识确有必要时可使用去标识化网页搜索，严禁调用任何本地文件或终端命令工具。');
  }
  return `${rules.join('\n')}\n\n${prompt}`;
}

function safeThreadId(raw: unknown): string {
  return typeof raw === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/u.test(raw)
    ? raw
    : `agy-thread-${randomUUID()}`;
}

function classifyAntigravityFailure(
  combinedDiagnosticText: string,
  threadId?: string,
  turnId?: string
): CodexTurnFailure {
  const receiptBase = {
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {})
  };
  if (/context[_\s-]*window|input\s+too\s+large|prompt\s+is\s+too\s+long/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_CONTEXT_WINDOW_EXCEEDED', serviceCode: 'context_window_exceeded' });
  }
  if (/invalid[_\s-]*json[_\s-]*schema/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_OUTPUT_SCHEMA_INVALID', serviceCode: 'invalid_json_schema' });
  }
  if (/insufficient[_\s-]*quota|quota[_\s-]*exceeded|usage[_\s-]*limit[_\s-]*(?:exceeded|reached)|credit[_\s-]*balance[_\s-]*exhausted/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_QUOTA_EXHAUSTED', serviceCode: 'quota_exceeded', httpStatus: 429 });
  }
  if (/RESOURCE_EXHAUSTED|rate[_\s-]*limit|too[_\s-]*many[_\s-]*requests|\b429\b/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_RATE_LIMITED', serviceCode: 'rate_limit_exceeded', httpStatus: 429 });
  }
  if (/server[_\s-]*overloaded|model[_\s-]*at[_\s-]*capacity|capacity[_\s-]*exceeded|\b503\b/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_MODEL_BUSY', serviceCode: 'server_overloaded', httpStatus: 503 });
  }
  if (/unauthenticated|authentication[_\s-]*error|invalid[_\s-]*api[_\s-]*key|not\s+logged\s+in/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_TURN_FAILED', serviceCode: 'authentication_error', httpStatus: 401 });
  }
  return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_TURN_FAILED' });
}

function parseAntigravityEnvelope(stdout: string): AntigravityCliEnvelope | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as AntigravityCliEnvelope;
    }
  } catch {
    const lines = trimmed.split('\n').map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as AntigravityCliEnvelope;
        }
      } catch {
        // 继续向前查找最后一个合法的 JSON envelope 行
      }
    }
  }
  return null;
}

function extractJsonTextFromResponse(responseText: string): string {
  const trimmed = responseText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export async function runAntigravityCliTurn(input: AntigravityCliTurnInput): Promise<AntigravityCliTurnResult> {
  if (!input.executable || !existsSync(input.executable)) {
    throw new Error('CODEX_RUNTIME_UNAVAILABLE');
  }
  mkdirSync(input.workingDirectory, { recursive: true, mode: 0o700 });
  const { cliModel, cliEffort } = resolveAntigravityCliModel(
    input.aiPreferences.modelId,
    input.aiPreferences.reasoningEffort
  );
  const timeoutMs = input.timeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS;
  const timeoutSeconds = Math.max(30, Math.ceil(timeoutMs / 1000));
  const normalizedSchema = toCodexOutputSchema(input.outputSchema);
  const imageDirectories = [...new Set((input.imagePaths ?? []).map((imagePath) => dirname(imagePath)))];
  const args: string[] = [
    '--model', cliModel,
    '--effort', cliEffort,
    '--mode', 'accept-edits',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(normalizedSchema),
    '--print-timeout', `${timeoutSeconds}s`
  ];
  for (const directory of imageDirectories) {
    args.push('--add-dir', directory);
  }
  args.push('--print', buildAntigravityPrompt(input.prompt, input.imagePaths, input.allowWebSearch === true));

  const turnId = `agy-turn-${randomUUID()}`;

  return new Promise<AntigravityCliTurnResult>((resolve, reject) => {
    if (input.signal?.aborted) {
      const reason = input.signal.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
      return;
    }

    const child = spawn(input.executable, args, {
      cwd: input.workingDirectory,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略已退出进程
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出进程
        }
      }, 2_000);
      forceKillTimer.unref?.();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild();
      const reason = input.signal?.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
    };

    const wallClockTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      settled = true;
      cleanup();
      terminateChild();
      reject(new Error('CODEX_TURN_TIMEOUT'));
    }, timeoutMs + 5_000);

    const cleanup = () => {
      clearTimeout(wallClockTimer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      input.signal?.removeEventListener('abort', onAbort);
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CodexTurnFailure({ code: 'CODEX_RUNTIME_EXITED', turnId }));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new Error('CODEX_TURN_TIMEOUT'));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const envelope = parseAntigravityEnvelope(stdout);
      const threadId = safeThreadId(envelope?.conversation_id);

      if (code !== 0 || !envelope || envelope.status !== 'SUCCESS') {
        const diagnosticText = `${stderr}\n${typeof envelope?.error === 'string' ? envelope.error : JSON.stringify(envelope?.error ?? '')}`;
        if (/timed?\s*out|deadline\s*exceeded/iu.test(diagnosticText)) {
          reject(new Error('CODEX_TURN_TIMEOUT'));
          return;
        }
        reject(classifyAntigravityFailure(diagnosticText, threadId, turnId));
        return;
      }

      const usage = envelope.usage;
      const totalTokens = typeof usage?.total_tokens === 'number' ? usage.total_tokens : null;
      if (totalTokens !== null && totalTokens <= 0) {
        reject(new CodexTurnFailure({ threadId, turnId, code: 'CODEX_TURN_FAILED' }));
        return;
      }

      let parsedOutput: unknown;
      let rawOutput: string;
      if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
        parsedOutput = envelope.structured_output;
        rawOutput = JSON.stringify(envelope.structured_output);
      } else if (typeof envelope.response === 'string' && envelope.response.trim().length > 0) {
        rawOutput = extractJsonTextFromResponse(envelope.response);
        try {
          parsedOutput = JSON.parse(rawOutput);
        } catch {
          reject(new Error('CODEX_STRUCTURED_OUTPUT_INVALID'));
          return;
        }
      } else {
        reject(new Error('CODEX_STRUCTURED_OUTPUT_MISSING'));
        return;
      }

      const inputTokens = typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens)
        ? usage.input_tokens : null;
      const outputTokens = typeof usage?.output_tokens === 'number' && Number.isFinite(usage.output_tokens)
        ? usage.output_tokens : null;
      const cachedInputTokens = typeof usage?.cache_read_tokens === 'number' && Number.isFinite(usage.cache_read_tokens)
        ? usage.cache_read_tokens
        : (inputTokens !== null && outputTokens !== null ? 0 : null);

      resolve({
        threadId,
        turnId,
        rawOutput,
        parsedOutput,
        inputTokens,
        outputTokens,
        cachedInputTokens
      });
    });
  });
}
