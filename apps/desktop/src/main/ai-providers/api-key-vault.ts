import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export interface SafeStorageBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredSecretEntry {
  scheme: 'safeStorage' | 'localProtected';
  payload: string;
  iv?: string;
  authTag?: string;
  updatedAt: string;
}

interface VaultFileDocument {
  version: 1;
  entries: Record<string, StoredSecretEntry>;
}

const VAULT_FILENAME = 'ai-api-keys.vault.json';
const LOCAL_KEY_FILENAME = '.ai-vault-local.key';

function tryLoadElectronSafeStorage(): SafeStorageBackend | null {
  if (!process.versions?.electron) return null;
  try {
    const req = createRequire(import.meta.url);
    const electronModule = req('electron') as { safeStorage?: SafeStorageBackend } | undefined;
    if (
      electronModule?.safeStorage &&
      typeof electronModule.safeStorage.isEncryptionAvailable === 'function' &&
      typeof electronModule.safeStorage.encryptString === 'function' &&
      typeof electronModule.safeStorage.decryptString === 'function'
    ) {
      return electronModule.safeStorage;
    }
  } catch {
    // 非 Electron 宿主（如 Node 单测）安全回退本地受保护存储
  }
  return null;
}

function enforcePosixFileMode(filePath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // 忽略只读文件系统边缘异常
  }
}

/**
 * AI 服务 API Key 加密密钥库：
 * - 优先采用 Electron `safeStorage`（macOS Keychain / Windows DPAPI）；
 * - 当 `isEncryptionAvailable() === false`（如无桌面单测环境）时，回退到本地 `0o600` 权限 AES-256-GCM 受保护存储；
 * - 严禁任何日志、序列化或异常消息泄露明文密钥。
 */
export class ApiKeyVault {
  private readonly storageDir: string;
  private readonly vaultFilePath: string;
  private readonly localKeyFilePath: string;
  private readonly safeStorage: SafeStorageBackend | null;
  private readonly now: () => Date;

  constructor(options: {
    storageDir: string;
    safeStorage?: SafeStorageBackend | null;
    now?: () => Date;
  }) {
    this.storageDir = options.storageDir;
    this.vaultFilePath = join(options.storageDir, VAULT_FILENAME);
    this.localKeyFilePath = join(options.storageDir, LOCAL_KEY_FILENAME);
    this.safeStorage = options.safeStorage === undefined ? tryLoadElectronSafeStorage() : options.safeStorage;
    this.now = options.now ?? (() => new Date());
  }

  private isSafeStorageActive(): boolean {
    try {
      return Boolean(this.safeStorage?.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  private ensureDirectory(): void {
    mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
    enforcePosixFileMode(this.storageDir, 0o700);
  }

  private getOrCreateLocalMasterKey(): Buffer {
    this.ensureDirectory();
    if (existsSync(this.localKeyFilePath)) {
      const raw = readFileSync(this.localKeyFilePath);
      if (raw.length === 32) {
        enforcePosixFileMode(this.localKeyFilePath, 0o600);
        return raw;
      }
    }
    const generated = randomBytes(32);
    writeFileSync(this.localKeyFilePath, generated, { mode: 0o600 });
    enforcePosixFileMode(this.localKeyFilePath, 0o600);
    return generated;
  }

  private readDocument(): VaultFileDocument {
    if (!existsSync(this.vaultFilePath)) {
      return { version: 1, entries: {} };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.vaultFilePath, 'utf8')) as Partial<VaultFileDocument>;
      if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        return { version: 1, entries: { ...parsed.entries } };
      }
    } catch {
      // 文件损坏时作为空库处理，不抛出内部路径或密文片段
    }
    return { version: 1, entries: {} };
  }

  private writeDocument(doc: VaultFileDocument): void {
    this.ensureDirectory();
    const tempPath = `${this.vaultFilePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tempPath, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
    enforcePosixFileMode(tempPath, 0o600);
    renameSync(tempPath, this.vaultFilePath);
    enforcePosixFileMode(this.vaultFilePath, 0o600);
  }

  private normalizeProviderKey(providerKey: string): string {
    const normalized = providerKey.trim();
    if (!normalized || normalized.length > 512) {
      throw new Error('AI_VAULT_PROVIDER_INVALID');
    }
    return normalized;
  }

  setApiKey(providerKey: string, plainApiKey: string): void {
    const keyId = this.normalizeProviderKey(providerKey);
    const trimmedSecret = plainApiKey.trim();
    if (!trimmedSecret) {
      this.deleteApiKey(keyId);
      return;
    }
    if (trimmedSecret.length > 512) {
      throw new Error('AI_VAULT_KEY_TOO_LONG');
    }
    const doc = this.readDocument();
    const updatedAt = this.now().toISOString();

    if (this.isSafeStorageActive() && this.safeStorage) {
      const encrypted = this.safeStorage.encryptString(trimmedSecret);
      doc.entries[keyId] = {
        scheme: 'safeStorage',
        payload: encrypted.toString('base64'),
        updatedAt
      };
    } else {
      const masterKey = this.getOrCreateLocalMasterKey();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
      const ciphertext = Buffer.concat([cipher.update(trimmedSecret, 'utf8'), cipher.final()]);
      const authTag = cipher.getAuthTag();
      doc.entries[keyId] = {
        scheme: 'localProtected',
        iv: iv.toString('base64'),
        authTag: authTag.toString('base64'),
        payload: ciphertext.toString('base64'),
        updatedAt
      };
    }

    this.writeDocument(doc);
  }

  getApiKey(providerKey: string): string | null {
    const keyId = this.normalizeProviderKey(providerKey);
    const entry = this.readDocument().entries[keyId];
    if (!entry) return null;

    try {
      if (entry.scheme === 'safeStorage') {
        if (!this.isSafeStorageActive() || !this.safeStorage) return null;
        const decrypted = this.safeStorage.decryptString(Buffer.from(entry.payload, 'base64')).trim();
        return decrypted.length > 0 ? decrypted : null;
      }
      if (entry.scheme === 'localProtected' && entry.iv && entry.authTag) {
        if (!existsSync(this.localKeyFilePath)) return null;
        const masterKey = readFileSync(this.localKeyFilePath);
        if (masterKey.length !== 32) return null;
        const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(entry.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(entry.authTag, 'base64'));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(entry.payload, 'base64')),
          decipher.final()
        ]).toString('utf8').trim();
        return plain.length > 0 ? plain : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  hasApiKey(providerKey: string): boolean {
    return this.getApiKey(providerKey) !== null;
  }

  deleteApiKey(providerKey: string): void {
    const keyId = this.normalizeProviderKey(providerKey);
    const doc = this.readDocument();
    if (!(keyId in doc.entries)) return;
    delete doc.entries[keyId];
    if (Object.keys(doc.entries).length === 0) {
      rmSync(this.vaultFilePath, { force: true });
      return;
    }
    this.writeDocument(doc);
  }

  listConfiguredProviders(): string[] {
    const doc = this.readDocument();
    return Object.keys(doc.entries).filter((key) => this.hasApiKey(key));
  }

  toJSON(): { configuredProviders: string[] } {
    return { configuredProviders: this.listConfiguredProviders() };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[ApiKeyVault REDACTED]';
  }
}
