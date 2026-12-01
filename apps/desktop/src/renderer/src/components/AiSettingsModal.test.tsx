// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliProviderStatus, ExtendedAiPreferences, UpdateAiConnectionInput } from '../../../../../../packages/contracts/src/ai-connection.js';
import { AiSettingsModal } from './AiSettingsModal.js';

// 开启 React 18/19 测试环境 act 标记
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('AiSettingsModal 双轨多兼容连接设置弹窗', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function setNativeInputValue(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  it('支持切换到 API 直连、选择国内大模型预设、自由输入新模型 ID、一键测试并安全保存', async () => {
    const onSave = vi.fn<(input: UpdateAiConnectionInput) => Promise<void>>().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const onTestConnection = vi.fn().mockResolvedValue({
      ok: true,
      latencyMs: 128,
      recipient: 'API (dashscope.aliyuncs.com)',
      modelId: 'qwen-vl-max-2026-11',
      message: '接口连通正常，多模态配置可用。'
    });

    const initialPreferences: ExtendedAiPreferences = {
      modelId: 'gpt-5.4',
      reasoningEffort: 'high'
    };

    await act(async () => {
      root.render(
        <AiSettingsModal
          open={true}
          initialPreferences={initialPreferences}
          onClose={onClose}
          onSave={onSave}
          onTestConnection={onTestConnection}
        />
      );
    });

    // 切换到「方式一：直接填写 API 接口」标签页
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    const directApiTab = tabs.find((el) => el.textContent?.includes('方式一：直接填写 API 接口')) as HTMLButtonElement;
    expect(directApiTab).toBeTruthy();

    await act(async () => {
      directApiTab.click();
    });

    // 选择「阿里云百炼（通义千问）」预设
    const presetButtons = Array.from(container.querySelectorAll('button'));
    const bailianBtn = presetButtons.find((el) => el.textContent?.includes('阿里云百炼（通义千问）')) as HTMLButtonElement;
    expect(bailianBtn).toBeTruthy();

    await act(async () => {
      bailianBtn.click();
    });

    expect(container.textContent).toContain('当前资料接收服务方：阿里云百炼（API (dashscope.aliyuncs.com)）');

    // 自由输入未在固定列表里的新模型 ID + 填写 API Key
    const inputs = Array.from(container.querySelectorAll('input'));
    const keyInput = inputs.find((el) => el.type === 'password') as HTMLInputElement;
    const modelInput = inputs.find((el) => el.type === 'text') as HTMLInputElement;
    expect(keyInput).toBeTruthy();
    expect(modelInput).toBeTruthy();

    await act(async () => {
      setNativeInputValue(keyInput, 'sk-bailian-secret-999');
      setNativeInputValue(modelInput, 'qwen-vl-max-2026-11');
    });

    // 点击一键测试连接
    const testBtn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('一键测试连接')
    ) as HTMLButtonElement;
    await act(async () => {
      testBtn.click();
    });

    expect(onTestConnection).toHaveBeenCalledTimes(1);
    const [testedPrefs, transientKey] = onTestConnection.mock.calls[0]!;
    expect(testedPrefs).toMatchObject({
      connectionMode: 'direct_api',
      apiProvider: 'openai_compatible',
      apiPresetId: 'bailian',
      apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      modelId: 'qwen-vl-max-2026-11'
    });
    // 确保传给测试探针的偏好快照本身不含明文密钥，临时密钥只走独立 transient 参数
    expect('apiKey' in testedPrefs).toBe(false);
    expect(transientKey).toBe('sk-bailian-secret-999');
    expect(container.textContent).toContain('连接顺畅（响应耗时 128 ms）');

    // 点击保存连接设置
    const saveBtn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('保存连接设置')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      connectionMode: 'direct_api',
      apiProvider: 'openai_compatible',
      apiPresetId: 'bailian',
      apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      modelId: 'qwen-vl-max-2026-11',
      model: 'qwen-vl-max-2026-11',
      apiKey: 'sk-bailian-secret-999',
      hasApiKey: true
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('已保存密钥时不回显明文，支持留空保持原密钥或一键清空已存密钥', async () => {
    const onSave = vi.fn();
    const onClearApiKey = vi.fn();
    const initialPreferences: ExtendedAiPreferences = {
      connectionMode: 'direct_api',
      apiProvider: 'openai',
      apiPresetId: 'openai',
      apiBaseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4.1',
      hasApiKey: true,
      reasoningEffort: 'high'
    };

    await act(async () => {
      root.render(
        <AiSettingsModal
          open={true}
          initialPreferences={initialPreferences}
          hasSavedApiKey={true}
          onClose={() => undefined}
          onSave={onSave}
          onClearApiKey={onClearApiKey}
        />
      );
    });

    const keyInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(keyInput.value).toBe('');
    expect(container.textContent).toContain('已安全保存在本机加密钥匙串中');

    // 直接保存而不输入新密钥时，不传递 apiKey 字段（保留已有密钥）
    const saveBtn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('保存连接设置')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    expect(onSave.mock.calls[0]![0].apiKey).toBeUndefined();

    // 点击「清空已存密钥」后再保存，应传入 apiKey: null
    const clearBtn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('清空已存密钥')
    ) as HTMLButtonElement;
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn.click();
    });
    expect(onClearApiKey).toHaveBeenCalledWith('preset:openai', expect.objectContaining({ apiProvider: 'openai' }));

    await act(async () => {
      saveBtn.click();
    });
    expect(onSave.mock.calls[1]![0].apiKey).toBeNull();
  });

  it('订阅 CLI 模式下高亮已安装工具，将未安装 CLI 温和折叠在说明面板中而不报红错', async () => {
    const onSave = vi.fn();
    const cliStatuses: CliProviderStatus[] = [
      {
        provider: 'codex',
        label: 'Codex CLI',
        executableName: 'codex',
        installed: true,
        authenticated: true,
        displayLabel: 'user@example.com',
        statusHint: '已连接'
      },
      {
        provider: 'claude_code',
        label: 'Claude Code',
        executableName: 'claude',
        installed: true,
        authenticated: true,
        displayLabel: 'Claude Max',
        statusHint: '已连接'
      },
      {
        provider: 'gemini_cli',
        label: 'Gemini CLI',
        executableName: 'gemini',
        installed: false,
        authenticated: false,
        displayLabel: null,
        statusHint: '未在本机检测到 gemini'
      },
      {
        provider: 'antigravity',
        label: 'Antigravity CLI',
        executableName: 'agy',
        installed: false,
        authenticated: false,
        displayLabel: null,
        statusHint: '未在本机检测到 agy'
      }
    ];

    await act(async () => {
      root.render(
        <AiSettingsModal
          open={true}
          initialPreferences={{
            connectionMode: 'cli_subscription',
            cliProvider: 'codex',
            modelId: 'gpt-5.4',
            reasoningEffort: 'high'
          }}
          cliStatuses={cliStatuses}
          onClose={() => undefined}
          onSave={onSave}
        />
      );
    });

    // 未安装的 2 个工具温和折叠在 details 中
    const details = container.querySelector('details');
    expect(details).toBeTruthy();
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toContain('本机尚未安装的其他会员工具（2 项');

    // 点选已安装的 Claude Code 通道
    const claudeBtn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Claude 会员订阅（Claude Code）')
    ) as HTMLButtonElement;
    expect(claudeBtn).toBeTruthy();

    await act(async () => {
      claudeBtn.click();
    });

    expect(container.textContent).toContain('当前资料接收服务方：Claude Code（Anthropic/Claude）');

    const saveBtn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('保存连接设置')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionMode: 'cli_subscription',
        cliProvider: 'claude_code',
        modelId: 'sonnet'
      })
    );
  });
});
