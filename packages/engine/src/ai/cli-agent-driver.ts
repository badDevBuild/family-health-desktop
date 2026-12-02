import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { accessSync, constants as fsConstants, readdirSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import {
  AI_CLI_PROVIDER_PRESETS,
  findCliProviderPreset,
  type AiCliProviderPreset,
  type V4CliProviderId,
  type V4DetectedCliView
} from '@contracts';
import { z } from 'zod';
import { parseStructuredJson } from '../contracts.js';
import {
  ModelError,
  type ConnectionCheckResult,
  type ModelClient,
  type ModelErrorCode,
  type ModelImageInput,
  type ModelTimeouts,
  type StructuredRequest,
  type StructuredResponse
} from './model-client.js';

const DEFAULT_CLI_TOTAL_MS = 300_000;
const DEFAULT_CHECK_CONNECTION_MS = 45_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const PROBE_CACHE_TTL_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // 16 MiB 防失控输出占满内存

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

export interface CliProbeResult {
  ok: boolean;
  version: string | null;
  exitCode: number | null;
  errorMessage?: string;
}

export type CliProbeFn = (
  executablePath: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number }
) => Promise<CliProbeResult>;

export type CliSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio
) => ChildProcessWithoutNullStreams;

export interface BuildEnvOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  readdirSyncImpl?: (dirPath: string) => string[];
}

export interface FileStatLike {
  isFile(): boolean;
  mode: number;
}

export interface ValidatePathOptions {
  platform?: NodeJS.Platform;
  statSyncImpl?: (targetPath: string) => FileStatLike;
  accessSyncImpl?: (targetPath: string, mode?: number) => void;
}

export interface ResolveCliOptions extends BuildEnvOptions, ValidatePathOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  forceRefresh?: boolean;
  probeTimeoutMs?: number;
  probeImpl?: CliProbeFn;
}

export interface ResolvedCliExecutable {
  cliId: V4CliProviderId;
  commandName: string;
  installed: boolean;
  executablePath: string | null;
  version: string | null;
  diagnostic: string | null;
  skippedCandidates: ReadonlyArray<{ path: string; reason: string }>;
}

export interface CliCommandSpec {
  args: string[];
  stdinText: string | null;
  outFile: string | null;
}

export interface CliAgentClientConfig {
  cliId: V4CliProviderId;
  model?: string;
  executablePath?: string | null;
  recipient?: string;
  defaultConcurrency?: number;
  defaultTimeouts?: ModelTimeouts;
  spawnImpl?: CliSpawnFn;
  probeImpl?: CliProbeFn;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  killGraceMs?: number;
  resolveOptions?: ResolveCliOptions;
}

interface ProbeCacheEntry {
  expiresAt: number;
  result: CliProbeResult;
}

const probeCache = new Map<string, ProbeCacheEntry>();

/** 清空 CLI 版本探测缓存（供测试隔离或用户主动刷新时使用） */
export function clearCliProbeCache(): void {
  probeCache.clear();
}

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '');
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1] ?? '', 10);
  const minor = Number.parseInt(match[2] ?? '', 10);
  const patch = Number.parseInt(match[3] ?? '', 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return [major, minor, patch];
}

function findLatestNvmNodeBin(
  homeDir: string,
  readdirImpl: (dirPath: string) => string[]
): string | null {
  const versionsDir = posix.join(homeDir, '.nvm', 'versions', 'node');
  let entries: string[];
  try {
    entries = readdirImpl(versionsDir);
  } catch {
    return null;
  }
  const parsed = entries
    .map((entry) => ({ entry, tuple: parseSemverTuple(entry) }))
    .filter((item): item is { entry: string; tuple: [number, number, number] } => item.tuple !== null);

  if (parsed.length === 0) return null;

  parsed.sort((a, b) => {
    if (b.tuple[0] !== a.tuple[0]) return b.tuple[0] - a.tuple[0];
    if (b.tuple[1] !== a.tuple[1]) return b.tuple[1] - a.tuple[1];
    return b.tuple[2] - a.tuple[2];
  });

  const latest = parsed[0];
  return latest ? posix.join(versionsDir, latest.entry, 'bin') : null;
}

function readExistingPathEntries(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): { existingKey: string | null; entries: string[] } {
  const delimiter = platform === 'win32' ? ';' : ':';
  let existingKey: string | null = null;
  let rawPath = '';

  if (platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') {
        existingKey = key;
        rawPath = env[key] ?? '';
        break;
      }
    }
  } else if (typeof env.PATH === 'string') {
    existingKey = 'PATH';
    rawPath = env.PATH;
  }

  const entries = rawPath
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  return { existingKey, entries };
}

/** 构造跨平台补全 PATH 的 CLI 运行环境（不硬编码任何真实用户名） */
export function buildAugmentedCliEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: BuildEnvOptions
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? homedir();
  const readdirImpl = options?.readdirSyncImpl ?? ((dirPath: string) => readdirSync(dirPath));
  const delimiter = platform === 'win32' ? ';' : ':';

  const result: NodeJS.ProcessEnv = { ...baseEnv };
  const { existingKey, entries } = readExistingPathEntries(baseEnv, platform);

  const extraDirs: string[] = [];
  if (platform === 'win32') {
    const userProfile = baseEnv.USERPROFILE?.trim() || homeDir;
    const appData = baseEnv.APPDATA?.trim() || win32.join(userProfile, 'AppData', 'Roaming');
    extraDirs.push(
      win32.join(appData, 'npm'),
      win32.join(userProfile, '.local', 'bin'),
      win32.join(userProfile, '.bun', 'bin'),
      win32.join(userProfile, '.volta', 'bin'),
      win32.join(userProfile, '.opencode', 'bin')
    );
  } else {
    extraDirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      posix.join(homeDir, '.local', 'bin'),
      posix.join(homeDir, '.npm-global', 'bin'),
      posix.join(homeDir, '.bun', 'bin'),
      posix.join(homeDir, '.volta', 'bin'),
      posix.join(homeDir, '.opencode', 'bin'),
      posix.join(homeDir, '.asdf', 'shims'),
      posix.join(homeDir, '.mise', 'shims')
    );
    const nvmBin = findLatestNvmNodeBin(homeDir, readdirImpl);
    if (nvmBin) {
      extraDirs.push(nvmBin);
    }
  }

  const merged: string[] = [];
  const seen = new Set<string>();
  const addEntry = (dir: string) => {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(trimmed);
  };

  for (const dir of entries) addEntry(dir);
  for (const dir of extraDirs) addEntry(dir);

  if (existingKey && existingKey !== 'PATH') {
    delete result[existingKey];
  }
  result.PATH = merged.join(delimiter);
  return result;
}

/** 校验可执行文件路径是否为常规可执行文件（拒绝空路径、目录与不可执行文件） */
export function validateCliExecutablePath(
  targetPath: string,
  options?: ValidatePathOptions
): { valid: true; normalizedPath: string } | { valid: false; reason: string } {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    return { valid: false, reason: '自定义可执行文件路径不能为空' };
  }
  if (trimmed.includes('\0')) {
    return { valid: false, reason: '可执行文件路径包含非法空字符' };
  }

  const platform = options?.platform ?? process.platform;
  const statFn = options?.statSyncImpl ?? ((p: string) => statSync(p));
  const useCustomStatOnly = Boolean(options?.statSyncImpl) && !options?.accessSyncImpl;
  const accessFn = options?.accessSyncImpl ?? ((p: string, mode?: number) => accessSync(p, mode));

  let info: FileStatLike;
  try {
    info = statFn(trimmed);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return { valid: false, reason: `指定的路径不存在：${trimmed}` };
    }
    if (code === 'EACCES') {
      return { valid: false, reason: `无权限访问指定路径：${trimmed}` };
    }
    return { valid: false, reason: `无法读取指定路径状态：${trimmed}` };
  }

  if (!info.isFile()) {
    return { valid: false, reason: `可执行路径必须是常规文件，不能是目录：${trimmed}` };
  }

  if (platform !== 'win32') {
    const hasExecBit = (info.mode & 0o111) !== 0;
    if (!hasExecBit) {
      return { valid: false, reason: `指定文件缺少可执行权限：${trimmed}` };
    }
    if (!useCustomStatOnly) {
      try {
        accessFn(trimmed, fsConstants.X_OK);
      } catch {
        return { valid: false, reason: `当前用户对该文件没有可执行权限：${trimmed}` };
      }
    }
  }

  return { valid: true, normalizedPath: trimmed };
}

function extractVersionString(stdout: string, stderr: string): string | null {
  const combined = `${stripAnsi(stdout)}\n${stripAnsi(stderr)}`;
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    const semver = SEMVER_RE.exec(line);
    if (semver?.[1]) {
      return semver[1];
    }
  }
  const first = lines[0];
  return first ? first.slice(0, 48) : null;
}

/** 默认轻量探测：以 shell:false 运行 `<candidate> --version`，超时按 SIGTERM -> SIGKILL 终止 */
async function defaultProbeExecutable(
  executablePath: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number }
): Promise<CliProbeResult> {
  return new Promise<CliProbeResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: CliProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executablePath, [...args], {
        shell: false,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (error) {
      finish({
        ok: false,
        version: null,
        exitCode: null,
        errorMessage: error instanceof Error ? error.message : '无法启动候选程序'
      });
      return;
    }

    child.stdin.on('error', () => {
      // 忽略早退导致的 EPIPE
    });
    child.stdin.end();

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 16_384) {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 16_384) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已退出
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出进程
        }
      }, 1_000);
    }, options.timeoutMs);

    child.on('error', (err) => {
      finish({
        ok: false,
        version: null,
        exitCode: null,
        errorMessage: err.message
      });
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish({
          ok: false,
          version: null,
          exitCode: code,
          errorMessage: '版本探测超时'
        });
        return;
      }
      if (code === 0) {
        finish({
          ok: true,
          version: extractVersionString(stdout, stderr),
          exitCode: 0
        });
      } else {
        const reason = stripAnsi(stderr || stdout).trim().split(/\r?\n/)[0]?.slice(0, 120) || `退出码 ${String(code)}`;
        finish({
          ok: false,
          version: null,
          exitCode: code,
          errorMessage: reason
        });
      }
    });
  });
}

async function runCachedProbe(
  candidatePath: string,
  env: NodeJS.ProcessEnv,
  options?: ResolveCliOptions
): Promise<CliProbeResult> {
  const now = Date.now();
  const forceRefresh = options?.forceRefresh ?? false;
  if (!forceRefresh) {
    const cached = probeCache.get(candidatePath);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  const probeFn = options?.probeImpl ?? defaultProbeExecutable;
  const timeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const result = await probeFn(candidatePath, ['--version'], { env, timeoutMs });
  probeCache.set(candidatePath, {
    expiresAt: now + PROBE_CACHE_TTL_MS,
    result
  });
  return result;
}

function getStandardExtraCandidates(
  cliId: V4CliProviderId,
  commandName: string,
  platform: NodeJS.Platform,
  homeDir: string
): string[] {
  if (platform === 'win32') {
    const localAppData = win32.join(homeDir, 'AppData', 'Local');
    const extras: string[] = [];
    if (cliId === 'antigravity') {
      extras.push(win32.join(localAppData, 'Programs', 'Antigravity', 'bin', `${commandName}.exe`));
      extras.push(win32.join(localAppData, 'Programs', 'Antigravity', 'bin', `${commandName}.cmd`));
    }
    return extras;
  }

  const extras: string[] = [
    posix.join('/opt/homebrew/bin', commandName),
    posix.join('/usr/local/bin', commandName),
    posix.join(homeDir, '.local', 'bin', commandName),
    posix.join(homeDir, '.npm-global', 'bin', commandName),
    posix.join(homeDir, '.bun', 'bin', commandName),
    posix.join(homeDir, '.volta', 'bin', commandName),
    posix.join(homeDir, '.opencode', 'bin', commandName)
  ];

  if (cliId === 'antigravity') {
    extras.push(
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      posix.join(homeDir, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'),
      posix.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy')
    );
  } else if (cliId === 'claude') {
    extras.push(posix.join(homeDir, '.claude', 'local', 'claude'));
  } else if (cliId === 'kimi') {
    extras.push(posix.join(homeDir, '.kimi', 'bin', 'kimi'));
  }

  return extras;
}

function expandCommandCandidatesInDir(
  dir: string,
  commandName: string,
  platform: NodeJS.Platform
): string[] {
  if (platform === 'win32') {
    return [
      win32.join(dir, `${commandName}.exe`),
      win32.join(dir, `${commandName}.cmd`),
      win32.join(dir, `${commandName}.bat`),
      win32.join(dir, commandName)
    ];
  }
  return [posix.join(dir, commandName)];
}

/**
 * 解析并探测本机 CLI 可执行路径：
 * 1. 若传入 customPath：严格校验常规文件与可执行权限并探测，失败时返回明确诊断
 * 2. 未传入 customPath：按 augmented PATH -> 标准候选路径 -> ./node_modules/.bin/<cmd> 依次探测，自动跳过损坏候选
 */
export async function resolveCliExecutable(
  cliId: V4CliProviderId,
  customPath?: string | null,
  options?: ResolveCliOptions
): Promise<ResolvedCliExecutable> {
  const preset = findCliProviderPreset(cliId);
  if (!preset) {
    return {
      cliId,
      commandName: cliId,
      installed: false,
      executablePath: null,
      version: null,
      diagnostic: `不支持的本机 CLI 标识：${cliId}`,
      skippedCandidates: []
    };
  }

  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? homedir();
  const cwd = options?.cwd ?? process.cwd();
  const augmentedEnv = buildAugmentedCliEnv(options?.env ?? process.env, {
    platform,
    homeDir,
    ...(options?.readdirSyncImpl ? { readdirSyncImpl: options.readdirSyncImpl } : {})
  });
  const validateOpts: ValidatePathOptions = {
    platform,
    ...(options?.statSyncImpl ? { statSyncImpl: options.statSyncImpl } : {}),
    ...(options?.accessSyncImpl ? { accessSyncImpl: options.accessSyncImpl } : {})
  };

  // 若显式指定了自定义可执行路径，严格校验且不静默回退，避免掩盖用户配置错误
  if (customPath !== undefined && customPath !== null) {
    const check = validateCliExecutablePath(customPath, validateOpts);
    if (!check.valid) {
      return {
        cliId,
        commandName: preset.commandName,
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: check.reason,
        skippedCandidates: []
      };
    }
    const probe = await runCachedProbe(check.normalizedPath, augmentedEnv, options);
    if (probe.ok) {
      return {
        cliId,
        commandName: preset.commandName,
        installed: true,
        executablePath: check.normalizedPath,
        version: probe.version,
        diagnostic: null,
        skippedCandidates: []
      };
    }
    return {
      cliId,
      commandName: preset.commandName,
      installed: false,
      executablePath: null,
      version: null,
      diagnostic: `自定义可执行文件探测失败（${probe.errorMessage ?? `退出码 ${String(probe.exitCode)}`}）：${check.normalizedPath}`,
      skippedCandidates: [{ path: check.normalizedPath, reason: probe.errorMessage ?? '探测失败' }]
    };
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidatePath: string) => {
    const normalized = platform === 'win32' ? win32.normalize(candidatePath) : posix.normalize(candidatePath);
    const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(normalized);
  };

  // 1) augmented PATH 逐目录搜索
  const { entries: pathDirs } = readExistingPathEntries(augmentedEnv, platform);
  for (const dir of pathDirs) {
    for (const candidate of expandCommandCandidatesInDir(dir, preset.commandName, platform)) {
      addCandidate(candidate);
    }
  }

  // 2) 常见标准安装路径
  for (const extra of getStandardExtraCandidates(cliId, preset.commandName, platform, homeDir)) {
    addCandidate(extra);
  }

  // 3) 当前工程 ./node_modules/.bin/<cmd> 兜底
  const localBinDir = platform === 'win32'
    ? win32.join(cwd, 'node_modules', '.bin')
    : posix.join(cwd, 'node_modules', '.bin');
  for (const candidate of expandCommandCandidatesInDir(localBinDir, preset.commandName, platform)) {
    addCandidate(candidate);
  }

  const skippedCandidates: Array<{ path: string; reason: string }> = [];

  for (const candidate of candidates) {
    const check = validateCliExecutablePath(candidate, validateOpts);
    if (!check.valid) continue;

    const probe = await runCachedProbe(check.normalizedPath, augmentedEnv, options);
    if (probe.ok) {
      return {
        cliId,
        commandName: preset.commandName,
        installed: true,
        executablePath: check.normalizedPath,
        version: probe.version,
        diagnostic: null,
        skippedCandidates
      };
    }

    skippedCandidates.push({
      path: check.normalizedPath,
      reason: probe.errorMessage ?? `退出码 ${String(probe.exitCode)}`
    });
  }

  const diagnostic = skippedCandidates.length > 0
    ? `检测到 ${preset.commandName} 候选文件但无法正常运行（${skippedCandidates[0]?.reason ?? '版本探测失败'}），请重新安装：${preset.installHint}`
    : null;

  return {
    cliId,
    commandName: preset.commandName,
    installed: false,
    executablePath: null,
    version: null,
    diagnostic,
    skippedCandidates
  };
}

/** 并发探测全部 9 款本机订阅 Agent CLI 的安装与可用状态 */
export async function detectInstalledClis(
  options?: ResolveCliOptions
): Promise<V4DetectedCliView[]> {
  const results = await Promise.all(
    AI_CLI_PROVIDER_PRESETS.map(async (preset): Promise<V4DetectedCliView> => {
      const resolved = await resolveCliExecutable(preset.id, undefined, options);
      return {
        id: preset.id,
        label: preset.label,
        installed: resolved.installed,
        executablePath: resolved.executablePath,
        version: resolved.version,
        diagnostic: resolved.diagnostic
      };
    })
  );
  return results;
}

function buildCombinedPrompt(
  systemPrompt: string,
  userPrompt: string,
  stagedPaths: readonly string[],
  includeImagePaths: boolean
): string {
  const parts: string[] = [];
  if (systemPrompt.trim()) {
    parts.push(`[系统指令]\n${systemPrompt.trim()}`);
  }
  parts.push(userPrompt.trim());
  if (includeImagePaths && stagedPaths.length > 0) {
    const list = stagedPaths.map((filePath, index) => `- 第 ${index + 1} 张图片：${filePath}`).join('\n');
    parts.push(`[本批待读取图片路径（仅限读取以下文件）]\n${list}`);
  }
  return parts.join('\n\n');
}

function appendStagedPathsToUserPrompt(userPrompt: string, stagedPaths: readonly string[]): string {
  if (stagedPaths.length === 0) return userPrompt;
  const list = stagedPaths.map((filePath, index) => `- 第 ${index + 1} 张图片：${filePath}`).join('\n');
  return `${userPrompt.trim()}\n\n[本批待读取图片路径（仅限读取以下文件）]\n${list}`;
}

/** 为 9 款 CLI 精确构造命令参数、stdin 文本与独立输出文件路径 */
export function buildCliCommandSpec(params: {
  cliId: V4CliProviderId;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  tempWorkDir: string;
  stagedPaths: readonly string[];
  totalMs: number;
  outFile?: string;
}): CliCommandSpec {
  const model = params.model.trim();
  const staged = params.stagedPaths;
  const timeoutSec = Math.max(1, Math.ceil(params.totalMs / 1_000));

  switch (params.cliId) {
    case 'codex': {
      const outFile = params.outFile ?? join(params.tempWorkDir, 'codex-last-message.txt');
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, false);
      const imageFlags = staged.flatMap((filePath) => ['-i', filePath]);
      return {
        args: [
          'exec',
          '--sandbox',
          'read-only',
          '--ephemeral',
          '--skip-git-repo-check',
          '--color',
          'never',
          '-C',
          params.tempWorkDir,
          '-o',
          outFile,
          ...(model ? ['-m', model] : []),
          ...imageFlags,
          '-'
        ],
        stdinText: combinedPrompt,
        outFile
      };
    }

    case 'antigravity': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      const args: string[] = [
        '-p',
        combinedPrompt,
        '--output-format',
        'json',
        '--disable-slash-commands',
        '--print-timeout',
        `${timeoutSec}s`
      ];
      if (staged.length > 0) {
        args.push(
          '--add-dir',
          params.tempWorkDir,
          '--mode',
          'accept-edits',
          '--dangerously-skip-permissions',
          '--sandbox'
        );
      }
      if (model) {
        args.push('--model', model);
      }
      return { args, stdinText: null, outFile: null };
    }

    case 'claude': {
      const args: string[] = [
        '-p',
        '--output-format',
        'json',
        '--no-session-persistence',
        '--disable-slash-commands'
      ];
      if (staged.length > 0) {
        args.push(
          '--tools',
          'Read',
          '--allowedTools',
          'Read',
          '--permission-mode',
          'bypassPermissions',
          '--add-dir',
          params.tempWorkDir
        );
      } else {
        args.push('--tools', '');
      }
      args.push('--system-prompt', params.systemPrompt);
      if (model) {
        args.push('--model', model);
      }
      return {
        args,
        stdinText: appendStagedPathsToUserPrompt(params.userPrompt, staged),
        outFile: null
      };
    }

    case 'gemini': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '-p',
          combinedPrompt,
          '-o',
          'json',
          '--approval-mode',
          'plan',
          ...(staged.length > 0 ? ['--include-directories', params.tempWorkDir] : []),
          ...(model ? ['-m', model] : [])
        ],
        stdinText: null,
        outFile: null
      };
    }

    case 'qwen': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '-p',
          combinedPrompt,
          '-o',
          'json',
          ...(model ? ['-m', model] : [])
        ],
        stdinText: null,
        outFile: null
      };
    }

    case 'kimi': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '--print',
          '--output-format',
          'text',
          '-p',
          combinedPrompt,
          ...(model ? ['-m', model] : [])
        ],
        stdinText: null,
        outFile: null
      };
    }

    case 'opencode': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, false);
      const fileFlags = staged.flatMap((filePath) => ['-f', filePath]);
      return {
        args: [
          'run',
          '--format',
          'json',
          ...(model ? ['-m', model] : []),
          ...fileFlags,
          combinedPrompt
        ],
        stdinText: null,
        outFile: null
      };
    }

    case 'iflow': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '-p',
          combinedPrompt,
          ...(model ? ['-m', model] : [])
        ],
        stdinText: null,
        outFile: null
      };
    }

    case 'codebuddy': {
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '-p',
          combinedPrompt,
          '--output-format',
          'json',
          ...(model ? ['-m', model] : [])
        ],
        stdinText: null,
        outFile: null
      };
    }
  }
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) break;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripAnsi(raw).trim();
  if (!cleaned) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 尝试跳过前后日志行，定位末尾平衡 JSON 外壳
  }
  const candidates = extractBalancedJsonObjects(cleaned);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function extractUsageFromEnvelope(envelope: Record<string, unknown>): {
  inputTokens: number | null;
  outputTokens: number | null;
} {
  const usage = envelope.usage;
  if (!usage || typeof usage !== 'object') {
    return { inputTokens: null, outputTokens: null };
  }
  const u = usage as Record<string, unknown>;
  const inputRaw = u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokenCount;
  const outputRaw = u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.candidatesTokenCount;
  return {
    inputTokens: typeof inputRaw === 'number' && Number.isFinite(inputRaw) ? inputRaw : null,
    outputTokens: typeof outputRaw === 'number' && Number.isFinite(outputRaw) ? outputRaw : null
  };
}

function coerceEnvelopeFieldToText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return null;
}

function extractRetryAfterMsFromText(text: string): number | undefined {
  const match = /(?:retry[- ]?after|try again in|wait)\s*:?\s*(\d+)\s*(?:s|sec|seconds|秒)?/i.exec(text);
  if (!match?.[1]) return undefined;
  const seconds = Number.parseInt(match[1], 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(seconds * 1_000, 120_000);
}

/** 将 CLI 异常退出、stderr 文本或错误外壳统一映射为 7 类 ModelError */
export function classifyCliFailure(params: {
  preset: AiCliProviderPreset;
  rawText: string;
  exitCode?: number | null;
  timedOut?: boolean;
  spawnErrorCode?: string | undefined;
  fallbackCode?: ModelErrorCode;
  httpCallsMade?: number;
  cause?: unknown;
}): ModelError {
  const { preset, rawText, timedOut, spawnErrorCode, httpCallsMade, cause } = params;
  const cleaned = stripAnsi(rawText);
  const lower = cleaned.toLowerCase();

  if (timedOut) {
    return new ModelError({
      code: 'timeout',
      retryable: true,
      safeMessage: `${preset.label} 单次调用超时，可重试或自动拆小页组`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  if (spawnErrorCode === 'ENOENT' || spawnErrorCode === 'EACCES') {
    return new ModelError({
      code: 'fatal',
      retryable: false,
      safeMessage: `无法启动 ${preset.label}（${preset.commandName}），请检查安装或权限：${preset.installHint}`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  // 1) 未登录 / 鉴权失败
  if (
    /\b(?:401|403)\b/.test(lower)
    || /(?:not logged in|please log ?in|login required|authentication|unauthenticated|unauthorized|invalid[_ ]?api[_ ]?key|token expired|session expired|missing credentials|oauth|auth failed|codex login|claude auth login|请先登录|尚未登录|未登录|认证失败|登录已过期|鉴权失败)/.test(lower)
  ) {
    return new ModelError({
      code: 'auth_failed',
      retryable: false,
      safeMessage: `${preset.label} 尚未登录或凭证已失效，请${preset.loginHint}`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  // 2) 限流 / 订阅额度耗尽
  if (
    /\b429\b/.test(lower)
    || /(?:rate[- _]?limit|too many requests|quota exceeded|resource[_ ]exhausted|usage limit|limit reached|insufficient[_ ]quota|credit balance|capacity exhausted|额度已用完|请求过于频繁|触发限流|配额不足)/.test(lower)
  ) {
    const retryAfterMs = extractRetryAfterMsFromText(cleaned);
    return new ModelError({
      code: 'rate_limited',
      retryable: true,
      safeMessage: `${preset.label} 当前触发限流或额度耗尽，请稍后重试`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  // 3) 上下文超限
  if (
    /\b413\b/.test(lower)
    || /(?:context length|context_length_exceeded|maximum context|too many tokens|prompt is too long|input too long|request too large|payload too large|token limit)/.test(lower)
  ) {
    return new ModelError({
      code: 'context_too_large',
      retryable: false,
      safeMessage: `${preset.label} 输入内容超出上下文长度限制，需自动拆小页组后重读`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  // 4) CLI 自身报告超时
  if (/(?:timed out|timeout|deadline[_ ]exceeded|etimedout|print-timeout)/.test(lower)) {
    return new ModelError({
      code: 'timeout',
      retryable: true,
      safeMessage: `${preset.label} 响应超时，可稍后重试`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  // 5) 服务端繁忙 / 网络波动
  if (
    /\b(?:502|503|504|529)\b/.test(lower)
    || /(?:overloaded|service unavailable|temporarily unavailable|bad gateway|econnreset|econnrefused|fetch failed|network error|upstream)/.test(lower)
  ) {
    return new ModelError({
      code: 'server_busy',
      retryable: true,
      safeMessage: `${preset.label} 远端服务繁忙或网络波动，将自动重试`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  // 6) 明显参数/模型配置错误
  if (/(?:unknown option|unrecognized option|invalid option|unknown model|model not found|invalid model|unsupported model)/.test(lower)) {
    return new ModelError({
      code: 'fatal',
      retryable: false,
      safeMessage: `${preset.label} 模型名或命令参数不受支持，请检查模型配置或升级 CLI`,
      ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
      cause
    });
  }

  const code = params.fallbackCode ?? 'server_busy';
  const retryable = code === 'server_busy' || code === 'timeout' || code === 'rate_limited';
  const exitHint = params.exitCode !== undefined && params.exitCode !== null ? `（退出码 ${params.exitCode}）` : '';
  return new ModelError({
    code,
    retryable,
    safeMessage: code === 'invalid_output'
      ? `${preset.label} 返回了无法解析的输出内容`
      : `${preset.label} 执行异常${exitHint}，请检查本机登录态或稍后重试`,
    ...(httpCallsMade !== undefined ? { httpCallsMade } : {}),
    cause
  });
}

export interface UnwrappedCliOutput {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** 按各 CLI 的输出协议剥离外壳并提取模型正文，必要时归一化外壳内嵌错误 */
export function unwrapCliOutput(params: {
  preset: AiCliProviderPreset;
  stdout: string;
  stderr: string;
  outFileContent?: string | null;
  httpCallsMade?: number;
}): UnwrappedCliOutput {
  const { preset, stdout, stderr, outFileContent, httpCallsMade } = params;
  const cleanStdout = stripAnsi(stdout).trim();

  switch (preset.id) {
    case 'codex': {
      const fromFile = outFileContent ? stripAnsi(outFileContent).trim() : '';
      const text = fromFile || cleanStdout;
      return { text, inputTokens: null, outputTokens: null };
    }

    case 'antigravity': {
      const envelope = tryParseJsonObject(cleanStdout);
      if (!envelope) {
        throw classifyCliFailure({
          preset,
          rawText: `${stdout}\n${stderr}`,
          fallbackCode: 'invalid_output',
          ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
        });
      }
      const status = typeof envelope.status === 'string' ? envelope.status.trim().toUpperCase() : '';
      if (status !== 'SUCCESS') {
        const errDetail = coerceEnvelopeFieldToText(envelope.error ?? envelope.message ?? envelope.reason) ?? `${stdout}\n${stderr}`;
        throw classifyCliFailure({
          preset,
          rawText: errDetail,
          fallbackCode: 'invalid_output',
          ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
        });
      }
      const text = coerceEnvelopeFieldToText(envelope.response);
      if (text === null) {
        throw new ModelError({
          code: 'invalid_output',
          retryable: false,
          safeMessage: `${preset.label} 返回的 JSON 外壳缺少 response 字段`,
          ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
        });
      }
      return { text, ...extractUsageFromEnvelope(envelope) };
    }

    case 'claude': {
      const envelope = tryParseJsonObject(cleanStdout);
      if (!envelope) {
        throw classifyCliFailure({
          preset,
          rawText: `${stdout}\n${stderr}`,
          fallbackCode: 'invalid_output',
          ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
        });
      }
      if (envelope.is_error === true) {
        const errDetail = coerceEnvelopeFieldToText(envelope.result ?? envelope.error ?? envelope.message) ?? `${stdout}\n${stderr}`;
        throw classifyCliFailure({
          preset,
          rawText: errDetail,
          fallbackCode: 'invalid_output',
          ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
        });
      }
      const text = coerceEnvelopeFieldToText(envelope.result);
      if (text === null) {
        throw new ModelError({
          code: 'invalid_output',
          retryable: false,
          safeMessage: `${preset.label} 返回的 JSON 外壳缺少 result 字段`,
          ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
        });
      }
      return { text, ...extractUsageFromEnvelope(envelope) };
    }

    case 'gemini': {
      const envelope = tryParseJsonObject(cleanStdout);
      if (envelope) {
        if (envelope.error) {
          const errDetail = coerceEnvelopeFieldToText(envelope.error) ?? `${stdout}\n${stderr}`;
          throw classifyCliFailure({
            preset,
            rawText: errDetail,
            fallbackCode: 'invalid_output',
            ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
          });
        }
        const extracted = coerceEnvelopeFieldToText(envelope.response);
        if (extracted !== null) {
          return { text: extracted, ...extractUsageFromEnvelope(envelope) };
        }
      }
      return { text: cleanStdout, inputTokens: null, outputTokens: null };
    }

    case 'qwen':
    case 'codebuddy': {
      const envelope = tryParseJsonObject(cleanStdout);
      if (envelope) {
        if (envelope.is_error === true || envelope.error) {
          const errDetail = coerceEnvelopeFieldToText(envelope.error ?? envelope.result ?? envelope.message) ?? `${stdout}\n${stderr}`;
          throw classifyCliFailure({
            preset,
            rawText: errDetail,
            fallbackCode: 'invalid_output',
            ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
          });
        }
        const extracted = coerceEnvelopeFieldToText(envelope.response ?? envelope.result);
        if (extracted !== null) {
          return { text: extracted, ...extractUsageFromEnvelope(envelope) };
        }
      }
      return { text: cleanStdout, inputTokens: null, outputTokens: null };
    }

    case 'opencode': {
      const lines = cleanStdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const textChunks: string[] = [];
      let parsedNdjsonLineCount = 0;

      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        let obj: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          obj = parsed as Record<string, unknown>;
          parsedNdjsonLineCount += 1;
        } catch {
          continue;
        }

        if (obj.type === 'error' || obj.error) {
          const errDetail = coerceEnvelopeFieldToText(obj.error ?? obj.message) ?? line;
          throw classifyCliFailure({
            preset,
            rawText: errDetail,
            fallbackCode: 'invalid_output',
            ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
          });
        }

        const part = obj.part;
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          textChunks.push((part as Record<string, unknown>).text as string);
        } else if (typeof obj.text === 'string') {
          textChunks.push(obj.text);
        } else if (typeof obj.delta === 'string') {
          textChunks.push(obj.delta);
        } else if (typeof obj.content === 'string') {
          textChunks.push(obj.content);
        } else if (typeof obj.response === 'string') {
          textChunks.push(obj.response);
        } else if (typeof obj.result === 'string') {
          textChunks.push(obj.result);
        }
      }

      if (parsedNdjsonLineCount > 0 && textChunks.length > 0) {
        return { text: textChunks.join(''), inputTokens: null, outputTokens: null };
      }
      return { text: cleanStdout, inputTokens: null, outputTokens: null };
    }

    case 'kimi':
    case 'iflow': {
      return { text: cleanStdout, inputTokens: null, outputTokens: null };
    }
  }
}

function extensionForMimeType(mimeType: ModelImageInput['mimeType']): string {
  switch (mimeType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
  }
}

async function stageImagesIntoIsolatedDir(
  tempWorkDir: string,
  images: readonly ModelImageInput[] | undefined
): Promise<string[]> {
  if (!images || images.length === 0) return [];
  const pagesDir = join(tempWorkDir, 'pages');
  await mkdir(pagesDir, { recursive: true, mode: 0o700 });

  const stagedPaths: string[] = [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!img) continue;
    try {
      const info = await stat(img.path);
      if (!info.isFile()) {
        throw new Error('NOT_A_FILE');
      }
    } catch (error) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: `待读取的报告图片不存在或不可访问（第 ${i + 1} 张）`,
        cause: error
      });
    }

    const indexLabel = String(i + 1).padStart(3, '0');
    const ext = extensionForMimeType(img.mimeType);
    const destPath = join(pagesDir, `page-${indexLabel}.${ext}`);
    await copyFile(img.path, destPath);
    try {
      await chmod(destPath, 0o600);
    } catch {
      // Windows 等非 POSIX 文件系统忽略 chmod
    }
    stagedPaths.push(destPath);
  }
  return stagedPaths;
}

/** 统一本机 9 款订阅 Agent CLI 驱动（实现 ModelClient，无 shell 注入、单次隔离临时目录） */
export class CliAgentModelClient implements ModelClient {
  readonly channelKey: string;
  readonly recipient: string;
  readonly modelId: string;
  readonly defaultConcurrency: number;

  private readonly config: CliAgentClientConfig;
  private readonly preset: AiCliProviderPreset;
  private readonly configuredModel: string;
  private readonly spawnImpl: CliSpawnFn;
  private readonly killGraceMs: number;

  constructor(config: CliAgentClientConfig) {
    const preset = findCliProviderPreset(config.cliId);
    if (!preset) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: `不支持的本机 CLI 渠道配置：${config.cliId}`
      });
    }
    const resolvedModel = config.model?.trim() ?? '';
    this.config = config;
    this.preset = preset;
    this.configuredModel = resolvedModel;
    this.channelKey = `cli_agent:${config.cliId}:${resolvedModel || 'default'}`;
    this.recipient = config.recipient?.trim() || preset.recipientLabel;
    this.modelId = resolvedModel || 'default';
    this.defaultConcurrency = config.defaultConcurrency ?? 1;
    this.spawnImpl = config.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    this.killGraceMs = config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  private async resolveExecutableOrThrow(httpCallsMade: number): Promise<ResolvedCliExecutable & { executablePath: string }> {
    const resolveOpts: ResolveCliOptions = {
      ...this.config.resolveOptions,
      ...(this.config.env ? { env: this.config.env } : {}),
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.config.probeImpl ? { probeImpl: this.config.probeImpl } : {})
    };
    const resolved = await resolveCliExecutable(this.preset.id, this.config.executablePath, resolveOpts);
    if (!resolved.installed || !resolved.executablePath) {
      const detail = resolved.diagnostic ?? `未检测到本机 ${this.preset.label}（${this.preset.commandName}），请先安装：${this.preset.installHint}`;
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: detail,
        httpCallsMade
      });
    }
    return { ...resolved, executablePath: resolved.executablePath };
  }

  private async spawnCliOnce(params: {
    execPath: string;
    spec: CliCommandSpec;
    tempWorkDir: string;
    augmentedEnv: NodeJS.ProcessEnv;
    totalMs: number;
    startAt: number;
    signal?: AbortSignal;
    onProgress?: (event: { receivedBytes: number; elapsedMs: number }) => void;
    httpCallsMade: number;
  }): Promise<UnwrappedCliOutput> {
    const {
      execPath,
      spec,
      tempWorkDir,
      augmentedEnv,
      totalMs,
      startAt,
      signal,
      onProgress,
      httpCallsMade
    } = params;

    if (signal?.aborted) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: '请求已被上层取消',
        httpCallsMade
      });
    }

    const rawResult = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
      aborted: boolean;
      spawnError: NodeJS.ErrnoException | null;
    }>((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stdout = '';
      let stderr = '';
      let receivedBytes = 0;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      let child: ChildProcessWithoutNullStreams;
      try {
        // 安全底线：严禁使用 shell: true，所有参数通过数组直传，cwd 限定在空隔离临时目录
        child = this.spawnImpl(execPath, spec.args, {
          shell: false,
          cwd: tempWorkDir,
          env: augmentedEnv,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        resolve({
          stdout: '',
          stderr: error instanceof Error ? error.message : '',
          exitCode: null,
          timedOut: false,
          aborted: false,
          spawnError: error as NodeJS.ErrnoException
        });
        return;
      }

      const terminateChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // 进程可能已退出
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // 忽略已退出进程
            }
          }, this.killGraceMs);
        }
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const totalTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, totalMs);

      const finish = (
        exitCode: number | null,
        spawnError: NodeJS.ErrnoException | null
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ stdout, stderr, exitCode, timedOut, aborted, spawnError });
      };

      child.stdin.on('error', () => {
        // 子进程提前退出时忽略 EPIPE
      });
      if (spec.stdinText !== null) {
        child.stdin.write(spec.stdinText, 'utf8');
      }
      child.stdin.end();

      child.stdout.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        receivedBytes += Buffer.byteLength(text, 'utf8');
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += text;
        }
        onProgress?.({ receivedBytes, elapsedMs: Date.now() - startAt });
      });

      child.stderr.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        receivedBytes += Buffer.byteLength(text, 'utf8');
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += text;
        }
        onProgress?.({ receivedBytes, elapsedMs: Date.now() - startAt });
      });

      child.on('error', (err) => {
        finish(null, err as NodeJS.ErrnoException);
      });

      child.on('close', (code) => {
        finish(code, null);
      });
    });

    if (rawResult.aborted || signal?.aborted) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: '请求已被取消',
        httpCallsMade
      });
    }

    if (rawResult.timedOut) {
      throw classifyCliFailure({
        preset: this.preset,
        rawText: rawResult.stderr || rawResult.stdout,
        timedOut: true,
        httpCallsMade
      });
    }

    if (rawResult.spawnError) {
      throw classifyCliFailure({
        preset: this.preset,
        rawText: rawResult.spawnError.message,
        spawnErrorCode: rawResult.spawnError.code,
        httpCallsMade,
        cause: rawResult.spawnError
      });
    }

    let outFileContent: string | null = null;
    if (spec.outFile) {
      try {
        outFileContent = await readFile(spec.outFile, 'utf8');
      } catch {
        outFileContent = null;
      }
    }

    if (rawResult.exitCode !== 0) {
      throw classifyCliFailure({
        preset: this.preset,
        rawText: `${rawResult.stderr}\n${rawResult.stdout}`,
        exitCode: rawResult.exitCode,
        httpCallsMade
      });
    }

    return unwrapCliOutput({
      preset: this.preset,
      stdout: rawResult.stdout,
      stderr: rawResult.stderr,
      outFileContent,
      httpCallsMade
    });
  }

  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    const startAt = Date.now();
    const effectiveModel = req.modelOverride?.trim() || this.configuredModel;
    const displayModelId = effectiveModel || 'default';
    let httpCallsMade = 0;

    req.beforeSend?.();
    if (req.signal?.aborted) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: '请求已被上层取消',
        httpCallsMade
      });
    }

    const resolved = await this.resolveExecutableOrThrow(httpCallsMade);
    const totalMs = req.timeouts?.totalMs ?? this.config.defaultTimeouts?.totalMs ?? DEFAULT_CLI_TOTAL_MS;
    const augmentedEnv = buildAugmentedCliEnv(
      this.config.env ?? this.config.resolveOptions?.env ?? process.env,
      {
        ...(this.config.resolveOptions?.platform ? { platform: this.config.resolveOptions.platform } : {}),
        ...(this.config.resolveOptions?.homeDir ? { homeDir: this.config.resolveOptions.homeDir } : {}),
        ...(this.config.resolveOptions?.readdirSyncImpl
          ? { readdirSyncImpl: this.config.resolveOptions.readdirSyncImpl }
          : {})
      }
    );

    const tempWorkDir = await mkdtemp(join(tmpdir(), 'fh-cli-'));
    try {
      try {
        await chmod(tempWorkDir, 0o700);
      } catch {
        // 非 POSIX 环境忽略 chmod
      }

      const stagedPaths = await stageImagesIntoIsolatedDir(tempWorkDir, req.images);

      const runAttempt = async (userPrompt: string, attemptIndex: number): Promise<UnwrappedCliOutput> => {
        if (req.signal?.aborted) {
          throw new ModelError({
            code: 'fatal',
            retryable: false,
            safeMessage: '请求已被上层取消',
            httpCallsMade
          });
        }
        req.beforeSend?.();
        httpCallsMade += 1;

        const outFile = this.preset.id === 'codex'
          ? join(tempWorkDir, `codex-out-${attemptIndex}.txt`)
          : undefined;
        const spec = buildCliCommandSpec({
          cliId: this.preset.id,
          model: effectiveModel,
          systemPrompt: req.systemPrompt,
          userPrompt,
          tempWorkDir,
          stagedPaths,
          totalMs,
          ...(outFile ? { outFile } : {})
        });

        return this.spawnCliOnce({
          execPath: resolved.executablePath,
          spec,
          tempWorkDir,
          augmentedEnv,
          totalMs,
          startAt,
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.onProgress ? { onProgress: req.onProgress } : {}),
          httpCallsMade
        });
      };

      const firstPass = await runAttempt(req.userPrompt, 1);
      try {
        const data = parseStructuredJson(firstPass.text, req.schema);
        return {
          data,
          modelId: displayModelId,
          latencyMs: Date.now() - startAt,
          httpCallsMade,
          usage: {
            inputTokens: firstPass.inputTokens,
            outputTokens: firstPass.outputTokens
          }
        };
      } catch (firstParseErr) {
        const errMsg = firstParseErr instanceof Error ? firstParseErr.message.slice(0, 160) : 'JSON 格式不符合约定';
        const repairPrompt = `${req.userPrompt}\n\n[格式修正提示] 上一次输出未能通过结构化校验（${errMsg}）。请严格只输出一个完整合法的 JSON 对象，不要夹带 Markdown、思考标签或注释。`;
        const secondPass = await runAttempt(repairPrompt, 2);
        try {
          const data = parseStructuredJson(secondPass.text, req.schema);
          return {
            data,
            modelId: displayModelId,
            latencyMs: Date.now() - startAt,
            httpCallsMade,
            usage: {
              inputTokens: secondPass.inputTokens ?? firstPass.inputTokens,
              outputTokens: secondPass.outputTokens ?? firstPass.outputTokens
            }
          };
        } catch (secondParseErr) {
          throw new ModelError({
            code: 'invalid_output',
            retryable: false,
            safeMessage: `${this.preset.label} 连续两次未返回符合结构的 JSON 数据`,
            httpCallsMade,
            cause: secondParseErr
          });
        }
      }
    } finally {
      await rm(tempWorkDir, { recursive: true, force: true });
    }
  }

  async checkConnection(signal?: AbortSignal): Promise<ConnectionCheckResult> {
    const startAt = Date.now();
    const PingSchema = z.object({ ok: z.boolean() });
    try {
      const res = await this.generateStructured({
        purpose: 'review',
        systemPrompt: '你是一个连通性测试助手。不要读取或修改任何本地文件，也不要执行命令，请只返回 {"ok": true}。',
        userPrompt: '返回 {"ok": true}',
        schema: PingSchema,
        timeouts: { totalMs: DEFAULT_CHECK_CONNECTION_MS },
        ...(signal ? { signal } : {})
      });
      return {
        ok: res.data.ok,
        latencyMs: Date.now() - startAt,
        recipient: this.recipient,
        modelId: res.modelId,
        message: `${this.preset.label} 已连通且可正常返回结构化 JSON`
      };
    } catch (error) {
      const modelError = error instanceof ModelError ? error : null;
      return {
        ok: false,
        latencyMs: Date.now() - startAt,
        recipient: this.recipient,
        modelId: this.modelId,
        message: modelError?.safeMessage ?? `${this.preset.label} 连接测试失败`,
        ...(modelError ? { errorCode: modelError.code } : {})
      };
    }
  }
}
