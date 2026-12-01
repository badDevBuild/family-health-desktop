import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const mainPath = resolve('out/main/index.js');
const preloadPath = resolve('out/preload/index.js');
const [main, preload] = await Promise.all([
  readFile(mainPath, 'utf8'),
  readFile(preloadPath, 'utf8')
]);

if (!main.includes("../preload/index.js")) {
  throw new Error('BUILD_SMOKE_PRELOAD_PATH_MISMATCH');
}
if (!preload.includes('require("electron")') || /\bimport\s/.test(preload)) {
  throw new Error('BUILD_SMOKE_PRELOAD_NOT_SANDBOX_CJS');
}
for (const match of preload.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
  const dep = match[1];
  if (dep !== 'electron' && !dep.startsWith('node:')) {
    throw new Error(`BUILD_SMOKE_PRELOAD_UNSAFE_EXTERNAL_REQUIRE:${dep}`);
  }
}
