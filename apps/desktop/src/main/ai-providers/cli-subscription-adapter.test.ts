import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexTurnFailure } from '../codex-turn-failure.js';
import {
  hasLocalCliAuthTrace,
  probeCliSubscriptionStatus,
  resolveCliExecutable,
  runCliSubscriptionTurn,
  type spawnCrossPlatformCli
} from './cli-subscription-adapter.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('多订阅 CLI 跨平台适配器 (cli-subscription-adapter)', () => {
  it('在 Windows 与 macOS 下正确探测 .exe / .cmd / %APPDATA%\\npm / homebrew / ~/.local/bin 可执行路径', () => {
    const existingWin = new Set([
      'C:\\Users\\example\\AppData\\Roaming\\npm\\claude.cmd',
      'C:\\Users\\example\\.local\\bin\\agy.exe',
      'D:\\Tools\\gemini.bat'
    ]);

    expect(
      resolveCliExecutable('claude_code', {
        platform: 'win32',
        env: {
          APPDATA: 'C:\\Users\\example\\AppData\\Roaming',
          USERPROFILE: 'C:\\Users\\example',
          Path: 'C:\\Windows\\System32;D:\\Tools'
        },
        homeDir: 'C:\\Users\\example',
        fileExists: (p) => existingWin.has(p)
      })
    ).toBe('C:\\Users\\example\\AppData\\Roaming\\npm\\claude.cmd');

    expect(
      resolveCliExecutable('antigravity', {
        platform: 'win32',
        env: {
          USERPROFILE: 'C:\\Users\\example',
          Path: 'C:\\Windows\\System32'
        },
        homeDir: 'C:\\Users\\example',
        fileExists: (p) => existingWin.has(p)
      })
    ).toBe('C:\\Users\\example\\.local\\bin\\agy.exe');

    expect(
      resolveCliExecutable('gemini_cli', {
        platform: 'win32',
        env: { Path: 'D:\\Tools' },
        homeDir: 'C:\\Users\\example',
        fileExists: (p) => existingWin.has(p)
      })
    ).toBe('D:\\Tools\\gemini.bat');

    const existingMac = new Set(['/opt/homebrew/bin/gemini', '/Users/example/.local/bin/claude']);
    expect(
      resolveCliExecutable('gemini_cli', {
        platform: 'darwin',
        env: { PATH: '/usr/bin:/bin', HOME: '/Users/example' },
        homeDir: '/Users/example',
        fileExists: (p) => existingMac.has(p)
      })
    ).toBe('/opt/homebrew/bin/gemini');

    expect(
      resolveCliExecutable('claude_code', {
        platform: 'darwin',
        env: { PATH: '/usr/bin:/bin', HOME: '/Users/example' },
        homeDir: '/Users/example',
        fileExists: (p) => existingMac.has(p)
      })
    ).toBe('/Users/example/.local/bin/claude');
  });

  it('仅二进制文件存在而无任何登录痕迹时，不会误报 authenticated=true', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'fh-cli-home-'));
    tempDirs.push(fakeHome);
    const fakeGeminiBin = join(fakeHome, 'gemini');
    writeFileSync(fakeGeminiBin, '#!/bin/sh\n', { mode: 0o700 });

    expect(hasLocalCliAuthTrace('gemini_cli', { homeDir: fakeHome, env: {} })).toBe(false);
    const beforeAuth = await probeCliSubscriptionStatus('gemini_cli', {
      explicitExecutable: fakeGeminiBin,
      homeDir: fakeHome,
      env: {},
      runCommandProbe: false
    });
    expect(beforeAuth.installed).toBe(true);
    expect(beforeAuth.authenticated).toBe(false);

    mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.gemini', 'oauth_creds.json'),
      JSON.stringify({ refresh_token: 'synthetic-token' })
    );

    const afterAuth = await probeCliSubscriptionStatus('gemini_cli', {
      explicitExecutable: fakeGeminiBin,
      homeDir: fakeHome,
      env: {},
      runCommandProbe: false
    });
    expect(afterAuth.authenticated).toBe(true);
  });

  it('封装 claude 与 gemini CLI 结构化调用，通过 stdin 安全送入 Prompt 并解析输出与 Token 指标', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'fh-cli-work-'));
    tempDirs.push(workDir);
    const sampleImg = join(workDir, 'origin.png');
    writeFileSync(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    let capturedArgs: readonly string[] = [];
    let capturedStdin = '';

    const fakeSpawn: typeof spawnCrossPlatformCli = (opts) => {
      capturedArgs = opts.args;
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        killed: boolean;
        kill: () => boolean;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        return true;
      };
      proc.stdin.on('data', (chunk: Buffer) => {
        capturedStdin += chunk.toString('utf8');
      });
      proc.stdin.on('end', () => {
        setImmediate(() => {
          proc.stdout.write(
            JSON.stringify({
              session_id: 'claude-sess-01',
              is_error: false,
              structured_output: { ok: true, label: 'Claude 订阅读取成功' },
              usage: { input_tokens: 95, output_tokens: 18, cache_read_input_tokens: 20 }
            })
          );
          proc.stdout.end();
          proc.emit('close', 0);
        });
      });
      return proc as never;
    };

    const claudeResult = await runCliSubscriptionTurn({
      provider: 'claude_code',
      executable: '/mock/bin/claude',
      workingDirectory: workDir,
      prompt: '提取化验单核心字段',
      imagePaths: [sampleImg],
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, label: { type: 'string' } },
        required: ['ok', 'label']
      },
      aiPreferences: {
        connectionMode: 'cli_subscription',
        cliProvider: 'claude_code',
        modelId: 'sonnet',
        reasoningEffort: 'high'
      },
      spawnProcess: fakeSpawn
    });

    expect(capturedArgs).toContain('-p');
    expect(capturedArgs).toContain('--output-format');
    expect(capturedArgs).toContain('--json-schema');
    expect(capturedArgs).toContain('--no-session-persistence');
    expect(capturedStdin).toContain('[imageIndex=0]');
    expect(claudeResult.threadId).toBe('claude-sess-01');
    expect(claudeResult.parsedOutput).toEqual({ ok: true, label: 'Claude 订阅读取成功' });
    expect(claudeResult.inputTokens).toBe(95);
    expect(claudeResult.cachedInputTokens).toBe(20);

    // 验证认证错误映射为 CodexTurnFailure(401)
    await expect(
      runCliSubscriptionTurn({
        provider: 'gemini_cli',
        executable: '/mock/bin/gemini',
        workingDirectory: workDir,
        prompt: '测试未登录',
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        aiPreferences: {
          connectionMode: 'cli_subscription',
          cliProvider: 'gemini_cli',
          modelId: 'gemini-2.5-pro',
          reasoningEffort: 'medium'
        },
        spawnProcess: () => {
          const proc = new EventEmitter() as EventEmitter & {
            stdin: PassThrough;
            stdout: PassThrough;
            stderr: PassThrough;
            killed: boolean;
            kill: () => boolean;
          };
          proc.stdin = new PassThrough();
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.killed = false;
          proc.kill = () => true;
          proc.stdin.resume();
          proc.stdin.on('end', () => {
            setImmediate(() => {
              proc.stderr.write('Error: Not logged in. Please authenticate first.');
              proc.stderr.end();
              proc.emit('close', 1);
            });
          });
          return proc as never;
        }
      })
    ).rejects.toThrow(CodexTurnFailure);
  });
});
