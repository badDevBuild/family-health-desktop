/** V4 桌面端精简 IPC 请求通道（无运行时三方依赖，供沙盒 preload 直接引用） */
export const V4_IPC_CHANNELS = {
  bootstrap: 'v4:bootstrap',
  membersList: 'v4:members:list',
  membersSave: 'v4:members:save',
  membersArchive: 'v4:members:archive',
  memberOverview: 'v4:member:overview',
  notesSave: 'v4:notes:save',
  notesDelete: 'v4:notes:delete',
  documentsList: 'v4:documents:list',
  documentsPickAndImport: 'v4:documents:pick-and-import',
  documentsImportPaths: 'v4:documents:import-paths',
  documentsReassign: 'v4:documents:reassign',
  documentsSetExcluded: 'v4:documents:set-excluded',
  documentsDelete: 'v4:documents:delete',
  documentsPagePreview: 'v4:documents:page-preview',
  factsUpdate: 'v4:facts:update',
  actionsUpdate: 'v4:actions:update',
  queueProcessAll: 'v4:queue:process-all',
  aiGetSettings: 'v4:ai:get-settings',
  aiSaveAndTest: 'v4:ai:save-and-test',
  chatListThreads: 'v4:chat:list-threads',
  chatGetThread: 'v4:chat:get-thread',
  chatCreateThread: 'v4:chat:create-thread',
  chatDeleteThread: 'v4:chat:delete-thread',
  chatSendMessage: 'v4:chat:send-message',
  chatAbortStream: 'v4:chat:abort-stream',
  chatPickImages: 'v4:chat:pick-images',
  chatExtractNotes: 'v4:chat:extract-notes',
  chatGetAttachment: 'v4:chat:get-attachment'
} as const;

/** V4 桌面端增量事件推送通道 */
export const V4_EVENT_CHANNELS = {
  documentUpdated: 'v4:event:document-updated',
  jobUpdated: 'v4:event:job-updated',
  assessmentUpdated: 'v4:event:assessment-updated',
  chatStreamEvent: 'v4:event:chat-stream'
} as const;
