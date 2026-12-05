import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileStack,
  HeartPulse,
  MessageCircle,
  Plus,
  Settings,
  ShieldCheck,
  UserPlus,
  X
} from 'lucide-react';
import type {
  V4AiSettingsView,
  V4ChatCitationView,
  V4ChatExtractedNoteCandidate,
  V4DocumentsQueuePayload,
  V4MemberOverview,
  V4MemberSummary
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import { AttentionEditDrawer, type AttentionEditTarget } from './AttentionEditDrawer.js';
import { DocumentsQueuePage } from './DocumentsQueuePage.js';
import { HealthChatDrawer, type ChatPrefillRequest } from './HealthChatDrawer.js';
import { AiConsentModal, AiSettingsModal } from './LightModals.js';
import { OverviewPage, type OverviewNoteDraft, type OverviewSubtab } from './OverviewPage.js';
import { localTodayIso, setAppReducedMotion, SmoothDisclosure } from './v4-motion.js';

function computeAvatarLabels(members: readonly V4MemberSummary[]): Map<string, string> {
  const labels = new Map<string, string>();
  const firstCharGroups = new Map<string, V4MemberSummary[]>();
  for (const m of members) {
    const ch = m.displayName.trim().slice(0, 1) || '家';
    const group = firstCharGroups.get(ch) ?? [];
    group.push(m);
    firstCharGroups.set(ch, group);
  }
  const used = new Set<string>();
  for (const [firstChar, group] of firstCharGroups) {
    if (group.length === 1) {
      const m = group[0]!;
      labels.set(m.id, firstChar);
      used.add(firstChar);
      continue;
    }
    for (const m of group) {
      const clean = m.displayName.trim();
      const relFirst = m.relation.trim().slice(0, 1);
      const candidates: string[] = [];
      if (clean.length >= 2) {
        candidates.push(clean.slice(-2), clean.slice(0, 2), `${clean[0]}${clean[clean.length - 1]}`);
        for (let i = 0; i < clean.length - 1; i += 1) {
          candidates.push(clean.slice(i, i + 2));
        }
        if (clean.length >= 3) {
          candidates.push(clean.slice(1, 3), clean.slice(0, 3));
        }
        if (relFirst) {
          candidates.push(`${clean.slice(-1)}${relFirst}`);
        }
      }
      if (relFirst) {
        candidates.push(`${firstChar}${relFirst}`);
      }
      let picked = candidates.find((c) => !used.has(c));
      if (!picked) {
        let seq = 2;
        while (used.has(`${firstChar}${seq}`)) {
          seq += 1;
        }
        picked = `${firstChar}${seq}`;
      }
      labels.set(m.id, picked);
      used.add(picked);
    }
  }
  return labels;
}

export function AppV4() {
  const bridge = getDesktopV4Bridge();
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState<'overview' | 'documents'>('overview');
  const [viewTab, setViewTab] = useState<OverviewSubtab>('overview');
  const [members, setMembers] = useState<V4MemberSummary[]>([]);
  const [activeMemberId, setActiveMemberId] = useState<string | null>(null);
  const [overview, setOverview] = useState<V4MemberOverview | null>(null);
  const [switchingMember, setSwitchingMember] = useState(false);
  const [queueData, setQueueData] = useState<V4DocumentsQueuePayload>({
    documents: [],
    stats: {
      totalCount: 0,
      queuedCount: 0,
      runningCount: 0,
      needsMemberCount: 0,
      needsAttentionCount: 0,
      failedCount: 0,
      readyCount: 0,
      isProcessing: false
    }
  });
  const [aiSettings, setAiSettings] = useState<V4AiSettingsView | null>(null);
  const [legacyMigratedCount, setLegacyMigratedCount] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);

  // 轻量交互状态：抽屉 + 弹窗 + Toast
  const [editDrawerTarget, setEditDrawerTarget] = useState<AttentionEditTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [consentPrompt, setConsentPrompt] = useState<{
    recipientLabel: string;
    endpointUrl: string | null;
    endpointKey: string | null;
    scope: 'documents' | 'chat' | 'chat_extract';
    action:
      | { kind: 'documents'; opts: { includeFailed?: boolean; triggerAssessmentForMemberId?: string } }
      | { kind: 'chat'; onAccepted: (accepted: { recipientLabel: string; endpointKey: string | null }) => void };
  } | null>(null);
  const [addingMember, setAddingMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberRelation, setNewMemberRelation] = useState('家人');
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, OverviewNoteDraft>>({});
  const [chatOpen, setChatOpen] = useState(false);
  const [chatHasActiveStream, setChatHasActiveStream] = useState(false);
  const [chatPrefill, setChatPrefill] = useState<ChatPrefillRequest | null>(null);
  const [exitChatFullscreenSeq, setExitChatFullscreenSeq] = useState(0);
  const [focusNoteRequest, setFocusNoteRequest] = useState<{ id: number; memberId: string; noteId: string } | null>(null);
  const focusNoteSeqRef = useRef(0);
  const chatPrefillSeqRef = useRef(0);
  const activeMemberIdRef = useRef<string | null>(null);
  const overviewReqIdRef = useRef(0);
  const aiSettingsVersionRef = useRef(0);
  const mountedRef = useRef(true);
  const memberNameInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const openAiSettings = useCallback(() => {
    setSettingsOpen(true);
    const settingsVerBefore = aiSettingsVersionRef.current;
    void bridge.getAiSettings().then((res) => {
      if (mountedRef.current && res.ok && settingsVerBefore === aiSettingsVersionRef.current) {
        setAiSettings(res.data);
      }
    });
  }, [bridge]);

  const showToast = useCallback((message: string) => {
    setToastText(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastText(null);
    }, 3800);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (addingMember) {
      const id = window.requestAnimationFrame(() => memberNameInputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
    return undefined;
  }, [addingMember]);

  const loadMemberOverview = useCallback(async (memberId: string | null) => {
    const reqId = ++overviewReqIdRef.current;
    if (!memberId) {
      setOverview(null);
      setOverviewError(null);
      setSwitchingMember(false);
      return;
    }
    setOverviewError(null);
    setSwitchingMember(true);
    try {
      const res = await bridge.getMemberOverview(memberId);
      if (reqId !== overviewReqIdRef.current) return;
      if (activeMemberIdRef.current !== null && activeMemberIdRef.current !== memberId) return;
      if (res.ok) {
        setOverview(res.data);
      } else {
        setOverviewError(res.error.message || '加载成员档案失败，请稍后重试');
      }
    } finally {
      if (reqId === overviewReqIdRef.current) {
        setSwitchingMember(false);
      }
    }
  }, [bridge]);

  const refreshAll = useCallback(async (preferredMemberId?: string | null, updatedDocId?: string) => {
    const settingsVerBefore = aiSettingsVersionRef.current;
    const [membersRes, docsRes, aiRes] = await Promise.all([
      bridge.listMembers(),
      bridge.listDocuments(null),
      bridge.getAiSettings()
    ]);
    if (membersRes.ok) {
      setMembers(membersRes.data);
      const currentActive = activeMemberIdRef.current;
      const nextActive = preferredMemberId !== undefined
        ? preferredMemberId
        : (currentActive && membersRes.data.some((m) => m.id === currentActive)
          ? currentActive
          : (membersRes.data[0]?.id ?? null));
      activeMemberIdRef.current = nextActive;
      setActiveMemberId(nextActive);
      await loadMemberOverview(nextActive);
    }
    if (docsRes.ok) {
      setQueueData(docsRes.data);
      if (updatedDocId) {
        setEditDrawerTarget((current) => {
          if (!current) return null;
          const targetDocId = current.kind === 'document_only' ? current.documentId : current.item.documentId;
          if (targetDocId !== updatedDocId) return current;
          const matched = docsRes.data.documents.find((d) => d.id === updatedDocId);
          if (!matched || matched.excluded) return null;
          if (current.kind === 'document_only' && current.expectedMemberId && matched.memberId !== current.expectedMemberId) {
            return null;
          }
          if (current.kind !== 'document_only' && activeMemberIdRef.current && matched.memberId !== activeMemberIdRef.current) {
            return null;
          }
          return current;
        });
      }
    }
    if (aiRes.ok && settingsVerBefore === aiSettingsVersionRef.current) setAiSettings(aiRes.data);
  }, [bridge, loadMemberOverview]);

  useEffect(() => {
    let mounted = true;
    void bridge.bootstrap().then(async (res) => {
      if (!mounted) return;
      if (res.ok) {
        setMembers(res.data.members);
        activeMemberIdRef.current = res.data.activeMemberId;
        setActiveMemberId(res.data.activeMemberId);
        setAiSettings(res.data.aiSettings);
        setLegacyMigratedCount(res.data.legacyMigratedCount);
        setReduceMotion(Boolean(res.data.reduceMotion));
        await Promise.all([
          loadMemberOverview(res.data.activeMemberId),
          bridge.listDocuments(null).then((d) => {
            if (mounted && d.ok) setQueueData(d.data);
          })
        ]);
      }
      if (mounted) setLoading(false);
    });

    const offDoc = bridge.onDocumentUpdated((payload) => {
      void refreshAll(undefined, payload.documentId);
    });
    const offJob = bridge.onJobUpdated(() => {
      void bridge.listDocuments(null).then((d) => {
        if (d.ok) setQueueData(d.data);
      });
    });
    const offAssess = bridge.onAssessmentUpdated(() => {
      void refreshAll();
    });

    return () => {
      mounted = false;
      offDoc();
      offJob();
      offAssess();
    };
    // 仅在首次挂载时初始化，activeMemberIdRef 保证后台事件不覆盖当前切换成员
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSelectMember = (memberId: string) => {
    if (memberId === activeMemberId) return;
    activeMemberIdRef.current = memberId;
    setActiveMemberId(memberId);
    void loadMemberOverview(memberId);
  };

  const handleCreateMember = async () => {
    const trimmed = newMemberName.trim();
    if (!trimmed) {
      memberNameInputRef.current?.focus();
      return;
    }
    const res = await bridge.saveMember({
      displayName: trimmed,
      relation: newMemberRelation
    });
    if (res.ok) {
      setNewMemberName('');
      setAddingMember(false);
      await refreshAll(res.data.id);
      showToast(`已创建“${res.data.displayName}”的健康档案`);
    }
  };

  const handleProcessAll = async (opts?: { includeFailed?: boolean; triggerAssessmentForMemberId?: string }) => {
    setNoticeText(null);
    const res = await bridge.processAll(opts);
    if (!res.ok) {
      if (res.error.code === 'CONSENT_REQUIRED') {
        setConsentPrompt({
          recipientLabel: res.error.recipientLabel ?? aiSettings?.recipientLabel ?? '已配置的模型服务',
          endpointUrl: res.error.endpointUrl ?? null,
          endpointKey: res.error.endpointKey ?? null,
          scope: 'documents',
          action: { kind: 'documents', opts: opts ?? {} }
        });
        return;
      }
      if (res.error.code === 'AI_NOT_CONFIGURED' || res.error.code === 'API_KEY_REQUIRED') {
        setNoticeText(res.error.message);
        openAiSettings();
        return;
      }
      setNoticeText(res.error.message);
      return;
    }
    await refreshAll();
  };

  const handleConsentConfirm = async (payload: { recipientLabel: string; endpointKey: string | null }) => {
    const activeConsent = consentPrompt;
    setConsentPrompt(null);
    if (!activeConsent) return;

    if (activeConsent.action.kind === 'chat') {
      activeConsent.action.onAccepted(payload);
      return;
    }

    const opts = activeConsent.action.opts;
    const res = await bridge.processAll({
      ...opts,
      consentAcceptedRecipient: payload.recipientLabel,
      ...(payload.endpointKey ? { consentAcceptedEndpointKey: payload.endpointKey } : {})
    });
    if (!res.ok && res.error.code === 'CONSENT_REQUIRED') {
      setConsentPrompt({
        recipientLabel: res.error.recipientLabel ?? payload.recipientLabel,
        endpointUrl: res.error.endpointUrl ?? null,
        endpointKey: res.error.endpointKey ?? null,
        scope: 'documents',
        action: { kind: 'documents', opts }
      });
      return;
    }
    await refreshAll();
  };

  const handleAskAiAboutMetric = useCallback((metricName: string) => {
    const memberId = activeMemberIdRef.current;
    if (!memberId) return;
    chatPrefillSeqRef.current += 1;
    setChatOpen(true);
    setChatPrefill({
      id: chatPrefillSeqRef.current,
      memberId,
      text: `我看到近期的「${metricName}」变化，能结合我的全部档案帮我通俗解释一下需要注意什么吗？`
    });
  }, []);

  const handleOpenChatCitation = useCallback((citation: V4ChatCitationView) => {
    const curMemberId = activeMemberIdRef.current;
    if (!curMemberId || !overview || overview.member.id !== curMemberId) return;

    if (citation.targetType === 'document_page' && citation.documentId) {
      const matchedDoc = (overview.documents ?? []).find(
        (d) => d.id === citation.documentId && (d.status === 'ready' || d.status === 'ready_with_attention')
      );
      if (!matchedDoc) {
        showToast('该参考资料已移除或改归其他成员档案');
        return;
      }
      const maxPages = Math.max(1, matchedDoc.pageCount);
      if (citation.pageNumber !== undefined && (citation.pageNumber < 1 || citation.pageNumber > maxPages)) {
        showToast(`该参考引用页码（第 ${citation.pageNumber} 页）超出档案实际页数（共 ${maxPages} 页）`);
        return;
      }
      const targetPage = citation.pageNumber ?? 1;
      setEditDrawerTarget({
        kind: 'document_only',
        documentId: matchedDoc.id,
        title: citation.label,
        pageNumber: targetPage,
        expectedMemberId: overview.member.id
      });
      return;
    }
    if (citation.targetType === 'note') {
      const matchedNote = citation.noteId
        ? overview.notes.find((n) => n.id === citation.noteId)
        : undefined;
      if (citation.noteId && !matchedNote) {
        showToast('该条个人记录已被删除或不在当前成员档案中');
        return;
      }
      setExitChatFullscreenSeq((s) => s + 1);
      if (typeof window !== 'undefined' && window.innerWidth < 1120) {
        setChatOpen(false);
      }
      setPage('overview');
      setViewTab('overview');
      if (matchedNote) {
        focusNoteSeqRef.current += 1;
        setFocusNoteRequest({
          id: focusNoteSeqRef.current,
          memberId: overview.member.id,
          noteId: matchedNote.id
        });
        showToast('已为您定位到对应的“个人补充记录”');
      } else {
        showToast('已为您切换至成员档案，可在下方“个人补充记录”查看原文');
      }
    }
  }, [overview, showToast]);

  const handleSaveExtractedChatNotes = useCallback(async (
    memberId: string,
    notes: ReadonlyArray<V4ChatExtractedNoteCandidate & { key: string }>
  ): Promise<{ savedKeys: string[]; failedKeys: string[]; lastError: string | null }> => {
    const savedKeys: string[] = [];
    const failedKeys: string[] = [];
    let lastError: string | null = null;
    for (const note of notes) {
      try {
        const res = await bridge.saveNote({
          memberId,
          kind: note.kind,
          effectiveDate: note.effectiveDate || localTodayIso(),
          content: note.content
        });
        if (res.ok) {
          savedKeys.push(note.key);
        } else {
          failedKeys.push(note.key);
          lastError = res.error.message;
        }
      } catch (err) {
        failedKeys.push(note.key);
        lastError = err instanceof Error && err.message.trim() ? err.message.trim() : '保存记录失败';
      }
    }
    if (savedKeys.length > 0) {
      try {
        await refreshAll();
      } catch {
        // 刷新失败不应掩盖已保存成功清单，以免用户重试重复写入
      }
      showToast(
        failedKeys.length > 0
          ? `已记入 ${savedKeys.length} 条记录，另有 ${failedKeys.length} 条未保存，请检查后重试`
          : `已记入 ${savedKeys.length} 条个人记录，重跑综合解读后将纳入分析`
      );
    } else if (lastError) {
      showToast(lastError);
    }
    return { savedKeys, failedKeys, lastError };
  }, [bridge, refreshAll, showToast]);

  const pendingBadgeCount = queueData.stats.queuedCount + queueData.stats.needsMemberCount + queueData.stats.needsAttentionCount;
  const displayedOverview = overview && !overviewError ? overview : null;
  const isMemberSwitching = switchingMember && Boolean(overview && activeMemberId && overview.member.id !== activeMemberId);
  const avatarLabelMap = computeAvatarLabels(members);

  useLayoutEffect(() => {
    setAppReducedMotion(reduceMotion);
    return () => setAppReducedMotion(false);
  }, [reduceMotion]);

  if (loading) {
    return (
      <div className={reduceMotion ? 'app-shell reduce-motion' : 'app-shell'} style={{ placeItems: 'center', gridTemplateColumns: '1fr' }}>
        <p style={{ color: 'var(--warm-600)' }}>正在打开家庭健康看板…</p>
      </div>
    );
  }

  const activeMember = members.find((m) => m.id === activeMemberId) ?? null;

  return (
    <div className={`app-shell${reduceMotion ? ' reduce-motion' : ''}${chatOpen ? ' has-chat-open' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand__mark"><HeartPulse size={22} /></div>
          <div>
            <strong>家庭健康看板</strong>
            <span>温暖陪伴 · 长期趋势</span>
          </div>
        </div>

        <nav className="side-nav" aria-label="主导航">
          <button
            type="button"
            className={`side-nav__item ${page === 'overview' ? 'is-active' : ''}`}
            aria-label="健康总览"
            onClick={() => setPage('overview')}
          >
            <HeartPulse size={18} />
            <span>健康总览</span>
          </button>
          <button
            type="button"
            className={`side-nav__item ${page === 'documents' ? 'is-active' : ''}`}
            aria-label={pendingBadgeCount > 0 ? `资料与整理（${pendingBadgeCount} 项待处理）` : '资料与整理'}
            onClick={() => setPage('documents')}
          >
            <FileStack size={18} />
            <span>资料与整理</span>
            {pendingBadgeCount > 0 && <em>{pendingBadgeCount}</em>}
          </button>
        </nav>

        <div className="v4-member-list" aria-label="家庭成员切换">
          <div className="v4-member-list__header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 8px' }}>
            <span className="v4-member-list__label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--warm-600)' }}>家庭成员</span>
            <button
              type="button"
              className="text-button"
              style={{ fontSize: 13.5 }}
              aria-expanded={addingMember}
              aria-label={addingMember ? '收起添加成员表单' : '添加家庭成员'}
              onClick={() => setAddingMember((v) => !v)}
            >
              {addingMember ? <X size={15} /> : <UserPlus size={15} />}
              <span className="v4-member-add-label">{addingMember ? '收起' : '添加'}</span>
            </button>
          </div>

          <SmoothDisclosure open={addingMember}>
            <form
              className="v4-member-add-card--compact"
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateMember();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setAddingMember(false);
                }
              }}
              style={{ padding: 10, borderRadius: 12, background: 'var(--warm-50)', border: '1px solid var(--warm-200)', display: 'grid', gap: 8 }}
            >
              <input
                ref={memberNameInputRef}
                aria-label="新成员姓名"
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
                placeholder="输入成员姓名"
                style={{ minHeight: 44, padding: '0 10px', borderRadius: 10, border: '1px solid var(--warm-200)' }}
              />
              <select
                aria-label="成员关系"
                value={newMemberRelation}
                onChange={(e) => setNewMemberRelation(e.target.value)}
                style={{ minHeight: 44, padding: '0 10px', borderRadius: 10, border: '1px solid var(--warm-200)' }}
              >
                <option value="本人">本人</option>
                <option value="配偶">配偶</option>
                <option value="母亲">母亲</option>
                <option value="父亲">父亲</option>
                <option value="子女">子女</option>
                <option value="家人">家人</option>
              </select>
              <div className="button-row">
                <button type="submit" className="primary-button" style={{ flex: 1 }}>
                  <Plus size={16} /> 确认创建
                </button>
                <button type="button" className="secondary-button" onClick={() => setAddingMember(false)}>
                  取消
                </button>
              </div>
            </form>
          </SmoothDisclosure>

          <div className="v4-member-strip">
            {members.map((m) => {
              const avatarText = avatarLabelMap.get(m.id) ?? (m.displayName.trim().slice(0, 1) || '家');
              return (
                <button
                  key={m.id}
                  type="button"
                  title={`${m.displayName}（${m.relation} · ${m.documentCount} 份）`}
                  aria-label={`${m.displayName}（${m.relation}，${m.documentCount} 份资料）`}
                  className={`v4-member-btn ${m.id === activeMemberId ? 'is-active' : ''}`}
                  onClick={() => handleSelectMember(m.id)}
                >
                  <span className="v4-member-btn__main">
                    <span className="v4-member-avatar" aria-hidden="true" style={avatarText.length > 1 ? { fontSize: 12 } : undefined}>
                      {avatarText}
                    </span>
                    <span className="v4-member-btn__text">
                      <strong style={{ display: 'block', fontSize: 15 }}>{m.displayName}</strong>
                      <small style={{ color: 'var(--warm-600)', fontSize: 12 }}>{m.relation} · {m.documentCount} 份</small>
                    </span>
                  </span>
                  {m.attentionCount > 0 && (
                    <span className="v4-pill v4-pill--attention v4-member-btn__badge" style={{ fontSize: 12 }}>{m.attentionCount}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="sidebar__bottom">
          <div className="privacy-mini">
            <ShieldCheck size={18} style={{ flex: '0 0 auto', marginTop: 2 }} />
            <div>
              <strong>本机私密存储</strong>
              <span>原件与健康记录仅保存在当前设备</span>
            </div>
          </div>
        </div>
      </aside>

      <div className="app-main">
        <header className="topbar">
          <div className="button-row" style={{ alignItems: 'center' }}>
            {legacyMigratedCount > 0 && (
              <span className="v4-pill v4-pill--normal">
                已为您保留 {legacyMigratedCount} 份旧版档案
              </span>
            )}
            {noticeText && (
              <span className="v4-pill v4-pill--attention" style={{ gap: 4, padding: '2px 4px 2px 10px' }}>
                {noticeText}
                <button
                  type="button"
                  className="icon-button"
                  aria-label="关闭提醒"
                  onClick={() => setNoticeText(null)}
                >
                  <X size={14} />
                </button>
              </span>
            )}
          </div>

          <div className="topbar__actions">
            {members.length > 0 && (
              <button
                type="button"
                className={`secondary-button v4-chat-trigger ${chatOpen ? 'is-active' : ''}`}
                aria-expanded={chatOpen}
                aria-label="打开或收起 AI 健康助手"
                onClick={() => setChatOpen((v) => !v)}
              >
                <MessageCircle size={17} />
                <span>问健康助手</span>
                {chatHasActiveStream && <span className="v4-chat-trigger__dot" aria-hidden="true" />}
              </button>
            )}
            <button
              type="button"
              className={`ai-state ${aiSettings?.configured ? 'is-connected' : 'is-error'}`}
              onClick={openAiSettings}
            >
              <span className="ai-state__dot" />
              <Settings size={16} />
              <span>{aiSettings?.configured ? aiSettings.recipientLabel : '设置模型服务'}</span>
            </button>
            {page === 'overview' && (
              <button type="button" className="primary-button" onClick={() => setPage('documents')}>
                <Plus size={18} /> 上传 / 整理资料
              </button>
            )}
          </div>
        </header>

        <main className="content-area">
          {page === 'overview' && displayedOverview && (
            <div key="page-overview" className="v4-panel-enter">
              <OverviewPage
                overview={displayedOverview}
                viewTab={viewTab}
                onChangeViewTab={setViewTab}
                isSwitching={isMemberSwitching}
                noteDrafts={noteDrafts}
                onUpdateNoteDraft={(memberId, draft) => setNoteDrafts((prev) => ({ ...prev, [memberId]: draft }))}
                onClearNoteDraftIfUnchanged={(memberId, submittedContent, submittedDate, submittedKind) => {
                  setNoteDrafts((prev) => {
                    const latest = prev[memberId];
                    if (
                      latest
                      && (latest.content !== submittedContent || latest.date !== submittedDate || latest.kind !== submittedKind)
                    ) {
                      return prev;
                    }
                    return {
                      ...prev,
                      [memberId]: {
                        kind: latest?.kind ?? '居家自测',
                        date: localTodayIso(),
                        content: ''
                      }
                    };
                  });
                }}
                onRefresh={() => void refreshAll()}
                onTriggerAssessment={() => {
                  if (isMemberSwitching || displayedOverview.member.id !== activeMemberId) return;
                  void handleProcessAll({ triggerAssessmentForMemberId: displayedOverview.member.id });
                }}
                onOpenEditDrawer={(target) => setEditDrawerTarget(target)}
                onOpenDocuments={() => setPage('documents')}
                onAskAiAboutMetric={handleAskAiAboutMetric}
                onToast={showToast}
                focusNoteRequest={focusNoteRequest}
              />
            </div>
          )}

          {page === 'overview' && !displayedOverview && activeMemberId && (
            <div className="page-stack v4-panel-enter">
              <div className="v4-hero-card">
                <h2>{overviewError ? '暂时无法读取该成员档案' : '正在加载成员健康档案…'}</h2>
                <p style={{ margin: 0, color: 'var(--warm-600)' }}>
                  {overviewError ?? '请稍候，正在准备该成员的最新检查与趋势记录。'}
                </p>
                {overviewError && (
                  <div className="button-row">
                    <button type="button" className="primary-button" onClick={() => void loadMemberOverview(activeMemberId)}>
                      重新加载
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {page === 'overview' && !activeMemberId && (
            <div className="page-stack v4-panel-enter">
              <div className="v4-hero-card">
                <h2>欢迎使用家庭健康看板</h2>
                <p>请先在左侧点击【添加】创建第一位家庭成员，或前往“资料与整理”直接上传检查报告。</p>
                <div className="button-row">
                  <button type="button" className="primary-button" onClick={() => setAddingMember(true)}>
                    <UserPlus size={18} /> 创建第一位家庭成员
                  </button>
                  <button type="button" className="secondary-button" onClick={() => setPage('documents')}>
                    前往资料与整理
                  </button>
                </div>
              </div>
            </div>
          )}

          {page === 'documents' && (
            <div key="page-documents" className="v4-panel-enter">
              <DocumentsQueuePage
                members={members}
                activeMemberId={activeMemberId}
                queueData={queueData}
                onRefresh={() => void refreshAll()}
                onProcessAll={(opts) => void handleProcessAll(opts)}
                onOpenPreview={(target) => setEditDrawerTarget(target)}
                onBackToOverview={() => setPage('overview')}
                onToast={showToast}
              />
            </div>
          )}
        </main>
      </div>

      <HealthChatDrawer
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        members={members}
        activeMember={activeMember}
        avatarLabels={avatarLabelMap}
        aiSettings={aiSettings}
        onSelectMember={handleSelectMember}
        onOpenCitation={handleOpenChatCitation}
        onSaveExtractedNotes={handleSaveExtractedChatNotes}
        onOpenAiSettings={openAiSettings}
        onRequestConsent={({ recipientLabel, endpointUrl, endpointKey, consentScope, onAccepted }) => {
          setConsentPrompt({
            recipientLabel,
            endpointUrl,
            endpointKey,
            scope: consentScope ?? 'chat',
            action: { kind: 'chat', onAccepted }
          });
        }}
        prefillRequest={chatPrefill}
        exitFullscreenSignal={exitChatFullscreenSeq}
        onStreamingStateChange={setChatHasActiveStream}
        onToast={showToast}
      />

      <AttentionEditDrawer
        target={editDrawerTarget}
        members={members}
        onClose={() => setEditDrawerTarget(null)}
        onSaved={(msg) => {
          void refreshAll();
          if (msg) showToast(msg);
        }}
        onReassigned={() => void refreshAll()}
      />

      <AiConsentModal
        open={Boolean(consentPrompt)}
        recipientLabel={consentPrompt?.recipientLabel ?? ''}
        endpointUrl={consentPrompt?.endpointUrl ?? null}
        endpointKey={consentPrompt?.endpointKey ?? null}
        scope={consentPrompt?.scope ?? 'documents'}
        onCancel={() => {
          setConsentPrompt(null);
        }}
        onConfirm={(payload) => void handleConsentConfirm(payload)}
      />

      {aiSettings && (
        <AiSettingsModal
          open={settingsOpen}
          initialSettings={aiSettings}
          onClose={() => setSettingsOpen(false)}
          onUpdated={(next) => {
            aiSettingsVersionRef.current += 1;
            setAiSettings(next);
            if (next.lastTestOk !== false) {
              setNoticeText(null);
            }
          }}
          onToast={showToast}
        />
      )}

      {toastText && (
        <div className="v4-toast-region" role="status" aria-live="polite">
          <div className="v4-toast">
            <CheckCircle2 size={18} style={{ color: 'var(--primary-dark)', flex: '0 0 auto' }} />
            <span>{toastText}</span>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭提示"
              onClick={() => setToastText(null)}
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
export default AppV4;
