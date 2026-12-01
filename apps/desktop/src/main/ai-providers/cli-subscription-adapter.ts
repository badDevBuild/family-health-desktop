import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, posix, win32 } from 'node:path';
import { buildCrossPlatformSafeEnv, type ProxyEnvOverrides } from '@codex';
import {
  resolveEffectiveModelId,
  type AiCliProvider,
  type CliProviderStatus,
  type ExtendedAiPreferences
} from '../../../../../packages/contracts/src/ai-connection.js';
import { HEALTH_MODEL_TURN_TIMEOUT_MS } from '../ai-runtime-policy.js';
import { CodexTurnFailure } from '../codex-turn-failure.js';
import { extractStrictJsonObject } from './http-multimodal-client.js';

export interface CliDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fileExists?: (filePath: string) => boolean;
}

const CLI_META: Record<
  AiCliProvider,
  {
    binaryName: string;
    envOverrideKey: string;
    label: string;
    extraAllowlist: readonly string[];
  }
> = {
  codex: {
    binaryName: 'codex',
    envOverrideKey: 'FAMILY_HEALTH_CODEX_EXECUTABLE',
    label: 'OpenAI Codex（ChatGPT 会员）',
    extraAllowlist: ['CODEX_HOME']
  },
  claude_code: {
    binaryName: 'claude',
    envOverrideKey: 'FAMILY_HEALTH_CLAUDE_EXECUTABLE',
    label: 'Claude Code（Claude 会员）',
    extraAllowlist: ['CLAUDE_CONFIG_DIR']
  },
  gemini_cli: {
    binaryName: 'gemini',
    envOverrideKey: 'FAMILY_HEALTH_GEMINI_EXECUTABLE',
    label: 'Gemini CLI（Google 账号）',
    extraAllowlist: ['GOOGLE_CLOUD_PROJECT']
  },
  antigravity: {
    binaryName: 'agy',
    envOverrideKey: 'FAMILY_HEALTH_AGY_EXECUTABLE',
    label: 'Google Antigravity CLI',
    extraAllowlist: ['AGY_ACCOUNT']
  }
};

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 跨 macOS / Windows / Linux 自动探测订阅 CLI 可执行文件路径：
 * - Windows 自动匹配 `.exe` / `.cmd` / `.bat` 及 `%APPDATA%\\npm`、`%USERPROFILE%\\.local\\bin`、`PATH`；
 * - macOS / Linux 自动匹配 `PATH`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`。
 */
export function resolveCliExecutable(
  provider: AiCliProvider,
  options: CliDiscoveryOptions = {}
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const fileExists = options.fileExists ?? existsSync;
  const pathMod = platform === 'win32' ? win32 : posix;
  const meta = CLI_META[provider];

  const explicitEnv = env[meta.envOverrideKey]?.trim();
  if (explicitEnv && fileExists(explicitEnv)) {
    return explicitEnv;
  }

  const rawPath = env.PATH ?? env.Path ?? '';
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const fromPath = rawPath
    .split(pathDelimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/gu, ''))
    .filter(Boolean);

  const searchDirs: string[] = [...fromPath];
  if (platform === 'win32') {
    if (env.APPDATA) searchDirs.push(pathMod.join(env.APPDATA, 'npm'));
    if (env.USERPROFILE) searchDirs.push(pathMod.join(env.USERPROFILE, '.local', 'bin'));
    if (env.LOCALAPPDATA) {
      searchDirs.push(pathMod.join(env.LOCALAPPDATA, 'Programs', meta.binaryName));
      searchDirs.push(pathMod.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    }
    if (homeDir) searchDirs.push(pathMod.join(homeDir, '.local', 'bin'));
  } else {
    searchDirs.push('/opt/homebrew/bin', '/usr/local/bin');
    if (homeDir) {
      searchDirs.push(pathMod.join(homeDir, '.local', 'bin'));
      searchDirs.push(pathMod.join(homeDir, '.npm-global', 'bin'));
    }
  }

  const suffixes = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const seen = new Set<string>();

  for (const dir of searchDirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const suffix of suffixes) {
      const candidate = pathMod.join(dir, `${meta.binaryName}${suffix}`);
      if (fileExists(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function quoteWinCmdToken(token: string): string {
  if (!token) return '""';
  if (!/[\s"&|<>^()]/u.test(token)) return token;
  return `"${token.replace(/"/gu, '\\"')}"`;
}

export function spawnCrossPlatformCli(options: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): ChildProcess {
  const platform = options.platform ?? process.platform;
  const isWinBatch = platform === 'win32' && /\.(?:cmd|bat)$/iu.test(options.executable);
  if (isWinBatch) {
    const comspec = options.env.COMSPEC || options.env.ComSpec || 'cmd.exe';
    const commandLine = `"${[options.executable, ...options.args].map(quoteWinCmdToken).join(' ')}"`;
    return spawn(comspec, ['/d', '/s', '/c', commandLine], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }
  return spawn(options.executable, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

function hasNonEmptyJsonField(filePath: string, predicate: (obj: Record<string, unknown>) => boolean): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return isJsonRecord(parsed) && predicate(parsed);
  } catch {
    return false;
  }
}

export function hasLocalCliAuthTrace(
  provider: Exclude<AiCliProvider, 'codex'>,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): boolean {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  if (!home) return false;

  if (provider === 'claude_code') {
    const configDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    if (
      hasNonEmptyJsonField(
        join(configDir, '.credentials.json'),
        (obj) => Object.keys(obj).length > 0
      )
    ) {
      return true;
    }
    if (
      hasNonEmptyJsonField(
        join(home, '.claude.json'),
        (obj) => isJsonRecord(obj.oauthAccount) || typeof obj.primaryApiKey === 'string'
      )
    ) {
      return true;
    }
    return false;
  }

  if (provider === 'gemini_cli') {
    const geminiDir = join(home, '.gemini');
    if (
      hasNonEmptyJsonField(
        join(geminiDir, 'oauth_creds.json'),
        (obj) => typeof obj.refresh_token === 'string' || typeof obj.access_token === 'string'
      )
    ) {
      return true;
    }
    if (
      hasNonEmptyJsonField(
        join(geminiDir, 'google_accounts.json'),
        (obj) => typeof obj.active === 'string' && obj.active.trim().length > 0
      )
    ) {
      return true;
    }
    return false;
  }

  // antigravity: 检查 ~/.gemini/antigravity-cli 或 ~/.gemini/antigravity 状态目录是否存在非空登录/项目痕迹
  const agyCliDir = join(home, '.gemini', 'antigravity-cli');
  const agyAppDir = join(home, '.gemini', 'antigravity');
  for (const dir of [agyCliDir, agyAppDir]) {
    try {
      if (existsSync(dir) && readdirSync(dir).length > 0) {
        return true;
      }
    } catch {
      // 忽略目录权限异常
    }
  }
  return false;
}

export async function runQuickCliCommandProbe(options: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const child = spawnCrossPlatformCli({
      executable: options.executable,
      args: options.args,
      cwd: options.cwd,
      env: options.env
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve({
        exitCode: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8')
      });
    }, options.timeoutMs ?? 3_500);

    child.stdin?.end();
    child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: null, stdout: '', stderr: 'SPAWN_ERROR' });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8')
      });
    });
  });
}

export async function probeCliSubscriptionStatus(
  provider: Exclude<AiCliProvider, 'codex'>,
  options: CliDiscoveryOptions & {
    explicitExecutable?: string | null;
    workingDirectory?: string;
    proxyEnv?: ProxyEnvOverrides;
    runCommandProbe?: boolean;
  } = {}
): Promise<CliProviderStatus> {
  const meta = CLI_META[provider];
  const executable =
    options.explicitExecutable !== undefined
      ? options.explicitExecutable && (options.fileExists ?? existsSync)(options.explicitExecutable)
        ? options.explicitExecutable
        : null
      : resolveCliExecutable(provider, options);

  if (!executable) {
    return {
      provider,
      label: meta.label,
      executableName: meta.binaryName,
      installed: false,
      authenticated: false,
      displayLabel: null,
      statusHint: `未在电脑上检测到 ${meta.binaryName} 工具（如无该订阅，直接使用「填写 API 接口」即可）`
    };
  }

  let authenticated = hasLocalCliAuthTrace(provider, {
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {})
  });

  if (options.runCommandProbe !== false && (provider === 'claude_code' || provider === 'antigravity')) {
    const safeEnv = buildCrossPlatformSafeEnv(options.env ?? process.env, {
      extraAllowlist: meta.extraAllowlist,
      ...(options.proxyEnv ? { proxyEnv: options.proxyEnv } : {})
    });
    const probeArgs = provider === 'claude_code' ? ['auth', 'status'] : ['models'];
    const probe = await runQuickCliCommandProbe({
      executable,
      args: probeArgs,
      cwd: options.workingDirectory ?? homedir(),
      env: safeEnv,
      timeoutMs: 3_500
    });
    const combined = `${probe.stdout}\n${probe.stderr}`;
    if (provider === 'claude_code') {
      try {
        const parsed = JSON.parse(probe.stdout.trim()) as { loggedIn?: boolean };
        if (typeof parsed.loggedIn === 'boolean') {
          authenticated = parsed.loggedIn;
        }
      } catch {
        if (/not\s+logged\s+in|unauthenticated|login\s+required/iu.test(combined)) {
          authenticated = false;
        } else if (probe.exitCode === 0 && probe.stdout.trim().length > 0) {
          authenticated = true;
        }
      }
    } else if (provider === 'antigravity') {
      if (/not\s+logged\s+in|unauthenticated|sign\s+in|authentication/iu.test(combined)) {
        authenticated = false;
      } else if (probe.exitCode === 0 && probe.stdout.trim().length > 0) {
        authenticated = true;
      }
    }
  }

  return {
    provider,
    label: meta.label,
    executableName: meta.binaryName,
    installed: true,
    authenticated,
    displayLabel: authenticated ? meta.label : null,
    statusHint: authenticated
      ? `已检测到 ${meta.label} 登录状态，可直接用于处理报告`
      : `已安装 ${meta.binaryName}，请先在终端完成该工具的账号登录后点击刷新`
  };
}

export interface CliSubscriptionTurnInput {
  provider: 'claude_code' | 'gemini_cli';
  executable?: string | null | undefined;
  workingDirectory: string;
  prompt: string;
  imagePaths?: readonly string[] | undefined;
  outputSchema: Record<string, unknown>;
  aiPreferences: ExtendedAiPreferences;
  allowWebSearch?: boolean | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  proxyEnv?: ProxyEnvOverrides | undefined;
  spawnProcess?: typeof spawnCrossPlatformCli | undefined;
}

export interface CliSubscriptionTurnResult {
  threadId: string;
  turnId: string;
  rawOutput: string;
  parsedOutput: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}

function classifyCliFailure(diagnosticText: string, threadId: string, turnId: string): CodexTurnFailure {
  if (/context[_\s-]*window|prompt\s+is\s+too\s+long|input\s+too\s+large/iu.test(diagnosticText)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_CONTEXT_WINDOW_EXCEEDED',
      serviceCode: 'context_window_exceeded'
    });
  }
  if (/insufficient[_\s-]*quota|quota[_\s-]*exceeded|usage[_\s-]*limit|credit[_\s-]*balance/iu.test(diagnosticText)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_QUOTA_EXHAUSTED',
      serviceCode: 'quota_exceeded',
      httpStatus: 429
    });
  }
  if (/rate[_\s-]*limit|RESOURCE_EXHAUSTED|too[_\s-]*many[_\s-]*requests|\b429\b/iu.test(diagnosticText)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_RATE_LIMITED',
      serviceCode: 'rate_limit_exceeded',
      httpStatus: 429
    });
  }
  if (/overloaded|capacity|\b503\b|\b529\b/iu.test(diagnosticText)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_MODEL_BUSY',
      serviceCode: 'server_overloaded',
      httpStatus: 503
    });
  }
  if (/not\s+logged\s+in|unauthenticated|authentication[_\s-]*error|invalid[_\s-]*api[_\s-]*key|please\s+run\s+claude\s+login/iu.test(diagnosticText)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_TURN_FAILED',
      serviceCode: 'authentication_error',
      httpStatus: 401
    });
  }
  return new CodexTurnFailure({ threadId, turnId, code: 'CODEX_TURN_FAILED' });
}

function stageImagesIntoTempDir(
  imagePaths: readonly string[] | undefined,
  turnTempDir: string
): string[] {
  const staged: string[] = [];
  for (let idx = 0; idx < (imagePaths ?? []).length; idx += 1) {
    const rawPath = imagePaths![idx]!;
    if (existsSync(rawPath)) {
      const target = join(turnTempDir, `page-${idx}${extname(rawPath) || '.png'}`);
      copyFileSync(rawPath, target);
      staged.push(target);
    } else {
      staged.push(rawPath);
    }
  }
  return staged;
}

function buildCliStructuredPrompt(
  prompt: string,
  stagedImagePaths: readonly string[],
  outputSchema: Record<string, unknown>,
  includeInlineSchema: boolean,
  allowWebSearch: boolean
): string {
  const rules: string[] = [
    '【订阅 CLI 安全只读执行约束】',
    '- 严禁创建、修改或删除任何本地文件，严禁执行任何终端命令。',
    '- 所有说明文字务必精炼准确，不要输出无关铺陈。'
  ];
  if (stagedImagePaths.length > 0) {
    rules.push(
      `- 本次任务提供 ${stagedImagePaths.length} 张报告原页图片文件，请仅使用只读文件查看能力按顺序阅读以下指定原页图片（严禁读取其他路径）：`,
      ...stagedImagePaths.map((p, idx) => `  [imageIndex=${idx}] ${p}`)
    );
  } else if (!allowWebSearch) {
    rules.push('- 本轮无需调用任何工具，请直接根据输入内容生成结构化 JSON。');
  }
  if (includeInlineSchema) {
    rules.push(
      '- 请仅输出一个严格符合以下 JSON Schema 的合法 JSON 对象（不要输出额外说明）：',
      JSON.stringify(outputSchema)
    );
  }
  return `${rules.join('\n')}\n\n${prompt}`;
}

export async function runCliSubscriptionTurn(
  input: CliSubscriptionTurnInput
): Promise<CliSubscriptionTurnResult> {
  const executable = input.executable || resolveCliExecutable(input.provider);
  if (!executable || (!input.spawnProcess && !existsSync(executable))) {
    throw new Error('CODEX_RUNTIME_UNAVAILABLE');
  }

  const prefix = input.provider === 'claude_code' ? 'claude' : 'gemini';
  const turnId = `${prefix}-turn-${randomUUID()}`;
  const defaultThreadId = `${prefix}-thread-${randomUUID()}`;
  const turnTempDir = join(input.workingDirectory, turnId);
  mkdirSync(turnTempDir, { recursive: true, mode: 0o700 });

  const stagedImages = stageImagesIntoTempDir(input.imagePaths, turnTempDir);
  const modelId = resolveEffectiveModelId(input.aiPreferences);
  const timeoutMs = input.timeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS;
  const serializedSchema = JSON.stringify(input.outputSchema);
  // Windows 命令行上限约 8191 字符；超大 Schema 走 stdin 内联以保证跨平台 100% 稳定
  const canPassInlineSchemaArg =
    input.provider === 'claude_code' &&
    (process.platform !== 'win32' || serializedSchema.length <= 4_500) &&
    serializedSchema.length <= 32_000;

  const fullPrompt = buildCliStructuredPrompt(
    input.prompt,
    stagedImages,
    input.outputSchema,
    !canPassInlineSchemaArg,
    input.allowWebSearch === true
  );

  const disallowedTools: string[] = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
  if (!input.allowWebSearch) {
    disallowedTools.push('WebFetch', 'WebSearch');
  }
  if (stagedImages.length === 0) {
    disallowedTools.push('Read', 'Glob', 'Grep');
  }

  const args: string[] =
    input.provider === 'claude_code'
      ? [
          '-p',
          '--output-format',
          'json',
          '--no-session-persistence',
          '--disable-slash-commands',
          '--model',
          modelId,
          '--effort',
          input.aiPreferences.reasoningEffort === 'xhigh' || input.aiPreferences.reasoningEffort === 'max'
            ? 'high'
            : input.aiPreferences.reasoningEffort,
          '--disallowedTools',
          disallowedTools.join(' '),
          ...(stagedImages.length > 0 ? ['--allowedTools', 'Read', '--add-dir', turnTempDir] : []),
          ...(canPassInlineSchemaArg ? ['--json-schema', serializedSchema] : [])
        ]
      : [
          '-p',
          '请严格按照标准输入中的要求与 JSON Schema 返回单个合法 JSON 对象。',
          '-o',
          'json',
          '-m',
          modelId,
          '--approval-mode',
          'plan',
          ...(stagedImages.length > 0 ? ['--include-directories', turnTempDir] : [])
        ];

  const meta = CLI_META[input.provider];
  const safeEnv = buildCrossPlatformSafeEnv(process.env, {
    extraAllowlist: meta.extraAllowlist,
    ...(input.proxyEnv ? { proxyEnv: input.proxyEnv } : {})
  });
  const spawner = input.spawnProcess ?? spawnCrossPlatformCli;

  return new Promise<CliSubscriptionTurnResult>((resolve, reject) => {
    const cleanupWorkspace = () => {
      try {
        rmSync(turnTempDir, { recursive: true, force: true });
      } catch {
        // 忽略清理异常
      }
    };

    if (input.signal?.aborted) {
      cleanupWorkspace();
      const reason = input.signal.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
      return;
    }

    const child = spawner({
      executable,
      args,
      cwd: turnTempDir,
      env: safeEnv
    });

    child.stdin?.on('error', () => {
      // 忽略子进程提前关闭管道
    });
    child.stdin?.end(fullPrompt, 'utf8');

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2_000);
      forceKillTimer.unref?.();
    };

    const cleanup = () => {
      clearTimeout(wallTimer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      input.signal?.removeEventListener('abort', onAbort);
      cleanupWorkspace();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild();
      const reason = input.signal?.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
    };

    const wallTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild();
      reject(new Error('CODEX_TURN_TIMEOUT'));
    }, timeoutMs + 5_000);

    input.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CodexTurnFailure({ code: 'CODEX_RUNTIME_EXITED', threadId: defaultThreadId, turnId }));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

      if (code !== 0 && !stdout) {
        reject(classifyCliFailure(stderr, defaultThreadId, turnId));
        return;
      }

      try {
        const envelopeParsed = JSON.parse(stdout) as unknown;
        if (isJsonRecord(envelopeParsed)) {
          if (envelopeParsed.is_error === true) {
            const errMsg = typeof envelopeParsed.result === 'string' ? envelopeParsed.result : stderr;
            reject(classifyCliFailure(`${errMsg}\n${stderr}`, defaultThreadId, turnId));
            return;
          }

          const rawSessionId =
            typeof envelopeParsed.session_id === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/u.test(envelopeParsed.session_id)
              ? envelopeParsed.session_id
              : defaultThreadId;

          let parsedOutput: Record<string, unknown>;
          if (isJsonRecord(envelopeParsed.structured_output)) {
            parsedOutput = envelopeParsed.structured_output;
          } else if (typeof envelopeParsed.result === 'string') {
            parsedOutput = extractStrictJsonObject(envelopeParsed.result);
          } else if (typeof envelopeParsed.response === 'string') {
            parsedOutput = extractStrictJsonObject(envelopeParsed.response);
          } else {
            parsedOutput = envelopeParsed;
          }

          const usage = isJsonRecord(envelopeParsed.usage) ? envelopeParsed.usage : null;
          const inputTokens =
            typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens)
              ? usage.input_tokens
              : null;
          const outputTokens =
            typeof usage?.output_tokens === 'number' && Number.isFinite(usage.output_tokens)
              ? usage.output_tokens
              : null;
          const cachedInputTokens =
            typeof usage?.cache_read_input_tokens === 'number' && Number.isFinite(usage.cache_read_input_tokens)
              ? usage.cache_read_input_tokens
              : inputTokens !== null && outputTokens !== null
                ? 0
                : null;

          resolve({
            threadId: rawSessionId,
            turnId,
            rawOutput: JSON.stringify(parsedOutput),
            parsedOutput,
            inputTokens,
            outputTokens,
            cachedInputTokens
          });
          return;
        }
      } catch {
        // 若 stdout 含前置日志行，尝试用严格 JSON 提取器兜底
      }

      if (code !== 0) {
        reject(classifyCliFailure(`${stderr}\n${stdout}`, defaultThreadId, turnId));
        return;
      }

      try {
        const extracted = extractStrictJsonObject(stdout);
        resolve({
          threadId: defaultThreadId,
          turnId,
          rawOutput: JSON.stringify(extracted),
          parsedOutput: extracted,
          inputTokens: null,
          outputTokens: null,
          cachedInputTokens: null
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error('CODEX_STRUCTURED_OUTPUT_INVALID'));
      }
    });
  });
}
