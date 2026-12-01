/* global process, console */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inheritEntitlementsPath = join(repoRoot, 'build', 'entitlements.mac.inherit.plist');

function hasMachOMagic(filePath) {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size < 4) return false;
    const header = readFileSync(filePath).subarray(0, 4);
    const magic = header.readUInt32BE(0);
    return (
      magic === 0xfeedface ||
      magic === 0xcefaedfe ||
      magic === 0xfeedfacf ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    );
  } catch {
    return false;
  }
}

function collectMachOBinaries(directory) {
  if (!existsSync(directory)) return [];
  const results = [];
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && hasMachOMagic(fullPath)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function resolveNotaryCredentials() {
  const appleId = process.env.APPLE_ID?.trim();
  const applePassword = process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  if (appleId && applePassword && teamId) {
    return {
      mode: 'apple-id',
      args: ['--apple-id', appleId, '--password', applePassword, '--team-id', teamId]
    };
  }

  const apiKey = process.env.APPLE_API_KEY?.trim();
  const apiKeyId = process.env.APPLE_API_KEY_ID?.trim();
  const apiIssuer = process.env.APPLE_API_ISSUER?.trim();
  if (apiKey && apiKeyId && apiIssuer) {
    return {
      mode: 'api-key',
      args: ['--key', apiKey, '--key-id', apiKeyId, '--issuer', apiIssuer]
    };
  }
  if (apiKey) {
    throw new Error('NOTARIZE_API_KEY_INCOMPLETE: 已设置 APPLE_API_KEY，但缺少 APPLE_API_KEY_ID 或 APPLE_API_ISSUER。');
  }

  return null;
}

function hasValidCodesign(binaryPath) {
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', binaryPath], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function verifyAndSignBundledRuntimeBinaries(appPath) {
  const runtimeRoot = join(appPath, 'Contents', 'Resources', 'runtime');
  const binaries = collectMachOBinaries(runtimeRoot);
  if (binaries.length === 0) {
    console.log('[notarize] 未发现需要检查的内置 Mach-O runtime 二进制。');
    return;
  }

  const signingIdentity = process.env.CSC_NAME?.trim() || process.env.APPLE_SIGNING_IDENTITY?.trim() || null;
  for (const binaryPath of binaries) {
    if (!hasValidCodesign(binaryPath)) {
      if (!signingIdentity) {
        throw new Error(`NOTARIZE_RUNTIME_UNSIGNED: 内置二进制未有效签名且未提供 CSC_NAME / APPLE_SIGNING_IDENTITY：${binaryPath}`);
      }
      console.log(`[notarize] 正在使用 Hardened Runtime 补签内置组件：${binaryPath}`);
      execFileSync('/usr/bin/codesign', [
        '--force',
        '--options', 'runtime',
        '--timestamp',
        '--entitlements', inheritEntitlementsPath,
        '--sign', signingIdentity,
        binaryPath
      ], { stdio: 'inherit' });
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', binaryPath], { stdio: 'inherit' });
    }
  }
  console.log(`[notarize] 已完成 ${binaries.length} 个内置 runtime 二进制签名校验。`);
}

export default async function notarizeApp(context) {
  if (!context || context.electronPlatformName !== 'darwin') {
    console.log('[notarize] 非 macOS 平台构建，跳过 Apple 公证。');
    return;
  }

  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === 'false') {
    console.log('[notarize] 当前为本地未签名构建（CSC_IDENTITY_AUTO_DISCOVERY=false），跳过 Apple 公证。');
    return;
  }

  const credentials = resolveNotaryCredentials();
  if (!credentials) {
    console.log('[notarize] 未检测到 APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID 或 APPLE_API_KEY 环境变量，跳过 Apple 公证。');
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = join(context.appOutDir, `${appName}.app`);
  if (!existsSync(appPath)) {
    throw new Error(`NOTARIZE_APP_BUNDLE_NOT_FOUND: ${appPath}`);
  }

  verifyAndSignBundledRuntimeBinaries(appPath);

  const tempDir = mkdtempSync(join(tmpdir(), 'family-health-notarize-'));
  const archivePath = join(tempDir, `${appName}.zip`);
  try {
    console.log(`[notarize] 正在打包并提交 Apple 公证（模式：${credentials.mode}）...`);
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, archivePath], { stdio: 'inherit' });
    execFileSync(
      '/usr/bin/xcrun',
      ['notarytool', 'submit', archivePath, ...credentials.args, '--wait'],
      { stdio: 'inherit' }
    );
    console.log('[notarize] 公证通过，正在执行 stapler 装订票据...');
    execFileSync('/usr/bin/xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });
    execFileSync('/usr/bin/xcrun', ['stapler', 'validate', appPath], { stdio: 'inherit' });
    console.log('[notarize] macOS 应用签名校验与公证装订全部完成。');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const credentials = resolveNotaryCredentials();
  if (!credentials) {
    console.log('[notarize] 未配置 Apple 公证环境变量，本地独立自检正常跳过。');
  } else {
    console.log(`[notarize] 已检测到公证凭据模式：${credentials.mode}。`);
  }
}
