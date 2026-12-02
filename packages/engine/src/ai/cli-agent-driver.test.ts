import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { AI_CLI_PROVIDER_PRESETS, type V4CliProviderId } from '@contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildAugmentedCliEnv,
  buildCliCommandSpec,
  clearCliProbeCache,
  CliAgentModelClient,
  detectInstalledClis,
  resolveCliExecutable,
  type CliProbeFn,
  type CliSpawnFn
} from './cli-agent-driver.js';
import { ModelError } from './model-client.js';

interface RecordedSpawnCall {
  command: string;
  args: string[];
  options: SpawnOptionsWithoutStdio;
  stdinText: string;
  signals: Array<NodeJS.Signals | number | undefined>;
}

interface FakeProcessBehavior {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  delayMs?: number;
  writeOutFileContent?: string;
  ignoreSigterm?: boolean;
  spawnError?: NodeJS.ErrnoException;
  onSpawn?: (call: RecordedSpawnCall) => void | Promise<void>;
}

/** 构造完全内存态的模拟 ChildProcess，严禁真实调起本机任何 CLI */
function createFakeChildProcess(
  behavior: FakeProcessBehavior,
  recorded: RecordedSpawnCall
): ChildProcessWithoutNullStreams {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  const stdinChunks: Buffer[] = [];
  stdin.on('data', (chunk: Buffer) => {
    stdinChunks.push(chunk);
  });

  let closed = false;
  let completionTimer: ReturnType<typeof setTimeout> | null = null;

  const finalizeClose = (code: number | null) => {
    if (closed) return;
    closed = true;
    if (completionTimer) clearTimeout(completionTimer);
    stdout.end();
    stderr.end();
    emitter.emit('close', code, null);
  };

  let isKilled = false;
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 99999,
    get killed() {
      return isKilled;
    },
    kill: (signal?: NodeJS.Signals | number) => {
      recorded.signals.push(signal);
      if (signal === 'SIGKILL') {
        isKilled = true;
        queueMicrotask(() => finalizeClose(null));
        return true;
      }
      if (!behavior.ignoreSigterm) {
        isKilled = true;
        queueMicrotask(() => finalizeClose(null));
      }
      return true;
    }
  }) as unknown as ChildProcessWithoutNullStreams;

  const startExecution = async () => {
    recorded.stdinText = Buffer.concat(stdinChunks).toString('utf8');
    if (behavior.onSpawn) {
      await behavior.onSpawn(recorded);
    }

    if (behavior.spawnError) {
      emitter.emit('error', behavior.spawnError);
      return;
    }

    if (behavior.writeOutFileContent !== undefined) {
      const outIdx = recorded.args.indexOf('-o');
      const outPath = outIdx >= 0 ? recorded.args[outIdx + 1] : undefined;
      if (outPath) {
        await writeFile(outPath, behavior.writeOutFileContent, 'utf8');
      }
    }

    const emitAndClose = () => {
      if (closed) return;
      if (behavior.stdout) stdout.write(behavior.stdout);
      if (behavior.stderr) stderr.write(behavior.stderr);
      finalizeClose(behavior.exitCode ?? 0);
    };

    if (behavior.delayMs !== undefined && behavior.delayMs > 0) {
      completionTimer = setTimeout(emitAndClose, behavior.delayMs);
    } else if (!behavior.ignoreSigterm) {
      queueMicrotask(emitAndClose);
    }
  };

  stdin.on('finish', () => {
    void startExecution();
  });

  return child;
}

function createScriptedSpawn(behaviors: FakeProcessBehavior[]): {
  spawnImpl: CliSpawnFn;
  calls: RecordedSpawnCall[];
} {
  const calls: RecordedSpawnCall[] = [];
  let cursor = 0;

  const spawnImpl: CliSpawnFn = (command, args, options) => {
    const behavior = behaviors[cursor] ?? behaviors[behaviors.length - 1] ?? { stdout: '{"ok": true}', exitCode: 0 };
    cursor += 1;
    const recorded: RecordedSpawnCall = {
      command,
      args: [...args],
      options,
      stdinText: '',
      signals: []
    };
    calls.push(recorded);
    return createFakeChildProcess(behavior, recorded);
  };

  return { spawnImpl, calls };
}

function createFakeFileStatMap(files: Record<string, { isFile: boolean; mode?: number }>) {
  return (targetPath: string) => {
    const entry = files[targetPath];
    if (!entry) {
      const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return {
      isFile: () => entry.isFile,
      mode: entry.mode ?? 0o755
    };
  };
}

describe('buildAugmentedCliEnv 跨平台 PATH 补全', () => {
  it('macOS/Linux 动态基于 homedir 补全常见 CLI 目录并挑选最新 nvm node bin', () => {
    const baseEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: '/Users/example' };
    const env = buildAugmentedCliEnv(baseEnv, {
      platform: 'darwin',
      homeDir: '/Users/example',
      readdirSyncImpl: (dir) => {
        if (dir === '/Users/example/.nvm/versions/node') {
          return ['v18.19.1', 'v22.14.0', 'v20.11.5', 'not-a-version'];
        }
        return [];
      }
    });

    // 不修改原始 baseEnv
    expect(baseEnv.PATH).toBe('/usr/bin:/bin');

    const segments = (env.PATH ?? '').split(':');
    expect(segments).toContain('/usr/bin');
    expect(segments).toContain('/opt/homebrew/bin');
    expect(segments).toContain('/usr/local/bin');
    expect(segments).toContain('/Users/example/.local/bin');
    expect(segments).toContain('/Users/example/.npm-global/bin');
    expect(segments).toContain('/Users/example/.bun/bin');
    expect(segments).toContain('/Users/example/.volta/bin');
    expect(segments).toContain('/Users/example/.opencode/bin');
    expect(segments).toContain('/Users/example/.asdf/shims');
    expect(segments).toContain('/Users/example/.mise/shims');
    expect(segments).toContain('/Users/example/.nvm/versions/node/v22.14.0/bin');
    expect(segments).not.toContain('/Users/example/.nvm/versions/node/v18.19.1/bin');
  });

  it('Windows 补全 %APPDATA%\\npm 与 %USERPROFILE%\\.local\\bin 并合并 Path 键', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      APPDATA: 'C:\\Users\\example\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\example'
    };
    const env = buildAugmentedCliEnv(baseEnv, {
      platform: 'win32',
      homeDir: 'C:\\Users\\example'
    });

    expect(env.Path).toBeUndefined();
    const segments = (env.PATH ?? '').split(';');
    expect(segments).toContain('C:\\Windows\\System32');
    expect(segments).toContain('C:\\Users\\example\\AppData\\Roaming\\npm');
    expect(segments).toContain('C:\\Users\\example\\.local\\bin');
  });
});

describe('resolveCliExecutable 与 detectInstalledClis 防损坏回退、缓存与路径校验', () => {
  let tempRoot: string;

  beforeEach(async () => {
    clearCliProbeCache();
    tempRoot = await mkdtemp(join(tmpdir(), 'fh-cli-test-'));
  });

  afterEach(async () => {
    clearCliProbeCache();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('首候选为损坏 shim（返回非 0）时自动跳过并回退到下一个可用候选（含 ./node_modules/.bin）', async () => {
    const statSyncImpl = createFakeFileStatMap({
      '/usr/local/bin/codex': { isFile: true, mode: 0o755 },
      '/opt/homebrew/bin/codex': { isFile: true, mode: 0o755 },
      '/workspace/app/node_modules/.bin/codex': { isFile: true, mode: 0o755 }
    });

    const probedPaths: string[] = [];
    const probeImpl: CliProbeFn = async (execPath, args) => {
      probedPaths.push(execPath);
      expect(args).toEqual(['--version']);
      if (execPath === '/usr/local/bin/codex') {
        return { ok: false, version: null, exitCode: 127, errorMessage: 'bad npm shim' };
      }
      if (execPath === '/opt/homebrew/bin/codex') {
        return { ok: false, version: null, exitCode: 1, errorMessage: 'broken binary' };
      }
      return { ok: true, version: '0.114.0', exitCode: 0 };
    };

    const resolved = await resolveCliExecutable('codex', undefined, {
      platform: 'darwin',
      homeDir: '/Users/example',
      cwd: '/workspace/app',
      env: { PATH: '/usr/local/bin:/opt/homebrew/bin' },
      statSyncImpl,
      probeImpl
    });

    expect(resolved.installed).toBe(true);
    expect(resolved.executablePath).toBe('/workspace/app/node_modules/.bin/codex');
    expect(resolved.version).toBe('0.114.0');
    expect(resolved.skippedCandidates).toHaveLength(2);
    expect(probedPaths).toEqual([
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
      '/workspace/app/node_modules/.bin/codex'
    ]);
  });

  it('30s 内存缓存命中且支持 forceRefresh 强制重探', async () => {
    const statSyncImpl = createFakeFileStatMap({
      '/opt/homebrew/bin/claude': { isFile: true, mode: 0o755 }
    });
    const probeImpl = vi.fn<CliProbeFn>(async () => ({
      ok: true,
      version: '2.1.0',
      exitCode: 0
    }));

    const opts = {
      platform: 'darwin' as const,
      homeDir: '/Users/example',
      env: { PATH: '/opt/homebrew/bin' },
      statSyncImpl,
      probeImpl
    };

    const first = await resolveCliExecutable('claude', undefined, opts);
    const second = await resolveCliExecutable('claude', undefined, opts);
    const refreshed = await resolveCliExecutable('claude', undefined, { ...opts, forceRefresh: true });

    expect(first.installed).toBe(true);
    expect(second.installed).toBe(true);
    expect(refreshed.installed).toBe(true);
    expect(probeImpl).toHaveBeenCalledTimes(2);
  });

  it('严格校验 customPath：拒绝空路径、目录、不可执行文件与探测失败路径并给出明确诊断', async () => {
    const nonExecFile = join(tempRoot, 'not-exec-codex');
    await writeFile(nonExecFile, '#!/bin/sh\necho 1.0.0\n', 'utf8');
    await chmod(nonExecFile, 0o644);

    const execFile = join(tempRoot, 'good-codex');
    await writeFile(execFile, '#!/bin/sh\necho 1.2.3\n', 'utf8');
    await chmod(execFile, 0o755);

    const probeImpl = vi.fn<CliProbeFn>(async () => ({ ok: true, version: '1.2.3', exitCode: 0 }));

    // 空路径
    const emptyRes = await resolveCliExecutable('codex', '   ', { probeImpl });
    expect(emptyRes.installed).toBe(false);
    expect(emptyRes.diagnostic).toContain('不能为空');

    // 目录路径
    const dirRes = await resolveCliExecutable('codex', tempRoot, { probeImpl });
    expect(dirRes.installed).toBe(false);
    expect(dirRes.diagnostic).toContain('不能是目录');

    // 不可执行文件（仅 POSIX 平台校验可执行位）
    if (process.platform !== 'win32') {
      const nonExecRes = await resolveCliExecutable('codex', nonExecFile, { probeImpl });
      expect(nonExecRes.installed).toBe(false);
      expect(nonExecRes.diagnostic).toContain('可执行权限');
    }

    // 合法可执行文件通过探测
    const okRes = await resolveCliExecutable('codex', execFile, { probeImpl });
    expect(okRes.installed).toBe(true);
    expect(okRes.executablePath).toBe(execFile);
    expect(okRes.version).toBe('1.2.3');

    // 合法文件但探测返回非 0，不得静默回退
    const brokenProbe = vi.fn<CliProbeFn>(async () => ({
      ok: false,
      version: null,
      exitCode: 1,
      errorMessage: 'corrupted binary'
    }));
    const brokenRes = await resolveCliExecutable('codex', execFile, {
      forceRefresh: true,
      probeImpl: brokenProbe
    });
    expect(brokenRes.installed).toBe(false);
    expect(brokenRes.diagnostic).toContain('探测失败');
  });

  it('detectInstalledClis 并发探测全部 9 款 CLI 并返回完整状态视图', async () => {
    const statSyncImpl = createFakeFileStatMap({
      '/opt/homebrew/bin/codex': { isFile: true, mode: 0o755 },
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy': { isFile: true, mode: 0o755 },
      '/Users/example/.opencode/bin/opencode': { isFile: true, mode: 0o755 }
    });
    const probeImpl: CliProbeFn = async (execPath) => {
      if (execPath.endsWith('/codex')) return { ok: true, version: '0.114.0', exitCode: 0 };
      if (execPath.endsWith('/agy')) return { ok: true, version: '2.0.1', exitCode: 0 };
      if (execPath.endsWith('/opencode')) return { ok: true, version: '0.9.5', exitCode: 0 };
      return { ok: false, version: null, exitCode: 1 };
    };

    const detected = await detectInstalledClis({
      platform: 'darwin',
      homeDir: '/Users/example',
      cwd: '/workspace/app',
      env: { PATH: '/opt/homebrew/bin' },
      statSyncImpl,
      probeImpl
    });

    expect(detected).toHaveLength(9);
    expect(detected.map((item) => item.id)).toEqual(AI_CLI_PROVIDER_PRESETS.map((p) => p.id));

    const byId = new Map(detected.map((item) => [item.id, item]));
    expect(byId.get('codex')?.installed).toBe(true);
    expect(byId.get('codex')?.version).toBe('0.114.0');
    expect(byId.get('antigravity')?.installed).toBe(true);
    expect(byId.get('antigravity')?.executablePath).toBe('/Applications/Antigravity.app/Contents/Resources/app/bin/agy');
    expect(byId.get('opencode')?.installed).toBe(true);
    expect(byId.get('claude')?.installed).toBe(false);
    expect(byId.get('codebuddy')?.installed).toBe(false);
  });
});

describe('9 款 CLI 命令构造、输出剥壳与 CliAgentModelClient 完整闭环', () => {
  const SimpleSchema = z.object({ ok: z.boolean(), source: z.string() });
  let tempRoot: string;
  let fakeImageJpg: string;
  let fakeImagePng: string;

  beforeEach(async () => {
    clearCliProbeCache();
    tempRoot = await mkdtemp(join(tmpdir(), 'fh-cli-driver-test-'));
    fakeImageJpg = join(tempRoot, 'report-p1.jpg');
    fakeImagePng = join(tempRoot, 'report-p2.png');
    await writeFile(fakeImageJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    await writeFile(fakeImagePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  });

  afterEach(async () => {
    clearCliProbeCache();
    await rm(tempRoot, { recursive: true, force: true });
  });

  function createMockClient(
    cliId: V4CliProviderId,
    behaviors: FakeProcessBehavior[],
    extra?: Partial<ConstructorParameters<typeof CliAgentModelClient>[0]>
  ) {
    const preset = AI_CLI_PROVIDER_PRESETS.find((p) => p.id === cliId)!;
    const mockExec = `/opt/homebrew/bin/${preset.commandName}`;
    const scripted = createScriptedSpawn(behaviors);
    const client = new CliAgentModelClient({
      cliId,
      spawnImpl: scripted.spawnImpl,
      probeImpl: async () => ({ ok: true, version: '1.0.0', exitCode: 0 }),
      resolveOptions: {
        platform: 'darwin',
        homeDir: '/Users/example',
        env: { PATH: '/opt/homebrew/bin' },
        statSyncImpl: createFakeFileStatMap({ [mockExec]: { isFile: true, mode: 0o755 } })
      },
      ...extra
    });
    return { client, calls: scripted.calls, mockExec };
  }

  it('校验 channelKey 与 defaultConcurrency 默认值（空模型时归一为 default）', () => {
    const { client: defaultModelClient } = createMockClient('codex', []);
    expect(defaultModelClient.channelKey).toBe('cli_agent:codex:default');
    expect(defaultModelClient.defaultConcurrency).toBe(1);

    const { client: customModelClient } = createMockClient('antigravity', [], {
      model: 'gemini-4-neon-high',
      defaultConcurrency: 2
    });
    expect(customModelClient.channelKey).toBe('cli_agent:antigravity:gemini-4-neon-high');
    expect(customModelClient.defaultConcurrency).toBe(2);
  });

  it('codex：精确参数、stdin 传 prompt、优先读取 -o 输出文件并隔离暂存图片且清理临时目录', async () => {
    let observedTempDir = '';
    let observedStagedPath = '';
    let observedFileMode = 0;

    const { client, calls } = createMockClient(
      'codex',
      [
        {
          stdout: 'noisy progress log that is not json',
          writeOutFileContent: '{"ok": true, "source": "codex-out-file"}',
          onSpawn: async (call) => {
            observedTempDir = String(call.options.cwd ?? '');
            const imgIdx = call.args.indexOf('-i');
            observedStagedPath = call.args[imgIdx + 1] ?? '';
            const st = await stat(observedStagedPath);
            observedFileMode = st.mode & 0o777;
            const copiedBytes = await readFile(observedStagedPath);
            expect(copiedBytes).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
          }
        }
      ],
      { model: 'gpt-5.4-mini' }
    );

    const res = await client.generateStructured({
      purpose: 'extract',
      systemPrompt: '系统指令',
      userPrompt: '提取化验单',
      images: [{ path: fakeImageJpg, mimeType: 'image/jpeg', pageNumber: 1 }],
      schema: SimpleSchema
    });

    expect(res.data).toEqual({ ok: true, source: 'codex-out-file' });
    expect(res.httpCallsMade).toBe(1);
    expect(calls).toHaveLength(1);

    const call = calls[0]!;
    expect(call.options.shell).toBe(false);
    expect(call.args.slice(0, 7)).toEqual([
      'exec',
      '--sandbox',
      'read-only',
      '--ephemeral',
      '--skip-git-repo-check',
      '--color',
      'never'
    ]);
    expect(call.args).toContain('-C');
    expect(call.args).toContain('-o');
    expect(call.args).toContain('-m');
    expect(call.args).toContain('gpt-5.4-mini');
    expect(call.args).toContain('-i');
    expect(call.args[call.args.length - 1]).toBe('-');
    expect(call.stdinText).toContain('提取化验单');
    expect(observedStagedPath).toContain(join('pages', 'page-001.jpg'));
    if (process.platform !== 'win32') {
      expect(observedFileMode).toBe(0o600);
    }

    // 调用结束后隔离临时目录必须被彻底删除
    await expect(stat(observedTempDir)).rejects.toThrow();
  });

  it('antigravity (agy)：无图与带图参数切换、JSON 外壳 status===SUCCESS 校验与 response 抽取', async () => {
    // 无图
    const { client: textClient, calls: textCalls } = createMockClient(
      'antigravity',
      [{ stdout: JSON.stringify({ status: 'SUCCESS', response: '{"ok": true, "source": "agy-text"}' }) }],
      { model: 'gemini-4-neon-high' }
    );
    const textRes = await textClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      timeouts: { totalMs: 60_000 },
      schema: SimpleSchema
    });
    expect(textRes.data).toEqual({ ok: true, source: 'agy-text' });
    const textArgs = textCalls[0]!.args;
    expect(textArgs).toContain('--output-format');
    expect(textArgs).toContain('json');
    expect(textArgs).toContain('--disable-slash-commands');
    expect(textArgs).toContain('--print-timeout');
    expect(textArgs).toContain('60s');
    expect(textArgs).toContain('--model');
    expect(textArgs).toContain('gemini-4-neon-high');
    expect(textArgs).not.toContain('--add-dir');

    // 带图
    const { client: visionClient, calls: visionCalls } = createMockClient(
      'antigravity',
      [{ stdout: JSON.stringify({ status: 'SUCCESS', response: '{"ok": true, "source": "agy-vision"}' }) }]
    );
    const visionRes = await visionClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 'sys',
      userPrompt: '读图',
      images: [{ path: fakeImagePng, mimeType: 'image/png' }],
      schema: SimpleSchema
    });
    expect(visionRes.data).toEqual({ ok: true, source: 'agy-vision' });
    const visionArgs = visionCalls[0]!.args;
    expect(visionArgs).toContain('--add-dir');
    expect(visionArgs).toContain('--mode');
    expect(visionArgs).toContain('accept-edits');
    expect(visionArgs).toContain('--dangerously-skip-permissions');
    expect(visionArgs).toContain('--sandbox');
    expect(visionArgs).not.toContain('--model');
    const promptArg = visionArgs[visionArgs.indexOf('-p') + 1] ?? '';
    expect(promptArg).toContain('page-001.png');
  });

  it('claude：无图禁用工具 / 带图开放 Read 工具、解析 result 并识别 is_error', async () => {
    // 无图
    const { client: noImgClient, calls: noImgCalls } = createMockClient(
      'claude',
      [{ stdout: JSON.stringify({ is_error: false, result: '{"ok": true, "source": "claude-text"}' }) }],
      { model: 'sonnet' }
    );
    const res1 = await noImgClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 'SYS_PROMPT',
      userPrompt: 'USER_PROMPT',
      schema: SimpleSchema
    });
    expect(res1.data).toEqual({ ok: true, source: 'claude-text' });
    const args1 = noImgCalls[0]!.args;
    expect(args1).toEqual([
      '-p',
      '--output-format',
      'json',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--tools',
      '',
      '--system-prompt',
      'SYS_PROMPT',
      '--model',
      'sonnet'
    ]);
    expect(noImgCalls[0]!.stdinText).toBe('USER_PROMPT');

    // 带图
    const { client: imgClient, calls: imgCalls } = createMockClient(
      'claude',
      [{ stdout: JSON.stringify({ is_error: false, result: '{"ok": true, "source": "claude-img"}' }) }]
    );
    const res2 = await imgClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 'SYS',
      userPrompt: '读图',
      images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }],
      schema: SimpleSchema
    });
    expect(res2.data).toEqual({ ok: true, source: 'claude-img' });
    const args2 = imgCalls[0]!.args;
    expect(args2).toContain('--tools');
    expect(args2[args2.indexOf('--tools') + 1]).toBe('Read');
    expect(args2).toContain('--allowedTools');
    expect(args2).toContain('--permission-mode');
    expect(args2).toContain('bypassPermissions');
    expect(args2).toContain('--add-dir');
    expect(imgCalls[0]!.stdinText).toContain('page-001.jpg');

    // is_error 认证失败
    const { client: errClient } = createMockClient('claude', [
      { stdout: JSON.stringify({ is_error: true, result: 'Not logged in. Please run claude auth login.' }) }
    ]);
    await expect(
      errClient.generateStructured({
        purpose: 'review',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({ code: 'auth_failed', retryable: false });
  });

  it('gemini、qwen、kimi、opencode、iflow、codebuddy 命令构造与各自外壳剥离全部准确', async () => {
    // 1. gemini（含前置日志行 + --include-directories）
    const { client: geminiClient, calls: geminiCalls } = createMockClient(
      'gemini',
      [{ stdout: 'Loaded cached credentials.\n{"response": "{\\"ok\\": true, \\"source\\": \\"gemini\\"}"}' }],
      { model: 'gemini-3.8-flash' }
    );
    const geminiRes = await geminiClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 's',
      userPrompt: 'u',
      images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }],
      schema: SimpleSchema
    });
    expect(geminiRes.data).toEqual({ ok: true, source: 'gemini' });
    expect(geminiCalls[0]!.args).toContain('--approval-mode');
    expect(geminiCalls[0]!.args).toContain('plan');
    expect(geminiCalls[0]!.args).toContain('--include-directories');
    expect(geminiCalls[0]!.args).toContain('-m');
    expect(geminiCalls[0]!.args).toContain('gemini-3.8-flash');

    // 2. qwen（JSON 外壳 result + 纯文本兼容）
    const { client: qwenClient, calls: qwenCalls } = createMockClient(
      'qwen',
      [{ stdout: JSON.stringify({ result: '{"ok": true, "source": "qwen-envelope"}' }) }],
      { model: 'qwen3.5-plus' }
    );
    const qwenRes = await qwenClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(qwenRes.data).toEqual({ ok: true, source: 'qwen-envelope' });
    expect(qwenCalls[0]!.args).toContain('-o');
    expect(qwenCalls[0]!.args).toContain('json');
    expect(qwenCalls[0]!.args).toContain('-m');

    // 3. kimi（纯文本 stdout）
    const { client: kimiClient, calls: kimiCalls } = createMockClient(
      'kimi',
      [{ stdout: '```json\n{"ok": true, "source": "kimi"}\n```' }],
      { model: 'kimi-k2.5' }
    );
    const kimiRes = await kimiClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(kimiRes.data).toEqual({ ok: true, source: 'kimi' });
    expect(kimiCalls[0]!.args.slice(0, 4)).toEqual(['--print', '--output-format', 'text', '-p']);

    // 4. opencode（NDJSON 拼接 + -f 传图）
    const ndjson = [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'text', part: { text: '{"ok": true, ' } }),
      JSON.stringify({ type: 'text', part: { text: '"source": "opencode-ndjson"}' } }),
      JSON.stringify({ type: 'step_finish' })
    ].join('\n');
    const { client: opencodeClient, calls: opencodeCalls } = createMockClient('opencode', [{ stdout: ndjson }]);
    const opencodeRes = await opencodeClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 's',
      userPrompt: 'u',
      images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }],
      schema: SimpleSchema
    });
    expect(opencodeRes.data).toEqual({ ok: true, source: 'opencode-ndjson' });
    expect(opencodeCalls[0]!.args.slice(0, 3)).toEqual(['run', '--format', 'json']);
    expect(opencodeCalls[0]!.args).toContain('-f');

    // opencode 纯文本兼容
    const { client: opencodePlainClient } = createMockClient('opencode', [
      { stdout: '{"ok": true, "source": "opencode-plain"}' }
    ]);
    const opencodePlainRes = await opencodePlainClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(opencodePlainRes.data).toEqual({ ok: true, source: 'opencode-plain' });

    // 5. iflow
    const { client: iflowClient, calls: iflowCalls } = createMockClient('iflow', [
      { stdout: '{"ok": true, "source": "iflow"}' }
    ]);
    const iflowRes = await iflowClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(iflowRes.data).toEqual({ ok: true, source: 'iflow' });
    expect(iflowCalls[0]!.args[0]).toBe('-p');

    // 6. codebuddy（JSON 外壳 + 纯文本兼容）
    const { client: cbClient, calls: cbCalls } = createMockClient('codebuddy', [
      { stdout: JSON.stringify({ response: '{"ok": true, "source": "codebuddy"}' }) }
    ]);
    const cbRes = await cbClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(cbRes.data).toEqual({ ok: true, source: 'codebuddy' });
    expect(cbCalls[0]!.args).toContain('--output-format');
    expect(cbCalls[0]!.args).toContain('json');
  });

  it('超时先发 SIGTERM，宽限期未退出补发 SIGKILL，归类为 timeout 并清理临时目录', async () => {
    let observedTempDir = '';
    const { client, calls } = createMockClient(
      'kimi',
      [
        {
          ignoreSigterm: true,
          onSpawn: (call) => {
            observedTempDir = String(call.options.cwd ?? '');
          }
        }
      ],
      { killGraceMs: 30 }
    );

    await expect(
      client.generateStructured({
        purpose: 'assess',
        systemPrompt: 's',
        userPrompt: 'u',
        timeouts: { totalMs: 40 },
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'timeout',
      retryable: true
    });

    expect(calls[0]!.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await expect(stat(observedTempDir)).rejects.toThrow();
  });

  it('AbortSignal 取消时终止子进程并抛出不可重试 fatal 错误', async () => {
    const controller = new AbortController();
    const { client, calls } = createMockClient(
      'iflow',
      [{ delayMs: 2_000, stdout: '{"ok": true, "source": "late"}' }],
      { killGraceMs: 20 }
    );

    const promise = client.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      signal: controller.signal,
      schema: SimpleSchema
    });

    setTimeout(() => controller.abort(), 20);

    await expect(promise).rejects.toMatchObject({
      code: 'fatal',
      retryable: false
    });
    expect(calls[0]!.signals[0]).toBe('SIGTERM');
  });

  it('错误归一：未安装 fatal(含 installHint)、未登录 auth_failed(含 loginHint)、限流 rate_limited', async () => {
    // 1. 未安装 -> fatal + installHint
    const missingClient = new CliAgentModelClient({
      cliId: 'codex',
      probeImpl: async () => ({ ok: false, version: null, exitCode: 127 }),
      resolveOptions: {
        platform: 'darwin',
        homeDir: '/Users/example',
        env: { PATH: '/nonexistent/bin' },
        statSyncImpl: createFakeFileStatMap({})
      }
    });
    let caughtMissing: unknown;
    try {
      await missingClient.generateStructured({
        purpose: 'review',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      });
    } catch (err) {
      caughtMissing = err;
    }
    expect(caughtMissing).toBeInstanceOf(ModelError);
    expect((caughtMissing as ModelError).code).toBe('fatal');
    expect((caughtMissing as ModelError).safeMessage).toContain('npm install -g @openai/codex');

    // 2. 认证失败 -> auth_failed + loginHint
    const { client: authClient } = createMockClient('codex', [
      { exitCode: 1, stderr: 'Error: 401 Unauthorized - not logged in' }
    ]);
    let caughtAuth: unknown;
    try {
      await authClient.generateStructured({
        purpose: 'review',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      });
    } catch (err) {
      caughtAuth = err;
    }
    expect(caughtAuth).toBeInstanceOf(ModelError);
    expect((caughtAuth as ModelError).code).toBe('auth_failed');
    expect((caughtAuth as ModelError).retryable).toBe(false);
    expect((caughtAuth as ModelError).safeMessage).toContain('codex login');

    // 3. 限流 / 额度耗尽 -> rate_limited (retryable + retryAfterMs)
    const { client: rateClient } = createMockClient('gemini', [
      { exitCode: 1, stderr: 'HTTP 429 RESOURCE_EXHAUSTED: quota exceeded, retry after 15s' }
    ]);
    let caughtRate: unknown;
    try {
      await rateClient.generateStructured({
        purpose: 'review',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      });
    } catch (err) {
      caughtRate = err;
    }
    expect(caughtRate).toBeInstanceOf(ModelError);
    expect((caughtRate as ModelError).code).toBe('rate_limited');
    expect((caughtRate as ModelError).retryable).toBe(true);
    expect((caughtRate as ModelError).retryAfterMs).toBe(15_000);
  });

  it('JSON 首次解析失败自动带修正提示重跑 1 次；连续两次失败抛 invalid_output', async () => {
    // 第 1 次失败，第 2 次成功
    const { client: recoverClient, calls: recoverCalls } = createMockClient('kimi', [
      { stdout: '这里是一段无法解析的自然语言说明' },
      { stdout: '{"ok": true, "source": "repaired"}' }
    ]);
    const recovered = await recoverClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: '请输出结构化结果',
      schema: SimpleSchema
    });
    expect(recovered.data).toEqual({ ok: true, source: 'repaired' });
    expect(recovered.httpCallsMade).toBe(2);
    expect(recoverCalls).toHaveLength(2);
    const secondPromptArg = recoverCalls[1]!.args[recoverCalls[1]!.args.indexOf('-p') + 1] ?? '';
    expect(secondPromptArg).toContain('格式修正提示');

    // 连续两次都失败 -> invalid_output
    const { client: failClient, calls: failCalls } = createMockClient('kimi', [
      { stdout: 'not json 1' },
      { stdout: 'not json 2' }
    ]);
    await expect(
      failClient.generateStructured({
        purpose: 'assess',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'invalid_output',
      retryable: false,
      httpCallsMade: 2
    });
    expect(failCalls).toHaveLength(2);
  });

  it('无 shell 注入安全检查：恶意元字符原样经 argv 数组传递且 shell 强制为 false', async () => {
    const maliciousPrompt = '正常文本"; rm -rf /; $(whoami) `id` | cat /etc/passwd && echo pwned';
    const { client, calls } = createMockClient('iflow', [
      { stdout: '{"ok": true, "source": "safe"}' }
    ]);

    const res = await client.generateStructured({
      purpose: 'review',
      systemPrompt: 'safe system',
      userPrompt: maliciousPrompt,
      schema: SimpleSchema
    });

    expect(res.data.ok).toBe(true);
    expect(calls[0]!.options.shell).toBe(false);
    const passedPrompt = calls[0]!.args[calls[0]!.args.indexOf('-p') + 1] ?? '';
    expect(passedPrompt).toContain(maliciousPrompt);

    // 验证 buildCliCommandSpec 同样无命令字符串拼接
    const spec = buildCliCommandSpec({
      cliId: 'opencode',
      model: '',
      systemPrompt: 's',
      userPrompt: maliciousPrompt,
      tempWorkDir: '/tmp/fh-cli-demo',
      stagedPaths: [],
      totalMs: 30_000
    });
    expect(spec.args[0]).toBe('run');
    expect(spec.args[spec.args.length - 1]).toContain(maliciousPrompt);
  });

  it('checkConnection 仅校验 {"ok": true}，不读图、不接触工程目录，失败返回结构化结果', async () => {
    const { client, calls } = createMockClient('codex', [
      { writeOutFileContent: '{"ok": true}' }
    ]);
    const okResult = await client.checkConnection();
    expect(okResult.ok).toBe(true);
    expect(okResult.recipient).toContain('Codex');
    expect(calls[0]!.args).not.toContain('-i');
    expect(String(calls[0]!.options.cwd)).not.toBe(process.cwd());

    const { client: failingClient } = createMockClient('claude', [
      { exitCode: 1, stderr: 'authentication failed: please login' }
    ]);
    const failResult = await failingClient.checkConnection();
    expect(failResult.ok).toBe(false);
    expect(failResult.errorCode).toBe('auth_failed');
    expect(failResult.message).toContain('claude auth login');
  });
});
