import { inspect } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiKeyVault, type SafeStorageBackend } from './api-key-vault.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ApiKeyVault 加密存取与无桌面回退保护', () => {
  it('safeStorage 可用时走系统钥匙串加密存取，磁盘文件绝不含明文密钥', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fh-vault-safe-'));
    tempDirs.push(dir);

    const mockSafeStorage: SafeStorageBackend = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain.split('').reverse().join(''), 'utf8'),
      decryptString: (buf) => buf.toString('utf8').split('').reverse().join('')
    };

    const vault = new ApiKeyVault({ storageDir: dir, safeStorage: mockSafeStorage });
    const secret = 'test-dummy-openai-secret-998877';
    vault.setApiKey('preset:openai', secret);

    expect(vault.hasApiKey('preset:openai')).toBe(true);
    expect(vault.getApiKey('preset:openai')).toBe(secret);
    expect(vault.listConfiguredProviders()).toEqual(['preset:openai']);

    const rawOnDisk = readFileSync(join(dir, 'ai-api-keys.vault.json'), 'utf8');
    expect(rawOnDisk).not.toContain(secret);
    expect(JSON.parse(rawOnDisk).entries['preset:openai'].scheme).toBe('safeStorage');

    // JSON 序列化与 inspect 绝不暴露明文
    expect(JSON.stringify(vault)).not.toContain(secret);
    expect(inspect(vault)).toBe('[ApiKeyVault REDACTED]');

    vault.deleteApiKey('preset:openai');
    expect(vault.hasApiKey('preset:openai')).toBe(false);
    expect(vault.getApiKey('preset:openai')).toBeNull();
  });

  it('safeStorage 不可用时回退本地 0o600 AES-256-GCM 加密存储，支持跨实例读取', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fh-vault-fallback-'));
    tempDirs.push(dir);

    const unavailableBackend: SafeStorageBackend = {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('UNAVAILABLE');
      },
      decryptString: () => {
        throw new Error('UNAVAILABLE');
      }
    };

    const vault1 = new ApiKeyVault({ storageDir: dir, safeStorage: unavailableBackend });
    const geminiSecret = 'test-dummy-gemini-secret-112233';
    vault1.setApiKey('preset:gemini', geminiSecret);

    const vaultFile = join(dir, 'ai-api-keys.vault.json');
    const rawOnDisk = readFileSync(vaultFile, 'utf8');
    expect(rawOnDisk).not.toContain(geminiSecret);
    expect(JSON.parse(rawOnDisk).entries['preset:gemini'].scheme).toBe('localProtected');

    if (process.platform !== 'win32') {
      const mode = statSync(vaultFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const vault2 = new ApiKeyVault({ storageDir: dir, safeStorage: unavailableBackend });
    expect(vault2.getApiKey('preset:gemini')).toBe(geminiSecret);

    // 超过 120 字符的长 URL 端点 Key 也可正常读写与删除
    const longProviderKey = `v4:openai_compatible:https://gateway.example.com/proxy/v1/${'segment/'.repeat(30)}?tenant=family`;
    expect(longProviderKey.length).toBeGreaterThan(200);
    vault2.setApiKey(longProviderKey, 'test-long-url-secret');
    expect(vault2.getApiKey(longProviderKey)).toBe('test-long-url-secret');
    vault2.deleteApiKey(longProviderKey);
    expect(vault2.getApiKey(longProviderKey)).toBeNull();
  });
});
