import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { accessSync, constants as fsConstants, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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
  type ChatStreamRequest,
  type ChatStreamResponse,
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
const WINDOWS_TASKKILL_WAIT_MS = 1_500;
const EXIT_CLOSE_GRACE_MS = 150;
const POST_SIGKILL_SETTLE_MS = 150;
const PROBE_CACHE_TTL_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // 16 MiB 防失控输出占满内存
const MAX_PROBE_OUTPUT_BYTES = 32 * 1024;
const MAX_SAFE_ARGV_BYTES_POSIX = 128 * 1024;
const MAX_SAFE_ARGV_BYTES_WIN32 = 24 * 1024;

/** OpenCode 强制只读与禁用分享配置（防止沿用本机 share:"auto" 或放开写/执行权限） */
export const OPENCODE_READONLY_CONFIG_CONTENT = JSON.stringify({
  share: 'disabled',
  permission: {
    edit: 'deny',
    bash: 'deny',
    webfetch: 'deny',
    external_directory: 'deny'
  }
});

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

/** 跨平台安全系统环境变量白名单（严禁透传第三方 API Key 或无关敏感环境变量） */
const BASE_SAFE_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy'
];

const WIN32_EXTRA_SAFE_ENV_KEYS: readonly string[] = [
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT'
];

/** 仅放行当前目标 CLI 自有的 HOME/配置目录变量，不放行任何第三方 API Key 或跨厂路由变量 */
const CLI_SPECIFIC_SAFE_ENV_KEYS: Readonly<Record<V4CliProviderId, readonly string[]>> = {
  codex: ['CODEX_HOME'],
  antigravity: ['ANTIGRAVITY_HOME', 'AGY_HOME'],
  claude: ['CLAUDE_CONFIG_DIR'],
  gemini: ['GEMINI_CLI_HOME'],
  qwen: ['QWEN_HOME', 'QWEN_CODE_HOME'],
  kimi: ['KIMI_HOME', 'KIMI_CONFIG_DIR'],
  opencode: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'],
  iflow: ['IFLOW_HOME'],
  codebuddy: ['CODEBUDDY_HOME']
};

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

export type KillProcessTreeFn = (
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals
) => void | Promise<void>;

export interface KillProcessTreeOptions {
  platform?: NodeJS.Platform;
  taskkillTimeoutMs?: number;
  processKillImpl?: (pid: number, signal: NodeJS.Signals) => void;
  spawnTaskkillImpl?: (command: string, args: readonly string[]) => void | Promise<void>;
}

export interface BuildEnvOptions {
  cliId?: V4CliProviderId;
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
  readFileSyncImpl?: (filePath: string, encoding: 'utf8') => string;
  nodeExecPath?: string;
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
  killProcessTreeImpl?: KillProcessTreeFn;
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

/** 构造严格白名单过滤并跨平台补全 PATH 的 CLI 运行环境（不硬编码真实用户名，不透传无关密钥） */
export function buildAugmentedCliEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: BuildEnvOptions
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? homedir();
  const readdirImpl = options?.readdirSyncImpl ?? ((dirPath: string) => readdirSync(dirPath));
  const delimiter = platform === 'win32' ? ';' : ':';

  const allowedKeys = new Set<string>(BASE_SAFE_ENV_KEYS);
  if (platform === 'win32') {
    for (const key of WIN32_EXTRA_SAFE_ENV_KEYS) {
      allowedKeys.add(key);
    }
  }
  if (options?.cliId) {
    for (const key of CLI_SPECIFIC_SAFE_ENV_KEYS[options.cliId]) {
      allowedKeys.add(key);
    }
  }

  const allowedKeysLower = platform === 'win32'
    ? new Set<string>([...allowedKeys].map((k) => k.toLowerCase()))
    : null;

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === 'path') continue;
    if (platform === 'win32') {
      if (allowedKeysLower?.has(key.toLowerCase())) {
        result[key] = value;
      }
    } else if (allowedKeys.has(key)) {
      result[key] = value;
    }
  }

  const { entries } = readExistingPathEntries(baseEnv, platform);

  const extraDirs: string[] = [];
  if (platform === 'win32') {
    const userProfile = result.USERPROFILE?.trim() || baseEnv.USERPROFILE?.trim() || homeDir;
    const appData = result.APPDATA?.trim() || baseEnv.APPDATA?.trim() || win32.join(userProfile, 'AppData', 'Roaming');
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

  result.PATH = merged.join(delimiter);
  return result;
}

/** 校验可执行文件路径是否为常规可执行文件（拒绝空路径、目录与不可执行文件，返回脱敏安全诊断） */
export function validateCliExecutablePath(
  targetPath: string,
  options?: ValidatePathOptions
): { valid: true; normalizedPath: string } | { valid: false; reason: string } {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    return { valid: false, reason: '自定义可执行文件路径不能为空' };
  }
  if (trimmed.includes('\0')) {
    return { valid: false, reason: '可执行文件路径包含非法字符' };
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
      return { valid: false, reason: '指定的可执行文件不存在' };
    }
    if (code === 'EACCES') {
      return { valid: false, reason: '无权限访问指定的可执行文件' };
    }
    return { valid: false, reason: '无法读取指定的可执行文件状态' };
  }

  if (!info.isFile()) {
    return { valid: false, reason: '可执行路径必须是常规文件，不能是目录' };
  }

  if (platform !== 'win32') {
    const hasExecBit = (info.mode & 0o111) !== 0;
    if (!hasExecBit) {
      return { valid: false, reason: '指定文件缺少可执行权限' };
    }
    if (!useCustomStatOnly) {
      try {
        accessFn(trimmed, fsConstants.X_OK);
      } catch {
        return { valid: false, reason: '当前用户对该文件没有可执行权限' };
      }
    }
  }

  return { valid: true, normalizedPath: trimmed };
}

/** 仅提取符合语义版本号格式的版本号，解析不到时直接返回 null，绝不原样透传输出文本 */
export function extractProbeVersion(stdout: string, stderr: string): string | null {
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
  return null;
}

/**
 * 将 CLI 探测失败输出归一为固定安全的错误类型文案：
 * 彻底禁止将原始 stderr 文本、堆栈、绝对路径或潜在凭据写入诊断或 IPC 视图。
 */
export function extractProbeErrorReason(
  stderr: string,
  stdout: string,
  exitCode: number | null
): string {
  const lower = `${stripAnsi(stderr)}\n${stripAnsi(stdout)}`.toLowerCase();

  if (/(?:enoent|cannot find module|err_module_not_found|missing optional dependency|missing native binary|command not found|not recognized as an internal)/.test(lower)) {
    return '缺少运行依赖或安装不完整';
  }
  if (/(?:eacces|permission denied|access is denied)/.test(lower)) {
    return '缺少可执行权限';
  }
  if (/(?:syntaxerror|typeerror|referenceerror|err_require_esm|unsupported node|node\.js version)/.test(lower)) {
    return '脚本运行异常或 Node 运行环境不兼容';
  }
  if (/(?:bad cpu type|exec format error|enoexec|cannot execute binary)/.test(lower)) {
    return '可执行文件架构与当前系统不兼容';
  }
  if (/(?:timed out|timeout|etimedout)/.test(lower)) {
    return '版本探测超时';
  }
  if (/\be2big\b/.test(lower)) {
    return '命令行参数长度超限';
  }
  if (/\beinval\b/.test(lower)) {
    return '当前平台不支持直接启动该脚本格式';
  }
  return exitCode !== null ? `版本探测异常（退出码 ${exitCode}）` : '版本探测未能正常执行';
}

function classifySpawnErrnoSafeMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT') return '找不到候选可执行文件';
  if (code === 'EACCES') return '缺少可执行权限';
  if (code === 'ENOEXEC') return '可执行文件格式与当前系统不兼容';
  if (code === 'EINVAL') return '当前平台不支持直接启动该脚本格式';
  if (code === 'E2BIG') return '命令行参数长度超限';
  return '无法启动候选程序';
}

export interface PrepareSpawnTargetOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  readFileSyncImpl?: (filePath: string, encoding: 'utf8') => string;
  statSyncImpl?: (targetPath: string) => FileStatLike;
}

export type PreparedSpawnTarget =
  | { ok: true; command: string; args: string[]; envPatch?: Readonly<Record<string, string>> }
  | { ok: false; reason: string };

/** 在 Windows 环境中优先于 shim 目录与 PATH 中寻找外部真实 `node.exe` */
function findExternalWindowsNodeExe(
  shimPath: string,
  env: NodeJS.ProcessEnv | undefined,
  statFn: (targetPath: string) => FileStatLike
): string | null {
  const candidateDirs: string[] = [win32.dirname(shimPath)];
  if (env) {
    const { entries } = readExistingPathEntries(env, 'win32');
    for (const dir of entries) {
      candidateDirs.push(dir);
    }
  }
  const seen = new Set<string>();
  for (const dir of candidateDirs) {
    const candidate = win32.normalize(win32.join(dir, 'node.exe'));
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (statFn(candidate).isFile()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 解析 Windows npm/pnpm `.cmd`/`.bat` shim 中指向的相对 `.js`/`.mjs`/`.cjs` 入口，
 * 严禁在 `win32` 下对 `.cmd`/`.bat` 使用 `shell: true` 或盲传 `shell: false`。
 */
export function resolveWindowsCmdShimTarget(
  shimPath: string,
  options?: Pick<PrepareSpawnTargetOptions, 'readFileSyncImpl' | 'statSyncImpl'>
): string | null {
  const readFn = options?.readFileSyncImpl ?? ((p: string, enc: 'utf8') => readFileSync(p, enc));
  const statFn = options?.statSyncImpl ?? ((p: string) => statSync(p));

  let content: string;
  try {
    content = readFn(shimPath, 'utf8').slice(0, 16_384);
  } catch {
    return null;
  }

  // 常见 npm/pnpm cmd-shim 形式："%dp0%\node_modules\@scope\pkg\bin\cli.js" 或 "%~dp0\..\pkg\bin\cli.mjs"
  const pattern = /["']%(?:~?dp0|basedir)%\\([^"'\r\n<>|&^;]+?\.(?:m?c?js))["']/gi;
  const shimDir = win32.dirname(shimPath);

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const relTarget = match[1]?.trim();
    if (!relTarget || relTarget.includes('\0') || relTarget.includes('%')) {
      continue;
    }
    const resolvedPath = win32.resolve(shimDir, relTarget);
    try {
      if (statFn(resolvedPath).isFile()) {
        return resolvedPath;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 根据目标平台将可执行路径转换为可安全通过 `shell: false` 启动的 `(command, args, envPatch)`：
 * - Windows `.cmd`/`.bat` 解析到 `.js`/`.mjs`/`.cjs` 后，优先使用 PATH 中的外部 `node.exe`；
 * - 若找不到外部 `node.exe` 而回退到 `process.execPath`（打包 Electron 宿主 `.exe`），
 *   显式注入 `ELECTRON_RUN_AS_NODE: '1'`，避免弹出第二个桌面窗口。
 */
export function prepareSpawnTarget(
  execPath: string,
  args: readonly string[],
  options?: PrepareSpawnTargetOptions
): PreparedSpawnTarget {
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(execPath)) {
    const statFn = options?.statSyncImpl ?? ((p: string) => statSync(p));
    const jsEntry = resolveWindowsCmdShimTarget(execPath, options);
    if (!jsEntry) {
      return {
        ok: false,
        reason: 'Windows 批处理脚本不支持无 shell 直接执行，无法解析其 Node 入口'
      };
    }
    const externalNode = findExternalWindowsNodeExe(execPath, options?.env, statFn);
    if (externalNode) {
      return {
        ok: true,
        command: externalNode,
        args: [jsEntry, ...args]
      };
    }
    return {
      ok: true,
      command: options?.nodeExecPath ?? process.execPath,
      args: [jsEntry, ...args],
      envPatch: { ELECTRON_RUN_AS_NODE: '1' }
    };
  }
  return {
    ok: true,
    command: execPath,
    args: [...args]
  };
}

function computeArgvByteLength(args: readonly string[]): number {
  let total = 0;
  for (const arg of args) {
    total += Buffer.byteLength(arg, 'utf8') + 1;
  }
  return total;
}

function destroyChildStdio(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin?.destroy();
  } catch {
    // 忽略已销毁流
  }
  try {
    child.stdout?.destroy();
  } catch {
    // 忽略已销毁流
  }
  try {
    child.stderr?.destroy();
  } catch {
    // 忽略已销毁流
  }
}

async function awaitWindowsTaskkill(
  pid: number,
  timeoutMs: number,
  spawnTaskkillImpl?: (command: string, args: readonly string[]) => void | Promise<void>
): Promise<void> {
  const args = ['/T', '/F', '/PID', String(pid)];
  if (spawnTaskkillImpl) {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      try {
        const ret = spawnTaskkillImpl('taskkill', args);
        if (ret && typeof (ret as Promise<void>).then === 'function') {
          void (ret as Promise<void>).then(finish, finish);
        } else {
          finish();
        }
      } catch {
        finish();
      }
    });
    return;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      const killer = spawn('taskkill', args, {
        shell: false,
        stdio: 'ignore'
      });
      killer.on('error', finish);
      killer.on('close', finish);
      killer.on('exit', finish);
    } catch {
      finish();
    }
  });
}

/**
 * 跨平台清理整棵子进程树：
 * - POSIX：向独立进程组 `-pid` 发送信号（异常回退至 `child.kill`）；
 * - Windows：先等待 `taskkill /T /F /PID <pid>` 结束（最多 1500ms）再回退 `child.kill('SIGKILL')`，
 *   避免先杀父进程导致树根丢失、遗留孤儿孙进程。
 */
export function defaultKillProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
  options?: KillProcessTreeOptions
): void | Promise<void> {
  const platform = options?.platform ?? process.platform;
  const pid = child.pid;

  if (platform === 'win32') {
    const taskkillTimeoutMs = options?.taskkillTimeoutMs ?? WINDOWS_TASKKILL_WAIT_MS;
    return (async () => {
      if (typeof pid === 'number' && pid > 0) {
        await awaitWindowsTaskkill(pid, taskkillTimeoutMs, options?.spawnTaskkillImpl);
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程可能已退出
      }
    })();
  }

  if (typeof pid === 'number' && pid > 0) {
    const killFn = options?.processKillImpl ?? ((targetPid: number, sig: NodeJS.Signals) => {
      process.kill(targetPid, sig);
    });
    try {
      killFn(-pid, signal);
      return;
    } catch {
      // 进程组不存在或非组长时回退到直接终止子进程
    }
  }

  try {
    child.kill(signal);
  } catch {
    // 进程可能已退出
  }
}

interface ManagedChildRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError: NodeJS.ErrnoException | null;
}

/**
 * 探测与正式调用共用的安全子进程执行内核：
 * - 先初始化全部定时器变量再启动子进程，根除同步抛错 TDZ 风险
 * - POSIX 启用 detached: true + 整棵进程组清理（SIGTERM -> SIGKILL + 终态补发 `-pid` SIGKILL 防竞态）
 * - Windows 先等待 `taskkill /T /F /PID` 结束（上限 1500ms）后再回退 `child.kill('SIGKILL')` 并收尾
 * - 使用 StringDecoder('utf8') 避免多字节 UTF-8 跨块拆断乱码
 */
async function runManagedChildProcess(params: {
  command: string;
  args: readonly string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  stdinText: string | null;
  timeoutMs: number;
  killGraceMs: number;
  maxOutputBytes: number;
  startAt: number;
  signal?: AbortSignal;
  onProgress?: (event: { receivedBytes: number; elapsedMs: number }) => void;
  spawnImpl: CliSpawnFn;
  killProcessTreeImpl: KillProcessTreeFn;
}): Promise<ManagedChildRunResult> {
  return new Promise<ManagedChildRunResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let sigkillSent = false;
    let pendingTreeKill: Promise<void> | null = null;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let receivedBytes = 0;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    // 在任何回调或 spawn 调用前预先声明所有定时器，根除同步抛错引发的 TDZ ReferenceError
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let exitFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let postKillSettleTimer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    let childRef: ChildProcessWithoutNullStreams | null = null;

    const finalizeAndResolve = (
      exitCode: number | null,
      spawnError: NodeJS.ErrnoException | null
    ) => {
      // 刷新 StringDecoder 末尾残留字节，防止多字节字符丢失
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail && stdoutBytes < params.maxOutputBytes) {
        stdout += stdoutTail;
      }
      const stderrTail = stderrDecoder.end();
      if (stderrTail && stderrBytes < params.maxOutputBytes) {
        stderr += stderrTail;
      }
      resolve({ stdout, stderr, exitCode, timedOut, aborted, spawnError });
    };

    const finish = (
      exitCode: number | null,
      spawnError: NodeJS.ErrnoException | null
    ) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (killTimer) clearTimeout(killTimer);
      if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
      if (postKillSettleTimer) clearTimeout(postKillSettleTimer);
      if (onAbort && params.signal) {
        params.signal.removeEventListener('abort', onAbort);
      }

      if (timedOut || aborted) {
        // 防竞态收尾：若因超时/取消退出且尚未发送过 SIGKILL，补发一次进程组 SIGKILL 并等待异步树清理完成
        const waitForCleanup = async () => {
          if (pendingTreeKill) {
            await pendingTreeKill;
          }
          if (!sigkillSent && childRef) {
            sigkillSent = true;
            try {
              const maybePromise = params.killProcessTreeImpl(childRef, 'SIGKILL');
              if (maybePromise && typeof maybePromise.then === 'function') {
                await maybePromise;
              }
            } catch {
              // 忽略 ESRCH / 已退出进程
            }
          }
          if (childRef) {
            destroyChildStdio(childRef);
          }
          finalizeAndResolve(exitCode, spawnError);
        };
        void waitForCleanup();
        return;
      }

      finalizeAndResolve(exitCode, spawnError);
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      // 安全底线：严禁使用 shell: true，所有参数经数组直传；POSIX 启用 detached: true 便于整组清理
      child = params.spawnImpl(params.command, params.args, {
        shell: false,
        ...(process.platform !== 'win32' ? { detached: true } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        env: params.env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      childRef = child;
    } catch (error) {
      finish(null, error as NodeJS.ErrnoException);
      return;
    }

    const runKillSignal = (sig: NodeJS.Signals) => {
      if (sig === 'SIGKILL') {
        sigkillSent = true;
      }
      try {
        const ret = params.killProcessTreeImpl(child, sig);
        if (ret && typeof ret.then === 'function') {
          const tracked = ret.catch(() => {
            // 忽略清理异常
          });
          pendingTreeKill = tracked;
          return tracked;
        }
      } catch {
        // 忽略已退出进程
      }
      return null;
    };

    const terminateChild = () => {
      const firstKill = runKillSignal('SIGTERM');
      if (process.platform === 'win32' && firstKill) {
        // Windows 下 defaultKillProcessTree 内部先等待 taskkill /T /F 再补 SIGKILL，等待其完成后立即收尾
        sigkillSent = true;
        void firstKill.then(() => {
          destroyChildStdio(child);
          postKillSettleTimer = setTimeout(() => {
            finish(null, null);
          }, POST_SIGKILL_SETTLE_MS);
        });
        return;
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          const forceKill = runKillSignal('SIGKILL');
          const afterForceKill = () => {
            destroyChildStdio(child);
            postKillSettleTimer = setTimeout(() => {
              finish(null, null);
            }, POST_SIGKILL_SETTLE_MS);
          };
          if (forceKill) {
            void forceKill.then(afterForceKill);
          } else {
            afterForceKill();
          }
        }, params.killGraceMs);
      }
    };

    onAbort = () => {
      aborted = true;
      terminateChild();
    };

    if (params.signal) {
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    totalTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, params.timeoutMs);

    child.stdin.on('error', () => {
      // 子进程提前退出时忽略 EPIPE
    });
    if (params.stdinText !== null) {
      child.stdin.write(params.stdinText, 'utf8');
    }
    child.stdin.end();

    child.stdout.on('data', (chunk: Buffer | string) => {
      const byteLen = typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
      receivedBytes += byteLen;
      if (stdoutBytes < params.maxOutputBytes) {
        stdoutBytes += byteLen;
        stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      }
      params.onProgress?.({ receivedBytes, elapsedMs: Date.now() - params.startAt });
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const byteLen = typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
      receivedBytes += byteLen;
      if (stderrBytes < params.maxOutputBytes) {
        stderrBytes += byteLen;
        stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      }
      params.onProgress?.({ receivedBytes, elapsedMs: Date.now() - params.startAt });
    });

    child.on('error', (err) => {
      finish(null, err as NodeJS.ErrnoException);
    });

    child.on('exit', (code) => {
      if (timedOut || aborted) {
        finish(code, null);
        return;
      }
      // 正常退出时给管道短暂排空窗口；若孙进程占用 stdout 拖住 close，则兜底销毁 stdio 收尾
      if (!exitFallbackTimer) {
        exitFallbackTimer = setTimeout(() => {
          destroyChildStdio(child);
          finish(code, null);
        }, EXIT_CLOSE_GRACE_MS);
      }
    });

    child.on('close', (code) => {
      finish(code, null);
    });
  });
}

export interface DefaultProbeOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  killGraceMs?: number;
  platform?: NodeJS.Platform;
  spawnImpl?: CliSpawnFn;
  killProcessTreeImpl?: KillProcessTreeFn;
  readFileSyncImpl?: (filePath: string, encoding: 'utf8') => string;
  statSyncImpl?: (targetPath: string) => FileStatLike;
  nodeExecPath?: string;
}

/** 默认轻量探测：与正式调用共用进程树清理、StringDecoder 与 Windows `.cmd` 安全解析 */
export async function defaultProbeExecutable(
  executablePath: string,
  args: readonly string[],
  options: DefaultProbeOptions
): Promise<CliProbeResult> {
  const prepared = prepareSpawnTarget(executablePath, args, {
    env: options.env,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.readFileSyncImpl ? { readFileSyncImpl: options.readFileSyncImpl } : {}),
    ...(options.statSyncImpl ? { statSyncImpl: options.statSyncImpl } : {}),
    ...(options.nodeExecPath ? { nodeExecPath: options.nodeExecPath } : {})
  });
  if (!prepared.ok) {
    return {
      ok: false,
      version: null,
      exitCode: null,
      errorMessage: prepared.reason
    };
  }

  const probeEnv: NodeJS.ProcessEnv = prepared.envPatch
    ? { ...options.env, ...prepared.envPatch }
    : options.env;

  const spawnImpl: CliSpawnFn = options.spawnImpl ?? ((cmd, argv, opts) => spawn(cmd, [...argv], opts));
  const killProcessTreeImpl: KillProcessTreeFn = options.killProcessTreeImpl
    ?? (options.spawnImpl
      ? (child, signal) => {
          try {
            child.kill(signal);
          } catch {
            // 进程可能已退出
          }
        }
      : (child, signal) => defaultKillProcessTree(child, signal));

  const runResult = await runManagedChildProcess({
    command: prepared.command,
    args: prepared.args,
    env: probeEnv,
    stdinText: null,
    timeoutMs: options.timeoutMs,
    killGraceMs: options.killGraceMs ?? 1_000,
    maxOutputBytes: MAX_PROBE_OUTPUT_BYTES,
    startAt: Date.now(),
    spawnImpl,
    killProcessTreeImpl
  });

  if (runResult.timedOut) {
    return {
      ok: false,
      version: null,
      exitCode: runResult.exitCode,
      errorMessage: '版本探测超时'
    };
  }
  if (runResult.spawnError) {
    return {
      ok: false,
      version: null,
      exitCode: null,
      errorMessage: classifySpawnErrnoSafeMessage(runResult.spawnError)
    };
  }
  if (runResult.exitCode === 0) {
    return {
      ok: true,
      version: extractProbeVersion(runResult.stdout, runResult.stderr),
      exitCode: 0
    };
  }
  return {
    ok: false,
    version: null,
    exitCode: runResult.exitCode,
    errorMessage: extractProbeErrorReason(runResult.stderr, runResult.stdout, runResult.exitCode)
  };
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

  const timeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const result = options?.probeImpl
    ? await options.probeImpl(candidatePath, ['--version'], { env, timeoutMs })
    : await defaultProbeExecutable(candidatePath, ['--version'], {
        env,
        timeoutMs,
        ...(options?.platform ? { platform: options.platform } : {}),
        ...(options?.statSyncImpl ? { statSyncImpl: options.statSyncImpl } : {}),
        ...(options?.readFileSyncImpl ? { readFileSyncImpl: options.readFileSyncImpl } : {}),
        ...(options?.nodeExecPath ? { nodeExecPath: options.nodeExecPath } : {})
      });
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
    cliId,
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
    const safeReason = probe.errorMessage ?? '版本探测失败';
    return {
      cliId,
      commandName: preset.commandName,
      installed: false,
      executablePath: null,
      version: null,
      diagnostic: `自定义可执行文件探测失败（${safeReason}）`,
      skippedCandidates: [{ path: check.normalizedPath, reason: safeReason }]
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

const UNSAFE_ARGV_PROMPT_CLIS = new Set<V4CliProviderId>(['kimi', 'iflow', 'codebuddy']);

/** 判断本机 CLI 是否支持通过 stdin/受保护路径传递健康对话（避免健康隐私进入命令行参数 argv） */
export function isCliChatInputSafe(cliId: V4CliProviderId): boolean {
  return !UNSAFE_ARGV_PROMPT_CLIS.has(cliId);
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
      // 本机 agy 实测验证：使用 --input-format stream-json --output-format stream-json 经 stdin 传入
      // {"event":"user","message":{"content":...}}，使全部提示词完全不进入 argv，且始终启用 --sandbox、
      // 严禁 --mode accept-edits 与 --dangerously-skip-permissions。
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      const readonlyGuard = staged.length > 0
        ? `${combinedPrompt}\n\n[只读约束] 仅限只读查看上述暂存目录内的图片文件，严禁修改/新建任何文件或访问该目录之外的路径。`
        : combinedPrompt;
      const args: string[] = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--print-timeout',
        `${timeoutSec}s`,
        '--sandbox'
      ];
      if (staged.length > 0) {
        args.push('--add-dir', params.tempWorkDir);
      }
      if (model) {
        args.push('--model', model);
      }
      const streamInputLine = `${JSON.stringify({ event: 'user', message: { content: readonlyGuard } })}\n`;
      return { args, stdinText: streamInputLine, outFile: null };
    }

    case 'claude': {
      // systemPrompt 与 userPrompt 合并经 stdin 发送，不再经 --system-prompt 暴露进 argv；
      // 带图模式使用相对路径 Read(./pages/**) + 显式禁用写/执行工具 + --permission-mode dontAsk，严禁 bypassPermissions。
      const relativeStagedPaths = staged.map((filePath) => {
        const name = filePath.split(/[\\/]/).pop() ?? filePath;
        return `./pages/${name}`;
      });
      const combinedPrompt = buildCombinedPrompt(
        params.systemPrompt,
        params.userPrompt,
        relativeStagedPaths,
        staged.length > 0
      );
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
          'Read(./pages/**)',
          '--disallowedTools',
          'Bash,Edit,Write,WebFetch,WebSearch,NotebookEdit,Glob,Grep',
          '--permission-mode',
          'dontAsk',
          '--add-dir',
          params.tempWorkDir
        );
      } else {
        args.push('--tools', '');
      }
      if (model) {
        args.push('--model', model);
      }
      return {
        args,
        stdinText: combinedPrompt,
        outFile: null
      };
    }

    case 'gemini': {
      // 本机 gemini --help 明确支持 -p/--prompt 与 stdin 拼接，长 prompt 改走 stdin 规避 ARG_MAX/E2BIG
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '-p',
          '',
          '-o',
          'json',
          '--approval-mode',
          'plan',
          ...(staged.length > 0 ? ['--include-directories', params.tempWorkDir] : []),
          ...(model ? ['-m', model] : [])
        ],
        stdinText: combinedPrompt,
        outFile: null
      };
    }

    case 'qwen': {
      // Qwen Code CLI 沿用 gemini-cli 的 -p + stdin 机制，长 prompt 改走 stdin 规避 ARG_MAX/E2BIG
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, staged.length > 0);
      return {
        args: [
          '-p',
          '',
          '-o',
          'json',
          ...(model ? ['-m', model] : [])
        ],
        stdinText: combinedPrompt,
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
      // 以 `--` 截断 yargs `-f` 数组选项并经 stdin 传入 prompt，避免 `-f` 吞掉末尾位置参数及大提示入 argv
      const combinedPrompt = buildCombinedPrompt(params.systemPrompt, params.userPrompt, staged, false);
      const fileFlags = staged.flatMap((filePath) => ['-f', filePath]);
      return {
        args: [
          'run',
          '--format',
          'json',
          ...(model ? ['-m', model] : []),
          ...fileFlags,
          '--'
        ],
        stdinText: combinedPrompt,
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

  if (spawnErrorCode === 'E2BIG' || /\be2big\b/.test(lower)) {
    return new ModelError({
      code: 'context_too_large',
      retryable: false,
      safeMessage: `${preset.label} 输入内容超出操作系统命令行参数长度上限（E2BIG），需自动拆小页组或精简内容后重试`,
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
      // 优先解析 stream-json NDJSON 的终态 {"event":"result","result":{...}}，同时向后兼容单 JSON 外壳
      const lines = cleanStdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      let envelope: Record<string, unknown> | null = null;

      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.startsWith('{')) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const obj = parsed as Record<string, unknown>;
          if (obj.event === 'result' && obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)) {
            envelope = obj.result as Record<string, unknown>;
            break;
          }
        } catch {
          continue;
        }
      }

      if (!envelope) {
        envelope = tryParseJsonObject(cleanStdout);
      }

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
      const OPENCODE_TEXT_EVENT_TYPES = new Set([
        'text',
        'message',
        'assistant',
        'text_delta',
        'output_text'
      ]);
      const OPENCODE_NON_TEXT_EVENT_TYPES = new Set([
        'step_start',
        'step_finish',
        'reasoning',
        'thinking',
        'reasoning_delta',
        'thinking_delta',
        'thought',
        'tool_use',
        'tool_call',
        'tool_result',
        'status',
        'done',
        'system',
        'metadata'
      ]);
      const lines = cleanStdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const textChunks: string[] = [];
      let parsedNdjsonLineCount = 0;
      let sawNdjsonEvent = false;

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

        const topType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
        const hasEnvelopeErrorValue = (typeof obj.error === 'string' && obj.error.trim().length > 0)
          || (obj.error !== null && typeof obj.error === 'object' && !Array.isArray(obj.error));
        const OPENCODE_ERROR_ENVELOPE_KEYS = new Set([
          'error',
          'message',
          'code',
          'status',
          'details',
          'timestamp',
          'sessionID',
          'session_id',
          'data'
        ]);
        const isErrorEnvelope = topType === 'error'
          || obj.is_error === true
          || ((OPENCODE_TEXT_EVENT_TYPES.has(topType) || OPENCODE_NON_TEXT_EVENT_TYPES.has(topType)) && hasEnvelopeErrorValue)
          || (!topType && hasEnvelopeErrorValue && Object.keys(obj).every((k) => OPENCODE_ERROR_ENVELOPE_KEYS.has(k)));
        if (isErrorEnvelope) {
          const errDetail = coerceEnvelopeFieldToText(obj.error ?? obj.message) ?? line;
          throw classifyCliFailure({
            preset,
            rawText: errDetail,
            fallbackCode: 'invalid_output',
            ...(httpCallsMade !== undefined ? { httpCallsMade } : {})
          });
        }

        if (OPENCODE_NON_TEXT_EVENT_TYPES.has(topType)) {
          sawNdjsonEvent = true;
          continue;
        }
        if (OPENCODE_TEXT_EVENT_TYPES.has(topType)) {
          sawNdjsonEvent = true;
        } else {
          continue;
        }

        const part = obj.part;
        if (part && typeof part === 'object') {
          const partObj = part as Record<string, unknown>;
          const partType = typeof partObj.type === 'string' ? partObj.type.toLowerCase() : '';
          if (partType === 'text' && typeof partObj.text === 'string') {
            textChunks.push(partObj.text);
          } else if (!partType && typeof partObj.text === 'string') {
            textChunks.push(partObj.text);
          }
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

      if (parsedNdjsonLineCount > 0 && (textChunks.length > 0 || sawNdjsonEvent)) {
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
  private readonly killProcessTreeImpl: KillProcessTreeFn;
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
    this.killProcessTreeImpl = config.killProcessTreeImpl
      ?? (config.spawnImpl
        ? (child, signal) => {
            try {
              child.kill(signal);
            } catch {
              // 进程可能已退出
            }
          }
        : (child, signal) => defaultKillProcessTree(child, signal));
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

    const platform = this.config.resolveOptions?.platform ?? process.platform;
    const prepared = prepareSpawnTarget(execPath, spec.args, {
      platform,
      env: augmentedEnv,
      ...(this.config.resolveOptions?.readFileSyncImpl
        ? { readFileSyncImpl: this.config.resolveOptions.readFileSyncImpl }
        : {}),
      ...(this.config.resolveOptions?.statSyncImpl ? { statSyncImpl: this.config.resolveOptions.statSyncImpl } : {}),
      ...(this.config.resolveOptions?.nodeExecPath ? { nodeExecPath: this.config.resolveOptions.nodeExecPath } : {})
    });
    if (!prepared.ok) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: `${this.preset.label} 无法安全启动：${prepared.reason}`,
        httpCallsMade
      });
    }

    // 针对仍需经 argv 传参的 CLI，在进入 OS spawn 前主动拦截超长命令行，避免触发 E2BIG 重试或暴露细节
    const maxSafeArgvBytes = platform === 'win32' ? MAX_SAFE_ARGV_BYTES_WIN32 : MAX_SAFE_ARGV_BYTES_POSIX;
    if (computeArgvByteLength(prepared.args) > maxSafeArgvBytes) {
      throw new ModelError({
        code: 'context_too_large',
        retryable: false,
        safeMessage: `${this.preset.label} 单次提示词超出命令行参数安全长度上限，需自动拆小页组或精简内容后重试`,
        httpCallsMade
      });
    }

    const launchEnv: NodeJS.ProcessEnv = {
      ...augmentedEnv,
      ...(prepared.envPatch ?? {}),
      ...(this.preset.id === 'opencode' ? { OPENCODE_CONFIG_CONTENT: OPENCODE_READONLY_CONFIG_CONTENT } : {})
    };

    const rawResult = await runManagedChildProcess({
      command: prepared.command,
      args: prepared.args,
      cwd: tempWorkDir,
      env: launchEnv,
      stdinText: spec.stdinText,
      timeoutMs: totalMs,
      killGraceMs: this.killGraceMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      startAt,
      ...(signal ? { signal } : {}),
      ...(onProgress ? { onProgress } : {}),
      spawnImpl: this.spawnImpl,
      killProcessTreeImpl: this.killProcessTreeImpl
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
    if (req.purpose === 'chat_note' && !isCliChatInputSafe(this.preset.id)) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: `${this.preset.label} 暂仅支持命令行参数传参，为避免健康对话暴露于进程参数已禁止用于对话提炼，请切换 Codex / Claude / Gemini / Antigravity 或 HTTP API`,
        httpCallsMade
      });
    }
    if (req.signal?.aborted) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: '请求已被上层取消',
        httpCallsMade
      });
    }

    const resolved = await this.resolveExecutableOrThrow(httpCallsMade);
    const totalBudgetMs = req.timeouts?.totalMs ?? this.config.defaultTimeouts?.totalMs ?? DEFAULT_CLI_TOTAL_MS;
    const deadlineAt = startAt + totalBudgetMs;
    const augmentedEnv = buildAugmentedCliEnv(
      this.config.env ?? this.config.resolveOptions?.env ?? process.env,
      {
        cliId: this.preset.id,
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
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          throw classifyCliFailure({
            preset: this.preset,
            rawText: '单次请求总时长预算耗尽',
            timedOut: true,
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
          totalMs: remainingMs,
          ...(outFile ? { outFile } : {})
        });

        return this.spawnCliOnce({
          execPath: resolved.executablePath,
          spec,
          tempWorkDir,
          augmentedEnv,
          totalMs: remainingMs,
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

  async streamChat(req: ChatStreamRequest): Promise<ChatStreamResponse> {
    const startAt = Date.now();
    const effectiveModel = req.modelOverride?.trim() || this.configuredModel;
    const displayModelId = effectiveModel || 'default';
    let httpCallsMade = 0;

    if (!isCliChatInputSafe(this.preset.id)) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: `${this.preset.label} 暂仅支持命令行参数传入提问，为避免健康档案暴露于本机进程列表已关闭健康对话入口；请切换 Codex / Claude / Gemini / Antigravity / Qwen CLI 或 HTTP API`,
        httpCallsMade
      });
    }
    if (req.signal?.aborted) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: '对话生成已停止',
        httpCallsMade
      });
    }

    const resolved = await this.resolveExecutableOrThrow(httpCallsMade);
    const totalBudgetMs = req.timeouts?.totalMs ?? this.config.defaultTimeouts?.totalMs ?? DEFAULT_CLI_TOTAL_MS;
    const augmentedEnv = buildAugmentedCliEnv(
      this.config.env ?? this.config.resolveOptions?.env ?? process.env,
      {
        cliId: this.preset.id,
        ...(this.config.resolveOptions?.platform ? { platform: this.config.resolveOptions.platform } : {}),
        ...(this.config.resolveOptions?.homeDir ? { homeDir: this.config.resolveOptions.homeDir } : {}),
        ...(this.config.resolveOptions?.readdirSyncImpl
          ? { readdirSyncImpl: this.config.resolveOptions.readdirSyncImpl }
          : {})
      }
    );

    // 优先为最新带图轮次分配上限 10 张额度，再严格按时间从旧到新分配稳定 [附图 N] 序号与暂存路径顺序
    const userImgIndices: number[] = [];
    for (let i = 0; i < req.messages.length; i += 1) {
      const turn = req.messages[i];
      if (turn?.role === 'user' && turn.images && turn.images.length > 0) {
        userImgIndices.push(i);
      }
    }
    const keptImagesByTurn = new Map<number, ModelImageInput[]>();
    let budget = 10;
    for (let k = userImgIndices.length - 1; k >= 0 && budget > 0; k -= 1) {
      const idx = userImgIndices[k]!;
      const imgs = req.messages[idx]!.images ?? [];
      const take = Math.min(imgs.length, budget);
      if (take > 0) {
        keptImagesByTurn.set(idx, imgs.slice(0, take));
        budget -= take;
      }
    }

    const allImages: ModelImageInput[] = [];
    const turnImgLabels = new Map<number, string[]>();
    for (let i = 0; i < req.messages.length; i += 1) {
      const imgs = keptImagesByTurn.get(i);
      if (!imgs || imgs.length === 0) continue;
      const labels: string[] = [];
      for (const img of imgs) {
        allImages.push(img);
        labels.push(`附图 ${allImages.length}`);
      }
      turnImgLabels.set(i, labels);
    }

    const transcriptLines: string[] = [];
    for (let i = 0; i < req.messages.length; i += 1) {
      const turn = req.messages[i]!;
      const isLastUser = i === req.messages.length - 1 && turn.role === 'user';
      const label = turn.role === 'assistant' ? '[健康助手]' : (isLastUser ? '[用户当前提问]' : '[用户历史提问]');
      const baseBody = turn.content.trim();
      const attachedLabels = turnImgLabels.get(i);
      const imgSuffix = attachedLabels && attachedLabels.length > 0
        ? `（附带图片：${attachedLabels.join('、')}）`
        : '';
      const body = baseBody ? `${baseBody}${imgSuffix}` : imgSuffix;
      if (body) {
        transcriptLines.push(`${label}\n${body}`);
      }
    }
    const userPrompt = transcriptLines.join('\n\n') || '[用户当前提问]\n请结合我的健康档案解答。';

    const tempWorkDir = await mkdtemp(join(tmpdir(), 'fh-cli-chat-'));
    try {
      try {
        await chmod(tempWorkDir, 0o700);
      } catch {
        // 非 POSIX 环境忽略 chmod
      }

      const stagedPaths = await stageImagesIntoIsolatedDir(tempWorkDir, allImages);
      httpCallsMade += 1;

      const outFile = this.preset.id === 'codex'
        ? join(tempWorkDir, 'codex-chat-out.txt')
        : undefined;
      const spec = buildCliCommandSpec({
        cliId: this.preset.id,
        model: effectiveModel,
        systemPrompt: req.systemPrompt,
        userPrompt,
        tempWorkDir,
        stagedPaths,
        totalMs: totalBudgetMs,
        ...(outFile ? { outFile } : {})
      });

      const result = await this.spawnCliOnce({
        execPath: resolved.executablePath,
        spec,
        tempWorkDir,
        augmentedEnv,
        totalMs: totalBudgetMs,
        startAt,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onProgress ? { onProgress: req.onProgress } : {}),
        httpCallsMade
      });

      const cleanText = result.text.trim();
      if (cleanText) {
        req.onDelta?.(cleanText);
      }
      return {
        text: cleanText,
        modelId: displayModelId,
        latencyMs: Date.now() - startAt,
        httpCallsMade,
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens
        }
      };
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
