import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';

export interface StoredVaultBlob {
  vaultRelPath: string;
  absolutePath: string;
  sha256: string;
  fileSize: number;
  mediaType: string;
}

const MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024;

function guessMediaType(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.pdf':
      return 'application/pdf';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.heic':
      return 'image/heic';
    case '.heif':
      return 'image/heif';
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.doc':
      return 'application/msword';
    case '.txt':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

function sanitizeExtension(nameOrExt: string): string {
  const raw = nameOrExt.startsWith('.') ? nameOrExt : extname(nameOrExt);
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9.]/g, '');
  return cleaned.length > 1 && cleaned.length <= 12 ? cleaned : '.bin';
}

function tightenMode(filePath: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // 非阻塞
  }
}

function atomicWriteFile(absPath: string, buf: Buffer): void {
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmpPath, buf, { mode: 0o600 });
    renameSync(tmpPath, absPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // 清理临时文件失败时保留原始写入或重命名错误
    }
    throw error;
  }
  tightenMode(absPath);
}

/** V4 原件保险箱、页预览缓存与本地轮转事件日志 */
export class V4Vault {
  readonly workspaceDir: string;
  readonly vaultDir: string;
  readonly pagesDir: string;
  readonly chatAttachmentsDir: string;
  readonly logsDir: string;
  readonly backupsDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = resolve(workspaceDir);
    this.vaultDir = join(this.workspaceDir, 'vault');
    this.pagesDir = join(this.workspaceDir, 'pages');
    this.chatAttachmentsDir = join(this.workspaceDir, 'chat-attachments');
    this.logsDir = join(this.workspaceDir, 'logs');
    this.backupsDir = join(this.workspaceDir, 'backups');

    for (const dir of [this.workspaceDir, this.vaultDir, this.pagesDir, this.chatAttachmentsDir, this.logsDir, this.backupsDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  /** 防目录穿越路径解析（严禁访问 workspaceDir 之外路径） */
  resolveSafePath(relPath: string): string {
    if (!relPath || isAbsolute(relPath)) {
      throw new Error(`VAULT_INVALID_REL_PATH: ${relPath}`);
    }
    const candidate = resolve(this.workspaceDir, relPath);
    const diff = relative(this.workspaceDir, candidate);
    if (!diff || diff.startsWith('..') || isAbsolute(diff)) {
      throw new Error(`VAULT_PATH_TRAVERSAL_BLOCKED: ${relPath}`);
    }
    return candidate;
  }

  /** 将本地源文件按 SHA-256 原子写入 vault/（同哈希自动去重复用物理文件） */
  storeFileFromPath(sourcePath: string, displayName?: string): StoredVaultBlob {
    const bytes = readFileSync(sourcePath);
    const ext = sanitizeExtension(displayName ?? basename(sourcePath));
    return this.storeBuffer(bytes, ext);
  }

  storeBuffer(bytes: Buffer | Uint8Array, extInput = '.bin'): StoredVaultBlob {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const ext = sanitizeExtension(extInput);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const prefix = sha256.slice(0, 2);
    const relPath = join('vault', prefix, `${sha256}${ext}`).replace(/\\/g, '/');
    const absPath = this.resolveSafePath(relPath);

    if (!existsSync(absPath)) {
      mkdirSync(join(this.vaultDir, prefix), { recursive: true, mode: 0o700 });
      atomicWriteFile(absPath, buf);
    }

    return {
      vaultRelPath: relPath,
      absolutePath: absPath,
      sha256,
      fileSize: buf.byteLength,
      mediaType: guessMediaType(ext)
    };
  }

  /** 持久化渲染后的页预览图（按 revisionToken 写入隔离目录，杜绝失租前预写覆盖旧已提交图片） */
  storePagePreview(
    documentId: string,
    pageNumber: number,
    sourceImagePath: string,
    revisionToken?: string
  ): string {
    const safeDocId = documentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeRev = revisionToken ? revisionToken.replace(/[^a-zA-Z0-9_-]/g, '') : '';
    const relPath = (
      safeRev
        ? join('pages', safeDocId, `rev-${safeRev}`, `page-${String(pageNumber).padStart(3, '0')}.jpg`)
        : join('pages', safeDocId, `page-${String(pageNumber).padStart(3, '0')}.jpg`)
    ).replace(/\\/g, '/');
    const absPath = this.resolveSafePath(relPath);
    const parentDir = safeRev
      ? join(this.pagesDir, safeDocId, `rev-${safeRev}`)
      : join(this.pagesDir, safeDocId);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
    copyFileSync(sourceImagePath, tmpPath);
    renameSync(tmpPath, absPath);
    tightenMode(absPath);
    return relPath;
  }

  /** 事务中止或失租回滚时清理本次暂存修订目录 */
  removePageRevisionDir(documentId: string, revisionToken: string): void {
    const safeDocId = documentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeRev = revisionToken.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeRev) return;
    rmSync(join(this.pagesDir, safeDocId, `rev-${safeRev}`), { recursive: true, force: true });
  }

  /** 新修订提交成功后尽力清理不再被引用的历史 rev-* 预览目录 */
  pruneOldPageRevisions(documentId: string, keepRelPaths: ReadonlySet<string>): void {
    const safeDocId = documentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const docPagesDir = join(this.pagesDir, safeDocId);
    if (!existsSync(docPagesDir)) return;
    try {
      for (const entry of readdirSync(docPagesDir)) {
        if (!entry.startsWith('rev-')) continue;
        const revPrefix = `pages/${safeDocId}/${entry}/`;
        let kept = false;
        for (const rel of keepRelPaths) {
          if (rel.startsWith(revPrefix)) {
            kept = true;
            break;
          }
        }
        if (!kept) {
          rmSync(join(docPagesDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // 清理失败不影响已提交主链路
    }
  }

  /** 直接从内存缓冲区原子保存单页预览图 */
  storePagePreviewBuffer(documentId: string, pageNumber: number, imageBytes: Buffer): string {
    const safeDocId = documentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const relPath = join('pages', safeDocId, `page-${String(pageNumber).padStart(3, '0')}.jpg`).replace(/\\/g, '/');
    const absPath = this.resolveSafePath(relPath);
    mkdirSync(join(this.pagesDir, safeDocId), { recursive: true, mode: 0o700 });
    atomicWriteFile(absPath, imageBytes);
    return relPath;
  }

  removeDocumentPages(documentId: string): void {
    const safeDocId = documentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const targetDir = join(this.pagesDir, safeDocId);
    rmSync(targetDir, { recursive: true, force: true });
  }

  /** 按会话线程隔离存储聊天提问附图，返回相对 workspaceDir 的安全路径 */
  storeChatAttachmentBuffer(threadId: string, bytes: Buffer | Uint8Array, extInput = '.jpg'): string {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const safeThreadId = threadId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const ext = sanitizeExtension(extInput);
    const fileName = `${randomUUID()}${ext}`;
    const relPath = join('chat-attachments', safeThreadId, fileName).replace(/\\/g, '/');
    const absPath = this.resolveSafePath(relPath);
    mkdirSync(join(this.chatAttachmentsDir, safeThreadId), { recursive: true, mode: 0o700 });
    atomicWriteFile(absPath, buf);
    return relPath;
  }

  /** 删除对话线程时清理磁盘上的聊天附图目录，返回是否已彻底清理（含目录原本不存在） */
  removeChatAttachmentThreadDir(threadId: string): boolean {
    const safeThreadId = threadId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safeThreadId) return true;
    const targetDir = join(this.chatAttachmentsDir, safeThreadId);
    try {
      rmSync(targetDir, { recursive: true, force: true });
      return !existsSync(targetDir);
    } catch {
      return false;
    }
  }

  removeVaultBlob(vaultRelPath: string): void {
    try {
      const absPath = this.resolveSafePath(vaultRelPath);
      rmSync(absPath, { force: true });
    } catch {
      // 非法或已不存在的路径忽略
    }
  }

  /** 写入轮转 JSONL 排障事件（仅接收脱敏摘要，绝不反读参与状态机） */
  appendEventLog(event: Record<string, unknown>): void {
    const logPath = join(this.logsDir, 'events.jsonl');
    try {
      if (existsSync(logPath) && statSync(logPath).size >= MAX_EVENT_LOG_BYTES) {
        const rotatedPath = join(this.logsDir, 'events.1.jsonl');
        rmSync(rotatedPath, { force: true });
        renameSync(logPath, rotatedPath);
      }
      const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n';
      appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // 日志写入失败不影响主链路
    }
  }
}
