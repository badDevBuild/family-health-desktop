import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode
} from 'react';
import {
  AlertTriangle,
  BookmarkPlus,
  Check,
  ChevronDown,
  FileText,
  History,
  ImagePlus,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X
} from 'lucide-react';
import {
  MAX_CHAT_ATTACHMENTS,
  V4_EXTRACTED_NOTE_KINDS,
  isKnownTextOnlyModel,
  type V4AiSettingsView,
  type V4ChatAttachmentInput,
  type V4ChatCitationView,
  type V4ChatExtractedNoteCandidate,
  type V4ChatMessageView,
  type V4ChatStreamEventPayload,
  type V4ChatThreadSummary,
  type V4ExtractedNoteKind,
  type V4MemberSummary,
  type V4PickedChatImage
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import { ModalShell, SmoothDisclosure, scrollIntoViewSafe } from './v4-motion.js';

export interface ChatPrefillRequest {
  id: number;
  memberId: string;
  text: string;
  autoSend?: boolean;
}

export interface HealthChatDrawerProps {
  open: boolean;
  onClose(): void;
  members: readonly V4MemberSummary[];
  activeMember: V4MemberSummary | null;
  avatarLabels: Map<string, string>;
  aiSettings: V4AiSettingsView | null;
  onSelectMember(memberId: string): void;
  onOpenCitation(citation: V4ChatCitationView): void;
  onSaveExtractedNotes(
    memberId: string,
    notes: ReadonlyArray<V4ChatExtractedNoteCandidate & { key: string }>
  ): Promise<{ savedKeys: string[]; failedKeys: string[]; lastError: string | null }>;
  onOpenAiSettings(): void;
  onRequestConsent(payload: {
    recipientLabel: string;
    endpointUrl: string | null;
    endpointKey: string | null;
    consentScope?: 'documents' | 'chat' | 'chat_extract';
    onAccepted: (accepted: { recipientLabel: string; endpointKey: string | null }) => void;
  }): void;
  prefillRequest?: ChatPrefillRequest | null;
  exitFullscreenSignal?: number;
  onStreamingStateChange?(hasActiveStream: boolean): void;
  onToast?(message: string): void;
}

const MAX_ATTACHMENTS = MAX_CHAT_ATTACHMENTS;
const MAX_BROWSER_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_CACHED_THREADS = 8;

const STATUS_PRIORITY: Record<V4ChatMessageView['status'], number> = {
  streaming: 1,
  aborted: 2,
  failed: 2,
  completed: 3
};

function mergeChatMessageRecord(
  existing: V4ChatMessageView | undefined,
  incoming: V4ChatMessageView
): V4ChatMessageView {
  if (!existing) return incoming;
  if (incoming.contentMasked) {
    return incoming;
  }
  const existingPrio = STATUS_PRIORITY[existing.status] ?? 0;
  const incomingPrio = STATUS_PRIORITY[incoming.status] ?? 0;
  if (incomingPrio > existingPrio) {
    return incoming;
  }
  if (incomingPrio < existingPrio) {
    return existing;
  }
  if (incoming.status === 'streaming' && existing.status === 'streaming') {
    return existing.content.length > incoming.content.length ? existing : incoming;
  }
  if (existing.contentMasked && incoming.content.trim().length > 0) {
    return incoming;
  }
  if (incoming.content.trim().length > 0) {
    return incoming;
  }
  return existing;
}

function mergeMessagesById(
  existingList: readonly V4ChatMessageView[],
  incomingList: readonly V4ChatMessageView[],
  overridesById?: Map<string, V4ChatMessageView>,
  pendingDeltasById?: ReadonlyMap<string, { threadId: string; text: string }>
): V4ChatMessageView[] {
  const byId = new Map<string, V4ChatMessageView>();
  const order: string[] = [];
  const push = (msg: V4ChatMessageView) => {
    if (!byId.has(msg.id)) {
      order.push(msg.id);
    }
    byId.set(msg.id, mergeChatMessageRecord(byId.get(msg.id), msg));
  };
  for (const m of existingList) push(m);
  for (const m of incomingList) push(m);
  if (overridesById) {
    for (const id of order) {
      const ov = overridesById.get(id);
      if (ov) {
        byId.set(id, mergeChatMessageRecord(byId.get(id), ov));
      }
    }
  }
  if (pendingDeltasById) {
    for (const id of order) {
      const cur = byId.get(id);
      const pending = pendingDeltasById.get(id);
      if (cur && pending && cur.status === 'streaming') {
        byId.set(id, { ...cur, content: `${cur.content}${pending.text}`, status: 'streaming' });
      }
    }
  }
  return order.map((id) => byId.get(id)!).filter(Boolean);
}

interface ChatMessagesStore {
  byThread: Record<string, V4ChatMessageView[]>;
  pendingDeltas: Record<string, { threadId: string; text: string; touchedAt: number }>;
}

function applyIncomingWithPending(
  prev: ChatMessagesStore,
  threadId: string,
  incomingMessages: readonly V4ChatMessageView[],
  overridesById?: Map<string, V4ChatMessageView>
): ChatMessagesStore {
  let nextPending: Record<string, { threadId: string; text: string; touchedAt: number }> | null = null;
  const matchedPending = new Map<string, { threadId: string; text: string }>();
  for (const m of incomingMessages) {
    const p = prev.pendingDeltas[m.id];
    if (p) {
      matchedPending.set(m.id, p);
      if (!nextPending) nextPending = { ...prev.pendingDeltas };
      delete nextPending[m.id];
    }
  }
  const nextList = mergeMessagesById(
    prev.byThread[threadId] ?? [],
    incomingMessages,
    overridesById,
    matchedPending.size > 0 ? matchedPending : undefined
  );
  return {
    byThread: { ...prev.byThread, [threadId]: nextList },
    pendingDeltas: nextPending ?? prev.pendingDeltas
  };
}

function isSupportedBrowserImageFile(file: File): boolean {
  if (file.type && /^image\/(jpe?g|png|webp|heic|heif)$/i.test(file.type)) {
    return true;
  }
  if (!file.type || file.type === 'application/octet-stream') {
    return /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name);
  }
  return false;
}

const QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: '体检有哪些重点需要注意？', prompt: '结合我目前的体检和检查档案，最需要优先留意的 1-3 个方面是什么？请用通俗的话帮我讲清楚。' },
  { label: '今天身体有点不舒服', prompt: '我今天感觉有些不舒服（这里补充具体症状与持续时间：），结合我的既往档案，可能是哪方面原因？哪些表现提示需要马上去医院？' },
  { label: '某个药适不适合我？', prompt: '我想咨询一款药或营养补充剂（这里填写药名：），结合我目前的胃肠、肝肾功能和体检指标，有哪些风险点或需要向医生确认的地方？' },
  { label: '这两天饮食怎么安排？', prompt: '结合我最新的血糖、血脂、尿酸和胃肠情况，这两天家里做饭和三餐饮食具体怎么吃比较合适？' }
];

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法读取图片'));
      }
    };
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.readAsDataURL(file);
  });
}

/** 安全轻量 Markdown 渲染（零 innerHTML，支持段落、加粗、列表及可点击证据角标） */
function renderInlineTokens(
  text: string,
  citationsByRef: Map<string, V4ChatCitationView>,
  onOpenCitation: (citation: V4ChatCitationView) => void
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(\*\*[^*\n]+\*\*|\[(?:D\d+(?:#p\d+)?|N\d+)(?:\s*[,，]\s*(?:D\d+(?:#p\d+)?|N\d+))*\])/gi;
  let lastIndex = 0;
  let keySeq = 0;

  for (const match of text.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(text.slice(lastIndex, idx));
    }
    const rawToken = match[0]!;
    if (rawToken.startsWith('**') && rawToken.endsWith('**')) {
      nodes.push(<strong key={`b-${keySeq++}`}>{rawToken.slice(2, -2)}</strong>);
    } else if (rawToken.startsWith('[') && rawToken.endsWith(']')) {
      const inner = rawToken.slice(1, -1);
      const refs = inner.split(/[,，]/).map((s) => s.trim().toUpperCase()).filter(Boolean);
      const matched = refs
        .map((r) => citationsByRef.get(r))
        .filter((c): c is V4ChatCitationView => Boolean(c));
      if (matched.length > 0) {
        nodes.push(
          <span key={`cg-${keySeq++}`} className="v4-chat-inline-cites">
            {matched.map((cite) => (
              <button
                key={`${cite.ref}-${keySeq++}`}
                type="button"
                className="v4-chat-cite-pill"
                title={cite.label}
                onClick={() => onOpenCitation(cite)}
              >
                {cite.ref}
              </button>
            ))}
          </span>
        );
      } else {
        nodes.push(rawToken);
      }
    }
    lastIndex = idx + rawToken.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function ChatMarkdownContent({
  content,
  citations,
  onOpenCitation
}: {
  content: string;
  citations: readonly V4ChatCitationView[];
  onOpenCitation: (citation: V4ChatCitationView) => void;
}) {
  const citationsByRef = useMemo(() => {
    const map = new Map<string, V4ChatCitationView>();
    for (const c of citations) {
      map.set(c.ref.toUpperCase(), c);
    }
    return map;
  }, [citations]);

  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const result: Array<
      | { kind: 'heading'; text: string }
      | { kind: 'ul'; items: string[] }
      | { kind: 'ol'; items: string[] }
      | { kind: 'p'; text: string }
    > = [];

    let listKind: 'ul' | 'ol' | null = null;
    let listItems: string[] = [];
    let paragraphLines: string[] = [];

    const flushParagraph = () => {
      if (paragraphLines.length > 0) {
        result.push({ kind: 'p', text: paragraphLines.join('\n') });
        paragraphLines = [];
      }
    };
    const flushList = () => {
      if (listKind && listItems.length > 0) {
        result.push({ kind: listKind, items: listItems });
        listKind = null;
        listItems = [];
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      const trimmed = line.trim();
      if (!trimmed) {
        flushParagraph();
        flushList();
        continue;
      }

      const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        flushParagraph();
        flushList();
        result.push({ kind: 'heading', text: headingMatch[1]!.trim() });
        continue;
      }

      const ulMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
      if (ulMatch) {
        flushParagraph();
        if (listKind !== 'ul') {
          flushList();
          listKind = 'ul';
        }
        listItems.push(ulMatch[1]!.trim());
        continue;
      }

      const olMatch = /^\d+[.)、]\s+(.+)$/.exec(trimmed);
      if (olMatch) {
        flushParagraph();
        if (listKind !== 'ol') {
          flushList();
          listKind = 'ol';
        }
        listItems.push(olMatch[1]!.trim());
        continue;
      }

      flushList();
      paragraphLines.push(trimmed);
    }

    flushParagraph();
    flushList();
    return result;
  }, [content]);

  return (
    <div className="v4-chat-md">
      {blocks.map((block, idx) => {
        if (block.kind === 'heading') {
          return (
            <h4 key={idx} className="v4-chat-md__h">
              {renderInlineTokens(block.text, citationsByRef, onOpenCitation)}
            </h4>
          );
        }
        if (block.kind === 'ul') {
          return (
            <ul key={idx} className="v4-chat-md__list">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{renderInlineTokens(item, citationsByRef, onOpenCitation)}</li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'ol') {
          return (
            <ol key={idx} className="v4-chat-md__list v4-chat-md__list--ordered">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{renderInlineTokens(item, citationsByRef, onOpenCitation)}</li>
              ))}
            </ol>
          );
        }
        return (
          <p key={idx} className="v4-chat-md__p">
            {renderInlineTokens(block.text, citationsByRef, onOpenCitation)}
          </p>
        );
      })}
    </div>
  );
}

interface ExtractNoteDraftItem extends V4ChatExtractedNoteCandidate {
  key: string;
  checked: boolean;
}

interface ExtractNoteModalState {
  memberId: string;
  memberDisplayName: string;
  threadId: string;
  messageCountSnapshot: number;
  truncatedOlderMessages?: number;
  items: ExtractNoteDraftItem[];
}

interface LightboxModalState {
  memberId: string;
  displayName: string;
  dataUrl: string;
  loading: boolean;
}

export function HealthChatDrawer({
  open,
  onClose,
  members,
  activeMember,
  avatarLabels,
  aiSettings,
  onSelectMember,
  onOpenCitation,
  onSaveExtractedNotes,
  onOpenAiSettings,
  onRequestConsent,
  prefillRequest,
  exitFullscreenSignal,
  onStreamingStateChange,
  onToast
}: HealthChatDrawerProps) {
  const bridge = getDesktopV4Bridge();
  const [threadsByMember, setThreadsByMember] = useState<Record<string, V4ChatThreadSummary[]>>({});
  const [activeThreadIdByMember, setActiveThreadIdByMember] = useState<Record<string, string | null>>({});
  const [chatStore, setChatStore] = useState<ChatMessagesStore>({ byThread: {}, pendingDeltas: {} });
  const messagesByThread = chatStore.byThread;
  const [streamingMsgByThread, setStreamingMsgByThread] = useState<Record<string, string>>({});
  const [draftsByMember, setDraftsByMember] = useState<Record<string, string>>({});
  const [draftImagesByMember, setDraftImagesByMember] = useState<Record<string, V4PickedChatImage[]>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pendingDeleteThread, setPendingDeleteThread] = useState<{ memberId: string; threadId: string } | null>(null);
  const [extractingThreadId, setExtractingThreadId] = useState<string | null>(null);
  const [savedCountSnapshotByThread, setSavedCountSnapshotByThread] = useState<Record<string, number>>({});
  const [extractModal, setExtractModal] = useState<ExtractNoteModalState | null>(null);
  const [savingExtractedNotes, setSavingExtractedNotes] = useState(false);
  const [sending, setSending] = useState(false);
  const [lightboxState, setLightboxState] = useState<LightboxModalState | null>(null);
  const [appliedPrefillId, setAppliedPrefillId] = useState<number | null>(null);
  const [appliedExitFullscreenSignal, setAppliedExitFullscreenSignal] = useState<number | undefined>(exitFullscreenSignal);
  const [prevOpen, setPrevOpen] = useState<boolean>(open);

  const activeMemberId = activeMember?.id ?? null;
  const openRef = useRef(open);
  const activeMemberIdRef = useRef<string | null>(activeMemberId);
  const activeThreadIdByMemberRef = useRef<Record<string, string | null>>(activeThreadIdByMember);
  const streamingMsgByThreadRef = useRef<Record<string, string>>(streamingMsgByThread);
  const loadedThreadIdsRef = useRef<Set<string>>(new Set());
  const threadCacheOrderRef = useRef<string[]>([]);
  const terminalMsgByIdRef = useRef<Map<string, V4ChatMessageView>>(new Map());
  const extractEpochRef = useRef(0);
  const lightboxReqSeqRef = useRef(0);
  const docRevisionRef = useRef(0);
  const detailLoadSeqByThreadRef = useRef<Map<string, number>>(new Map());
  const lastHandledPrefillIdRef = useRef<number | null>(null);
  const isNearBottomRef = useRef(true);
  const panelRef = useRef<HTMLElement | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const prevFocusedBeforeLightboxRef = useRef<HTMLElement | null>(null);
  const chatBodyRef = useRef<HTMLDivElement | null>(null);
  const prevFocusedOutsideRef = useRef<HTMLElement | null>(null);
  const wasFullscreenRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const hiddenFileInputRef = useRef<HTMLInputElement | null>(null);

  const streamingThreadIds = useMemo(() => Object.keys(streamingMsgByThread), [streamingMsgByThread]);

  const pendingDeleteThreadId = pendingDeleteThread && pendingDeleteThread.memberId === activeMemberId
    ? pendingDeleteThread.threadId
    : null;
  const setPendingDeleteThreadId = useCallback((threadId: string | null) => {
    setPendingDeleteThread(threadId && activeMemberId ? { memberId: activeMemberId, threadId } : null);
  }, [activeMemberId]);

  const lightboxImage = useMemo(() => (
    open && lightboxState && lightboxState.memberId === activeMemberId
      ? { dataUrl: lightboxState.dataUrl, displayName: lightboxState.displayName, loading: lightboxState.loading }
      : null
  ), [open, lightboxState, activeMemberId]);

  const closeLightbox = useCallback(() => {
    lightboxReqSeqRef.current += 1;
    setLightboxState(null);
  }, []);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      if (isFullscreen) setIsFullscreen(false);
      if (lightboxState) setLightboxState(null);
      if (extractModal && !savingExtractedNotes) setExtractModal(null);
    }
  }

  if (exitFullscreenSignal !== appliedExitFullscreenSignal) {
    setAppliedExitFullscreenSignal(exitFullscreenSignal);
    if (isFullscreen) {
      setIsFullscreen(false);
    }
  }

  if (open && prefillRequest && prefillRequest.memberId === activeMemberId && prefillRequest.id !== appliedPrefillId) {
    setAppliedPrefillId(prefillRequest.id);
    if (!prefillRequest.autoSend) {
      setDraftsByMember((prev) => ({ ...prev, [prefillRequest.memberId]: prefillRequest.text }));
    }
  }

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    activeMemberIdRef.current = activeMemberId;
  }, [activeMemberId]);

  useEffect(() => {
    activeThreadIdByMemberRef.current = activeThreadIdByMember;
  }, [activeThreadIdByMember]);

  useEffect(() => {
    streamingMsgByThreadRef.current = streamingMsgByThread;
  }, [streamingMsgByThread]);

  // 切换成员或关闭对话抽屉时，作废尚未返回的提炼请求，避免重开或跨成员串台弹窗
  useEffect(() => {
    extractEpochRef.current += 1;
    if (!open) {
      lightboxReqSeqRef.current += 1;
    }
  }, [activeMemberId, open]);

  useEffect(() => {
    onStreamingStateChange?.(streamingThreadIds.length > 0);
  }, [streamingThreadIds.length, onStreamingStateChange]);

  const pruneThreadCache = useCallback((focusThreadId?: string) => {
    const nextOrder = focusThreadId
      ? [focusThreadId, ...threadCacheOrderRef.current.filter((id) => id !== focusThreadId)]
      : [...threadCacheOrderRef.current];
    const curActiveThreadId = activeMemberIdRef.current
      ? activeThreadIdByMemberRef.current[activeMemberIdRef.current]
      : null;
    const activeStreams = new Set(Object.keys(streamingMsgByThreadRef.current));
    const retained: string[] = [];
    const evicted: string[] = [];
    for (const id of nextOrder) {
      if (activeStreams.has(id)) {
        retained.push(id);
      } else if (retained.filter((rid) => !activeStreams.has(rid)).length < MAX_CACHED_THREADS) {
        retained.push(id);
      } else if (id === focusThreadId || id === curActiveThreadId) {
        // 优先确保当前会话留在上限内，挤掉最旧的冷线程
        let dropIdx = -1;
        for (let k = retained.length - 1; k >= 0; k -= 1) {
          const rid = retained[k]!;
          if (!activeStreams.has(rid) && rid !== curActiveThreadId) {
            dropIdx = k;
            break;
          }
        }
        if (dropIdx >= 0) {
          evicted.push(...retained.splice(dropIdx, 1));
        }
        retained.push(id);
      } else {
        evicted.push(id);
      }
    }
    threadCacheOrderRef.current = retained;
    if (evicted.length > 0) {
      const evictedSet = new Set(evicted);
      for (const id of evicted) {
        loadedThreadIdsRef.current.delete(id);
      }
      for (const [msgId, terminal] of terminalMsgByIdRef.current.entries()) {
        if (evictedSet.has(terminal.threadId)) {
          terminalMsgByIdRef.current.delete(msgId);
        }
      }
      setChatStore((prev) => {
        let changed = false;
        const copyByThread = { ...prev.byThread };
        for (const id of evicted) {
          if (id in copyByThread) {
            delete copyByThread[id];
            changed = true;
          }
        }
        const copyPending = { ...prev.pendingDeltas };
        for (const [msgId, pending] of Object.entries(copyPending)) {
          if (evictedSet.has(pending.threadId)) {
            delete copyPending[msgId];
            changed = true;
          }
        }
        return changed ? { byThread: copyByThread, pendingDeltas: copyPending } : prev;
      });
    }
  }, []);

  const touchTerminalEntriesForThread = useCallback((threadId: string) => {
    for (const [msgId, cached] of Array.from(terminalMsgByIdRef.current.entries())) {
      if (cached.threadId === threadId) {
        terminalMsgByIdRef.current.delete(msgId);
        terminalMsgByIdRef.current.set(msgId, cached);
      }
    }
  }, []);

  const touchThreadCache = useCallback((threadId: string) => {
    pruneThreadCache(threadId);
    touchTerminalEntriesForThread(threadId);
  }, [pruneThreadCache, touchTerminalEntriesForThread]);

  const loadThreadDetail = useCallback(async (memberId: string, threadId: string, force = false) => {
    if (!force && loadedThreadIdsRef.current.has(threadId)) {
      touchThreadCache(threadId);
      return;
    }
    const docRevAtStart = docRevisionRef.current;
    const reqSeq = (detailLoadSeqByThreadRef.current.get(threadId) ?? 0) + 1;
    detailLoadSeqByThreadRef.current.set(threadId, reqSeq);
    const res = await bridge.getChatThread({ memberId, threadId });
    if (!res.ok) return;
    if (docRevisionRef.current !== docRevAtStart || detailLoadSeqByThreadRef.current.get(threadId) !== reqSeq) {
      return;
    }
    loadedThreadIdsRef.current.add(threadId);
    for (const m of res.data.messages) {
      if (m.contentMasked || (m.status !== 'streaming' && terminalMsgByIdRef.current.has(m.id))) {
        terminalMsgByIdRef.current.delete(m.id);
        terminalMsgByIdRef.current.set(m.id, m);
      }
    }
    const candidateMsgs = mergeMessagesById([], res.data.messages, terminalMsgByIdRef.current);
    let stillStreamingMsg: V4ChatMessageView | undefined;
    for (let k = candidateMsgs.length - 1; k >= 0; k -= 1) {
      const m = candidateMsgs[k]!;
      if (m.role === 'assistant' && m.status === 'streaming' && !terminalMsgByIdRef.current.has(m.id)) {
        stillStreamingMsg = m;
        break;
      }
    }
    if (res.data.isStreaming && stillStreamingMsg) {
      streamingMsgByThreadRef.current = { ...streamingMsgByThreadRef.current, [threadId]: stillStreamingMsg.id };
      setStreamingMsgByThread((prev) => (
        prev[threadId] === stillStreamingMsg.id ? prev : { ...prev, [threadId]: stillStreamingMsg.id }
      ));
    }
    setChatStore((prev) => applyIncomingWithPending(prev, threadId, res.data.messages, terminalMsgByIdRef.current));
    touchThreadCache(threadId);
    setThreadsByMember((prev) => {
      const list = prev[res.data.thread.memberId] ?? [];
      const exists = list.some((t) => t.id === res.data.thread.id);
      return {
        ...prev,
        [res.data.thread.memberId]: exists
          ? list.map((t) => (t.id === res.data.thread.id ? res.data.thread : t))
          : [res.data.thread, ...list]
      };
    });
  }, [bridge, touchThreadCache]);

  // 订阅后台流式输出事件，严格按 threadId / messageId 幂等合并并纯函数式缓冲先于 ACK/详情到达的流事件
  useEffect(() => {
    const off = bridge.onChatStreamEvent((ev: V4ChatStreamEventPayload) => {
      if (ev.phase === 'delta') {
        const delta = ev.deltaText ?? '';
        if (!delta) return;
        const hitTerminal = terminalMsgByIdRef.current.get(ev.messageId);
        if (hitTerminal) {
          terminalMsgByIdRef.current.delete(ev.messageId);
          terminalMsgByIdRef.current.set(ev.messageId, hitTerminal);
          return;
        }
        setChatStore((prev) => {
          const list = prev.byThread[ev.threadId];
          const target = list?.find((m) => m.id === ev.messageId);
          if (!list || !target) {
            const cur = prev.pendingDeltas[ev.messageId];
            let nextSeq = 0;
            for (const item of Object.values(prev.pendingDeltas)) {
              if (item.touchedAt > nextSeq) nextSeq = item.touchedAt;
            }
            const nextPending: Record<string, { threadId: string; text: string; touchedAt: number }> = {
              ...prev.pendingDeltas,
              [ev.messageId]: {
                threadId: ev.threadId,
                text: `${cur?.text ?? ''}${delta}`,
                touchedAt: nextSeq + 1
              }
            };
            const curActiveThreadId = activeMemberIdRef.current
              ? activeThreadIdByMemberRef.current[activeMemberIdRef.current]
              : null;
            const activeStreams = streamingMsgByThreadRef.current;
            const tierOf = (entry: { threadId: string }): number => {
              if (entry.threadId === curActiveThreadId) return 2;
              if (activeStreams[entry.threadId]) return 1;
              return 0;
            };
            const orderedKeys = Object.keys(nextPending).sort((a, b) => {
              const ea = nextPending[a];
              const eb = nextPending[b];
              const ta = ea ? tierOf(ea) : 0;
              const tb = eb ? tierOf(eb) : 0;
              if (ta !== tb) return ta - tb;
              return (ea?.touchedAt ?? 0) - (eb?.touchedAt ?? 0);
            });
            if (orderedKeys.length > MAX_CACHED_THREADS) {
              let remainingCount = orderedKeys.length;
              for (const k of orderedKeys) {
                if (remainingCount <= MAX_CACHED_THREADS) break;
                const entry = nextPending[k];
                if (!entry) continue;
                if (tierOf(entry) === 0) {
                  delete nextPending[k];
                  remainingCount -= 1;
                }
              }
              for (const k of orderedKeys) {
                if (remainingCount <= MAX_CACHED_THREADS) break;
                const entry = nextPending[k];
                if (!entry) continue;
                if (entry.threadId !== curActiveThreadId && k in nextPending) {
                  delete nextPending[k];
                  remainingCount -= 1;
                }
              }
              for (const k of orderedKeys) {
                if (remainingCount <= MAX_CACHED_THREADS) break;
                if (k !== ev.messageId && k in nextPending) {
                  delete nextPending[k];
                  remainingCount -= 1;
                }
              }
            }
            return {
              ...prev,
              pendingDeltas: nextPending
            };
          }
          if (target.status !== 'streaming') {
            return prev;
          }
          return {
            ...prev,
            byThread: {
              ...prev.byThread,
              [ev.threadId]: list.map((m) => (m.id === ev.messageId
                ? { ...m, content: `${m.content}${delta}`, status: 'streaming' }
                : m))
            }
          };
        });
        return;
      }

      const curMsgId = streamingMsgByThreadRef.current[ev.threadId];
      if (curMsgId && (!ev.messageId || curMsgId === ev.messageId)) {
        const nextStreaming = { ...streamingMsgByThreadRef.current };
        delete nextStreaming[ev.threadId];
        streamingMsgByThreadRef.current = nextStreaming;
        setStreamingMsgByThread((prev) => {
          if (!prev[ev.threadId] || (ev.messageId && prev[ev.threadId] !== ev.messageId)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[ev.threadId];
          return copy;
        });
      }
      const finalMsg = ev.message;
      if (finalMsg) {
        terminalMsgByIdRef.current.delete(finalMsg.id);
        terminalMsgByIdRef.current.set(finalMsg.id, finalMsg);
        if (terminalMsgByIdRef.current.size > MAX_CACHED_THREADS) {
          const curActiveThreadId = activeMemberIdRef.current
            ? activeThreadIdByMemberRef.current[activeMemberIdRef.current]
            : null;
          const activeStreams = streamingMsgByThreadRef.current;
          const tierOfTerminal = (cached: V4ChatMessageView): number => {
            if (cached.threadId === curActiveThreadId) return 3;
            if (activeStreams[cached.threadId]) return 2;
            if (loadedThreadIdsRef.current.has(cached.threadId)) return 1;
            return 0;
          };
          const ranked = Array.from(terminalMsgByIdRef.current.entries()).map(([msgId, cached], orderIdx) => ({
            msgId,
            tier: tierOfTerminal(cached),
            orderIdx
          }));
          ranked.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.orderIdx - b.orderIdx));
          const excess = ranked.length - MAX_CACHED_THREADS;
          for (let i = 0; i < excess; i += 1) {
            terminalMsgByIdRef.current.delete(ranked[i]!.msgId);
          }
        }
        setChatStore((prev) => {
          const existing = prev.byThread[ev.threadId];
          const hasPending = finalMsg.id in prev.pendingDeltas;
          if (!existing && !loadedThreadIdsRef.current.has(ev.threadId)) {
            if (!hasPending) return prev;
            const copyPending = { ...prev.pendingDeltas };
            delete copyPending[finalMsg.id];
            return { ...prev, pendingDeltas: copyPending };
          }
          let nextPending = prev.pendingDeltas;
          if (hasPending) {
            nextPending = { ...prev.pendingDeltas };
            delete nextPending[finalMsg.id];
          }
          return {
            byThread: {
              ...prev.byThread,
              [ev.threadId]: mergeMessagesById(existing ?? [], [finalMsg], terminalMsgByIdRef.current)
            },
            pendingDeltas: nextPending
          };
        });
        setThreadsByMember((prev) => {
          const list = prev[ev.memberId];
          if (!list) return prev;
          const preview = finalMsg.content.replace(/\s+/g, ' ').trim().slice(0, 48);
          return {
            ...prev,
            [ev.memberId]: list.map((t) => (t.id === ev.threadId
              ? {
                ...t,
                ...(ev.threadTitle ? { title: ev.threadTitle } : {}),
                ...(preview ? { lastPreview: preview } : {}),
                updatedAt: new Date().toISOString()
              }
              : t))
          };
        });
      }
      pruneThreadCache();
    });
    return () => off();
  }, [bridge, pruneThreadCache]);

  // 文档改归、排除或删除后，立即作废旧会话缓存，防止同窗口继续展示已移出档案的旧结论与引用角标
  useEffect(() => {
    const off = bridge.onDocumentUpdated(() => {
      docRevisionRef.current += 1;
      loadedThreadIdsRef.current.clear();
      for (const [msgId, cached] of Array.from(terminalMsgByIdRef.current.entries())) {
        if (cached.status !== 'streaming') {
          terminalMsgByIdRef.current.delete(msgId);
        }
      }
      setChatStore((prev) => {
        const purgedThreadIds = new Set<string>();
        const copyByThread = { ...prev.byThread };
        for (const [tid, list] of Object.entries(copyByThread)) {
          if (!list.some((m) => m.status === 'streaming')) {
            delete copyByThread[tid];
            purgedThreadIds.add(tid);
          }
        }
        if (purgedThreadIds.size === 0) return prev;
        const copyPending = { ...prev.pendingDeltas };
        for (const [msgId, pending] of Object.entries(copyPending)) {
          if (purgedThreadIds.has(pending.threadId)) {
            delete copyPending[msgId];
          }
        }
        threadCacheOrderRef.current = threadCacheOrderRef.current.filter((id) => !purgedThreadIds.has(id));
        return { byThread: copyByThread, pendingDeltas: copyPending };
      });
      if (!openRef.current || !activeMemberIdRef.current) {
        setThreadsByMember({});
        return;
      }
      const curMemberId = activeMemberIdRef.current;
      setThreadsByMember((prev) => (curMemberId in prev ? { [curMemberId]: prev[curMemberId]! } : {}));
      void bridge.listChatThreads(curMemberId).then(async (res) => {
        if (!res.ok || activeMemberIdRef.current !== curMemberId) return;
        setThreadsByMember((prev) => ({ ...prev, [curMemberId]: res.data }));
        const curThreadId = activeThreadIdByMemberRef.current[curMemberId];
        if (curThreadId && openRef.current) {
          await loadThreadDetail(curMemberId, curThreadId, true);
        }
      });
    });
    return () => off();
  }, [bridge, loadThreadDetail]);

  // 打开抽屉或切换成员时加载该成员的多会话列表
  useEffect(() => {
    if (!open || !activeMemberId) return undefined;
    let cancelled = false;
    void bridge.listChatThreads(activeMemberId).then(async (res) => {
      if (cancelled || !res.ok) return;
      setThreadsByMember((prev) => ({ ...prev, [activeMemberId]: res.data }));

      const currentSelected = activeThreadIdByMemberRef.current[activeMemberId];
      const hasSelected = currentSelected && res.data.some((t) => t.id === currentSelected);
      const nextThreadId = hasSelected ? currentSelected! : (res.data[0]?.id ?? null);
      openRef.current = true;
      activeThreadIdByMemberRef.current = {
        ...activeThreadIdByMemberRef.current,
        [activeMemberId]: nextThreadId,
      };
      setActiveThreadIdByMember((prev) => ({ ...prev, [activeMemberId]: nextThreadId }));
      if (nextThreadId) {
        isNearBottomRef.current = true;
        await loadThreadDetail(activeMemberId, nextThreadId, true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, activeMemberId, bridge, loadThreadDetail]);

  // 图片大图预览焦点捕获、内部 Tab 循环与 Escape 关闭（退出时归还焦点）
  const lightboxOpen = Boolean(lightboxImage);
  useEffect(() => {
    if (!lightboxOpen) return undefined;
    const prevActive = document.activeElement;
    if (prevActive instanceof HTMLElement) {
      prevFocusedBeforeLightboxRef.current = prevActive;
    }
    window.requestAnimationFrame(() => {
      lightboxRef.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeLightbox();
        return;
      }
      if (e.key === 'Tab' && lightboxRef.current) {
        const focusables = Array.from(
          lightboxRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && (document.activeElement === first || !lightboxRef.current.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !lightboxRef.current.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      const prev = prevFocusedBeforeLightboxRef.current;
      prevFocusedBeforeLightboxRef.current = null;
      if (prev && prev.isConnected) {
        window.requestAnimationFrame(() => prev.focus());
      }
    };
  }, [lightboxOpen, closeLightbox]);

  const currentThreads = useMemo(
    () => (activeMemberId ? (threadsByMember[activeMemberId] ?? []) : []),
    [activeMemberId, threadsByMember]
  );
  const activeThreadId = activeMemberId ? (activeThreadIdByMember[activeMemberId] ?? null) : null;
  const activeThread = useMemo(
    () => currentThreads.find((t) => t.id === activeThreadId) ?? null,
    [currentThreads, activeThreadId]
  );
  const currentMessages = useMemo(
    () => (activeThreadId ? (messagesByThread[activeThreadId] ?? []) : []),
    [activeThreadId, messagesByThread]
  );
  const loadingThread = Boolean(activeThreadId && messagesByThread[activeThreadId] === undefined);
  const isCurrentStreaming = Boolean(activeThreadId && streamingThreadIds.includes(activeThreadId));
  const draftText = activeMemberId ? (draftsByMember[activeMemberId] ?? '') : '';
  const draftImages = useMemo(
    () => (activeMemberId ? (draftImagesByMember[activeMemberId] ?? []) : []),
    [activeMemberId, draftImagesByMember]
  );

  // 新消息或流式内容推进时，仅当用户原本处于底部附近才自动跟随滚动
  const lastMsgContentLen = currentMessages[currentMessages.length - 1]?.content.length ?? 0;
  useEffect(() => {
    if (open && currentMessages.length > 0 && isNearBottomRef.current) {
      scrollIntoViewSafe(messagesEndRef.current);
    }
  }, [open, activeThreadId, currentMessages.length, lastMsgContentLen]);

  // 全屏展开时锁定背景主界面交互，并将 Tab 焦点收敛在对话面板内部
  useEffect(() => {
    const activeFullscreen = open && isFullscreen;
    const bgNodes = Array.from(document.querySelectorAll('.sidebar, .app-main')) as HTMLElement[];

    if (!activeFullscreen) {
      for (const el of bgNodes) {
        if (el.dataset.chatFullscreenInert === 'true') {
          el.inert = false;
          delete el.dataset.chatFullscreenInert;
        }
      }
      if (wasFullscreenRef.current) {
        wasFullscreenRef.current = false;
        const prev = prevFocusedOutsideRef.current;
        prevFocusedOutsideRef.current = null;
        if (prev && prev.isConnected) {
          window.requestAnimationFrame(() => prev.focus());
        }
      }
      return undefined;
    }

    wasFullscreenRef.current = true;
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement
      && panelRef.current
      && !panelRef.current.contains(activeEl)
    ) {
      prevFocusedOutsideRef.current = activeEl;
    }

    for (const el of bgNodes) {
      if (!el.inert) {
        el.inert = true;
        el.dataset.chatFullscreenInert = 'true';
      }
    }

    if (panelRef.current && document.activeElement && !panelRef.current.contains(document.activeElement)) {
      window.requestAnimationFrame(() => {
        if (inputRef.current && !inputRef.current.disabled) {
          inputRef.current.focus();
        } else {
          panelRef.current?.querySelector<HTMLElement>('button:not([disabled]), select:not([disabled])')?.focus();
        }
      });
    }

    const handleTabTrap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || lightboxImage || extractModal) return;
      if (document.querySelector('.v4-modal-backdrop, .v4-drawer-backdrop')) return;
      const root = panelRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleTabTrap);
    return () => {
      window.removeEventListener('keydown', handleTabTrap);
      for (const el of bgNodes) {
        if (el.dataset.chatFullscreenInert === 'true') {
          el.inert = false;
          delete el.dataset.chatFullscreenInert;
        }
      }
    };
  }, [open, isFullscreen, lightboxImage, extractModal]);

  const isTextOnlyModel = Boolean(
    aiSettings?.configured
    && aiSettings.protocol !== 'cli_agent'
    && isKnownTextOnlyModel(aiSettings.model)
  );
  const isCliChannel = Boolean(aiSettings?.configured && aiSettings.protocol === 'cli_agent');

  const sendMessageCore = useCallback(async (params: {
    memberId: string;
    threadId?: string | null;
    text: string;
    images: readonly V4PickedChatImage[];
    clearDraftOnSuccess: boolean;
    consentAccepted?: { recipientLabel: string; endpointKey: string | null };
  }) => {
    if (sending) return;
    const trimmed = params.text.trim();
    if (!trimmed && params.images.length === 0) return;

    setSending(true);
    try {
      const attachments: V4ChatAttachmentInput[] = params.images.map((img) => ({
        kind: 'data_url',
        dataUrl: img.dataUrl,
        displayName: img.displayName
      }));
      const res = await bridge.sendChatMessage({
        memberId: params.memberId,
        ...(params.threadId ? { threadId: params.threadId } : {}),
        text: trimmed,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(params.consentAccepted
          ? {
            consentAcceptedRecipient: params.consentAccepted.recipientLabel,
            ...(params.consentAccepted.endpointKey
              ? { consentAcceptedEndpointKey: params.consentAccepted.endpointKey }
              : {})
          }
          : {})
      });

      if (!res.ok) {
        if (res.error.code === 'CONSENT_REQUIRED') {
          onRequestConsent({
            recipientLabel: res.error.recipientLabel ?? aiSettings?.recipientLabel ?? '已配置的模型服务',
            endpointUrl: res.error.endpointUrl ?? null,
            endpointKey: res.error.endpointKey ?? null,
            consentScope: res.error.consentScope ?? 'chat',
            onAccepted: (accepted) => {
              void sendMessageCore({ ...params, consentAccepted: accepted });
            }
          });
          return;
        }
        if (res.error.code === 'AI_NOT_CONFIGURED' || res.error.code === 'API_KEY_REQUIRED') {
          onToast?.(res.error.message);
          onOpenAiSettings();
          return;
        }
        onToast?.(res.error.message);
        return;
      }

      const { thread, userMessage, assistantMessage } = res.data;
      loadedThreadIdsRef.current.add(thread.id);
      isNearBottomRef.current = true;
      const cachedTerminal = terminalMsgByIdRef.current.get(assistantMessage.id);
      if (cachedTerminal) {
        terminalMsgByIdRef.current.delete(assistantMessage.id);
        terminalMsgByIdRef.current.set(assistantMessage.id, cachedTerminal);
      }
      const resolvedAssistant = cachedTerminal ?? assistantMessage;

      setThreadsByMember((prev) => {
        const list = prev[params.memberId] ?? [];
        const rest = list.filter((t) => t.id !== thread.id);
        return { ...prev, [params.memberId]: [thread, ...rest] };
      });
      if (
        activeMemberIdRef.current === params.memberId
        && ((activeThreadIdByMemberRef.current[params.memberId] ?? null) === (params.threadId ?? null)
          || !activeThreadIdByMemberRef.current[params.memberId])
      ) {
        setActiveThreadIdByMember((prev) => ({ ...prev, [params.memberId]: thread.id }));
      }
      if (resolvedAssistant.status === 'streaming') {
        streamingMsgByThreadRef.current = { ...streamingMsgByThreadRef.current, [thread.id]: resolvedAssistant.id };
        setStreamingMsgByThread((prev) => ({ ...prev, [thread.id]: resolvedAssistant.id }));
      }
      setChatStore((prev) => applyIncomingWithPending(prev, thread.id, [userMessage, assistantMessage], terminalMsgByIdRef.current));
      touchThreadCache(thread.id);

      if (params.clearDraftOnSuccess) {
        setDraftsByMember((prev) => (
          prev[params.memberId] === params.text ? { ...prev, [params.memberId]: '' } : prev
        ));
        setDraftImagesByMember((prev) => {
          const currentImgs = prev[params.memberId] ?? [];
          const unchanged = currentImgs.length === params.images.length
            && currentImgs.every((img, idx) => img.dataUrl === params.images[idx]?.dataUrl);
          return unchanged ? { ...prev, [params.memberId]: [] } : prev;
        });
      }
      setHistoryOpen(false);
    } finally {
      setSending(false);
    }
  }, [aiSettings?.recipientLabel, bridge, onOpenAiSettings, onRequestConsent, onToast, sending, touchThreadCache]);

  // 响应从“指标趋势卡”点击【问问 AI】带来的预填聚焦或自动发送
  useEffect(() => {
    if (!open || !prefillRequest) return;
    if (lastHandledPrefillIdRef.current === prefillRequest.id) return;
    if (prefillRequest.memberId !== activeMemberId) return;
    lastHandledPrefillIdRef.current = prefillRequest.id;

    if (prefillRequest.autoSend) {
      void sendMessageCore({
        memberId: prefillRequest.memberId,
        threadId: activeThreadIdByMemberRef.current[prefillRequest.memberId] ?? null,
        text: prefillRequest.text,
        images: [],
        clearDraftOnSuccess: false
      });
    } else {
      window.requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, prefillRequest, activeMemberId, sendMessageCore]);

  const handleStartNewThread = async () => {
    if (!activeMemberId) return;
    const res = await bridge.createChatThread({ memberId: activeMemberId });
    if (!res.ok) {
      onToast?.(res.error.message);
      return;
    }
    const created = res.data;
    loadedThreadIdsRef.current.add(created.id);
    isNearBottomRef.current = true;
    setThreadsByMember((prev) => ({
      ...prev,
      [activeMemberId]: [created, ...(prev[activeMemberId] ?? [])]
    }));
    setActiveThreadIdByMember((prev) => ({ ...prev, [activeMemberId]: created.id }));
    setChatStore((prev) => ({ ...prev, byThread: { ...prev.byThread, [created.id]: [] } }));
    touchThreadCache(created.id);
    setHistoryOpen(false);
    setPendingDeleteThreadId(null);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleSelectThread = (threadId: string) => {
    if (!activeMemberId) return;
    isNearBottomRef.current = true;
    extractEpochRef.current += 1;
    setActiveThreadIdByMember((prev) => ({ ...prev, [activeMemberId]: threadId }));
    setPendingDeleteThreadId(null);
    setHistoryOpen(false);
    void loadThreadDetail(activeMemberId, threadId, true);
  };

  const handleConfirmDeleteThread = async (threadId: string) => {
    const targetMemberId = activeMemberId;
    if (!targetMemberId) return;
    const res = await bridge.deleteChatThread({ memberId: targetMemberId, threadId });
    if (!res.ok) {
      onToast?.(res.error.message);
      return;
    }
    setPendingDeleteThread(null);
    loadedThreadIdsRef.current.delete(threadId);
    threadCacheOrderRef.current = threadCacheOrderRef.current.filter((id) => id !== threadId);
    for (const [msgId, terminal] of terminalMsgByIdRef.current.entries()) {
      if (terminal.threadId === threadId) {
        terminalMsgByIdRef.current.delete(msgId);
      }
    }
    setStreamingMsgByThread((prev) => {
      if (!(threadId in prev)) return prev;
      const copy = { ...prev };
      delete copy[threadId];
      return copy;
    });
    setChatStore((prev) => {
      const copyByThread = { ...prev.byThread };
      delete copyByThread[threadId];
      const copyPending = { ...prev.pendingDeltas };
      for (const [msgId, pending] of Object.entries(copyPending)) {
        if (pending.threadId === threadId) {
          delete copyPending[msgId];
        }
      }
      return { byThread: copyByThread, pendingDeltas: copyPending };
    });
    const remaining = (threadsByMember[targetMemberId] ?? []).filter((t) => t.id !== threadId);
    setThreadsByMember((prev) => ({ ...prev, [targetMemberId]: remaining }));
    if (activeThreadIdByMemberRef.current[targetMemberId] === threadId) {
      const nextId = remaining[0]?.id ?? null;
      setActiveThreadIdByMember((prev) => ({ ...prev, [targetMemberId]: nextId }));
      if (nextId) void loadThreadDetail(targetMemberId, nextId, true);
    }
  };

  const appendPickedImages = useCallback((memberId: string, incoming: readonly V4PickedChatImage[]) => {
    if (incoming.length === 0) return;
    setDraftImagesByMember((prev) => {
      const current = prev[memberId] ?? [];
      const merged = [...current, ...incoming].slice(0, MAX_ATTACHMENTS);
      if (current.length + incoming.length > MAX_ATTACHMENTS) {
        onToast?.(`每次最多可附带 ${MAX_ATTACHMENTS} 张图片，已保留前 ${MAX_ATTACHMENTS} 张`);
      }
      return { ...prev, [memberId]: merged };
    });
  }, [onToast]);

  const handlePickImagesClick = async () => {
    if (!activeMemberId) return;
    if (isTextOnlyModel) {
      onToast?.(`当前模型（${aiSettings?.model ?? ''}）仅支持纯文本，请切换多模态模型或移除图片后再试`);
      return;
    }
    const res = await bridge.pickChatImages();
    if (!res.ok) {
      onToast?.(res.error.message);
      return;
    }
    appendPickedImages(activeMemberId, res.data);
  };

  const handleBrowserImageFiles = async (files: FileList | File[]) => {
    const targetMemberId = activeMemberId;
    if (!targetMemberId) return;
    if (isTextOnlyModel) {
      onToast?.(`当前模型（${aiSettings?.model ?? ''}）仅支持纯文本，暂不支持添加图片`);
      return;
    }
    const imageFiles = Array.from(files).filter(isSupportedBrowserImageFile);
    if (imageFiles.length === 0) return;

    const withinLimit: File[] = [];
    let oversizedCount = 0;
    for (const file of imageFiles) {
      if (file.size > MAX_BROWSER_IMAGE_BYTES) {
        oversizedCount += 1;
      } else {
        withinLimit.push(file);
      }
    }
    if (oversizedCount > 0) {
      onToast?.(`有 ${oversizedCount} 张图片超过 12MB 限制，已自动跳过`);
    }
    if (withinLimit.length === 0) return;

    const loaded: V4PickedChatImage[] = [];
    for (const file of withinLimit.slice(0, MAX_ATTACHMENTS)) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const lowerName = file.name.toLowerCase();
        const mimeType: V4PickedChatImage['mimeType'] = file.type === 'image/png' || lowerName.endsWith('.png')
          ? 'image/png'
          : file.type === 'image/webp' || lowerName.endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg';
        loaded.push({
          displayName: file.name || '粘贴图片.png',
          mimeType,
          dataUrl
        });
      } catch {
        // 忽略不可读文件
      }
    }
    appendPickedImages(targetMemberId, loaded);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleBrowserImageFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      void handleBrowserImageFiles(e.dataTransfer.files);
    }
  };

  const handleClose = useCallback(() => {
    extractEpochRef.current += 1;
    lightboxReqSeqRef.current += 1;
    setLightboxState(null);
    setIsFullscreen(false);
    if (!savingExtractedNotes) {
      setExtractModal(null);
    }
    onClose();
  }, [onClose, savingExtractedNotes]);

  useEffect(() => {
    if (!open || !isFullscreen || lightboxImage || extractModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.v4-modal-backdrop, .v4-drawer-backdrop')) return;
      e.preventDefault();
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, isFullscreen, lightboxImage, extractModal]);

  const handleExtractNotesFromThread = useCallback(async (
    overrideContext?: {
      memberId: string;
      memberDisplayName: string;
      threadId: string;
      messageCountSnapshot: number;
    },
    consentAccepted?: { recipientLabel: string; endpointKey: string | null }
  ) => {
    const targetMemberId = overrideContext?.memberId ?? activeMemberId;
    const targetMemberDisplayName = overrideContext?.memberDisplayName ?? activeMember?.displayName ?? '当前成员';
    const targetThreadId = overrideContext?.threadId ?? activeThreadId;
    const targetCountSnapshot = overrideContext?.messageCountSnapshot ?? currentMessages.length;
    if (!targetMemberId || !targetThreadId || extractingThreadId) return;

    const reqEpoch = ++extractEpochRef.current;
    setExtractingThreadId(targetThreadId);
    try {
      const res = await bridge.extractChatNotes({
        memberId: targetMemberId,
        threadId: targetThreadId,
        ...(consentAccepted
          ? {
            consentAcceptedRecipient: consentAccepted.recipientLabel,
            ...(consentAccepted.endpointKey
              ? { consentAcceptedEndpointKey: consentAccepted.endpointKey }
              : {})
          }
          : {})
      });

      const stillViewingTarget = extractEpochRef.current === reqEpoch
        && activeMemberIdRef.current === targetMemberId
        && (activeThreadIdByMemberRef.current[targetMemberId] ?? null) === targetThreadId;
      if (!stillViewingTarget) return;

      if (!res.ok) {
        if (res.error.code === 'CONSENT_REQUIRED') {
          onRequestConsent({
            recipientLabel: res.error.recipientLabel ?? aiSettings?.recipientLabel ?? '已配置的模型服务',
            endpointUrl: res.error.endpointUrl ?? null,
            endpointKey: res.error.endpointKey ?? null,
            consentScope: res.error.consentScope ?? 'chat_extract',
            onAccepted: (accepted) => {
              void handleExtractNotesFromThread(
                {
                  memberId: targetMemberId,
                  memberDisplayName: targetMemberDisplayName,
                  threadId: targetThreadId,
                  messageCountSnapshot: targetCountSnapshot
                },
                accepted
              );
            }
          });
          return;
        }
        if (res.error.code === 'AI_NOT_CONFIGURED' || res.error.code === 'API_KEY_REQUIRED') {
          onToast?.(res.error.message);
          onOpenAiSettings();
          return;
        }
        onToast?.(res.error.message);
        return;
      }

      if (res.data.items.length === 0) {
        const baseMsg = res.data.reasonIfEmpty || '这段对话未发现需要新增的个人近期状态或习惯信息';
        const truncNote = res.data.truncatedOlderMessages && res.data.truncatedOlderMessages > 0
          ? `（注：对话较长，本次仅分析最近 80 条发言，较早的 ${res.data.truncatedOlderMessages} 条未包含在内）`
          : '';
        onToast?.(`${baseMsg}${truncNote}`);
        return;
      }

      setExtractModal({
        memberId: targetMemberId,
        memberDisplayName: targetMemberDisplayName,
        threadId: targetThreadId,
        messageCountSnapshot: targetCountSnapshot,
        ...(typeof res.data.truncatedOlderMessages === 'number' && res.data.truncatedOlderMessages > 0
          ? { truncatedOlderMessages: res.data.truncatedOlderMessages }
          : {}),
        items: res.data.items.map((item, idx) => ({
          ...item,
          key: `${targetThreadId}-${Date.now()}-${idx}`,
          checked: false
        }))
      });
    } finally {
      setExtractingThreadId((prev) => (prev === targetThreadId ? null : prev));
    }
  }, [
    activeMember?.displayName,
    activeMemberId,
    activeThreadId,
    aiSettings?.recipientLabel,
    bridge,
    currentMessages.length,
    extractingThreadId,
    onOpenAiSettings,
    onRequestConsent,
    onToast
  ]);

  const handleConfirmSaveExtractedNotes = async () => {
    if (
      !extractModal
      || extractModal.memberId !== activeMemberId
      || extractModal.threadId !== activeThreadId
      || savingExtractedNotes
    ) {
      return;
    }
    const selected = extractModal.items
      .filter((item) => item.checked && item.content.trim().length > 0)
      .map((item) => ({
        key: item.key,
        kind: item.kind,
        effectiveDate: item.effectiveDate,
        content: item.content.trim(),
        ...(item.evidenceQuote ? { evidenceQuote: item.evidenceQuote } : {})
      }));
    if (selected.length === 0) {
      onToast?.('请至少勾选一条有效记录，或点击取消');
      return;
    }

    setSavingExtractedNotes(true);
    try {
      const result = await onSaveExtractedNotes(extractModal.memberId, selected);
      if (result.failedKeys.length > 0) {
        const failedSet = new Set(result.failedKeys);
        setExtractModal((prev) => (prev
          ? {
            ...prev,
            items: prev.items.filter((item) => failedSet.has(item.key))
          }
          : prev));
        return;
      }
      if (result.savedKeys.length > 0) {
        setSavedCountSnapshotByThread((prev) => ({
          ...prev,
          [extractModal.threadId]: extractModal.messageCountSnapshot
        }));
        setExtractModal(null);
      }
    } finally {
      setSavingExtractedNotes(false);
    }
  };

  const handleOpenAttachmentLightbox = useCallback(async (
    memberId: string,
    threadId: string,
    att: V4ChatMessageView['attachments'][number]
  ) => {
    const reqSeq = ++lightboxReqSeqRef.current;
    setLightboxState({
      memberId,
      displayName: att.displayName,
      dataUrl: att.dataUrl ?? '',
      loading: true
    });
    const res = await bridge.getChatAttachment({
      memberId,
      threadId,
      attachmentId: att.id
    });
    if (lightboxReqSeqRef.current !== reqSeq) return;
    if (res.ok && res.data.dataUrl) {
      setLightboxState((prev) => (prev && prev.memberId === memberId
        ? { ...prev, dataUrl: res.data.dataUrl, loading: false }
        : prev));
      return;
    }
    if (att.dataUrl) {
      setLightboxState((prev) => (prev && prev.memberId === memberId
        ? { ...prev, dataUrl: att.dataUrl!, loading: false }
        : prev));
      return;
    }
    setLightboxState(null);
    onToast?.((!res.ok && res.error.message) || '原图文件已不可用');
  }, [bridge, onToast]);

  if (!open) return null;

  const activeAvatar = activeMember ? (avatarLabels.get(activeMember.id) ?? activeMember.displayName.slice(0, 1)) : '家';

  return (
    <>
      <div className="v4-chat-backdrop" onClick={handleClose} aria-hidden="true" />
      <aside
        ref={panelRef}
        className={`v4-chat-panel ${isFullscreen ? 'is-fullscreen' : ''}`}
        aria-label="家庭健康 AI 对话助手"
        aria-modal={isFullscreen || undefined}
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
      >
        {/* 顶部防串台成员切换条 + 操作按钮 */}
        <header className="v4-chat-header">
          <div className="v4-chat-header__top">
            <div className="v4-chat-identity">
              <span className="v4-member-avatar v4-chat-identity__avatar" aria-hidden="true">
                {activeAvatar}
              </span>
              <div className="v4-chat-identity__meta">
                {members.length > 1 && activeMember ? (
                  <div className="v4-chat-member-select-wrap">
                    <select
                      aria-label="切换对话健康档案成员"
                      className="v4-chat-member-select"
                      value={activeMember.id}
                      onChange={(e) => onSelectMember(e.target.value)}
                    >
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName}（{m.relation}）
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={14} className="v4-chat-member-select__icon" aria-hidden="true" />
                  </div>
                ) : (
                  <strong>{activeMember ? `${activeMember.displayName}（${activeMember.relation}）` : '健康对话助手'}</strong>
                )}
                <span>
                  {activeMember
                    ? `当前基于 TA 的 ${activeMember.documentCount} 份档案回答`
                    : '请先添加或选择家庭成员'}
                </span>
              </div>
            </div>

            <div className="v4-chat-header__actions">
              {activeMember && (
                <>
                  {activeThreadId && currentMessages.some((m) => m.role === 'user') && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="从本次对话提炼个人记录"
                      title="让 AI 从整段对话提炼个人状态并记入记录"
                      disabled={isCurrentStreaming || Boolean(extractingThreadId)}
                      onClick={() => void handleExtractNotesFromThread()}
                    >
                      <BookmarkPlus size={18} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`icon-button ${historyOpen ? 'is-active' : ''}`}
                    aria-label="查看历史对话"
                    aria-expanded={historyOpen}
                    title="历史对话"
                    onClick={() => setHistoryOpen((v) => !v)}
                  >
                    <History size={18} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="开启新对话"
                    title="新对话"
                    onClick={() => void handleStartNewThread()}
                  >
                    <MessageSquarePlus size={18} />
                  </button>
                </>
              )}
              <button
                type="button"
                className={`icon-button ${isFullscreen ? 'is-active' : ''}`}
                aria-label={isFullscreen ? '退出全屏' : '展开全屏'}
                aria-pressed={isFullscreen}
                title={isFullscreen ? '退出全屏 (Esc)' : '展开全屏'}
                onClick={() => setIsFullscreen((v) => !v)}
              >
                {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭健康对话助手"
                title="关闭"
                onClick={handleClose}
              >
                <X size={18} />
              </button>
            </div>
          </div>

          {/* 历史会话折叠列表（严格按当前成员隔离） */}
          <SmoothDisclosure open={historyOpen && Boolean(activeMember)}>
            <div className="v4-chat-history" aria-label="当前成员历史对话列表">
              <div className="v4-chat-history__head">
                <span>{activeMember?.displayName} 的咨询记录 ({currentThreads.length})</span>
                <button
                  type="button"
                  className="text-button"
                  style={{ minHeight: 34, fontSize: 13.5 }}
                  onClick={() => void handleStartNewThread()}
                >
                  + 新对话
                </button>
              </div>
              {currentThreads.length === 0 ? (
                <p className="v4-chat-history__empty">还没有历史对话，直接在下方开始提问吧。</p>
              ) : (
                <div className="v4-chat-history__list">
                  {currentThreads.map((t) => {
                    const isCurrent = t.id === activeThreadId;
                    const confirmingDelete = pendingDeleteThreadId === t.id;
                    return (
                      <div key={t.id} className={`v4-chat-thread-row ${isCurrent ? 'is-active' : ''}`}>
                        <button
                          type="button"
                          className="v4-chat-thread-row__main"
                          onClick={() => handleSelectThread(t.id)}
                        >
                          <strong>{t.title}</strong>
                          <small>{t.lastPreview ?? '尚无消息'} · {t.messageCount} 条</small>
                        </button>
                        {confirmingDelete ? (
                          <div className="v4-chat-thread-row__confirm">
                            <button
                              type="button"
                              className="v4-chat-thread-confirm-del"
                              onClick={() => void handleConfirmDeleteThread(t.id)}
                            >
                              确认删
                            </button>
                            <button
                              type="button"
                              className="v4-chat-thread-cancel-del"
                              onClick={() => setPendingDeleteThreadId(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`删除对话 ${t.title}`}
                            title="删除该对话"
                            onClick={() => setPendingDeleteThreadId(t.id)}
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </SmoothDisclosure>
        </header>

        {/* 消息内容区 */}
        <div
          ref={chatBodyRef}
          className="v4-chat-body"
          onScroll={(e) => {
            const el = e.currentTarget;
            isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 96;
          }}
        >
          {!activeMember ? (
            <div className="v4-chat-empty">
              <Sparkles size={28} style={{ color: 'var(--primary-dark)' }} />
              <strong>尚未选择家庭成员</strong>
              <p>请先在左侧添加或点击一位家庭成员，再开始结合档案咨询。</p>
            </div>
          ) : loadingThread && currentMessages.length === 0 ? (
            <div className="v4-chat-empty">
              <p>正在加载 {activeMember.displayName} 的咨询记录…</p>
            </div>
          ) : currentMessages.length === 0 ? (
            <div className="v4-chat-welcome">
              <div className="v4-chat-welcome__badge">
                <Sparkles size={18} />
                <span>已读取 {activeMember.displayName} 的全部本地记录</span>
              </div>
              <p className="v4-chat-welcome__desc">
                {activeMember.documentCount > 0
                  ? `我会结合 ${activeMember.displayName} 的 ${activeMember.documentCount} 份检查报告、历年指标变化与日常备注回答问题。`
                  : `${activeMember.displayName} 暂未导入体检报告，您可以先提问日常症状、饮食或拍照咨询药盒说明。`}
              </p>
              <div className="v4-chat-quick-grid" aria-label="快捷提问选项">
                {QUICK_PROMPTS.map((qp) => (
                  <button
                    key={qp.label}
                    type="button"
                    className="v4-chat-quick-chip"
                    onClick={() => {
                      setDraftsByMember((prev) => ({ ...prev, [activeMember.id]: qp.prompt }));
                      window.requestAnimationFrame(() => inputRef.current?.focus());
                    }}
                  >
                    {qp.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="v4-chat-messages" role="log" aria-live="polite" aria-label={`${activeMember.displayName} 的对话记录`}>
              {activeThread && (
                <div className="v4-chat-thread-caption">
                  <span>{activeThread.title}</span>
                </div>
              )}
              {currentMessages.map((msg) => {
                const isUser = msg.role === 'user';
                const isThreadExtracting = Boolean(activeThreadId && extractingThreadId === activeThreadId);
                const isThreadSavedUpToDate = Boolean(
                  activeThreadId && savedCountSnapshotByThread[activeThreadId] === currentMessages.length
                );
                return (
                  <article
                    key={msg.id}
                    className={`v4-chat-bubble-row ${isUser ? 'is-user' : 'is-assistant'}`}
                  >
                    <div className={`v4-chat-bubble ${isUser ? 'is-user' : 'is-assistant'}`}>
                      {!isUser && msg.redFlagDetected && (
                        <div className="v4-chat-redflag" role="alert">
                          <AlertTriangle size={18} style={{ flex: '0 0 auto', marginTop: 2 }} />
                          <div>
                            <strong>如正出现突发急重症状，请立即线下急诊或拨打 120</strong>
                            <span>线上回答仅作信息梳理，切勿因等待回复而延误抢救或面诊时机。</span>
                          </div>
                        </div>
                      )}

                      {msg.attachments.length > 0 && (
                        <div className="v4-chat-attachments-grid">
                          {msg.attachments.map((att) => (
                            att.dataUrl ? (
                              <button
                                key={att.id}
                                type="button"
                                className="v4-chat-thumb-btn"
                                title={`放大查看 ${att.displayName}`}
                                onClick={() => void handleOpenAttachmentLightbox(msg.memberId, msg.threadId, att)}
                              >
                                <img src={att.dataUrl} alt={att.displayName} />
                              </button>
                            ) : (
                              <button
                                key={att.id}
                                type="button"
                                className="v4-pill v4-pill--neutral"
                                title={`尝试加载原图 ${att.displayName}`}
                                onClick={() => void handleOpenAttachmentLightbox(msg.memberId, msg.threadId, att)}
                              >
                                {att.displayName}
                              </button>
                            )
                          ))}
                        </div>
                      )}

                      {isUser ? (
                        msg.content && <p className="v4-chat-user-text">{msg.content}</p>
                      ) : msg.status === 'streaming' && !msg.content ? (
                        <div className="v4-chat-thinking">
                          <span className="v4-chat-thinking__dot" />
                          <span>
                            {isCliChannel
                              ? `正在通过本机 ${aiSettings?.recipientLabel ?? 'CLI'} 结合档案整理回答，请稍候…`
                              : `正在结合 ${activeMember.displayName} 的健康档案梳理建议…`}
                          </span>
                        </div>
                      ) : (
                        <>
                          {msg.content && (
                            <ChatMarkdownContent
                              content={msg.content}
                              citations={msg.citations}
                              onOpenCitation={onOpenCitation}
                            />
                          )}
                          {msg.status === 'streaming' && <span className="v4-chat-cursor" aria-hidden="true" />}
                        </>
                      )}

                      {msg.safetyFlagged && msg.safetyNotice && (
                        <div className="v4-chat-safety-note">
                          <ShieldAlert size={15} style={{ flex: '0 0 auto', marginTop: 2 }} />
                          <span>{msg.safetyNotice}</span>
                        </div>
                      )}

                      {msg.status === 'failed' && msg.errorMessage && (
                        <div className="v4-chat-error-note">
                          <AlertTriangle size={15} style={{ flex: '0 0 auto', marginTop: 2 }} />
                          <span>{msg.errorMessage}</span>
                        </div>
                      )}

                      {msg.status === 'aborted' && (
                        <div className="v4-chat-meta-note">已停止继续生成</div>
                      )}

                      {!isUser && msg.citations.length > 0 && (
                        <div className="v4-chat-citations-bar">
                          {msg.citations.map((cite) => (
                            <button
                              key={cite.ref}
                              type="button"
                              className="v4-chat-source-btn"
                              onClick={() => onOpenCitation(cite)}
                            >
                              <FileText size={13} />
                              <span>{cite.label}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="v4-chat-bubble__foot">
                        <span>{formatMessageTime(msg.createdAt)}</span>
                        {!isUser && msg.status === 'completed' && msg.content.trim() && (
                          <button
                            type="button"
                            className="v4-chat-save-note-btn"
                            title="让 AI 从整段对话提炼成员本人的近期状态、自测或习惯并记入个人记录"
                            disabled={isCurrentStreaming || isThreadSavedUpToDate || Boolean(extractingThreadId)}
                            onClick={() => void handleExtractNotesFromThread()}
                          >
                            {isThreadSavedUpToDate ? <Check size={14} /> : <BookmarkPlus size={14} />}
                            <span>
                              {isThreadExtracting
                                ? '提炼个人状态中…'
                                : isThreadSavedUpToDate
                                  ? '已记入记录'
                                  : '记入个人记录'}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* 底部输入区 */}
        {activeMember && (
          <footer className="v4-chat-composer">
            {draftImages.length > 0 && (
              <div className="v4-chat-draft-images" aria-label="待发送图片">
                {draftImages.map((img, idx) => (
                  <div key={`${img.displayName}-${idx}`} className="v4-chat-draft-thumb">
                    <img src={img.dataUrl} alt={img.displayName} />
                    <button
                      type="button"
                      className="v4-chat-draft-thumb__remove"
                      aria-label={`移除图片 ${img.displayName}`}
                      onClick={() => {
                        setDraftImagesByMember((prev) => ({
                          ...prev,
                          [activeMember.id]: (prev[activeMember.id] ?? []).filter((_, i) => i !== idx)
                        }));
                      }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="v4-chat-input-box">
              <textarea
                ref={inputRef}
                aria-label={`向 ${activeMember.displayName} 的健康助手提问`}
                rows={2}
                value={draftText}
                placeholder={`向 ${activeMember.displayName} 的健康助手提问（症状、饮食、药盒或检查单）…`}
                onChange={(e) => {
                  const nextText = e.target.value;
                  const memberId = activeMember.id;
                  setDraftsByMember((prev) => ({ ...prev, [memberId]: nextText }));
                }}
                onPaste={handlePaste}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!isCurrentStreaming && !sending) {
                      void sendMessageCore({
                        memberId: activeMember.id,
                        threadId: activeThreadId,
                        text: draftText,
                        images: draftImages,
                        clearDraftOnSuccess: true
                      });
                    }
                  }
                }}
              />
              <input
                ref={hiddenFileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files) {
                    void handleBrowserImageFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />

              <div className="v4-chat-composer__bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ minHeight: 44, padding: '0 12px', fontSize: 14 }}
                    disabled={isTextOnlyModel || draftImages.length >= MAX_ATTACHMENTS}
                    title={isTextOnlyModel ? '当前所选模型为纯文本模型，暂不支持图片' : `附带图片（最多 ${MAX_ATTACHMENTS} 张，支持粘贴或拖拽）`}
                    onClick={() => void handlePickImagesClick()}
                  >
                    <ImagePlus size={17} />
                    <span>传图 ({draftImages.length}/{MAX_ATTACHMENTS})</span>
                  </button>
                  {isTextOnlyModel && (
                    <span className="v4-chat-vision-tip">当前模型不支持传图</span>
                  )}
                </div>

                {isCurrentStreaming && activeThreadId ? (
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ minHeight: 44, borderColor: 'rgba(199, 92, 58, 0.45)', color: '#9c3e20' }}
                    onClick={() => void bridge.abortChatStream({ memberId: activeMember.id, threadId: activeThreadId })}
                  >
                    <Square size={15} />
                    <span>停止生成</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary-button"
                    style={{ minHeight: 44 }}
                    disabled={sending || (!draftText.trim() && draftImages.length === 0)}
                    onClick={() => {
                      void sendMessageCore({
                        memberId: activeMember.id,
                        threadId: activeThreadId,
                        text: draftText,
                        images: draftImages,
                        clearDraftOnSuccess: true
                      });
                    }}
                  >
                    <Send size={16} />
                    <span>{sending ? '发送中…' : '发送'}</span>
                  </button>
                )}
              </div>
            </div>

            <p className="v4-chat-disclaimer">
              回答仅供日常健康与就医沟通参考，不替代医生面诊诊断或处方建议。
            </p>
          </footer>
        )}

        {lightboxImage && (
          <div
            ref={lightboxRef}
            className="v4-chat-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={lightboxImage.displayName}
            onClick={closeLightbox}
          >
            <div className="v4-chat-lightbox__card" onClick={(e) => e.stopPropagation()}>
              <div className="v4-chat-lightbox__head">
                <strong>{lightboxImage.displayName}</strong>
                <button type="button" className="icon-button" aria-label="关闭大图预览" onClick={closeLightbox}>
                  <X size={18} />
                </button>
              </div>
              {lightboxImage.dataUrl ? (
                <img src={lightboxImage.dataUrl} alt={lightboxImage.displayName} />
              ) : (
                <p className="v4-chat-lightbox__loading">正在加载高清原图…</p>
              )}
              {lightboxImage.loading && lightboxImage.dataUrl && (
                <span className="v4-chat-lightbox__hint">正在加载高清原图…</span>
              )}
            </div>
          </div>
        )}
      </aside>

      <ModalShell
        open={Boolean(open && extractModal && extractModal.memberId === activeMemberId && extractModal.threadId === activeThreadId)}
        onRequestClose={() => {
          if (!savingExtractedNotes) setExtractModal(null);
        }}
        busy={savingExtractedNotes}
        ariaLabel="确认记入个人记录"
        panelClassName="v4-modal--extract-notes"
      >
        {extractModal && (
          <>
            <div className="v4-modal__header">
              <h2>确认记入 {extractModal.memberDisplayName} 的个人记录</h2>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭提炼确认弹窗"
                disabled={savingExtractedNotes}
                onClick={() => setExtractModal(null)}
              >
                <X size={20} />
              </button>
            </div>
            <p className="v4-chat-extract-intro">
              已从整段对话提炼出以下与个人近期状态、自测数值或生活习惯相关的客观信息（不含 AI 建议），可勾选或微调后保存：
            </p>
            {Boolean(extractModal.truncatedOlderMessages && extractModal.truncatedOlderMessages > 0) && (
              <p className="v4-chat-extract-notice">
                注：这段对话较长，本次已重点分析最近 80 条发言，较早的 {extractModal.truncatedOlderMessages} 条消息未包含在内。
              </p>
            )}
            <div className="v4-chat-extract-list">
              {extractModal.items.map((item) => (
                <div key={item.key} className={`v4-chat-extract-card ${item.checked ? '' : 'is-unchecked'}`}>
                  <div className="v4-chat-extract-card__head">
                    <label className="v4-chat-extract-check">
                      <input
                        type="checkbox"
                        checked={item.checked}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setExtractModal((prev) => (prev
                            ? {
                              ...prev,
                              items: prev.items.map((it) => (it.key === item.key ? { ...it, checked } : it))
                            }
                            : prev));
                        }}
                      />
                      <span>记入此条</span>
                    </label>
                    <div className="v4-chat-extract-card__meta">
                      <select
                        aria-label="记录分类"
                        value={item.kind}
                        onChange={(e) => {
                          const kind = e.target.value as V4ExtractedNoteKind;
                          setExtractModal((prev) => (prev
                            ? {
                              ...prev,
                              items: prev.items.map((it) => (it.key === item.key ? { ...it, kind } : it))
                            }
                            : prev));
                        }}
                      >
                        {V4_EXTRACTED_NOTE_KINDS.map((kind) => (
                          <option key={kind} value={kind}>{kind}</option>
                        ))}
                      </select>
                      <input
                        type="date"
                        aria-label="记录日期"
                        value={item.effectiveDate}
                        onChange={(e) => {
                          const effectiveDate = e.target.value;
                          setExtractModal((prev) => (prev
                            ? {
                              ...prev,
                              items: prev.items.map((it) => (it.key === item.key ? { ...it, effectiveDate } : it))
                            }
                            : prev));
                        }}
                      />
                    </div>
                  </div>
                  <textarea
                    aria-label="提炼记录内容"
                    rows={2}
                    value={item.content}
                    disabled={!item.checked}
                    onChange={(e) => {
                      const content = e.target.value;
                      setExtractModal((prev) => (prev
                        ? {
                          ...prev,
                          items: prev.items.map((it) => (it.key === item.key ? { ...it, content } : it))
                        }
                        : prev));
                    }}
                  />
                  {item.evidenceQuote && (
                    <p className="v4-chat-extract-quote">
                      {item.sourceMessageId ? `原话依据（${item.sourceMessageId}）：「${item.evidenceQuote}」` : `原话依据：「${item.evidenceQuote}」`}
                    </p>
                  )}
                </div>
              ))}
            </div>
            <div className="button-row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="secondary-button"
                disabled={savingExtractedNotes}
                onClick={() => setExtractModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={
                  savingExtractedNotes
                  || extractModal.items.filter((item) => item.checked && item.content.trim().length > 0).length === 0
                }
                onClick={() => void handleConfirmSaveExtractedNotes()}
              >
                {savingExtractedNotes
                  ? '保存中…'
                  : `确认记入（已选 ${extractModal.items.filter((item) => item.checked && item.content.trim().length > 0).length} 条）`}
              </button>
            </div>
          </>
        )}
      </ModalShell>
    </>
  );
}
