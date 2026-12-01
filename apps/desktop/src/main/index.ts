import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, session, shell, Tray } from 'electron';
import { createOfficialKnowledgeTransport } from './official-knowledge-retrieval.js';
import { is } from '@electron-toolkit/utils';
import { createJobRetryHandler } from './job-retry-ipc.js';
import {
  accountStateSchema,
  adoptMemberAssessmentActionInputSchema,
  adoptLifestyleProposalInputSchema,
  aiConnectionTestResultSchema,
  aiPreferencesSchema,
  aiSettingsSchema,
  archivePersonInputSchema,
  clearAiApiKeyInputSchema,
  cliProviderStatusSchema,
  confirmInboxBindingInputSchema,
  setConceptMappingInputSchema,
  cleanupReceiptSchema,
  createActionItemInputSchema,
  createManualNoteInputSchema,
  createBackupInputSchema,
  createWorkspaceInputSchema,
  createPersonInputSchema,
  dashboardSnapshotSchema,
  deleteArchivedPersonInputSchema,
  deleteArchivedPersonReceiptSchema,
  deleteDocumentInputSchema,
  deleteDocumentReceiptSchema,
  deletedDocumentSummarySchema,
  deleteManualNoteInputSchema,
  disableInboxBindingInputSchema,
  displayPreferencesSchema,
  droppedFilePathsInputSchema,
  evidencePreviewRequestSchema,
  evidencePreviewSchema,
  exportMemberSummaryInputSchema,
  exportMemberSummaryReceiptSchema,
  inboxBindingSummarySchema,
  importFilesInputSchema,
  jobActionInputSchema,
  legalNoticesBundleSchema,
  memberEvidenceBundleInputSchema,
  memberEventInputSchema,
  memberEventListInputSchema,
  memberMetricInputSchema,
  memberPersonInputSchema,
  memberSystemInputSchema,
  mergeHealthEventsInputSchema,
  rebuildProcessingInputSchema,
  processingRebuildReceiptSchema,
  personSchema,
  resolveAiDataRecipient,
  resolveEffectiveConnectionMode,
  resolveReviewInputSchema,
  resolveVaultProviderKey,
  restoreBackupInputSchema,
  restorePersonInputSchema,
  releaseDeletedDocumentInputSchema,
  setDocumentInclusionInputSchema,
  setLifestyleProposalDecisionInputSchema,
  setQueuePausedInputSchema,
  splitHealthEventInputSchema,
  stripSecretFromAiConnectionInput,
  switchWorkspaceInputSchema,
  testAiConnectionInputSchema,
  undoConceptMappingInputSchema,
  undoHealthEventRelationInputSchema,
  undoReportMetadataInputSchema,
  updateAiConnectionInputSchema,
  updateManualNoteInputSchema,
  updateReportMetadataInputSchema,
  updateScheduleInputSchema,
  updateDesktopBehaviorInputSchema,
  updateDisplayPreferencesInputSchema,
  updateActionStatusInputSchema,
  updateActionScheduleInputSchema,
  updateAiPreferencesInputSchema,
  updatePersonDisplayInputSchema
} from '@contracts';
import { DEFAULT_AI_PREFERENCES } from '@contracts';
import type { AccountState, AiPreferences, ImportFilesReceipt } from '@contracts';
import { pruneOrphanVaultFiles } from '@storage';
import { assertSafeInboxDirectory, INGESTION_LIMITS, loadLibreOfficeConverter, renderHeicImagesToPngs, renderOfficeDocumentBuiltin, renderPdfPagesToPngs, type LegacyDocConverter } from '@ingestion';
import { createDemoSnapshot } from '../../../../packages/test-fixtures/src/index.js';
import { CodexRuntimeManager } from './codex-runtime.js';
import { resolveAntigravityExecutable } from './antigravity-runtime.js';
import { createEncryptedBackup, prepareEncryptedRestore, recoverInterruptedWorkspaceSwitch, replaceWorkspaceWithPreparedRestore } from './backup-service.js';
import { InboxWatcherManager } from './inbox-watcher.js';
import { ProcessingJobRunner } from './job-runner.js';
import { localResourceFailureCode } from './local-resource-failure.js';
import { requeueCurrentAccountWaitingJobs } from './account-job-recovery.js';
import { PersonalWorkspaceService } from './workspace-service.js';
import { createProcessNowHandler } from './process-now-ipc.js';
import { renderMemberSummaryHtml, renderMemberSummaryJson } from './export-service.js';
import { ensureLocalRecoveryPoints, getLocalRecoveryPointStatus } from './recovery-point-service.js';
import { buildDiagnosticBundle, renderDiagnosticBundle } from './diagnostic-service.js';
import { cleanupOwnedTemporaryEntries } from './cleanup-service.js';
import { resolveSmokeUserDataDirectory } from './smoke-user-data.js';

const smokeUserDataDirectory = resolveSmokeUserDataDirectory(process.argv, tmpdir());
if (smokeUserDataDirectory) {
  mkdirSync(smokeUserDataDirectory, { recursive: true, mode: 0o700 });
  app.commandLine.appendSwitch('user-data-dir', smokeUserDataDirectory);
  app.setPath('userData', smokeUserDataDirectory);
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let demoSnapshot = createDemoSnapshot(new Date());
let personalWorkspace: PersonalWorkspaceService | null = null;
let runtimeManager: CodexRuntimeManager | null = null;
let inboxWatcher: InboxWatcherManager | null = null;
let jobRunner: ProcessingJobRunner | null = null;
let activeWorkspaceMode: 'demo' | 'personal' = 'demo';
let scheduleTimer: NodeJS.Timeout | null = null;
let scheduleCoordinatorRunning = false;
let processingRebuildRunning = false;
let lastInboxReconcileAt = 0;
let recoveryPointDay: string | null = null;
let recoveryPointPromise: Promise<void> | null = null;
let activeRestoreAbortController: AbortController | null = null;
const pendingDirectorySelections = new Map<string, { canonicalPath: string; displayName: string; selectedAt: number }>();
const pendingBackupRestores = new Map<string, { path: string; displayName: string; selectedAt: number }>();

interface DesktopState {
  activeWorkspaceMode: 'demo' | 'personal';
  workspaceName: string | null;
  stayInTray: boolean | null;
  openAtLogin: boolean;
  notificationsEnabled: boolean;
  displayPreferences: {
    fontScale: 'standard' | 'large';
    reduceMotion: boolean;
    dateStyle: 'friendly' | 'numeric';
  };
  aiPreferences: AiPreferences;
  aiPreferencesScopeVersion: 2;
  antigravityEnabled: boolean;
}

const allowedExternalHosts = new Set([
  'auth.openai.com',
  'chatgpt.com',
  'openai.com',
  'platform.openai.com',
  'accounts.google.com',
  'oauth2.googleapis.com',
  'aistudio.google.com',
  'console.anthropic.com',
  'claude.ai',
  'platform.claude.com',
  'openrouter.ai'
]);
const lockedRuntimeVersion = '0.160.1';

function currentDataRecipient(): string {
  return resolveAiDataRecipient(readDesktopState().aiPreferences);
}

function bundledCodexPath(): string {
  const executableName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const packagedResourcesRoot = dirname(app.getAppPath());
  return join(packagedResourcesRoot, 'runtime', 'codex', `${process.platform}-${process.arch}`, 'bin', executableName);
}

function resolveCodexExecutable(): string | null {
  const bundled = bundledCodexPath();
  if (existsSync(bundled)) return bundled;
  const explicitDevelopmentPath = is.dev ? process.env.FAMILY_HEALTH_CODEX_EXECUTABLE : undefined;
  return explicitDevelopmentPath && existsSync(explicitDevelopmentPath) ? explicitDevelopmentPath : null;
}

function resolveLegacyDocConverter(): LegacyDocConverter | null {
  const target = `${process.platform}-${process.arch}`;
  const packagedResourcesRoot = dirname(app.getAppPath());
  const bundledManifest = join(packagedResourcesRoot, 'runtime', 'libreoffice', target, 'component-manifest.json');
  const explicitDevelopmentManifest = is.dev ? process.env.FAMILY_HEALTH_LIBREOFFICE_MANIFEST : undefined;
  const manifestPath = existsSync(bundledManifest)
    ? bundledManifest
    : explicitDevelopmentManifest && existsSync(explicitDevelopmentManifest) ? explicitDevelopmentManifest : null;
  if (!manifestPath) return null;
  try {
    return loadLibreOfficeConverter({ manifestPath, expectedTarget: target });
  } catch {
    return null;
  }
}

function openPersonalWorkspace(rootDirectory: string, workspaceName: string): PersonalWorkspaceService {
  return new PersonalWorkspaceService(
    rootDirectory,
    workspaceName,
    () => new Date(),
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    resolveLegacyDocConverter(),
    // 新授权记录的接收方动态跟随当前所选 AI 连接与模型服务方。
    () => currentDataRecipient()
  );
}

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && allowedExternalHosts.has(parsed.hostname);
  } catch {
    return false;
  }
}

function currentAiPreferencesWithKeyStatus(): AiPreferences {
  const base = readDesktopState().aiPreferences;
  if (resolveEffectiveConnectionMode(base) === 'direct_api' && runtimeManager) {
    return { ...base, hasApiKey: runtimeManager.hasApiKey(base) };
  }
  return base;
}

function currentAccountState(): AccountState {
  return runtimeManager?.getState(readDesktopState().aiPreferences) ?? accountStateSchema.parse({
    status: 'error',
    displayLabel: 'AI 运行时未初始化',
    quota: { status: 'unknown', primaryUsedPercent: null, secondaryUsedPercent: null, resetsAt: null },
    runtimeVersion: null,
    lastCheckedAt: null
  });
}

function createWindow(): void {
  const windowTitle = smokeUserDataDirectory ? '家庭健康看板 · 隔离验收' : '家庭健康看板';
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    show: false,
    backgroundColor: '#FAFAF8',
    title: windowTitle,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: is.dev
    }
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || details.reason === 'clean-exit') return;
    console.error('[main] 渲染进程意外退出:', details.reason);
    if (mainWindow && !mainWindow.isDestroyed()) {
      void dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '页面显示已恢复',
        message: '看板页面刚才遇到临时显示异常，本机健康档案与原件完好无损。',
        detail: '点击“重新打开页面”即可恢复正常浏览。',
        buttons: ['重新打开页面', '关闭'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      }).then((choice) => {
        if (choice.response === 0 && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reload();
        }
      });
    }
  });

  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    mainWindow?.setTitle(windowTitle);
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('close', (event) => {
    if (isQuitting || !mainWindow) return;
    event.preventDefault();
    const state = readDesktopState();
    if (state.stayInTray === true) {
      ensureTray();
      mainWindow.hide();
      return;
    }
    if (state.stayInTray === false) {
      isQuitting = true;
      app.quit();
      return;
    }
    void dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: '关闭家庭健康看板',
      message: '关闭窗口后，是否让看板继续在后台检查已授权的报告目录？',
      detail: '驻留不会唤醒睡眠或关机的电脑；你可以随时从菜单栏/托盘真正退出，并在设置中更改。',
      buttons: ['驻留后台', '退出应用', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true
    }).then((result) => {
      if (result.response === 0) {
        writeDesktopState({ ...readDesktopState(), stayInTray: true });
        ensureTray();
        mainWindow?.hide();
      } else if (result.response === 1) {
        writeDesktopState({ ...readDesktopState(), stayInTray: false });
        isQuitting = true;
        app.quit();
      }
    });
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow?.webContents.getURL()) event.preventDefault();
  });

  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

function trayIcon(): Electron.NativeImage {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><path fill="black" d="M16 28C8 23 4 18 4 11a6 6 0 0 1 11-3 6 6 0 0 1 11 3c0 7-4 12-10 17Z"/><path fill="white" d="M8 15h5l2-4 3 8 2-4h4v3h-2l-4 7-3-8-1 2H8Z"/></svg>`;
  const image = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`).resize({ width: 18, height: 18 });
  if (process.platform === 'darwin') image.setTemplateImage(true);
  return image;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function sendMenuAction(action: string): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu:action', action);
  }
}

function buildApplicationMenu(): Electron.Menu {
  const isMac = process.platform === 'darwin';
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: '家庭健康看板',
      submenu: [
        { label: '关于家庭健康看板', click: () => sendMenuAction('about') },
        { type: 'separator' as const },
        { label: '偏好设置…', accelerator: 'CmdOrCtrl+,', click: () => sendMenuAction('settings') },
        { type: 'separator' as const },
        { label: '隐藏家庭健康看板', role: 'hide' as const },
        { label: '隐藏其他应用', role: 'hideOthers' as const },
        { label: '显示全部', role: 'unhide' as const },
        { type: 'separator' as const },
        { label: '退出家庭健康看板', accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } }
      ]
    }] : []),
    {
      label: '文件',
      submenu: [
        { label: '导入健康资料…', accelerator: 'CmdOrCtrl+O', click: () => sendMenuAction('import') },
        { label: '加密备份与恢复…', click: () => sendMenuAction('backup') },
        { type: 'separator' },
        ...(isMac
          ? [{ label: '关闭窗口', accelerator: 'CmdOrCtrl+W', role: 'close' as const }]
          : [
              { label: '偏好设置…', accelerator: 'CmdOrCtrl+,', click: () => sendMenuAction('settings') },
              { type: 'separator' as const },
              { label: '退出家庭健康看板', accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } }
            ])
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '标准字号', click: () => sendMenuAction('font-standard') },
        { label: '大字号（长辈关怀）', click: () => sendMenuAction('font-large') },
        ...(is.dev ? [
          { type: 'separator' as const },
          { label: '重新加载窗口', role: 'reload' as const },
          { label: '开发者工具', role: 'toggleDevTools' as const }
        ] : [])
      ]
    },
    {
      label: '帮助',
      submenu: [
        ...(!isMac ? [{ label: '关于家庭健康看板', click: () => sendMenuAction('about') }, { type: 'separator' as const }] : []),
        { label: '隐私保护与非医疗免责声明', click: () => sendMenuAction('legal-privacy') },
        { label: '第三方开源软件许可', click: () => sendMenuAction('legal-oss') },
        { type: 'separator' },
        { label: '导出脱敏排障诊断包…', click: () => sendMenuAction('export-diagnostic') }
      ]
    }
  ];
  return Menu.buildFromTemplate(template);
}

function rebuildTrayMenu(): void {
  if (!tray) return;
  const snapshot = currentSnapshot();
  const paused = personalWorkspace?.store.isQueuePaused() ?? false;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开家庭健康看板', click: showMainWindow },
    { label: processingRebuildRunning ? '正在准备重建报告结果' : `${snapshot.pendingInboxCount} 份资料待处理`, enabled: false },
    { label: '立即处理…', enabled: activeWorkspaceMode === 'personal' && !processingRebuildRunning, click: () => {
      showMainWindow();
      mainWindow?.webContents.send('tray:process-now-requested');
    } },
    { type: 'separator' },
    { label: paused ? '继续处理队列' : '暂停处理队列', enabled: Boolean(personalWorkspace) && !processingRebuildRunning, click: () => {
      if (!personalWorkspace || processingRebuildRunning) return;
      personalWorkspace.store.setQueuePaused(!paused);
      emitSnapshotChanged();
      if (paused) void jobRunner?.runAvailableJobs(personalWorkspace.store);
    } },
    { type: 'separator' },
    { label: '退出家庭健康看板', click: () => {
      isQuitting = true;
      app.quit();
    } }
  ]));
}

function ensureTray(): void {
  if (!tray) {
    tray = new Tray(trayIcon());
    tray.setToolTip('家庭健康看板');
    tray.on('click', showMainWindow);
  }
  rebuildTrayMenu();
}

function validateSender(event: Electron.IpcMainInvokeEvent): void {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) {
    throw new Error('IPC_SENDER_REJECTED');
  }
}

function statePath(): string {
  return join(app.getPath('userData'), 'desktop-state.json');
}

function personalWorkspacePath(): string {
  return join(app.getPath('userData'), 'workspace');
}

function currentLocalDay(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

async function ensureRecoveryPointBeforeWrite(): Promise<void> {
  if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
  const day = currentLocalDay();
  if (recoveryPointDay === day) return;
  if (!recoveryPointPromise) {
    recoveryPointPromise = ensureLocalRecoveryPoints({ store: personalWorkspace.store })
      .then(() => { recoveryPointDay = day; })
      .finally(() => { recoveryPointPromise = null; });
  }
  await recoveryPointPromise;
}

async function importSelectedPaths(paths: string[], personId: string | null, autoProcess = false): Promise<ImportFilesReceipt> {
  if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
  if (processingRebuildRunning) throw new Error('PROCESSING_REBUILD_BUSY');
  const receipt: ImportFilesReceipt = {
    selectedCount: paths.length,
    importedCount: 0,
    duplicateCount: 0,
    suppressedCount: 0,
    rejected: []
  };
  if (paths.length === 0) return receipt;
  await ensureRecoveryPointBeforeWrite();
  const files: Array<{ path: string; bytes: () => Promise<Uint8Array> }> = [];
  for (const selectedPath of paths.slice(0, INGESTION_LIMITS.maxBatchFiles)) {
    const displayName = basename(selectedPath);
    try {
      const metadata = await stat(selectedPath);
      if (!metadata.isFile()) throw new Error('NOT_A_REGULAR_FILE');
      if (metadata.size <= 0) throw new Error('FILE_EMPTY');
      if (metadata.size > INGESTION_LIMITS.maxFileBytes) throw new Error('INPUT_LIMIT_EXCEEDED');
      files.push({ path: selectedPath, bytes: () => readFile(selectedPath) });
    } catch (error) {
      receipt.rejected.push({ displayName, code: error instanceof Error ? error.message : 'IMPORT_FAILED' });
    }
  }
  if (files.length) {
    const imported = autoProcess
      ? await personalWorkspace.importFilesAndProcess(files, personId, { accountState: currentAccountState(), consentVersion: 1 })
      : await personalWorkspace.importFiles(files, personId);
    receipt.importedCount += imported.importedCount;
    receipt.duplicateCount += imported.duplicateCount;
    receipt.suppressedCount += imported.suppressedCount;
    receipt.rejected.push(...imported.rejected);
    if (imported.processing) receipt.processing = imported.processing;
    emitSnapshotChanged();
    if (imported.processing?.status === 'queued') void jobRunner?.runAvailableJobs(personalWorkspace.store);
  }
  return receipt;
}

function readDesktopState(): DesktopState {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<DesktopState>;
    return {
      activeWorkspaceMode: parsed.activeWorkspaceMode === 'personal' ? 'personal' : 'demo',
      workspaceName: typeof parsed.workspaceName === 'string' ? parsed.workspaceName : null,
      stayInTray: typeof parsed.stayInTray === 'boolean' ? parsed.stayInTray : null,
      openAtLogin: parsed.openAtLogin === true,
      notificationsEnabled: parsed.notificationsEnabled !== false,
      displayPreferences: displayPreferencesSchema.catch({ fontScale: 'standard', reduceMotion: false, dateStyle: 'friendly' }).parse(parsed.displayPreferences),
      aiPreferences: (() => {
        const saved = aiPreferencesSchema.catch(DEFAULT_AI_PREFERENCES).parse(parsed.aiPreferences);
        // 旧版只有全流程通用设置；把旧默认值迁移为新的分析专用默认值。
        return parsed.aiPreferencesScopeVersion !== 2
          && saved.modelId === 'gpt-5.6-sol' && saved.reasoningEffort === 'medium'
          ? DEFAULT_AI_PREFERENCES : saved;
      })(),
      aiPreferencesScopeVersion: 2,
      antigravityEnabled: parsed.antigravityEnabled !== false
    };
  } catch {
    return { activeWorkspaceMode: 'demo', workspaceName: null, stayInTray: null, openAtLogin: false, notificationsEnabled: true, displayPreferences: { fontScale: 'standard', reduceMotion: false, dateStyle: 'friendly' }, aiPreferences: DEFAULT_AI_PREFERENCES, aiPreferencesScopeVersion: 2, antigravityEnabled: true };
  }
}

function writeDesktopState(state: DesktopState): void {
  mkdirSync(app.getPath('userData'), { recursive: true, mode: 0o700 });
  const target = statePath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, target);
}

function initializeWorkspaceState(): void {
  const state = readDesktopState();
  if (state.workspaceName) recoverInterruptedWorkspaceSwitch(personalWorkspacePath());
  if (state.workspaceName && existsSync(join(personalWorkspacePath(), 'health.db'))) {
    personalWorkspace = openPersonalWorkspace(personalWorkspacePath(), state.workspaceName);
    activeWorkspaceMode = state.activeWorkspaceMode;
  } else {
    activeWorkspaceMode = 'demo';
  }
}

function initializeRuntime(): void {
  const executable = resolveCodexExecutable();
  const antigravityExecutable = resolveAntigravityExecutable();
  runtimeManager = new CodexRuntimeManager({
    executable,
    antigravityExecutable,
    antigravityEnabled: readDesktopState().antigravityEnabled,
    runtimeVersion: executable ? lockedRuntimeVersion : null,
    codexHome: join(app.getPath('userData'), 'codex-home'),
    workingDirectory: join(app.getPath('userData'), 'runtime-work'),
    getAiPreferences: () => readDesktopState().aiPreferences,
    resolveSystemProxy: (targetUrl) => session.defaultSession.resolveProxy(targetUrl)
  });
  initializeJobRunner();
  runtimeManager.on('stateChanged', () => {
    const state = currentAccountState();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('account:state-changed', accountStateSchema.parse(state));
    if (state.status === 'connected' && personalWorkspace && !processingRebuildRunning) {
      void (async () => {
        await ensureRecoveryPointBeforeWrite();
        if (!personalWorkspace || processingRebuildRunning || !runtimeManager) return;
        await personalWorkspace.automaticUploadRecovery;
        requeueCurrentAccountWaitingJobs(personalWorkspace.store, currentAccountState);
        void runScheduleCoordinator();
        void jobRunner?.runAvailableJobs(personalWorkspace.store);
      })().catch(() => undefined);
    }
  });
  if (executable) void runtimeManager.start().catch(() => undefined);
}

function initializeJobRunner(): void {
  if (!runtimeManager) return;
  jobRunner?.shutdown();
  jobRunner = new ProcessingJobRunner(runtimeManager, () => readDesktopState().aiPreferences, {},
    createOfficialKnowledgeTransport((url) => session.defaultSession.resolveProxy(url)));
  jobRunner.on('changed', emitSnapshotChanged);
  jobRunner.on('localStorageFull', () => {
    // 数据库已满时不能依赖任务状态写入或快照成功；系统提示仍须独立显示。
    try { emitSnapshotChanged(); } catch { /* 保留真实磁盘失败，不用读取异常取代恢复提示。 */ }
    dialog.showErrorBox('本机磁盘空间不足',
      '本机空间不足，处理已停止；原件及已保存结果保留。释放空间后重新打开应用，在处理中心从断点继续。');
  });
  jobRunner.on('terminal', ({ status }: { status: string }) => {
    // 模型暂时繁忙会按有限预算继续，不把每次等待当成失败通知。
    if (status === 'retry_wait') return;
    if (!readDesktopState().notificationsEnabled) return;
    if (!Notification.isSupported()) return;
    const presentation = status === 'succeeded'
      ? { title: '家庭健康资料已处理', body: '报告事实和说明已完成保存，可打开看板查看。' }
      : status === 'completed_with_issues'
        ? { title: '本次资料整理已结束', body: '已保留可靠结果；无法确认的内容会在看板说明，不需要逐项批准。' }
      : status === 'waiting_user'
        ? { title: '本次整理已暂停', body: '部分资料受来源或处理范围限制，原件和已有结果保留；看板可查看具体说明。' }
        : status === 'cancelled'
          ? { title: '家庭健康处理已停止', body: '已保存的事实仍然保留。' }
          : { title: '家庭健康处理暂未完成', body: '请打开看板查看等待原因和可恢复操作。' };
    const notification = new Notification(presentation);
    notification.on('click', showMainWindow);
    notification.show();
  });
}

async function runScheduleCoordinator(forceReconcile = false): Promise<void> {
  if (!personalWorkspace || scheduleCoordinatorRunning || processingRebuildRunning) return;
  scheduleCoordinatorRunning = true;
  try {
    await ensureRecoveryPointBeforeWrite();
    const schedule = personalWorkspace.getSchedule();
    const scheduleDue = schedule.enabled && schedule.nextRunUtc !== null
      && new Date(schedule.nextRunUtc).getTime() <= Date.now();
    if (forceReconcile || scheduleDue || Date.now() - lastInboxReconcileAt >= 15 * 60_000) {
      await syncInboxWatcher();
      await inboxWatcher?.reconcile(personalWorkspace.store.listActiveInboxBindings());
      lastInboxReconcileAt = Date.now();
    }
    const resumed = requeueCurrentAccountWaitingJobs(personalWorkspace.store, currentAccountState);
    const outcome = personalWorkspace.runScheduleCheck(currentAccountState());
    if (outcome.created || resumed) emitSnapshotChanged();
    // 重试时间是最早可排队时间；仍由领取事务检查暂停、授权和任务状态。
    if (outcome.queued || resumed || personalWorkspace.store.hasQueuedAutomaticUploads()
      || personalWorkspace.store.hasDueModelBusyRetry()) {
      await jobRunner?.runAvailableJobs(personalWorkspace.store);
    }
    } catch (error) {
      console.error('[main] 定时与目录对账协调器异常:', error instanceof Error ? error.message : 'UNKNOWN_SCHEDULE_ERROR');
    } finally {
      scheduleCoordinatorRunning = false;
    }
}

function startScheduleCoordinator(): void {
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = setInterval(() => { void runScheduleCoordinator().catch(() => undefined); }, 60_000);
  void runScheduleCoordinator(true).catch(() => undefined);
}

function emitSnapshotChanged(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dashboard:snapshot-changed', dashboardSnapshotSchema.parse(currentSnapshot()));
  }
  rebuildTrayMenu();
}

async function syncInboxWatcher(): Promise<void> {
  if (!personalWorkspace) {
    await inboxWatcher?.close();
    inboxWatcher = null;
    return;
  }
  if (!inboxWatcher) {
    inboxWatcher = new InboxWatcherManager({
      importFile: async ({ bindingId, personId, path, bytes }) => {
        if (!personalWorkspace) return;
        if (processingRebuildRunning) throw new Error('PROCESSING_REBUILD_BUSY');
        await ensureRecoveryPointBeforeWrite();
        await personalWorkspace.importFiles([{ path, bytes }], personId, bindingId);
        emitSnapshotChanged();
        void runScheduleCoordinator();
      }
    });
  }
  await inboxWatcher.sync(personalWorkspace.store.listActiveInboxBindings());
}

function currentSnapshot() {
  const recipient = currentDataRecipient();
  if (activeWorkspaceMode === 'personal' && personalWorkspace) {
    return personalWorkspace.getSnapshot(currentAccountState(), recipient);
  }
  demoSnapshot = createDemoSnapshot(new Date());
  return { ...demoSnapshot, account: currentAccountState() };
}

const DEFAULT_LEGAL_NOTICES_MD = `# 本地隐私保护说明与 AI 辅助非医疗诊断免责声明

## 一、非医疗诊断与安全边界声明
1. **非医疗器械与非诊疗依据**：家庭健康看板仅用于协助家庭成员整理、归档和阅读体检报告与门诊检查资料，所有由 AI 辅助生成的摘要、趋势、关注事项及日常生活建议**仅供家庭健康管理参考，绝不构成医疗诊断、疾病确诊、处方开具或药物调整依据**。
2. **急危重症立即就医**：如出现持续胸痛、胸闷气促、呼吸困难、意识模糊、剧烈头痛、单侧肢体麻木无力、呕血便血或高热不退等急症表现，请**立即拨打 120 或前往就近医院急诊科**，切勿等待软件整理或依赖软件说明延误救治。
3. **用药与复查请遵医嘱**：请勿根据本软件展示的内容自行停药、加减药量或更改医生制定的随访计划；任何检查异常或治疗疑问，请携带原始医院报告咨询执业医师。

## 二、本机优先存储与外部 AI 发送知情说明
1. **本机存储**：您导入的报告原件、结构化指标、补充记录与审计日志默认保存在您的电脑本机工作区；加密备份文件（\`.fhbackup\`）采用口令派生的强加密算法保护。
2. **单独授权与按需发送**：未经您明确勾选确认，本软件不会自动向任何外部 AI 服务发送原件。仅在您主动触发处理或开启已授权目录自动整理时，才会将必要的原件图像/文本、该成员必要的既有记录与本人补充情况通过加密连接发送至您当前配置的 AI 服务接收方。
3. **跨境传输与第三方模型条款提示**：若您连接的是境外大模型服务（如 OpenAI、Google Gemini、Anthropic Claude、OpenRouter 等），相关资料在分析请求期间将通过加密网络传输至对应境外服务商节点处理；若您使用个人网页/CLI 订阅账号，请留意对应服务商后台的“数据用于模型改进/训练”开关设置；若您使用国内直连 API（如阿里云百炼、火山方舟、硅基流动）或本机私有模型，数据按您所选接口服务商的隐私协议处理。
4. **家庭成员代管合规要求**：当您为父母、配偶、子女或其他家庭成员建立档案并上传报告时，请确保您已事先取得该家庭成员本人的知情同意（或您系其合法监护人）。
`;

const DEFAULT_THIRD_PARTY_NOTICES_MD = `# 第三方开源软件声明

家庭健康看板桌面端使用了以下优秀的开源软件组件（各自遵循其原始开源许可证）：

- **Electron** — MIT License
- **React / React DOM** — MIT License
- **SQLite / better-sqlite3** — Public Domain / MIT License
- **PDF.js (pdfjs-dist)** — Apache License 2.0
- **Lucide Icons (lucide-react)** — ISC License
- **Zod** — MIT License
- **Chokidar** — MIT License

感谢全球开源社区的贡献。完整许可证文本随源码仓库及发行目录附上。
`;

function readDocNoticeFile(fileName: string, fallback: string): string {
  const candidates = [
    join(app.getAppPath(), 'docs', fileName),
    join(app.getAppPath(), '..', '..', 'docs', fileName),
    join(dirname(app.getAppPath()), 'docs', fileName),
    join(process.cwd(), 'docs', fileName)
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        const content = readFileSync(candidate, 'utf8').trim();
        if (content) return content;
      }
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return fallback;
}

function registerIpc(): void {
  ipcMain.handle('app:get-legal-notices', (event) => {
    validateSender(event);
    return {
      ok: true,
      data: legalNoticesBundleSchema.parse({
        legalNoticesMarkdown: readDocNoticeFile('LEGAL_NOTICES.md', DEFAULT_LEGAL_NOTICES_MD),
        thirdPartyNoticesMarkdown: readDocNoticeFile('THIRD_PARTY_NOTICES.md', DEFAULT_THIRD_PARTY_NOTICES_MD)
      })
    };
  });

  ipcMain.handle('privacy:cleanup-ai-cache', async (event) => {
    validateSender(event);
    if (personalWorkspace?.store.listStoredJobs().some((job) => job.status === 'running')) {
      return { ok: false, error: { code: 'AI_CACHE_BUSY_RUNNING_JOB', messageKey: 'privacy.cache_busy', retryable: true, correlationId: randomUUID() } };
    }
    const cacheDirs = [
      join(app.getPath('userData'), 'codex-home', 'sessions'),
      join(app.getPath('userData'), 'codex-home', 'log'),
      join(app.getPath('userData'), 'runtime-work')
    ];
    let removedBytes = 0;
    for (const dir of cacheDirs) {
      try {
        if (existsSync(dir)) {
          const info = await stat(dir).catch(() => null);
          if (info) removedBytes += info.size;
          await rm(dir, { recursive: true, force: true });
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
      } catch {
        // 忽略单个缓存子目录占用错误
      }
    }
    return { ok: true, data: { cleaned: true, removedBytes } };
  });

  ipcMain.handle('app:get-bootstrap', async (event) => {
    validateSender(event);
    const desktopState = readDesktopState();
    if (personalWorkspace) await ensureRecoveryPointBeforeWrite();
    const recoveryStatus = personalWorkspace
      ? await getLocalRecoveryPointStatus(personalWorkspace.store.rootDirectory)
      : { pointCount: 0, totalBytes: 0, latestAt: null };
    return {
      platform: process.platform,
      versions: {
        app: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node
      },
      desktopBehavior: {
        stayInTray: desktopState.stayInTray,
        openAtLogin: app.getLoginItemSettings().openAtLogin,
        notificationsEnabled: desktopState.notificationsEnabled
      },
      displayPreferences: desktopState.displayPreferences,
      aiPreferences: currentAiPreferencesWithKeyStatus(),
      recoveryStatus
    };
  });

  ipcMain.handle('diagnostics:get-preview', (event) => {
    validateSender(event);
    return {
      ok: true,
      data: buildDiagnosticBundle({
        snapshot: currentSnapshot(),
        applicationVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        store: personalWorkspace?.store ?? null,
        lifecycleLogPath: join(app.getPath('userData'), 'codex-home', 'health-runtime-lifecycle.jsonl')
      })
    };
  });

  ipcMain.handle('diagnostics:export', async (event) => {
    validateSender(event);
    if (!mainWindow) throw new Error('MAIN_WINDOW_UNAVAILABLE');
    const generatedAt = new Date();
    const bundle = buildDiagnosticBundle({
      snapshot: currentSnapshot(),
      applicationVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      store: personalWorkspace?.store ?? null,
      lifecycleLogPath: join(app.getPath('userData'), 'codex-home', 'health-runtime-lifecycle.jsonl'),
      now: generatedAt
    });
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存脱敏诊断信息',
      buttonLabel: '保存到本机',
      defaultPath: `家庭健康看板-脱敏诊断-${generatedAt.toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { ok: true, data: null };
    await writeFile(result.filePath, renderDiagnosticBundle(bundle), { encoding: 'utf8', mode: 0o600 });
    return { ok: true, data: { displayName: basename(result.filePath), generatedAt: bundle.generatedAt } };
  });

  ipcMain.handle('privacy:cleanup-expired', async (event) => {
    validateSender(event);
    const now = new Date();
    const temporaryEntriesRemoved = await cleanupOwnedTemporaryEntries({
      temporaryRoot: app.getPath('temp'),
      olderThan: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      runtimeWorkRoot: join(app.getPath('userData'), 'runtime-work'),
      ...(personalWorkspace ? { workspaceRoot: personalWorkspace.store.rootDirectory } : {})
    });
    let terminalTaskAttemptsRemoved = 0;
    if (personalWorkspace) {
      await ensureRecoveryPointBeforeWrite();
      terminalTaskAttemptsRemoved = personalWorkspace.store.cleanupTerminalTaskAttempts(
        new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString()
      );
    }
    return {
      ok: true,
      data: cleanupReceiptSchema.parse({
        temporaryEntriesRemoved,
        terminalTaskAttemptsRemoved,
        codexSessionDataRemoved: false,
        explanation: '只清理本应用超过 7 天的临时渲染目录和超过 30 天、且没有开放核对事项的终结任务尝试记录。为说明任务最终结果所需的最小完成凭据会保留，不含会话编号、模型配置和详细调用用量。正式报告、事实、事项、审计和其他 Codex 工作区未删除；当前锁定运行时没有经过验证的逐会话清理接口，因此本应用 Codex 会话资料未自动删除。'
      })
    };
  });

  ipcMain.handle('dashboard:get-snapshot', (event) => {
    validateSender(event);
    return dashboardSnapshotSchema.parse(currentSnapshot());
  });

  const memberReadFailure = (error: unknown) => {
    const code = error instanceof Error ? error.message : 'MEMBER_READ_FAILED';
    console.error(`[member-read] ${code}`);
    return {
      ok: false as const,
      error: {
        code,
        messageKey: 'member.read_failed',
        retryable: false,
        correlationId: randomUUID()
      }
    };
  };

  ipcMain.handle('members:get-overview', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberPersonInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getMemberOverview(input.personId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('members:get-assessment-v3', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberPersonInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getMemberAssessment(input.personId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('body:list-systems', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberPersonInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.listBodySystems(input.personId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('concepts:get-review', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberPersonInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getConceptReview(input.personId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('concepts:set-mapping', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) return memberReadFailure(new Error('PERSONAL_WORKSPACE_REQUIRED'));
    try {
      const input = setConceptMappingInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.setConceptMapping(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('concepts:undo-mapping', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) return memberReadFailure(new Error('PERSONAL_WORKSPACE_REQUIRED'));
    try {
      const input = undoConceptMappingInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.undoConceptMapping(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('body:get-system-detail', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberSystemInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getBodySystemDetail(input.personId, input.systemId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('metrics:get-series', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberMetricInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getMetricSeries(input.personId, input.seriesId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:list', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberEventListInputSchema.parse(rawInput);
      return {
        ok: true,
        data: personalWorkspace.listHealthEvents(input.personId, {
          ...(input.systemId === undefined ? {} : { systemId: input.systemId }),
          ...(input.type === undefined ? {} : { type: input.type })
        })
      };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:get-detail', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberEventInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getHealthEventDetail(input.personId, input.eventId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:update-metadata', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = updateReportMetadataInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.updateReportMetadata(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:undo-metadata', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = undoReportMetadataInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.undoReportMetadata(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:merge', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = mergeHealthEventsInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.mergeHealthEvents(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:split', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = splitHealthEventInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.splitHealthEvent(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('events:undo-relation', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = undoHealthEventRelationInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const data = personalWorkspace.undoHealthEventRelation(input);
      emitSnapshotChanged();
      return { ok: true, data };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('evidence:get-bundle', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberEvidenceBundleInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getMemberEvidenceBundle(input.personId, input.evidenceIds) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('guidance:get-plan', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!personalWorkspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      const input = memberPersonInputSchema.parse(rawInput);
      return { ok: true, data: personalWorkspace.getLifestylePlan(input.personId) };
    } catch (error) {
      return memberReadFailure(error);
    }
  });

  ipcMain.handle('guidance:adopt-proposal', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const input = adoptLifestyleProposalInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const receipt = personalWorkspace.adoptLifestyleProposal(input);
      emitSnapshotChanged();
      return { ok: true, data: receipt };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'LIFESTYLE_PROPOSAL_ADOPTION_FAILED';
      return { ok: false, error: { code, messageKey: 'guidance.adopt_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('guidance:adopt-assessment-action', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const input = adoptMemberAssessmentActionInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const action = personalWorkspace.adoptMemberAssessmentAction(input);
      emitSnapshotChanged();
      return { ok: true, data: action, revision: action.userRevision };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'MEMBER_ASSESSMENT_ACTION_ADOPTION_FAILED';
      return { ok: false, error: { code, messageKey: 'guidance.adopt_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('guidance:set-proposal-decision', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const input = setLifestyleProposalDecisionInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const receipt = personalWorkspace.setLifestyleProposalDecision(input);
      emitSnapshotChanged();
      return { ok: true, data: receipt };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'LIFESTYLE_PROPOSAL_DECISION_FAILED';
      return { ok: false, error: { code, messageKey: 'guidance.decision_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('desktop:update-behavior', (event, rawInput: unknown) => {
    validateSender(event);
    const input = updateDesktopBehaviorInputSchema.parse(rawInput);
    const state = { ...readDesktopState(), ...input };
    writeDesktopState(state);
    if (!smokeUserDataDirectory) app.setLoginItemSettings({ openAtLogin: input.openAtLogin });
    if (input.stayInTray) ensureTray();
    else if (mainWindow?.isVisible()) {
      tray?.destroy();
      tray = null;
    }
    return {
      ok: true,
      data: { stayInTray: state.stayInTray, openAtLogin: app.getLoginItemSettings().openAtLogin, notificationsEnabled: state.notificationsEnabled }
    };
  });

  ipcMain.handle('display:update-preferences', (event, rawInput: unknown) => {
    validateSender(event);
    const displayPreferences = updateDisplayPreferencesInputSchema.parse(rawInput);
    writeDesktopState({ ...readDesktopState(), displayPreferences });
    return { ok: true, data: displayPreferences };
  });

  ipcMain.handle('ai:get-settings', async (event) => {
    validateSender(event);
    try {
      if (!runtimeManager) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      return {
        ok: true,
        data: aiSettingsSchema.parse({
          preferences: currentAiPreferencesWithKeyStatus(),
          models: await runtimeManager.listModels()
        })
      };
    } catch (error) {
      return { ok: false, error: { code: error instanceof Error ? error.message : 'AI_SETTINGS_UNAVAILABLE', messageKey: 'ai.settings_unavailable', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('ai:update-preferences', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      const preferences = updateAiPreferencesInputSchema.parse(rawInput);
      if (!runtimeManager) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      if (resolveEffectiveConnectionMode(preferences) !== 'direct_api'
        && (preferences.cliProvider === undefined || preferences.cliProvider === 'codex' || preferences.cliProvider === 'antigravity')) {
        const models = await runtimeManager.listModels();
        const model = models.find((item) => item.id === preferences.modelId);
        if (model && !model.supportedReasoningEfforts.some((item) => item.reasoningEffort === preferences.reasoningEffort)) {
          throw new Error('AI_REASONING_EFFORT_UNAVAILABLE');
        }
      }
      writeDesktopState({ ...readDesktopState(), aiPreferences: preferences });
      if (personalWorkspace) {
        const storeWithPrefs = personalWorkspace.store as typeof personalWorkspace.store & {
          setAiPreferences?: (value: AiPreferences) => void;
        };
        storeWithPrefs.setAiPreferences?.(preferences);
      }
      const saved = currentAiPreferencesWithKeyStatus();
      emitSnapshotChanged();
      runtimeManager.emit('stateChanged', currentAccountState());
      return { ok: true, data: saved };
    } catch (error) {
      return { ok: false, error: { code: error instanceof Error ? error.message : 'AI_PREFERENCES_INVALID', messageKey: 'ai.preferences_invalid', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('ai:save-connection', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!runtimeManager) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      const parsed = updateAiConnectionInputSchema.parse(rawInput);
      const { preferences, apiKeyAction } = stripSecretFromAiConnectionInput(parsed);
      const providerKey = resolveVaultProviderKey(preferences);
      if (apiKeyAction.kind === 'set') {
        runtimeManager.saveApiKey(providerKey, apiKeyAction.apiKey);
      } else if (apiKeyAction.kind === 'clear') {
        runtimeManager.clearApiKey(providerKey);
      }
      writeDesktopState({ ...readDesktopState(), aiPreferences: preferences });
      if (personalWorkspace) {
        const storeWithPrefs = personalWorkspace.store as typeof personalWorkspace.store & {
          setAiPreferences?: (value: AiPreferences) => void;
        };
        storeWithPrefs.setAiPreferences?.(preferences);
      }
      const saved = currentAiPreferencesWithKeyStatus();
      emitSnapshotChanged();
      runtimeManager.emit('stateChanged', currentAccountState());
      return { ok: true, data: saved };
    } catch (error) {
      return { ok: false, error: { code: error instanceof Error ? error.message : 'AI_CONNECTION_SAVE_FAILED', messageKey: 'ai.connection_save_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('ai:test-connection', async (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!runtimeManager) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      const input = testAiConnectionInputSchema.parse(rawInput);
      const result = await runtimeManager.testConnection(input.preferences, input.transientApiKey);
      return { ok: true, data: aiConnectionTestResultSchema.parse(result) };
    } catch (error) {
      return { ok: false, error: { code: error instanceof Error ? error.message : 'AI_CONNECTION_TEST_FAILED', messageKey: 'ai.connection_test_failed', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('ai:list-cli-providers', async (event) => {
    validateSender(event);
    try {
      if (!runtimeManager) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      const statuses = await runtimeManager.listCliProviderStatuses();
      return { ok: true, data: cliProviderStatusSchema.array().parse(statuses) };
    } catch (error) {
      return { ok: false, error: { code: error instanceof Error ? error.message : 'AI_CLI_STATUS_UNAVAILABLE', messageKey: 'ai.cli_status_unavailable', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('ai:clear-api-key', (event, rawInput: unknown) => {
    validateSender(event);
    try {
      if (!runtimeManager) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      const input = clearAiApiKeyInputSchema.parse(rawInput);
      runtimeManager.clearApiKey(input.providerKey);
      emitSnapshotChanged();
      return { ok: true, data: { cleared: true } };
    } catch (error) {
      return { ok: false, error: { code: error instanceof Error ? error.message : 'AI_CLEAR_KEY_FAILED', messageKey: 'ai.clear_key_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('documents:get-evidence', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const input = evidencePreviewRequestSchema.parse(rawInput);
      let evidence = input.sourceSpanId
        ? personalWorkspace.store.getEvidenceAccess({ sourceSpanId: input.sourceSpanId })
        : personalWorkspace.store.getEvidenceAccess({ documentId: input.documentId! });
      let totalPages: number | null = null;
      try {
        const bundle = personalWorkspace.store.getDocumentExtractionBundle(evidence.documentId);
        const pageNumbers = bundle.manifest.spans
          .map((span) => span.page)
          .filter((page): page is number => typeof page === 'number' && page >= 1);
        if (pageNumbers.length > 0) {
          totalPages = Math.max(...pageNumbers);
        }
        if (input.pageNumber !== undefined) {
          const matchedSpan = bundle.manifest.spans.find((span) => span.page === input.pageNumber);
          if (matchedSpan) {
            evidence = personalWorkspace.store.getEvidenceAccess({ sourceSpanId: matchedSpan.id });
          }
        }
      } catch {
        // 没有提取清单的纯归档原件仍按默认首页预览
      }
      const effectivePage = input.pageNumber ?? evidence.sourcePage ?? 1;
      let previewImageDataUrl: string | null = null;
      let previewPath: string | null = null;
      let temporaryRoot: string | null = null;
      try {
        if (evidence.mediaType === 'application/pdf') {
          if (effectivePage === null || effectivePage < 1) throw new Error('PDF_PAGE_NUMBER_INVALID');
          temporaryRoot = await mkdtemp(join(tmpdir(), 'family-health-preview-'));
          const rendered = await renderPdfPagesToPngs({
            bytes: readFileSync(evidence.sourcePath), outputDirectory: temporaryRoot, pageNumbers: [effectivePage],
            maxScale: 2.0, maxPixels: 4_500_000
          });
          previewPath = rendered[0]?.path ?? null;
        } else if (['image/heic', 'image/heif'].includes(evidence.mediaType)) {
          if (effectivePage === null || effectivePage < 1) throw new Error('HEIC_IMAGE_INDEX_INVALID');
          temporaryRoot = await mkdtemp(join(tmpdir(), 'family-health-preview-'));
          const rendered = await renderHeicImagesToPngs({
            bytes: readFileSync(evidence.sourcePath), outputDirectory: temporaryRoot, imageIndexes: [effectivePage]
          });
          previewPath = rendered[0]?.path ?? null;
        } else if (evidence.mediaType === 'application/msword'
          || evidence.mediaType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
          temporaryRoot = await mkdtemp(join(tmpdir(), 'family-health-preview-'));
          const officeKind = evidence.mediaType === 'application/msword' ? 'doc' : 'docx';
          const builtin = await renderOfficeDocumentBuiltin(readFileSync(evidence.sourcePath), officeKind);
          totalPages = builtin.pages.length;
          const targetPage = builtin.pages[Math.max(0, (effectivePage ?? 1) - 1)] ?? builtin.pages[0];
          if (targetPage) {
            previewPath = join(temporaryRoot, `office-page-${targetPage.page}.png`);
            await writeFile(previewPath, targetPage.pngBytes, { mode: 0o600 });
          }
        } else if (evidence.mediaType === 'image/jpeg' || evidence.mediaType === 'image/png') {
          previewPath = evidence.sourcePath;
          totalPages = totalPages ?? 1;
        }
        if (previewPath) {
          const image = nativeImage.createFromPath(previewPath);
          if (image.isEmpty()) throw new Error('IMAGE_PREVIEW_UNAVAILABLE');
          const size = image.getSize();
          if (size.width <= 0 || size.height <= 0 || size.width * size.height > 80_000_000) {
            throw new Error('IMAGE_PIXEL_LIMIT_EXCEEDED');
          }
          const scale = Math.min(1, 1_800 / size.width, 2_400 / size.height);
          const resized = scale < 1
            ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'better' })
            : image;
          previewImageDataUrl = `data:image/jpeg;base64,${resized.toJPEG(86).toString('base64')}`;
        }
      } finally {
        if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
      }
      return {
        ok: true,
        data: evidencePreviewSchema.parse({
          sourceSpanId: evidence.sourceSpanId,
          documentId: evidence.documentId,
          displayName: evidence.displayName,
          mediaType: evidence.mediaType,
          locator: input.pageNumber !== undefined ? `第 ${effectivePage} 页` : evidence.locator,
          quote: evidence.quote,
          readability: evidence.readability,
          conversionView: evidence.conversionView,
          previewImageDataUrl,
          pageNumber: effectivePage,
          totalPages
        })
      };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'EVIDENCE_PREVIEW_FAILED';
      return { ok: false, error: { code, messageKey: 'documents.evidence_unavailable', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('reviews:resolve', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const input = resolveReviewInputSchema.parse(rawInput);
      if (input.action === 'assign_person') {
        personalWorkspace.store.assignDocumentPerson(input.documentId, input.personId);
      } else if (input.action === 'confirm_identity') {
        personalWorkspace.store.confirmDocumentIdentity(input);
      } else if (input.action === 'reassign_person') {
        personalWorkspace.store.reassignDocumentPerson(input);
      } else if (input.action === 'accept_correction') {
        personalWorkspace.acceptCorrectedFacts(input);
      } else if (input.action === 'retry_review') {
        personalWorkspace.store.retryExtractionReview(input);
      } else {
        personalWorkspace.store.resolveReviewIssue(input);
      }
      emitSnapshotChanged();
      void jobRunner?.runAvailableJobs(personalWorkspace.store);
      return { ok: true, data: { action: input.action } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'REVIEW_RESOLUTION_FAILED';
      return { ok: false, error: { code, messageKey: 'review.resolution_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('workspace:create', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = createWorkspaceInputSchema.parse(rawInput);
    await inboxWatcher?.close();
    inboxWatcher = null;
    jobRunner?.shutdown();
    personalWorkspace?.close();
    personalWorkspace = openPersonalWorkspace(personalWorkspacePath(), input.workspaceName);
    await personalWorkspace.observationEvidenceRecovery;
    initializeJobRunner();
    recoveryPointDay = null;
    personalWorkspace.ensurePrimaryMember({
      displayName: input.primaryMemberName,
      relation: input.relation,
      ...(input.genderContext !== undefined ? { genderContext: input.genderContext } : {})
    });
    activeWorkspaceMode = 'personal';
    writeDesktopState({ ...readDesktopState(), activeWorkspaceMode, workspaceName: input.workspaceName });
    await syncInboxWatcher();
    return { ok: true, data: currentSnapshot() };
  });

  ipcMain.handle('workspace:switch', (event, rawInput: unknown) => {
    validateSender(event);
    if (processingRebuildRunning) return { ok: false, error: { code: 'PROCESSING_REBUILD_BUSY', messageKey: 'jobs.rebuild_busy', retryable: true, correlationId: randomUUID() } };
    const input = switchWorkspaceInputSchema.parse(rawInput);
    if (input.mode === 'personal' && !personalWorkspace) {
      return { ok: false, error: { code: 'WORKSPACE_NOT_CREATED', messageKey: 'workspace.not_created', retryable: false, correlationId: randomUUID() } };
    }
    activeWorkspaceMode = input.mode;
    writeDesktopState({ ...readDesktopState(), activeWorkspaceMode, workspaceName: personalWorkspace?.workspaceName ?? null });
    return { ok: true, data: dashboardSnapshotSchema.parse(currentSnapshot()) };
  });

  ipcMain.handle('people:create', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = createPersonInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const personId = personalWorkspace.createMember(input);
      return { ok: true, data: { personId, snapshot: currentSnapshot() } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'PERSON_CREATE_FAILED';
      return { ok: false, error: { code, messageKey: 'person.create_failed', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('people:update-display', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = updatePersonDisplayInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      personalWorkspace.updateMemberDisplay(input);
      return { ok: true, data: currentSnapshot() };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'PERSON_UPDATE_FAILED';
      return { ok: false, error: { code, messageKey: 'person.update_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('people:list-archived', (event) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) return { ok: true, data: [] };
    return { ok: true, data: personSchema.array().parse(personalWorkspace.listArchivedMembers()) };
  });

  ipcMain.handle('people:archive', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = archivePersonInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      personalWorkspace.archiveMember(input);
      await syncInboxWatcher();
      const snapshot = personalWorkspace.getSnapshot(currentAccountState());
      emitSnapshotChanged();
      return { ok: true, data: snapshot };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'PERSON_ARCHIVE_FAILED';
      return { ok: false, error: { code, messageKey: 'person.archive_failed', retryable: code === 'PERSON_HAS_RUNNING_JOB' || code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('people:restore', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = restorePersonInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const person = personalWorkspace.restoreMember(input);
      const snapshot = currentSnapshot();
      emitSnapshotChanged();
      return { ok: true, data: { person: personSchema.parse(person), snapshot } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'PERSON_RESTORE_FAILED';
      return { ok: false, error: { code, messageKey: 'person.restore_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('people:delete-archived', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = deleteArchivedPersonInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const receipt = personalWorkspace.deleteArchivedPerson(input);
      await pruneOrphanVaultFiles(personalWorkspace.store.rootDirectory);
      const snapshot = currentSnapshot();
      emitSnapshotChanged();
      return { ok: true, data: { receipt: deleteArchivedPersonReceiptSchema.parse(receipt), snapshot } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'PERSON_DELETE_ARCHIVED_FAILED';
      return { ok: false, error: { code, messageKey: 'person.delete_archived_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('documents:set-included', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = setDocumentInclusionInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    const workspace = personalWorkspace;
    try {
      await ensureRecoveryPointBeforeWrite();
      if (personalWorkspace !== workspace || activeWorkspaceMode !== 'personal') throw new Error('WORKSPACE_CHANGED');
      await workspace.prepareDocumentForReinclusion(input);
      if (personalWorkspace !== workspace || activeWorkspaceMode !== 'personal') throw new Error('WORKSPACE_CHANGED');
      workspace.setDocumentIncluded(input);
      const snapshot = workspace.getSnapshot(currentAccountState());
      emitSnapshotChanged();
      return { ok: true, data: snapshot };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'DOCUMENT_INCLUSION_FAILED';
      return { ok: false, error: { code, messageKey: 'document.inclusion_failed', retryable: code === 'DOCUMENT_HAS_ACTIVE_JOB', correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('documents:list-deleted', (event) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) return { ok: true, data: [] };
    return { ok: true, data: deletedDocumentSummarySchema.array().parse(personalWorkspace.listDeletedDocuments()) };
  });

  ipcMain.handle('documents:delete', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = deleteDocumentInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const receipt = await personalWorkspace.deleteDocument(input);
      const snapshot = personalWorkspace.getSnapshot(currentAccountState());
      emitSnapshotChanged();
      return { ok: true, data: { receipt: deleteDocumentReceiptSchema.parse(receipt), snapshot } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'DOCUMENT_DELETE_FAILED';
      return { ok: false, error: { code, messageKey: 'document.delete_failed', retryable: code === 'DOCUMENT_HAS_ACTIVE_JOB', correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('documents:release-deleted', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = releaseDeletedDocumentInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      personalWorkspace.releaseDeletedDocument(input.sourceHash);
      return { ok: true, data: { sourceHash: input.sourceHash } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'DELETED_DOCUMENT_RELEASE_FAILED';
      return { ok: false, error: { code, messageKey: 'document.release_deleted_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('inbox:select-files', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = importFilesInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace || !mainWindow) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    const uploadPerson = input.personId ? personalWorkspace.store.listPersons().find((person) => person.id === input.personId && person.archivedAt === null) : null;
    if (input.personId && !uploadPerson) {
      return { ok: false, error: { code: 'PERSON_NOT_FOUND', messageKey: 'person.not_found', retryable: false, correlationId: randomUUID() } };
    }
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: uploadPerson ? `为${uploadPerson.displayName}上传报告` : '选择文件并保存原件',
      message: uploadPerson ? `本次文件将放入${uploadPerson.displayName}的档案，以你选择的成员为准。` : '原件保存在本机，暂不归属成员或发送给 AI。',
      buttonLabel: input.autoProcess === true && input.personId ? '上传并自动整理' : '导入到本机',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '健康资料', extensions: ['pdf', 'jpg', 'jpeg', 'png', 'heic', 'heif', 'docx', 'doc', 'txt'] }
      ]
    });
    if (selection.canceled) {
      return { ok: true, data: { selectedCount: 0, importedCount: 0, duplicateCount: 0, suppressedCount: 0, rejected: [] } };
    }
    const selectedPaths = selection.filePaths.slice(0, 100);
    return { ok: true, data: await importSelectedPaths(selectedPaths, input.personId, input.autoProcess === true) };
  });

  ipcMain.handle('inbox:import-dropped', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = droppedFilePathsInputSchema.parse(rawInput);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      return { ok: true, data: await importSelectedPaths(input.paths, input.personId, input.autoProcess === true) };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'DROPPED_FILE_IMPORT_FAILED';
      return { ok: false, error: { code, messageKey: 'inbox.dropped_import_failed', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('inbox:pick-directory', async (event) => {
    validateSender(event);
    if (!personalWorkspace || !mainWindow) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: '选择报告收件箱目录',
      buttonLabel: '选择此目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (selection.canceled || !selection.filePaths[0]) return { ok: true, data: null };
    try {
      const forbiddenRoots = [
        app.getPath('userData'),
        app.getAppPath(),
        personalWorkspace.store.rootDirectory
      ].filter((path) => existsSync(path));
      const canonicalPath = assertSafeInboxDirectory(selection.filePaths[0], forbiddenRoots);
      const selectionId = randomUUID();
      const displayName = canonicalPath.split(/[\\/]/).filter(Boolean).at(-1) ?? '所选目录';
      pendingDirectorySelections.set(selectionId, { canonicalPath, displayName, selectedAt: Date.now() });
      return { ok: true, data: { selectionId, displayName } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INBOX_DIRECTORY_REJECTED';
      return { ok: false, error: { code, messageKey: 'inbox.directory_rejected', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('inbox:confirm-directory', async (event, rawInput: unknown) => {
    validateSender(event);
    if (!personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    const input = confirmInboxBindingInputSchema.parse(rawInput);
    const selected = pendingDirectorySelections.get(input.selectionId);
    pendingDirectorySelections.delete(input.selectionId);
    if (!selected || Date.now() - selected.selectedAt > 10 * 60_000) {
      return { ok: false, error: { code: 'DIRECTORY_SELECTION_EXPIRED', messageKey: 'inbox.selection_expired', retryable: true, correlationId: randomUUID() } };
    }
    const account = currentAccountState();
    if (input.allowScheduledAiProcessing
      && input.confirmedDataRecipient !== currentDataRecipient()) {
      return { ok: false, error: { code: 'CONSENT_RECIPIENT_MISMATCH', messageKey: 'inbox.binding_failed', retryable: true, correlationId: randomUUID() } };
    }
    if (input.allowScheduledAiProcessing && account.status !== 'connected') {
      return { ok: false, error: { code: 'ACCOUNT_REQUIRED_FOR_AI_CONSENT', messageKey: 'inbox.account_required', retryable: true, action: 'login', correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const binding = personalWorkspace.createInboxBinding({
        canonicalPath: selected.canonicalPath,
        personId: input.personId,
        recursive: input.recursive,
        allowScheduledAiProcessing: input.allowScheduledAiProcessing,
        consentVersion: input.consentVersion,
        accountState: account
      });
      await syncInboxWatcher();
      return { ok: true, data: inboxBindingSummarySchema.parse(binding) };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INBOX_BINDING_FAILED';
      return { ok: false, error: { code, messageKey: 'inbox.binding_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('inbox:list-directories', (event) => {
    validateSender(event);
    if (!personalWorkspace) return { ok: true, data: [] };
    return { ok: true, data: personalWorkspace.listInboxBindings().map((binding) => inboxBindingSummarySchema.parse(binding)) };
  });

  ipcMain.handle('inbox:disable-directory', async (event, rawInput: unknown) => {
    validateSender(event);
    if (!personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    const input = disableInboxBindingInputSchema.parse(rawInput);
    try {
      await ensureRecoveryPointBeforeWrite();
      personalWorkspace.disableInboxBinding(input.bindingId);
      await syncInboxWatcher();
      return { ok: true, data: { bindingId: input.bindingId } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INBOX_BINDING_DISABLE_FAILED';
      return { ok: false, error: { code, messageKey: 'inbox.binding_disable_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('actions:set-status', async (event, rawInput: unknown) => {
    validateSender(event);
    const input = updateActionStatusInputSchema.parse(rawInput);
    if (activeWorkspaceMode === 'personal' && personalWorkspace) {
      try {
        await ensureRecoveryPointBeforeWrite();
        const action = personalWorkspace.updateActionStatus(input);
        emitSnapshotChanged();
        return { ok: true, data: action, revision: action.userRevision };
      } catch (error) {
        const code = error instanceof Error ? error.message : 'ACTION_UPDATE_FAILED';
        return { ok: false, error: { code, messageKey: 'action.update_failed', retryable: false, correlationId: randomUUID() } };
      }
    }
    const target = demoSnapshot.actions.find((item) => item.id === input.actionId);
    if (!target) throw new Error('ACTION_NOT_FOUND');
    if (target.userRevision !== input.expectedRevision) {
      return { ok: false, error: { code: 'ACTION_REVISION_CONFLICT', messageKey: 'action.revision_conflict', retryable: true, correlationId: randomUUID() } };
    }
    demoSnapshot = {
      ...demoSnapshot,
      actions: demoSnapshot.actions.map((item) => item.id === target.id
        ? { ...item, status: input.status, userRevision: item.userRevision + 1, updatedAt: new Date().toISOString() }
        : item),
      generatedAt: new Date().toISOString()
    };
    return { ok: true, data: demoSnapshot.actions.find((item) => item.id === input.actionId)!, revision: input.expectedRevision + 1 };
  });

  ipcMain.handle('actions:set-schedule', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const input = updateActionScheduleInputSchema.parse(rawInput);
      await ensureRecoveryPointBeforeWrite();
      const action = personalWorkspace.updateActionSchedule(input);
      emitSnapshotChanged();
      return { ok: true, data: action, revision: action.userRevision };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'ACTION_SCHEDULE_UPDATE_FAILED';
      return { ok: false, error: { code, messageKey: 'action.schedule_update_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('actions:create', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const action = personalWorkspace.createAction(createActionItemInputSchema.parse(rawInput));
      emitSnapshotChanged();
      return { ok: true, data: action, revision: action.userRevision };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'ACTION_CREATE_FAILED';
      return { ok: false, error: { code, messageKey: 'action.create_failed', retryable: false, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('notes:create', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const note = personalWorkspace.createManualNote(createManualNoteInputSchema.parse(rawInput));
      emitSnapshotChanged();
      return { ok: true, data: note, revision: note.revision };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'MANUAL_NOTE_CREATE_FAILED';
      return { ok: false, error: { code, messageKey: 'note.create_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('notes:update', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const note = personalWorkspace.updateManualNote(updateManualNoteInputSchema.parse(rawInput));
      emitSnapshotChanged();
      return { ok: true, data: note, revision: note.revision };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'MANUAL_NOTE_UPDATE_FAILED';
      return { ok: false, error: { code, messageKey: 'note.update_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('notes:delete', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const parsed = deleteManualNoteInputSchema.parse(rawInput);
      const receipt = personalWorkspace.deleteManualNote(parsed);
      const snapshot = currentSnapshot();
      emitSnapshotChanged();
      return { ok: true, data: { noteId: receipt.noteId, snapshot } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'MANUAL_NOTE_DELETE_FAILED';
      return { ok: false, error: { code, messageKey: 'note.delete_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('jobs:process-now', createProcessNowHandler({
    validateSender,
    getWorkspace: () => activeWorkspaceMode === 'personal' ? personalWorkspace : null,
    isRebuildRunning: () => processingRebuildRunning,
    currentAccountState,
    currentDataRecipient: () => currentDataRecipient(),
    ensureRecoveryPointBeforeWrite,
    runAvailableJobs: (workspace) => { void jobRunner?.runAvailableJobs(workspace.store); }
  }));

  ipcMain.handle('jobs:rebuild-from-sources', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace || !jobRunner) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    if (processingRebuildRunning || scheduleCoordinatorRunning || activeRestoreAbortController) {
      return { ok: false, error: { code: 'PROCESSING_REBUILD_BUSY', messageKey: 'jobs.rebuild_busy', retryable: true, correlationId: randomUUID() } };
    }
    const workspace = personalWorkspace;
    processingRebuildRunning = true;
    try {
      const input = rebuildProcessingInputSchema.parse(rawInput);
      const account = currentAccountState();
      const result = await workspace.rebuildProcessingFromSources({
        accountState: account,
        consentVersion: input.consentVersion,
        confirmedRebuildReportResults: input.confirmedRebuildReportResults,
        expectedSources: input.expectedSources,
        ...(input.personIds ? { personIds: input.personIds } : {}),
        ...(input.clearPersonalData ? { clearPersonalData: true as const,
          confirmedClearPersonalData: true as const } : {}),
        ...(input.confirmedPersonAliases ? { confirmedPersonAliases: input.confirmedPersonAliases } : {}),
        validateBeforeCommit: () => {
          const fresh = currentAccountState();
          if (personalWorkspace !== workspace || activeWorkspaceMode !== 'personal'
            || fresh.status !== 'connected' || fresh.displayLabel !== account.displayLabel) {
            throw new Error('PROCESSING_REBUILD_AUTH_CHANGED');
          }
        }
      });
      processingRebuildRunning = false;
      // 明确同意重建也同意启动本次新批次；不延用原队列的暂停状态。
      workspace.store.setQueuePaused(false);
      emitSnapshotChanged();
      void jobRunner.runAvailableJobs(workspace.store);
      return { ok: true, data: processingRebuildReceiptSchema.parse(result), revision: 1 };
    } catch (error) {
      const code = localResourceFailureCode(error) ?? (error instanceof Error ? error.message : 'PROCESSING_REBUILD_FAILED');
      return { ok: false, error: { code, messageKey: 'jobs.rebuild_failed', retryable: ['PROCESSING_REBUILD_BUSY', 'PROCESSING_REBUILD_HAS_ACTIVE_JOB', 'PROCESSING_REBUILD_SOURCE_SCOPE_CHANGED', 'PROCESSING_REBUILD_AUTH_CHANGED'].includes(code), correlationId: randomUUID() } };
    } finally {
      processingRebuildRunning = false;
    }
  });

  ipcMain.handle('schedule:update', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const input = updateScheduleInputSchema.parse(rawInput);
      personalWorkspace.updateSchedule(input);
      emitSnapshotChanged();
      void runScheduleCoordinator();
      return { ok: true, data: dashboardSnapshotSchema.parse(currentSnapshot()) };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'SCHEDULE_UPDATE_FAILED';
      return { ok: false, error: { code, messageKey: 'schedule.update_failed', retryable: code.startsWith('REVISION_CONFLICT'), correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('jobs:cancel', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace || !jobRunner) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      await ensureRecoveryPointBeforeWrite();
      const input = jobActionInputSchema.parse(rawInput);
      const result = await jobRunner.cancelJob(personalWorkspace.store, input.jobId);
      emitSnapshotChanged();
      return { ok: true, data: result };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'JOB_CANCEL_FAILED';
      return { ok: false, error: { code, messageKey: 'jobs.cancel_failed', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('jobs:retry', createJobRetryHandler({
    validateSender,
    getWorkspace: () => activeWorkspaceMode === 'personal' ? personalWorkspace : null,
    currentAccountState,
    currentDataRecipient: () => currentDataRecipient(),
    isRebuildRunning: () => processingRebuildRunning,
    ensureRecoveryPointBeforeWrite,
    runAvailableJobs: (workspace) => {
      emitSnapshotChanged();
      void jobRunner?.runAvailableJobs(workspace.store);
    }
  }));

  ipcMain.handle('jobs:set-queue-paused', async (event, rawInput: unknown) => {
    validateSender(event);
    if (processingRebuildRunning) return { ok: false, error: { code: 'PROCESSING_REBUILD_BUSY', messageKey: 'jobs.rebuild_busy', retryable: true, correlationId: randomUUID() } };
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    await ensureRecoveryPointBeforeWrite();
    const input = setQueuePausedInputSchema.parse(rawInput);
    personalWorkspace.store.setQueuePaused(input.paused);
    emitSnapshotChanged();
    if (!input.paused) void jobRunner?.runAvailableJobs(personalWorkspace.store);
    return { ok: true, data: { paused: input.paused } };
  });

  ipcMain.handle('export:member-summary', async (event, rawInput: unknown) => {
    validateSender(event);
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace || !mainWindow) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const input = exportMemberSummaryInputSchema.parse(rawInput);
      const summary = personalWorkspace.getMemberSummaryExport(input);
      const safeMemberName = [...summary.member.displayName]
        .map((character) => character.charCodeAt(0) < 32 ? '_' : character)
        .join('')
        .replace(/[<>:"/\\|?*]/g, '_')
        .slice(0, 60) || '家庭成员';
      const extensions = { pdf: 'pdf', html: 'html', json: 'json' } as const;
      const labels = { pdf: 'PDF 文档', html: 'HTML 网页', json: '结构化 JSON' } as const;
      const selection = await dialog.showSaveDialog(mainWindow, {
        title: `导出${summary.member.displayName}的健康资料摘要`,
        buttonLabel: '导出到本机',
        defaultPath: join(app.getPath('documents'), `${safeMemberName}-健康资料摘要-${new Date().toISOString().slice(0, 10)}.${extensions[input.format]}`),
        filters: [{ name: labels[input.format], extensions: [extensions[input.format]] }]
      });
      if (selection.canceled || !selection.filePath) return { ok: true, data: null };
      const html = renderMemberSummaryHtml(summary);
      if (input.format === 'html') {
        await writeFile(selection.filePath, html, { encoding: 'utf8', mode: 0o600 });
      } else if (input.format === 'json') {
        await writeFile(selection.filePath, renderMemberSummaryJson(summary), { encoding: 'utf8', mode: 0o600 });
      } else {
        const temporaryRoot = await mkdtemp(join(app.getPath('temp'), 'family-health-export-'));
        const htmlPath = join(temporaryRoot, 'summary.html');
        let exportWindow: BrowserWindow | null = null;
        try {
          await writeFile(htmlPath, html, { encoding: 'utf8', mode: 0o600 });
          exportWindow = new BrowserWindow({
            show: false,
            webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
          });
          await exportWindow.loadFile(htmlPath);
          const pdf = await exportWindow.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
          await writeFile(selection.filePath, pdf, { mode: 0o600 });
        } finally {
          exportWindow?.destroy();
          await rm(temporaryRoot, { recursive: true, force: true });
        }
      }
      return {
        ok: true,
        data: exportMemberSummaryReceiptSchema.parse({
          displayName: basename(selection.filePath),
          format: input.format,
          exportedAt: summary.exportedAt
        })
      };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'MEMBER_SUMMARY_EXPORT_FAILED';
      return { ok: false, error: { code, messageKey: 'export.member_summary_failed', retryable: true, correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('backup:create', async (event, rawInput: unknown) => {
    validateSender(event);
    if (processingRebuildRunning) return { ok: false, error: { code: 'PROCESSING_REBUILD_BUSY', messageKey: 'jobs.rebuild_busy', retryable: true, correlationId: randomUUID() } };
    if (activeWorkspaceMode !== 'personal' || !personalWorkspace || !mainWindow) {
      return { ok: false, error: { code: 'PERSONAL_WORKSPACE_REQUIRED', messageKey: 'workspace.personal_required', retryable: false, correlationId: randomUUID() } };
    }
    const input = createBackupInputSchema.parse(rawInput);
    const selection = await dialog.showSaveDialog(mainWindow, {
      title: '创建加密家庭健康备份',
      buttonLabel: '保存加密备份',
      defaultPath: join(app.getPath('documents'), `家庭健康备份-${new Date().toISOString().slice(0, 10)}.fhbackup`),
      filters: [{ name: '家庭健康加密备份', extensions: ['fhbackup'] }]
    });
    if (selection.canceled || !selection.filePath) return { ok: true, data: null };
    const wasPaused = personalWorkspace.store.isQueuePaused();
    personalWorkspace.store.setQueuePaused(true);
    emitSnapshotChanged();
    try {
      const receipt = await createEncryptedBackup({
        store: personalWorkspace.store,
        workspaceName: personalWorkspace.workspaceName,
        targetPath: selection.filePath,
        passphrase: input.passphrase,
        temporaryRoot: app.getPath('temp')
      });
      return { ok: true, data: { ...receipt, displayName: basename(selection.filePath) } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'BACKUP_CREATE_FAILED';
      return { ok: false, error: { code, messageKey: 'backup.create_failed', retryable: true, correlationId: randomUUID() } };
    } finally {
      personalWorkspace?.store.setQueuePaused(wasPaused);
      emitSnapshotChanged();
      if (!wasPaused && personalWorkspace) void jobRunner?.runAvailableJobs(personalWorkspace.store);
    }
  });

  ipcMain.handle('backup:pick-restore', async (event) => {
    validateSender(event);
    if (!mainWindow) return { ok: true, data: null };
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: '选择家庭健康加密备份',
      buttonLabel: '选择此备份',
      properties: ['openFile'],
      filters: [{ name: '家庭健康加密备份', extensions: ['fhbackup'] }]
    });
    if (selection.canceled || !selection.filePaths[0]) return { ok: true, data: null };
    const selectionId = randomUUID();
    pendingBackupRestores.set(selectionId, {
      path: selection.filePaths[0],
      displayName: basename(selection.filePaths[0]),
      selectedAt: Date.now()
    });
    return { ok: true, data: { selectionId, displayName: basename(selection.filePaths[0]) } };
  });

  ipcMain.handle('backup:cancel-restore', (event) => {
    validateSender(event);
    const cancelled = activeRestoreAbortController !== null;
    activeRestoreAbortController?.abort();
    return { ok: true, data: { cancelled } };
  });

  ipcMain.handle('backup:restore', async (event, rawInput: unknown) => {
    validateSender(event);
    if (processingRebuildRunning) return { ok: false, error: { code: 'PROCESSING_REBUILD_BUSY', messageKey: 'jobs.rebuild_busy', retryable: true, correlationId: randomUUID() } };
    const input = restoreBackupInputSchema.parse(rawInput);
    const selected = pendingBackupRestores.get(input.selectionId);
    pendingBackupRestores.delete(input.selectionId);
    if (!selected || Date.now() - selected.selectedAt > 10 * 60_000) {
      return { ok: false, error: { code: 'BACKUP_SELECTION_EXPIRED', messageKey: 'backup.selection_expired', retryable: true, correlationId: randomUUID() } };
    }
    if (personalWorkspace?.store.listStoredJobs().some((job) => job.status === 'running')) {
      return { ok: false, error: { code: 'RESTORE_ACTIVE_JOB', messageKey: 'backup.active_job', retryable: true, correlationId: randomUUID() } };
    }
    if (activeRestoreAbortController) {
      return { ok: false, error: { code: 'RESTORE_ALREADY_RUNNING', messageKey: 'backup.restore_running', retryable: true, correlationId: randomUUID() } };
    }
    const restoreController = new AbortController();
    activeRestoreAbortController = restoreController;
    const previousWorkspaceName = personalWorkspace?.workspaceName ?? readDesktopState().workspaceName;
    const previousMode = activeWorkspaceMode;
    let prepared: Awaited<ReturnType<typeof prepareEncryptedRestore>> | null = null;
    let recoveryRoot: string | null = null;
    try {
      mkdirSync(dirname(personalWorkspacePath()), { recursive: true, mode: 0o700 });
      prepared = await prepareEncryptedRestore({
        backupPath: selected.path,
        passphrase: input.passphrase,
        temporaryRoot: dirname(personalWorkspacePath()),
        signal: restoreController.signal
      });
      await inboxWatcher?.close();
      inboxWatcher = null;
      jobRunner?.shutdown();
      personalWorkspace?.close();
      personalWorkspace = null;
      const replacement = await replaceWorkspaceWithPreparedRestore({
        liveRoot: personalWorkspacePath(),
        stagedRoot: prepared.stagedRoot,
        signal: restoreController.signal
      });
      recoveryRoot = replacement.recoveryRoot;
      personalWorkspace = openPersonalWorkspace(personalWorkspacePath(), prepared.workspaceName);
      initializeJobRunner();
      recoveryPointDay = null;
      personalWorkspace.store.sanitizeRestoredMachineState();
      await personalWorkspace.observationEvidenceRecovery;
      if (personalWorkspace.store.integrityCheck() !== 'ok') throw new Error('RESTORED_WORKSPACE_INTEGRITY_FAILED');
      activeWorkspaceMode = 'personal';
      writeDesktopState({ ...readDesktopState(), activeWorkspaceMode: 'personal', workspaceName: prepared.workspaceName });
      await syncInboxWatcher();
      await rm(recoveryRoot, { recursive: true, force: true }).catch(() => undefined);
      recoveryRoot = null;
      await rm(dirname(prepared.stagedRoot), { recursive: true, force: true }).catch(() => undefined);
      emitSnapshotChanged();
      void runScheduleCoordinator(true).catch(() => undefined);
      return { ok: true, data: dashboardSnapshotSchema.parse(currentSnapshot()) };
    } catch (error) {
      jobRunner?.shutdown();
      personalWorkspace?.close();
      personalWorkspace = null;
      if (recoveryRoot) {
        const failedRoot = `${personalWorkspacePath()}.failed-restore-${randomUUID()}`;
        await rename(personalWorkspacePath(), failedRoot).catch(() => undefined);
        await rename(recoveryRoot, personalWorkspacePath()).catch(() => undefined);
        await rm(failedRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      if (previousWorkspaceName && existsSync(join(personalWorkspacePath(), 'health.db'))) {
        personalWorkspace = openPersonalWorkspace(personalWorkspacePath(), previousWorkspaceName);
        await personalWorkspace.observationEvidenceRecovery;
        activeWorkspaceMode = previousMode;
        initializeJobRunner();
        recoveryPointDay = null;
        await syncInboxWatcher().catch(() => undefined);
      } else {
        activeWorkspaceMode = 'demo';
      }
      if (prepared) await rm(dirname(prepared.stagedRoot), { recursive: true, force: true }).catch(() => undefined);
      const code = error instanceof Error ? error.message : 'BACKUP_RESTORE_FAILED';
      return { ok: false, error: { code, messageKey: 'backup.restore_failed', retryable: true, correlationId: randomUUID() } };
    } finally {
      if (activeRestoreAbortController === restoreController) activeRestoreAbortController = null;
    }
  });

  ipcMain.handle('account:start-login', async (event) => {
    validateSender(event);
    if (!runtimeManager) {
      return { ok: false, error: { code: 'CODEX_RUNTIME_UNAVAILABLE', messageKey: 'account.runtime_unavailable', retryable: false, correlationId: randomUUID() } };
    }
    try {
      const login = await runtimeManager.startLogin(readDesktopState().aiPreferences);
      if (!login) {
        writeDesktopState({ ...readDesktopState(), antigravityEnabled: true });
        emitSnapshotChanged();
        return { ok: true, data: { loginStarted: false } };
      }
      if (!isAllowedExternalUrl(login.authUrl)) {
        await runtimeManager.cancelLogin(login.loginId).catch(() => undefined);
        return { ok: false, error: { code: 'CODEX_LOGIN_URL_REJECTED', messageKey: 'account.login_url_rejected', retryable: false, correlationId: randomUUID() } };
      }
      await shell.openExternal(login.authUrl);
      return { ok: true, data: { loginStarted: true } };
    } catch (error) {
      const code = error instanceof Error && error.message === 'CODEX_RUNTIME_UNAVAILABLE' ? 'CODEX_RUNTIME_UNAVAILABLE' : 'CODEX_LOGIN_FAILED';
      return { ok: false, error: { code, messageKey: code === 'CODEX_RUNTIME_UNAVAILABLE' ? 'account.runtime_unavailable' : 'account.login_failed', retryable: code !== 'CODEX_RUNTIME_UNAVAILABLE', correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('account:refresh', async (event) => {
    validateSender(event);
    if (!runtimeManager) {
      return { ok: false, error: { code: 'CODEX_RUNTIME_UNAVAILABLE', messageKey: 'account.runtime_unavailable', retryable: false, correlationId: randomUUID() } };
    }
    try {
      return { ok: true, data: accountStateSchema.parse(await runtimeManager.refreshAccount(readDesktopState().aiPreferences)) };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'CODEX_ACCOUNT_REFRESH_FAILED';
      return { ok: false, error: { code, messageKey: 'account.refresh_failed', retryable: code !== 'CODEX_RUNTIME_UNAVAILABLE', correlationId: randomUUID() } };
    }
  });

  ipcMain.handle('account:logout', async (event) => {
    validateSender(event);
    if (!runtimeManager) {
      return { ok: false, error: { code: 'CODEX_RUNTIME_UNAVAILABLE', messageKey: 'account.runtime_unavailable', retryable: false, correlationId: randomUUID() } };
    }
    if (personalWorkspace?.store.listStoredJobs().some((job) => job.status === 'running')) {
      return { ok: false, error: { code: 'ACCOUNT_HAS_RUNNING_JOB', messageKey: 'account.running_job', retryable: true, correlationId: randomUUID() } };
    }
    try {
      if (personalWorkspace) {
        await ensureRecoveryPointBeforeWrite();
        personalWorkspace.store.revokeAllAiAuthorizations();
      }
      const state = accountStateSchema.parse(await runtimeManager.logout(readDesktopState().aiPreferences));
      if (state.provider === 'antigravity') writeDesktopState({ ...readDesktopState(), antigravityEnabled: false });
      emitSnapshotChanged();
      return { ok: true, data: state };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'CODEX_LOGOUT_FAILED';
      return { ok: false, error: { code, messageKey: 'account.logout_failed', retryable: code !== 'CODEX_RUNTIME_UNAVAILABLE', correlationId: randomUUID() } };
    }
  });
}

process.on('uncaughtException', (error) => {
  console.error('[main] 未捕获主进程异常:', error instanceof Error ? error.message : 'UNCAUGHT_EXCEPTION');
});

process.on('unhandledRejection', (reason) => {
  console.error('[main] 未处理 Promise 拒绝:', reason instanceof Error ? reason.message : 'UNHANDLED_REJECTION');
});

// 发行工件冒烟测试使用独立的临时 userData。若仍参与正式实例的
// 单实例锁，测试进程会把窗口请求转发到真实档案，既无法验收，也有误操作风险。
const gotLock = smokeUserDataDirectory !== null || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    nativeTheme.themeSource = 'light';
    Menu.setApplicationMenu(buildApplicationMenu());
    const desktopState = readDesktopState();
    // 隔离验收不能改变同一 App 标识下正式安装的系统登录项。
    if (!smokeUserDataDirectory) app.setLoginItemSettings({ openAtLogin: desktopState.openAtLogin });
    initializeRuntime();
    initializeWorkspaceState();
    await personalWorkspace?.observationEvidenceRecovery;
    void syncInboxWatcher().catch(() => undefined);
    registerIpc();
    createWindow();
    if (desktopState.stayInTray) ensureTray();
    startScheduleCoordinator();
    powerMonitor.on('suspend', () => jobRunner?.pauseForDeviceSleep());
    powerMonitor.on('resume', () => {
      void jobRunner?.resumeAfterDeviceSleep(processingRebuildRunning ? undefined : personalWorkspace?.store).catch(() => undefined);
      void runScheduleCoordinator(true).catch(() => undefined);
    });
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = null;
  scheduleCoordinatorRunning = false;
  lastInboxReconcileAt = 0;
  pendingDirectorySelections.clear();
  pendingBackupRestores.clear();
  activeRestoreAbortController?.abort();
  activeRestoreAbortController = null;
  tray?.destroy();
  tray = null;
  void inboxWatcher?.close();
  inboxWatcher = null;
  jobRunner?.shutdown();
  runtimeManager?.shutdown();
  runtimeManager = null;
  jobRunner = null;
  personalWorkspace?.close();
  personalWorkspace = null;
});
