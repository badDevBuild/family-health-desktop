import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, powerMonitor } from 'electron';
import { is } from '@electron-toolkit/utils';
import { V4_EVENT_CHANNELS, V4_IPC_CHANNELS } from '@contracts';
import { assertTrustedIpcSender, isAllowedRendererUrl } from './ipc-origin-guard.js';
import { resolveSmokeUserDataDirectory } from './smoke-user-data.js';
import { V4AppService } from './v4-app-service.js';

const ALLOWED_RENDERER_FILE_URL = pathToFileURL(resolve(__dirname, '../renderer/index.html')).href;
const ALLOWED_DEV_ORIGIN = (() => {
  if (!is.dev || !process.env.ELECTRON_RENDERER_URL) return null;
  try {
    return new URL(process.env.ELECTRON_RENDERER_URL).origin;
  } catch {
    return null;
  }
})();

const smokeUserDataDirectory = resolveSmokeUserDataDirectory(process.argv, tmpdir());
if (smokeUserDataDirectory) {
  mkdirSync(smokeUserDataDirectory, { recursive: true, mode: 0o700 });
  app.commandLine.appendSwitch('user-data-dir', smokeUserDataDirectory);
  app.setPath('userData', smokeUserDataDirectory);
}

let mainWindow: BrowserWindow | null = null;
let v4Service: V4AppService | null = null;
let isQuitting = false;

function buildAppMenu(): Menu {
  const isMac = process.platform === 'darwin';
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{
        label: '家庭健康看板',
        submenu: [
          { label: '关于家庭健康看板', role: 'about' as const },
          { type: 'separator' as const },
          { label: '隐藏窗口', role: 'hide' as const },
          { label: '退出家庭健康看板', accelerator: 'CommandOrControl+Q', click: () => { isQuitting = true; app.quit(); } }
        ]
      }]
      : []),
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
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '重新加载页面', accelerator: 'CommandOrControl+R', click: () => mainWindow?.webContents.reload() }
      ]
    }
  ];
  return Menu.buildFromTemplate(template);
}

function validateSender(event: Electron.IpcMainInvokeEvent): void {
  const activeWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const mainFrame = activeWindow ? activeWindow.webContents.mainFrame : null;
  const senderFrame = event.senderFrame ?? null;
  assertTrustedIpcSender({
    mainWindowWebContentsId: activeWindow ? activeWindow.webContents.id : null,
    mainFrameProcessId: mainFrame?.processId ?? null,
    mainFrameRoutingId: mainFrame?.routingId ?? null,
    isMainFrame: Boolean(mainFrame && senderFrame && senderFrame === mainFrame),
    senderWebContentsId: event.sender.id,
    senderProcessId: senderFrame?.processId ?? null,
    senderFrameRoutingId: senderFrame?.routingId ?? null,
    senderFrameUrl: senderFrame?.url ?? null,
    allowedFileUrl: ALLOWED_RENDERER_FILE_URL,
    allowedDevOrigin: ALLOWED_DEV_ORIGIN
  });
}

function getService(): V4AppService {
  if (!v4Service) {
    const userData = app.getPath('userData');
    v4Service = new V4AppService({
      workspaceDir: join(userData, 'workspace'),
      secretsDir: join(userData, 'secrets'),
      onEvent(event, payload) {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const channel = V4_EVENT_CHANNELS[event];
        mainWindow.webContents.send(channel, payload);
      }
    });
  }
  return v4Service;
}

function createWindow(): void {
  const windowTitle = smokeUserDataDirectory ? '家庭健康看板 · 隔离验收' : '家庭健康看板';
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 720,
    minHeight: 640,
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

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedRendererUrl(targetUrl, { allowedFileUrl: ALLOWED_RENDERER_FILE_URL, allowedDevOrigin: ALLOWED_DEV_ORIGIN })) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedRendererUrl(targetUrl, { allowedFileUrl: ALLOWED_RENDERER_FILE_URL, allowedDevOrigin: ALLOWED_DEV_ORIGIN })) {
      event.preventDefault();
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

function registerV4IpcHandlers(): void {
  const svc = getService();

  ipcMain.handle(V4_IPC_CHANNELS.bootstrap, (event) => {
    validateSender(event);
    const plat = process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'darwin';
    return svc.bootstrap(plat, app.getVersion());
  });

  ipcMain.handle(V4_IPC_CHANNELS.membersList, (event) => {
    validateSender(event);
    return svc.listMembers();
  });

  ipcMain.handle(V4_IPC_CHANNELS.membersSave, (event, input) => {
    validateSender(event);
    return svc.saveMember(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.membersArchive, (event, memberId: string) => {
    validateSender(event);
    return svc.archiveMember(memberId);
  });

  ipcMain.handle(V4_IPC_CHANNELS.memberOverview, (event, memberId: string) => {
    validateSender(event);
    return svc.getMemberOverview(memberId);
  });

  ipcMain.handle(V4_IPC_CHANNELS.notesSave, (event, input) => {
    validateSender(event);
    return svc.saveNote(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.notesDelete, (event, noteId: string) => {
    validateSender(event);
    return svc.deleteNote(noteId);
  });

  ipcMain.handle(V4_IPC_CHANNELS.documentsList, (event, memberId?: string | null) => {
    validateSender(event);
    return svc.listDocuments(memberId);
  });

  ipcMain.handle(V4_IPC_CHANNELS.documentsPickAndImport, async (event, input: { memberId: string | null; autoStart?: boolean }) => {
    validateSender(event);
    if (!mainWindow) return { ok: false, error: { code: 'WINDOW_MISSING', message: '窗口未就绪', retryable: false } };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择体检报告或健康资料',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '健康资料（PDF / 图片 / Word / 文本）', extensions: ['pdf', 'jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'docx', 'doc', 'txt'] }
      ]
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: true, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } };
    }
    return await svc.importPaths({
      memberId: input.memberId,
      filePaths: picked.filePaths,
      ...(input.autoStart !== undefined ? { autoStart: input.autoStart } : {})
    });
  });

  ipcMain.handle(V4_IPC_CHANNELS.documentsImportPaths, async (event, input) => {
    validateSender(event);
    return await svc.importPaths(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.documentsReassign, (event, input) => {
    validateSender(event);
    return svc.reassignDocument(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.documentsSetExcluded, (event, input: { documentId: string; excluded: boolean }) => {
    validateSender(event);
    return svc.setDocumentExcluded(input.documentId, input.excluded);
  });

  ipcMain.handle(V4_IPC_CHANNELS.documentsDelete, (event, documentId: string) => {
    validateSender(event);
    return svc.deleteDocument(documentId);
  });

  ipcMain.handle(
    V4_IPC_CHANNELS.documentsPagePreview,
    async (event, input: { documentId: string; pageNumber?: number; expectedMemberId?: string }) => {
      validateSender(event);
      return await svc.getPagePreview(input.documentId, input.pageNumber, input.expectedMemberId);
    }
  );

  ipcMain.handle(V4_IPC_CHANNELS.factsUpdate, (event, input) => {
    validateSender(event);
    return svc.updateFact(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.actionsUpdate, (event, input) => {
    validateSender(event);
    return svc.updateAction(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.queueProcessAll, (event, input) => {
    validateSender(event);
    return svc.processAll(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.aiGetSettings, async (event) => {
    validateSender(event);
    return await svc.getAiSettingsAsync({ forceCliRefresh: true });
  });

  ipcMain.handle(V4_IPC_CHANNELS.aiSaveAndTest, async (event, input) => {
    validateSender(event);
    return await svc.saveAndTestAiSettings(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatListThreads, (event, memberId: string) => {
    validateSender(event);
    return svc.listChatThreads(memberId);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatGetThread, async (event, input) => {
    validateSender(event);
    return await svc.getChatThread(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatCreateThread, (event, input) => {
    validateSender(event);
    return svc.createChatThread(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatDeleteThread, (event, input) => {
    validateSender(event);
    return svc.deleteChatThread(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatSendMessage, async (event, input) => {
    validateSender(event);
    return await svc.sendChatMessage(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatAbortStream, (event, input) => {
    validateSender(event);
    return svc.abortChatStream(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatPickImages, async (event) => {
    validateSender(event);
    if (!mainWindow) return { ok: false, error: { code: 'WINDOW_MISSING', message: '窗口未就绪', retryable: false } };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择提问图片（药盒、配料表或检查截图）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片（JPG / PNG / WebP / HEIC）', extensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'] }
      ]
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: true, data: [] };
    }
    return await svc.prepareChatImagePreviews(picked.filePaths);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatGetAttachment, async (event, input) => {
    validateSender(event);
    return await svc.getChatAttachment(input);
  });

  ipcMain.handle(V4_IPC_CHANNELS.chatExtractNotes, async (event, input) => {
    validateSender(event);
    return await svc.extractChatNotes(input);
  });
}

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

  void app.whenReady().then(() => {
    nativeTheme.themeSource = 'light';
    Menu.setApplicationMenu(buildAppMenu());
    registerV4IpcHandlers();
    createWindow();
    powerMonitor.on('resume', () => {
      v4Service?.store.jobs.requeueExpiredExtractionLeases();
      v4Service?.store.jobs.requeueExpiredAssessmentLeases();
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
  v4Service?.shutdown();
  v4Service = null;
});

void isQuitting;
