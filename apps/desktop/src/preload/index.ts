import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { V4_EVENT_CHANNELS, V4_IPC_CHANNELS } from '../../../../packages/contracts/src/v4-channels.js';
import type {
  HealthDesktopV4Bridge,
  V4ActionUpdateInput,
  V4AiSaveAndTestInput,
  V4ChatCreateThreadInput,
  V4ChatExtractNotesInput,
  V4ChatGetAttachmentInput,
  V4ChatSendMessageInput,
  V4ChatThreadRefInput,
  V4DocumentsImportPathsInput,
  V4DocumentsReassignInput,
  V4EventPayloadMap,
  V4FactsUpdateInput,
  V4MemberNoteSaveInput,
  V4MemberSaveInput,
  V4QueueProcessAllInput
} from '@contracts';

function subscribeEvent<K extends keyof V4EventPayloadMap>(
  channel: string,
  listener: (payload: V4EventPayloadMap[K]) => void
): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: V4EventPayloadMap[K]) => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

export const desktopV4Bridge: HealthDesktopV4Bridge = {
  bootstrap: () => ipcRenderer.invoke(V4_IPC_CHANNELS.bootstrap),
  listMembers: () => ipcRenderer.invoke(V4_IPC_CHANNELS.membersList),
  saveMember: (input: V4MemberSaveInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.membersSave, input),
  archiveMember: (memberId: string) => ipcRenderer.invoke(V4_IPC_CHANNELS.membersArchive, memberId),
  getMemberOverview: (memberId: string) => ipcRenderer.invoke(V4_IPC_CHANNELS.memberOverview, memberId),
  saveNote: (input: V4MemberNoteSaveInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.notesSave, input),
  deleteNote: (noteId: string) => ipcRenderer.invoke(V4_IPC_CHANNELS.notesDelete, noteId),
  listDocuments: (memberId?: string | null) => ipcRenderer.invoke(V4_IPC_CHANNELS.documentsList, memberId ?? null),
  pickAndImportDocuments: (memberId: string | null, autoStart?: boolean) =>
    ipcRenderer.invoke(V4_IPC_CHANNELS.documentsPickAndImport, { memberId, autoStart }),
  importPaths: (input: V4DocumentsImportPathsInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.documentsImportPaths, input),
  importDroppedFiles: (memberId: string | null, files: File[], autoStart?: boolean) => {
    const filePaths = files
      .map((file) => webUtils.getPathForFile(file))
      .filter((p) => typeof p === 'string' && p.length > 0);
    if (filePaths.length === 0) {
      return Promise.resolve({
        ok: true,
        data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false }
      });
    }
    return ipcRenderer.invoke(V4_IPC_CHANNELS.documentsImportPaths, {
      memberId,
      filePaths,
      ...(autoStart !== undefined ? { autoStart } : {})
    });
  },
  reassignDocument: (input: V4DocumentsReassignInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.documentsReassign, input),
  setDocumentExcluded: (documentId: string, excluded: boolean) =>
    ipcRenderer.invoke(V4_IPC_CHANNELS.documentsSetExcluded, { documentId, excluded }),
  deleteDocument: (documentId: string) => ipcRenderer.invoke(V4_IPC_CHANNELS.documentsDelete, documentId),
  getPagePreview: (documentId: string, pageNumber?: number, expectedMemberId?: string) =>
    ipcRenderer.invoke(V4_IPC_CHANNELS.documentsPagePreview, {
      documentId,
      pageNumber,
      ...(expectedMemberId ? { expectedMemberId } : {})
    }),
  updateFact: (input: V4FactsUpdateInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.factsUpdate, input),
  updateAction: (input: V4ActionUpdateInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.actionsUpdate, input),
  processAll: (input?: V4QueueProcessAllInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.queueProcessAll, input ?? {}),
  getAiSettings: () => ipcRenderer.invoke(V4_IPC_CHANNELS.aiGetSettings),
  saveAndTestAiSettings: (input: V4AiSaveAndTestInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.aiSaveAndTest, input),
  listChatThreads: (memberId: string) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatListThreads, memberId),
  getChatThread: (input: V4ChatThreadRefInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatGetThread, input),
  createChatThread: (input: V4ChatCreateThreadInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatCreateThread, input),
  deleteChatThread: (input: V4ChatThreadRefInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatDeleteThread, input),
  sendChatMessage: (input: V4ChatSendMessageInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatSendMessage, input),
  abortChatStream: (input: V4ChatThreadRefInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatAbortStream, input),
  pickChatImages: () => ipcRenderer.invoke(V4_IPC_CHANNELS.chatPickImages),
  getChatAttachment: (input: V4ChatGetAttachmentInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatGetAttachment, input),
  extractChatNotes: (input: V4ChatExtractNotesInput) => ipcRenderer.invoke(V4_IPC_CHANNELS.chatExtractNotes, input),
  onDocumentUpdated: (listener) => subscribeEvent<'documentUpdated'>(V4_EVENT_CHANNELS.documentUpdated, listener),
  onJobUpdated: (listener) => subscribeEvent<'jobUpdated'>(V4_EVENT_CHANNELS.jobUpdated, listener),
  onAssessmentUpdated: (listener) => subscribeEvent<'assessmentUpdated'>(V4_EVENT_CHANNELS.assessmentUpdated, listener),
  onChatStreamEvent: (listener) => subscribeEvent<'chatStreamEvent'>(V4_EVENT_CHANNELS.chatStreamEvent, listener)
};

contextBridge.exposeInMainWorld('healthDesktopV4', desktopV4Bridge);
