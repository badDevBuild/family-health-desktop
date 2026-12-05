import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { AI_CLI_PROVIDER_PRESETS, type V4CliProviderId } from '@contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildAugmentedCliEnv,
  buildCliCommandSpec,
  clearCliProbeCache,
  CliAgentModelClient,
  defaultKillProcessTree,
  defaultProbeExecutable,
  detectInstalledClis,
  extractProbeErrorReason,
  extractProbeVersion,
  isCliChatInputSafe,
  OPENCODE_READONLY_CONFIG_CONTENT,
  prepareSpawnTarget,
  resolveCliExecutable,
  resolveWindowsCmdShimTarget,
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
  stdoutChunks?: Buffer[];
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
      if (behavior.stdoutChunks) {
        for (const chunk of behavior.stdoutChunks) {
          stdout.write(chunk);
        }
      } else if (behavior.stdout) {
        stdout.write(behavior.stdout);
      }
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

  it('antigravity (agy)：stream-json 经 stdin 传提示词、始终 --sandbox 且绝不带 accept-edits/bypassPermissions', async () => {
    // 无图（stream-json NDJSON 终态解析）
    const agyStreamOut = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-1' }),
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"ok": true}' } }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '{"ok": true, "source": "agy-stream-text"}',
          usage: { input_tokens: 120, output_tokens: 24 }
        }
      })
    ].join('\n');

    const { client: textClient, calls: textCalls } = createMockClient(
      'antigravity',
      [{ stdout: agyStreamOut }],
      { model: 'gemini-4-neon-high' }
    );
    const textRes = await textClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 'sys',
      userPrompt: 'usr-sensitive-summary',
      timeouts: { totalMs: 60_000 },
      schema: SimpleSchema
    });
    expect(textRes.data).toEqual({ ok: true, source: 'agy-stream-text' });
    expect(textRes.usage).toEqual({ inputTokens: 120, outputTokens: 24 });
    const textArgs = textCalls[0]!.args;
    expect(textArgs).toContain('--input-format');
    expect(textArgs).toContain('stream-json');
    expect(textArgs).toContain('--output-format');
    expect(textArgs).toContain('--disable-slash-commands');
    expect(textArgs).toContain('--print-timeout');
    expect(textArgs).toContain('60s');
    expect(textArgs).toContain('--sandbox');
    expect(textArgs).toContain('--model');
    expect(textArgs).toContain('gemini-4-neon-high');
    expect(textArgs).not.toContain('--add-dir');
    expect(textArgs).not.toContain('--mode');
    expect(textArgs).not.toContain('--dangerously-skip-permissions');
    expect(textArgs.join(' ')).not.toContain('usr-sensitive-summary');
    const parsedStdin = JSON.parse(textCalls[0]!.stdinText.trim()) as { event: string; message: { content: string } };
    expect(parsedStdin.event).toBe('user');
    expect(parsedStdin.message.content).toContain('usr-sensitive-summary');

    // 带图（仅追加 --add-dir tempWorkDir，仍保持 --sandbox 且绝不开启写权限）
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
    expect(visionArgs).toContain('--sandbox');
    expect(visionArgs).not.toContain('accept-edits');
    expect(visionArgs).not.toContain('--dangerously-skip-permissions');
    expect(visionArgs).not.toContain('--model');
    expect(visionCalls[0]!.stdinText).toContain('page-001.png');
  });

  it('claude：合并提示词走 stdin、无图禁用工具 / 带图最小 Read(tempWorkDir/**)+dontAsk、识别 is_error', async () => {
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
      '--model',
      'sonnet'
    ]);
    expect(args1).not.toContain('--system-prompt');
    expect(noImgCalls[0]!.stdinText).toContain('SYS_PROMPT');
    expect(noImgCalls[0]!.stdinText).toContain('USER_PROMPT');

    // 带图：相对路径 Read(./pages/**) + 显式禁用写/执行工具 + dontAsk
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
    expect(args2[args2.indexOf('--allowedTools') + 1]).toBe('Read(./pages/**)');
    expect(args2).toContain('--disallowedTools');
    expect(args2[args2.indexOf('--disallowedTools') + 1]).toBe(
      'Bash,Edit,Write,WebFetch,WebSearch,NotebookEdit,Glob,Grep'
    );
    expect(args2).toContain('--permission-mode');
    expect(args2[args2.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(args2).toContain('--add-dir');
    expect(args2).not.toContain('bypassPermissions');
    expect(args2).not.toContain('--system-prompt');
    expect(imgCalls[0]!.stdinText).toContain('./pages/page-001.jpg');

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
    // 1. gemini（长 prompt 走 stdin、-p ""、前置日志行 + --include-directories）
    const { client: geminiClient, calls: geminiCalls } = createMockClient(
      'gemini',
      [{ stdout: 'Loaded cached credentials.\n{"response": "{\\"ok\\": true, \\"source\\": \\"gemini\\"}"}' }],
      { model: 'gemini-3.8-flash' }
    );
    const geminiRes = await geminiClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 's',
      userPrompt: 'u-gemini-stdin',
      images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }],
      schema: SimpleSchema
    });
    expect(geminiRes.data).toEqual({ ok: true, source: 'gemini' });
    expect(geminiCalls[0]!.args[geminiCalls[0]!.args.indexOf('-p') + 1]).toBe('');
    expect(geminiCalls[0]!.stdinText).toContain('u-gemini-stdin');
    expect(geminiCalls[0]!.stdinText).toContain('page-001.jpg');
    expect(geminiCalls[0]!.args).toContain('--approval-mode');
    expect(geminiCalls[0]!.args).toContain('plan');
    expect(geminiCalls[0]!.args).toContain('--include-directories');
    expect(geminiCalls[0]!.args).toContain('-m');
    expect(geminiCalls[0]!.args).toContain('gemini-3.8-flash');

    // 2. qwen（长 prompt 走 stdin、JSON 外壳 result + 纯文本兼容）
    const { client: qwenClient, calls: qwenCalls } = createMockClient(
      'qwen',
      [{ stdout: JSON.stringify({ result: '{"ok": true, "source": "qwen-envelope"}' }) }],
      { model: 'qwen3.5-plus' }
    );
    const qwenRes = await qwenClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u-qwen-stdin',
      schema: SimpleSchema
    });
    expect(qwenRes.data).toEqual({ ok: true, source: 'qwen-envelope' });
    expect(qwenCalls[0]!.args[qwenCalls[0]!.args.indexOf('-p') + 1]).toBe('');
    expect(qwenCalls[0]!.stdinText).toContain('u-qwen-stdin');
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

    // 4. opencode（NDJSON 拼接 + -f 传图 + `--` 防 yargs 吞 prompt 且经 stdin 传正文）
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
      userPrompt: 'u-opencode-stdin',
      images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }],
      schema: SimpleSchema
    });
    expect(opencodeRes.data).toEqual({ ok: true, source: 'opencode-ndjson' });
    expect(opencodeCalls[0]!.args.slice(0, 3)).toEqual(['run', '--format', 'json']);
    expect(opencodeCalls[0]!.args).toContain('-f');
    expect(opencodeCalls[0]!.args[opencodeCalls[0]!.args.length - 1]).toBe('--');
    expect(opencodeCalls[0]!.stdinText).toContain('u-opencode-stdin');
    expect(opencodeCalls[0]!.options.env?.OPENCODE_CONFIG_CONTENT).toBe(OPENCODE_READONLY_CONFIG_CONTENT);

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

    // 验证 buildCliCommandSpec 同样无命令字符串拼接（opencode 经 stdin 传正文，尾端以 `--` 隔离）
    const spec = buildCliCommandSpec({
      cliId: 'opencode',
      model: '',
      systemPrompt: 's',
      userPrompt: maliciousPrompt,
      tempWorkDir: '/tmp/fh-cli-demo',
      stagedPaths: [],
      totalMs: 30_000
    });
    expect(spec.args).toEqual(['run', '--format', 'json', '--']);
    expect(spec.stdinText).toContain(maliciousPrompt);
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

  it('回归 #2：POSIX detached 进程组清理、Windows taskkill 进程树清理与孙进程继承 stdout 超时不挂起', async () => {
    // 1. 验证 defaultKillProcessTree 在 POSIX 使用负 pid 杀进程组
    const posixKillCalls: Array<[number, NodeJS.Signals]> = [];
    const fakePosixChild = { pid: 4242, kill: vi.fn() } as unknown as ChildProcessWithoutNullStreams;
    defaultKillProcessTree(fakePosixChild, 'SIGTERM', {
      platform: 'darwin',
      processKillImpl: (pid, sig) => {
        posixKillCalls.push([pid, sig]);
      }
    });
    expect(posixKillCalls).toEqual([[-4242, 'SIGTERM']]);

    // 2. 验证 defaultKillProcessTree 在 Windows 先等待 taskkill /T /F /PID 结束再回退 child.kill('SIGKILL')
    const order: string[] = [];
    const winTaskkillCalls: Array<{ command: string; args: string[] }> = [];
    const fakeWinChild = {
      pid: 5353,
      kill: vi.fn(() => {
        order.push('child.kill');
        return true;
      })
    } as unknown as ChildProcessWithoutNullStreams;
    await defaultKillProcessTree(fakeWinChild, 'SIGTERM', {
      platform: 'win32',
      spawnTaskkillImpl: async (command, args) => {
        winTaskkillCalls.push({ command, args: [...args] });
        await new Promise((r) => setTimeout(r, 20));
        order.push('taskkill.done');
      }
    });
    expect(winTaskkillCalls).toEqual([{ command: 'taskkill', args: ['/T', '/F', '/PID', '5353'] }]);
    expect(fakeWinChild.kill).toHaveBeenCalledWith('SIGKILL');
    expect(order).toEqual(['taskkill.done', 'child.kill']);

    // 3. 验证 POSIX 下 spawn 启用 detached: true
    const { client: detachedClient, calls: detachedCalls } = createMockClient('kimi', [
      { stdout: '{"ok": true, "source": "ok"}' }
    ]);
    await detachedClient.generateStructured({
      purpose: 'review',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    if (process.platform !== 'win32') {
      expect(detachedCalls[0]!.options.detached).toBe(true);
    }

    // 4. 真实 POSIX 轻量 node 孙进程继承 stdout 场景（不调起任何真实 CLI）：
    //    验证 totalMs=200ms 时进程组被及时清理、绝不阻塞到孙进程 15 秒自然退出。
    if (process.platform !== 'win32') {
      const grandchildScript = [
        'const { spawn } = require("node:child_process");',
        'spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: ["ignore", "inherit", "inherit"] });',
        'setTimeout(() => {}, 15000);'
      ].join(' ');
      const realChildSpawn: CliSpawnFn = (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', grandchildScript], opts);

      const mockExec = '/opt/homebrew/bin/kimi';
      const client = new CliAgentModelClient({
        cliId: 'kimi',
        spawnImpl: realChildSpawn,
        killProcessTreeImpl: (child, signal) => defaultKillProcessTree(child, signal),
        killGraceMs: 100,
        probeImpl: async () => ({ ok: true, version: '1.0.0', exitCode: 0 }),
        resolveOptions: {
          platform: 'darwin',
          homeDir: '/Users/example',
          env: { PATH: '/opt/homebrew/bin' },
          statSyncImpl: createFakeFileStatMap({ [mockExec]: { isFile: true, mode: 0o755 } })
        }
      });

      const t0 = Date.now();
      await expect(
        client.generateStructured({
          purpose: 'assess',
          systemPrompt: 's',
          userPrompt: 'u',
          timeouts: { totalMs: 200 },
          schema: SimpleSchema
        })
      ).rejects.toMatchObject({ code: 'timeout', retryable: true });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(2_000);
    }
  });

  it('回归 #3：spawn 抛出 E2BIG 时归一为不可重试 context_too_large，绝不误报 server_busy 或检查登录态', async () => {
    const e2bigError = new Error('spawn E2BIG') as NodeJS.ErrnoException;
    e2bigError.code = 'E2BIG';

    const { client } = createMockClient('antigravity', [{ spawnError: e2bigError }]);
    let caught: unknown;
    try {
      await client.generateStructured({
        purpose: 'extract',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ModelError);
    expect((caught as ModelError).code).toBe('context_too_large');
    expect((caught as ModelError).retryable).toBe(false);
    expect((caught as ModelError).safeMessage).toContain('E2BIG');
    expect((caught as ModelError).safeMessage).not.toContain('登录');
  });

  it('回归 #5/#7：extractProbeErrorReason 仅返回固定脱敏错误类型，绝不泄露原始 stderr、路径或密钥', () => {
    const nodeCrashStderr = [
      'file:///opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js:108',
      'throw new Error("Missing optional dependency @openai/codex-darwin-arm64 token=sk-secret-xyz at /Users/example/bin/codex");',
      '      ^',
      'Error: Missing optional dependency @openai/codex-darwin-arm64 token=sk-secret-xyz',
      '    at file:///opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js:108:7'
    ].join('\n');

    const reason = extractProbeErrorReason(nodeCrashStderr, '', 1);
    expect(reason).toBe('缺少运行依赖或安装不完整');
    expect(reason).not.toContain('file:///opt/homebrew');
    expect(reason).not.toContain('/Users/example');
    expect(reason).not.toContain('sk-secret-xyz');

    const unknownStderr = 'Sensitive dump: Bearer eyJhbGciOiJIUzI1NiJ9 at C:\\Users\\example\\secret.txt';
    const unknownReason = extractProbeErrorReason(unknownStderr, '', 2);
    expect(unknownReason).toBe('版本探测异常（退出码 2）');
    expect(unknownReason).not.toContain('Bearer');
    expect(unknownReason).not.toContain('C:\\Users\\example');
  });

  it('回归 Codex #3：buildAugmentedCliEnv 严格白名单过滤，隔离第三方 API Key 与跨厂配置变量', () => {
    const noisyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/Users/example',
      LANG: 'zh_CN.UTF-8',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      CODEX_HOME: '/Users/example/.codex',
      CLAUDE_CONFIG_DIR: '/Users/example/.claude',
      GEMINI_CLI_HOME: '/Users/example/.gemini',
      OPENAI_API_KEY: 'sk-openai-leak',
      ANTHROPIC_API_KEY: 'sk-ant-leak',
      IFLOW_API_KEY: 'iflow-leak',
      AWS_SECRET_ACCESS_KEY: 'aws-leak',
      CUSTOM_PRIVATE_TOKEN: 'secret-leak'
    };

    const codexEnv = buildAugmentedCliEnv(noisyEnv, {
      cliId: 'codex',
      platform: 'darwin',
      homeDir: '/Users/example',
      readdirSyncImpl: () => []
    });

    expect(codexEnv.HOME).toBe('/Users/example');
    expect(codexEnv.LANG).toBe('zh_CN.UTF-8');
    expect(codexEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(codexEnv.CODEX_HOME).toBe('/Users/example/.codex');
    // 禁止透传其他 CLI 配置或任何第三方 API Key
    expect(codexEnv.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(codexEnv.GEMINI_CLI_HOME).toBeUndefined();
    expect(codexEnv.OPENAI_API_KEY).toBeUndefined();
    expect(codexEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(codexEnv.IFLOW_API_KEY).toBeUndefined();
    expect(codexEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(codexEnv.CUSTOM_PRIVATE_TOKEN).toBeUndefined();
  });

  it('回归 Codex #2/#6：超过安全 argv 字节预算前提前抛出 context_too_large 且不调起子进程', async () => {
    const hugePrompt = '体检项目数值'.repeat(30_000); // > 180 KiB
    const { client, calls } = createMockClient('iflow', [{ stdout: '{"ok": true, "source": "never"}' }]);

    await expect(
      client.generateStructured({
        purpose: 'extract',
        systemPrompt: 's',
        userPrompt: hugePrompt,
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'context_too_large',
      retryable: false
    });
    expect(calls).toHaveLength(0);
  });

  it('回归 Codex #4：defaultProbeExecutable 探测进程孵化孙进程持住 stdout 时超时也能及时清理进程树', async () => {
    if (process.platform === 'win32') return;
    const grandchildProbeScript = [
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: ["ignore", "inherit", "inherit"] });',
      'setTimeout(() => {}, 15000);'
    ].join(' ');

    const t0 = Date.now();
    const result = await defaultProbeExecutable(process.execPath, ['-e', grandchildProbeScript], {
      env: buildAugmentedCliEnv(process.env, { cliId: 'codex' }),
      timeoutMs: 200,
      killGraceMs: 100
    });
    const elapsed = Date.now() - t0;

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toBe('版本探测超时');
    expect(elapsed).toBeLessThan(2_000);
  });

  it('回归 Codex #5：同步 spawn 抛错无 timeoutTimer TDZ，且 win32 安全解析 npm .cmd shim 或结构化拒绝非 Node 批处理', async () => {
    // 1. 同步抛错无 TDZ ReferenceError
    const syncThrowSpawn: CliSpawnFn = () => {
      const err = new Error('spawn EINVAL') as NodeJS.ErrnoException;
      err.code = 'EINVAL';
      throw err;
    };
    const probeRes = await defaultProbeExecutable('/opt/homebrew/bin/codex', ['--version'], {
      env: { PATH: '/opt/homebrew/bin' },
      timeoutMs: 1_000,
      spawnImpl: syncThrowSpawn
    });
    expect(probeRes.ok).toBe(false);
    expect(probeRes.errorMessage).toBe('当前平台不支持直接启动该脚本格式');

    // 2. Windows npm .cmd shim：优先查找 PATH 中外部 node.exe；找不到而回退 process.execPath 时必须注入 ELECTRON_RUN_AS_NODE=1
    const shimPath = 'C:\\Users\\example\\AppData\\Roaming\\npm\\codex.cmd';
    const targetJs = 'C:\\Users\\example\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
    const externalNode = 'C:\\Program Files\\nodejs\\node.exe';
    const npmShimBody = '@ECHO off\r\n"%dp0%\\node.exe"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
    const resolvedJs = resolveWindowsCmdShimTarget(shimPath, {
      readFileSyncImpl: () => npmShimBody,
      statSyncImpl: createFakeFileStatMap({ [targetJs]: { isFile: true, mode: 0o644 } })
    });
    expect(resolvedJs).toBe(targetJs);

    // 2a. PATH 中存在外部 node.exe：直接使用外部 node.exe，无需 ELECTRON_RUN_AS_NODE
    const preparedWithExternalNode = prepareSpawnTarget(shimPath, ['--version'], {
      platform: 'win32',
      env: { PATH: 'C:\\Program Files\\nodejs;C:\\Windows\\System32' },
      nodeExecPath: 'C:\\Program Files\\FamilyHealth\\FamilyHealth.exe',
      readFileSyncImpl: () => npmShimBody,
      statSyncImpl: createFakeFileStatMap({
        [targetJs]: { isFile: true, mode: 0o644 },
        [externalNode]: { isFile: true, mode: 0o755 }
      })
    });
    expect(preparedWithExternalNode).toEqual({
      ok: true,
      command: externalNode,
      args: [targetJs, '--version']
    });

    // 2b. PATH 中找不到 node.exe，回退到 Electron 宿主 .exe 时必须注入 ELECTRON_RUN_AS_NODE: '1'
    const electronHost = 'C:\\Program Files\\FamilyHealth\\FamilyHealth.exe';
    const preparedFallbackElectron = prepareSpawnTarget(shimPath, ['--version'], {
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      nodeExecPath: electronHost,
      readFileSyncImpl: () => npmShimBody,
      statSyncImpl: createFakeFileStatMap({ [targetJs]: { isFile: true, mode: 0o644 } })
    });
    expect(preparedFallbackElectron).toEqual({
      ok: true,
      command: electronHost,
      args: [targetJs, '--version'],
      envPatch: { ELECTRON_RUN_AS_NODE: '1' }
    });

    // 验证 defaultProbeExecutable 与 spawnCliOnce 均会把 ELECTRON_RUN_AS_NODE='1' 注入到子进程 env
    const probeSpawned = createScriptedSpawn([{ stdout: 'codex-cli 0.114.0' }]);
    const probeFallbackRes = await defaultProbeExecutable(shimPath, ['--version'], {
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      timeoutMs: 1_000,
      nodeExecPath: electronHost,
      readFileSyncImpl: () => npmShimBody,
      statSyncImpl: createFakeFileStatMap({ [targetJs]: { isFile: true, mode: 0o644 } }),
      spawnImpl: probeSpawned.spawnImpl
    });
    expect(probeFallbackRes.ok).toBe(true);
    expect(probeFallbackRes.version).toBe('0.114.0');
    expect(probeSpawned.calls[0]!.command).toBe(electronHost);
    expect(probeSpawned.calls[0]!.options.env?.ELECTRON_RUN_AS_NODE).toBe('1');

    const runSpawned = createScriptedSpawn([{ writeOutFileContent: '{"ok": true, "source": "win-shim"}' }]);
    const winClient = new CliAgentModelClient({
      cliId: 'codex',
      executablePath: shimPath,
      spawnImpl: runSpawned.spawnImpl,
      probeImpl: async () => ({ ok: true, version: '0.114.0', exitCode: 0 }),
      resolveOptions: {
        platform: 'win32',
        homeDir: 'C:\\Users\\example',
        env: { PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\example', APPDATA: 'C:\\Users\\example\\AppData\\Roaming' },
        nodeExecPath: electronHost,
        readFileSyncImpl: () => npmShimBody,
        statSyncImpl: createFakeFileStatMap({
          [shimPath]: { isFile: true, mode: 0o644 },
          [targetJs]: { isFile: true, mode: 0o644 }
        })
      }
    });
    const winRes = await winClient.generateStructured({
      purpose: 'review',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(winRes.data).toEqual({ ok: true, source: 'win-shim' });
    expect(runSpawned.calls[0]!.command).toBe(electronHost);
    expect(runSpawned.calls[0]!.options.env?.ELECTRON_RUN_AS_NODE).toBe('1');

    // 3. 无法安全解析的非 Node .cmd/.bat 返回结构化失败，避免 shell:false 直接 EINVAL
    const preparedBad = prepareSpawnTarget('C:\\Users\\example\\custom.bat', ['--version'], {
      platform: 'win32',
      readFileSyncImpl: () => '@ECHO off\r\necho hello\r\n',
      statSyncImpl: createFakeFileStatMap({})
    });
    expect(preparedBad.ok).toBe(false);
  });

  it('回归 Codex #14/#7：extractProbeVersion 无语义版本号返回 null；超时/取消父进程先退也补发进程组 SIGKILL', async () => {
    // 1. 无语义版本号时不原样透传输出文本
    expect(extractProbeVersion('Welcome to MyTool CLI (no version info)', '')).toBeNull();
    expect(extractProbeVersion('codex-cli v0.114.0-beta.1', '')).toBe('0.114.0-beta.1');

    // 2. 取消时即便父进程收到 SIGTERM 立刻退出（尚未到 killGraceMs），收尾前仍补发一次 SIGKILL 清场防竞态
    const killSignals: NodeJS.Signals[] = [];
    const controller = new AbortController();
    const { client } = createMockClient(
      'iflow',
      [{ delayMs: 2_000, stdout: '{"ok": true, "source": "late"}' }],
      {
        killGraceMs: 500,
        killProcessTreeImpl: (child, signal) => {
          killSignals.push(signal);
          child.kill(signal);
        }
      }
    );

    const pending = client.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      signal: controller.signal,
      schema: SimpleSchema
    });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'fatal', retryable: false });
    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('回归 Codex #7：多字节 UTF-8 中文在两个 Buffer 边界切开时零 \\uFFFD 乱码', async () => {
    const fullPayload = JSON.stringify({
      ok: true,
      source: '血压偏高建议复查血脂血糖与甲状腺功能'
    });
    const fullBuf = Buffer.from(fullPayload, 'utf8');
    // 故意在首个 3 字节中文字符（“血” 占 3 字节）中间切开
    const hanStart = fullBuf.indexOf(Buffer.from('血', 'utf8'));
    expect(hanStart).toBeGreaterThan(0);
    const chunk1 = fullBuf.subarray(0, hanStart + 1);
    const chunk2 = fullBuf.subarray(hanStart + 1, hanStart + 5);
    const chunk3 = fullBuf.subarray(hanStart + 5);

    const { client } = createMockClient('kimi', [
      { stdoutChunks: [chunk1, chunk2, chunk3] }
    ]);
    const res = await client.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: SimpleSchema
    });
    expect(res.data.source).toBe('血压偏高建议复查血脂血糖与甲状腺功能');
    expect(res.data.source).not.toContain('\uFFFD');
  });

  it('回归 #9：初始调用与 JSON 格式修正重跑共享同一个 deadlineAt 总时长预算，避免最坏耗时翻倍', async () => {
    // 总预算 180ms：第 1 次耗时 130ms 返回非法 JSON，第 2 次若耗时 500ms 应在剩余 ~50ms 内超时，总耗时远小于 2*180ms
    const { client, calls } = createMockClient(
      'kimi',
      [
        { delayMs: 130, stdout: 'invalid non-json text' },
        { delayMs: 500, stdout: '{"ok": true, "source": "too-late"}' }
      ],
      { killGraceMs: 25 }
    );

    const t0 = Date.now();
    await expect(
      client.generateStructured({
        purpose: 'assess',
        systemPrompt: 's',
        userPrompt: 'u',
        timeouts: { totalMs: 180 },
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'timeout',
      retryable: true
    });
    const elapsed = Date.now() - t0;

    expect(calls).toHaveLength(2);
    expect(elapsed).toBeLessThan(320);
  });

  it('streamChat 支持多轮问答历史拼接、最新用户图片只读暂存与自由文本直出', async () => {
    const deltas: string[] = [];
    const { client, calls } = createMockClient(
      'codex',
      [{ writeOutFileContent: '结合您近期的体检记录，建议少食多餐并留意血压变化。' }]
    );

    const res = await client.streamChat({
      systemPrompt: '家庭健康助手系统指令',
      messages: [
        { role: 'user', content: '上一轮问题' },
        { role: 'assistant', content: '上一轮回答' },
        { role: 'user', content: '帮我看下这张药盒说明', images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }] }
      ],
      onDelta: (d) => deltas.push(d)
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.stdinText).toContain('[用户历史提问]\n上一轮问题');
    expect(calls[0]!.stdinText).toContain('[健康助手]\n上一轮回答');
    expect(calls[0]!.stdinText).toContain('[用户当前提问]\n帮我看下这张药盒说明');
    expect(calls[0]!.args).toContain('-i');
    expect(res.text).toBe('结合您近期的体检记录，建议少食多餐并留意血压变化。');
    expect(deltas).toEqual([res.text]);
  });

  it('回归：禁阻仅靠 CLI 参数传递对话文本的提供商，并按时间从旧到新顺序统一图片编号', async () => {
    expect(isCliChatInputSafe('codex')).toBe(true);
    expect(isCliChatInputSafe('claude')).toBe(true);
    expect(isCliChatInputSafe('kimi')).toBe(false);
    expect(isCliChatInputSafe('iflow')).toBe(false);
    expect(isCliChatInputSafe('codebuddy')).toBe(false);

    const { client: kimiClient, calls: kimiCalls } = createMockClient('kimi', [{ stdout: 'should-not-run' }]);
    await expect(
      kimiClient.streamChat({
        systemPrompt: 's',
        messages: [{ role: 'user', content: 'u' }]
      })
    ).rejects.toMatchObject({ code: 'fatal', httpCallsMade: 0 });
    await expect(
      kimiClient.generateStructured({
        purpose: 'chat_note',
        systemPrompt: 's',
        userPrompt: 'u',
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({ code: 'fatal', httpCallsMade: 0 });
    expect(kimiCalls).toHaveLength(0);

    const { client: codexClient, calls: codexCalls } = createMockClient(
      'codex',
      [{ writeOutFileContent: '已同时对比历史报告图与当前药盒。' }]
    );
    await codexClient.streamChat({
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: '历史发过化验单', images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }] },
        { role: 'assistant', content: '已查看第一张图' },
        { role: 'user', content: '现在拍了药盒', images: [{ path: fakeImageJpg, mimeType: 'image/jpeg' }] }
      ]
    });
    const stdin = codexCalls[0]!.stdinText;
    const histIdx = stdin.indexOf('附图 1');
    const curIdx = stdin.indexOf('附图 2');
    expect(histIdx).toBeGreaterThan(-1);
    expect(curIdx).toBeGreaterThan(histIdx);

    // 传入两张不同内容图片，验证两轮暂存内容顺序与附图 1/2 严格对应，且 OpenCode NDJSON 不混入 reasoning
    const distinctDir = await mkdtemp(join(tmpdir(), 'cli-distinct-img-'));
    try {
      const distinctImg1 = join(distinctDir, 'distinct-1.jpg');
      const distinctImg2 = join(distinctDir, 'distinct-2.jpg');
      await writeFile(distinctImg1, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0xff, 0xd9]));
      await writeFile(distinctImg2, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x22, 0xff, 0xd9]));
      const stagedContents: number[][] = [];
      const { client: orderClient, calls: orderCalls } = createMockClient('codex', [{
        writeOutFileContent: '已按顺序查看两张图片。',
        onSpawn: async (call) => {
          for (let k = 0; k < call.args.length; k += 1) {
            if (call.args[k] === '-i' && call.args[k + 1]) {
              const buf = await readFile(call.args[k + 1]!);
              stagedContents.push([...buf]);
            }
          }
        }
      }]);
      await orderClient.streamChat({
        systemPrompt: 'sys',
        messages: [
          { role: 'user', content: '较早提问', images: [{ path: distinctImg1, mimeType: 'image/jpeg' }] },
          { role: 'assistant', content: '已收到' },
          { role: 'user', content: '最新提问', images: [{ path: distinctImg2, mimeType: 'image/jpeg' }] }
        ]
      });
      expect(stagedContents).toEqual([
        [0xff, 0xd8, 0xff, 0xe0, 0x11, 0xff, 0xd9],
        [0xff, 0xd8, 0xff, 0xe0, 0x22, 0xff, 0xd9]
      ]);
      expect(orderCalls[0]!.stdinText).toContain('较早提问（附带图片：附图 1）');
      expect(orderCalls[0]!.stdinText).toContain('最新提问（附带图片：附图 2）');
    } finally {
      await rm(distinctDir, { recursive: true, force: true });
    }

    const { client: opencodeClient } = createMockClient('opencode', [{
      stdout: [
        JSON.stringify({ type: 'reasoning', part: { type: 'reasoning', text: '内部思考链条' } }),
        JSON.stringify({ type: 'tool_use', content: '工具调用内部内容不应混入正文' }),
        JSON.stringify({ type: 'tool_result', part: { type: 'text', text: '工具返回文本不应混入正文' } }),
        JSON.stringify({ type: 'text', part: { type: 'text', text: '正式回答内容。' } })
      ].join('\n')
    }]);
    const opencodeRes = await opencodeClient.streamChat({
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: '咨询指标' }]
    });
    expect(opencodeRes.text).toBe('正式回答内容。');
    expect(opencodeRes.text).not.toContain('内部思考链条');
    expect(opencodeRes.text).not.toContain('工具调用内部内容');
    expect(opencodeRes.text).not.toContain('工具返回文本');

    // OpenCode 普通业务 JSON 含 "type": "visit_reason"、"lab_report"(含 part) 或无 type 均保留原串
    const BusinessSchema = z.object({ type: z.string(), ok: z.boolean() });
    const { client: opencodeBizJsonClient } = createMockClient('opencode', [{
      stdout: JSON.stringify({ type: 'lab_report', ok: true })
    }]);
    const bizRes = await opencodeBizJsonClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: BusinessSchema
    });
    expect(bizRes.data).toEqual({ type: 'lab_report', ok: true });

    const { client: opencodeVisitReasonClient } = createMockClient('opencode', [{
      stdout: JSON.stringify({ type: 'visit_reason', ok: true })
    }]);
    const visitReasonRes = await opencodeVisitReasonClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: BusinessSchema
    });
    expect(visitReasonRes.data).toEqual({ type: 'visit_reason', ok: true });

    const PlainContentSchema = z.object({ content: z.string(), value: z.number() });
    const { client: opencodePlainContentClient } = createMockClient('opencode', [{
      stdout: JSON.stringify({ content: 'SYNTH_CONTENT', value: 1 })
    }]);
    const plainContentRes = await opencodePlainContentClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: PlainContentSchema
    });
    expect(plainContentRes.data).toEqual({ content: 'SYNTH_CONTENT', value: 1 });

    // OpenCode 业务 JSON 含数值字段 "error": 0.2 时不误判为 CLI 错误信封；真实错误信封仍正常抛错
    const NumericErrorFieldSchema = z.object({ reading: z.number(), error: z.number() });
    const { client: opencodeNumericErrClient } = createMockClient('opencode', [{
      stdout: JSON.stringify({ reading: 12, error: 0.2 })
    }]);
    const numErrRes = await opencodeNumericErrClient.generateStructured({
      purpose: 'assess',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: NumericErrorFieldSchema
    });
    expect(numErrRes.data).toEqual({ reading: 12, error: 0.2 });

    const { client: opencodeRealErrClient } = createMockClient('opencode', [{
      stdout: JSON.stringify({ error: 'rate limit exceeded' })
    }]);
    await expect(
      opencodeRealErrClient.streamChat({ systemPrompt: 's', messages: [{ role: 'user', content: 'u' }] })
    ).rejects.toThrow();
  });
});
