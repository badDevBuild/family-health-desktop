import { existsSync, readdirSync } from 'node:fs';
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import Database from 'better-sqlite3';

export interface VaultFileReference {
  sha256: string;
  vaultRelativePath: string;
}

export interface PruneOrphanVaultResult {
  removedCount: number;
  removedBytes: number;
  removedRelativePaths: string[];
}

function normalizeVaultRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\/+/, '');
}

function canonicalVaultPathForHash(sha256: string): string | null {
  if (!/^[a-f0-9]{64}$/i.test(sha256)) return null;
  const lower = sha256.toLowerCase();
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

/** 从单个 SQLite 数据库收集全部现存 source_objects 与 document_conversions 引用 */
export function collectDatabaseVaultReferences(database: Database.Database): {
  hashes: Set<string>;
  relativePaths: Set<string>;
  items: VaultFileReference[];
} {
  const hashes = new Set<string>();
  const relativePaths = new Set<string>();
  const items: VaultFileReference[] = [];
  const seenKey = new Set<string>();

  const hasSourceObjects = Boolean(
    database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_objects'`).get()
  );
  if (!hasSourceObjects) {
    return { hashes, relativePaths, items };
  }

  const record = (sha256Raw: unknown, relRaw: unknown): void => {
    const sha256 = typeof sha256Raw === 'string' ? sha256Raw.trim().toLowerCase() : '';
    const rel = typeof relRaw === 'string' ? normalizeVaultRelativePath(relRaw.trim()) : '';
    if (sha256) {
      hashes.add(sha256);
      const canonical = canonicalVaultPathForHash(sha256);
      if (canonical) relativePaths.add(canonical);
    }
    if (rel) {
      relativePaths.add(rel);
    }
    if (sha256 && rel) {
      const key = `${sha256}:${rel}`;
      if (!seenKey.has(key)) {
        seenKey.add(key);
        items.push({ sha256, vaultRelativePath: rel });
      }
    }
  };

  const rows = database.prepare(`SELECT sha256, vault_relative_path FROM source_objects`).all() as Array<{
    sha256: string;
    vault_relative_path: string;
  }>;
  for (const row of rows) {
    record(row.sha256, row.vault_relative_path);
  }

  const hasConversions = Boolean(
    database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'document_conversions'`).get()
  );
  if (hasConversions) {
    const conversionRows = database.prepare(`
      SELECT so.sha256, so.vault_relative_path
      FROM document_conversions dc
      JOIN source_objects so ON so.id = dc.converted_source_object_id
    `).all() as Array<{ sha256: string; vault_relative_path: string }>;
    for (const row of conversionRows) {
      record(row.sha256, row.vault_relative_path);
    }
  }

  return { hashes, relativePaths, items };
}

/** 同步检查现存恢复点是否引用指定原件或转换件（供 deleteDocument 等同步事务前安全判定） */
export function recoveryPointDatabasesReferenceSource(
  recoveryPointsDir: string,
  sha256: string,
  vaultRelativePath?: string | null
): boolean {
  if (!existsSync(recoveryPointsDir)) return false;
  const normalizedHash = sha256.trim().toLowerCase();
  const normalizedRel = vaultRelativePath ? normalizeVaultRelativePath(vaultRelativePath) : null;
  let entries: string[];
  try {
    entries = readdirSync(recoveryPointsDir);
  } catch {
    return true;
  }
  // 若恢复点目录存在正在生成的快照临时文件，保守视为仍受保护，避免并发窗口误删
  if (entries.some((name) => name.endsWith('.tmp') && !name.endsWith('.json.tmp'))) {
    return true;
  }
  const dbFiles = entries.filter((name) => name.endsWith('.db'));
  for (const file of dbFiles) {
    let db: Database.Database | null = null;
    try {
      db = new Database(join(recoveryPointsDir, file), { readonly: true, fileMustExist: true });
      const refs = collectDatabaseVaultReferences(db);
      if (normalizedHash && refs.hashes.has(normalizedHash)) return true;
      if (normalizedRel && refs.relativePaths.has(normalizedRel)) return true;
    } catch {
      return true;
    } finally {
      db?.close();
    }
  }
  return false;
}

async function listFilesRecursively(dir: string): Promise<{ files: string[]; directories: string[] }> {
  const files: string[] = [];
  const directories: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await listFilesRecursively(fullPath);
      files.push(...nested.files);
      directories.push(...nested.directories, fullPath);
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return { files, directories };
}

/**
 * 扫描主库与全部现存恢复点数据库，仅物理回收在主库和任何恢复点中均无引用的 vault/ 孤儿文件。
 * 任一数据库无法可靠读取时立即中止物理删除，保证零误删。
 */
export async function pruneOrphanVaultFiles(
  workspaceRoot: string,
  recoveryPointsDir?: string
): Promise<PruneOrphanVaultResult> {
  const root = resolve(workspaceRoot);
  const databasePath = join(root, 'health.db');
  const vaultRoot = join(root, 'vault');
  const recoveryRoot = recoveryPointsDir ? resolve(recoveryPointsDir) : join(root, 'recovery-points');

  if (!existsSync(databasePath) || !existsSync(vaultRoot)) {
    return { removedCount: 0, removedBytes: 0, removedRelativePaths: [] };
  }

  const protectedHashes = new Set<string>();
  const protectedRelativePaths = new Set<string>();

  // 1. 读取主库全部现存引用
  let mainDb: Database.Database | null = null;
  try {
    mainDb = new Database(databasePath, { readonly: true, fileMustExist: true });
    const mainRefs = collectDatabaseVaultReferences(mainDb);
    for (const hash of mainRefs.hashes) protectedHashes.add(hash);
    for (const rel of mainRefs.relativePaths) protectedRelativePaths.add(rel);
  } catch {
    return { removedCount: 0, removedBytes: 0, removedRelativePaths: [] };
  } finally {
    mainDb?.close();
  }

  // 2. 读取所有现存恢复点数据库的全部引用
  if (existsSync(recoveryRoot)) {
    let recoveryEntries: string[];
    try {
      recoveryEntries = await readdir(recoveryRoot);
    } catch {
      return { removedCount: 0, removedBytes: 0, removedRelativePaths: [] };
    }
    if (recoveryEntries.some((name) => name.endsWith('.tmp') && !name.endsWith('.json.tmp'))) {
      return { removedCount: 0, removedBytes: 0, removedRelativePaths: [] };
    }
    const dbFiles = recoveryEntries.filter((name) => name.endsWith('.db'));
    for (const dbFile of dbFiles) {
      let recoveryDb: Database.Database | null = null;
      try {
        recoveryDb = new Database(join(recoveryRoot, dbFile), { readonly: true, fileMustExist: true });
        const refs = collectDatabaseVaultReferences(recoveryDb);
        for (const hash of refs.hashes) protectedHashes.add(hash);
        for (const rel of refs.relativePaths) protectedRelativePaths.add(rel);
      } catch {
        return { removedCount: 0, removedBytes: 0, removedRelativePaths: [] };
      } finally {
        recoveryDb?.close();
      }
    }
  }

  // 3. 扫描 vault/ 目录，物理删除无引用孤儿文件
  const { files, directories } = await listFilesRecursively(vaultRoot);
  let removedCount = 0;
  let removedBytes = 0;
  const removedRelativePaths: string[] = [];
  const removedHashes = new Set<string>();

  for (const filePath of files) {
    const fileName = basename(filePath);
    // 跳过正在事务隔离删除或写入的临时文件
    if (fileName.endsWith('.deleting') || fileName.endsWith('.tmp')) continue;

    const relFromVault = relative(vaultRoot, filePath);
    if (relFromVault.startsWith(`..${sep}`) || relFromVault === '..' || relFromVault === '') continue;
    const normalizedRel = normalizeVaultRelativePath(relFromVault);
    const lowerName = fileName.toLowerCase();

    if (protectedRelativePaths.has(normalizedRel) || protectedHashes.has(lowerName)) {
      continue;
    }

    const details = await stat(filePath).catch(() => null);
    if (!details || !details.isFile()) continue;

    await rm(filePath, { force: true });
    removedCount += 1;
    removedBytes += details.size;
    removedRelativePaths.push(normalizedRel);
    if (/^[a-f0-9]{64}$/.test(lowerName)) {
      removedHashes.add(lowerName);
    }
  }

  // 4. 同步更新已删除文档墓碑的 raw_object_retained 标记
  if (removedHashes.size > 0) {
    let writableDb: Database.Database | null = null;
    try {
      writableDb = new Database(databasePath, { fileMustExist: true, timeout: 1_000 });
      const hasTombstones = Boolean(
        writableDb.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deleted_document_tombstones'`).get()
      );
      if (hasTombstones) {
        const updateTombstone = writableDb.prepare(
          `UPDATE deleted_document_tombstones SET raw_object_retained = 0 WHERE LOWER(source_hash) = ? AND raw_object_retained = 1`
        );
        const tx = writableDb.transaction((hashes: Iterable<string>) => {
          for (const hash of hashes) updateTombstone.run(hash);
        });
        tx(removedHashes);
      }
    } catch {
      // 主库繁忙时不影响已完成的文件回收
    } finally {
      writableDb?.close();
    }
  }

  // 5. 自底向上清理变空的哈希子目录
  for (const dirPath of directories) {
    await rmdir(dirPath).catch(() => undefined);
  }

  return { removedCount, removedBytes, removedRelativePaths };
}
