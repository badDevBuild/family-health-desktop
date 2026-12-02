import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FileStack,
  HeartPulse,
  Plus,
  Settings,
  ShieldCheck,
  UserPlus
} from 'lucide-react';
import type {
  V4AiSettingsView,
  V4DocumentsQueuePayload,
  V4MemberOverview,
  V4MemberSummary
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import { AttentionEditDrawer, type AttentionEditTarget } from './AttentionEditDrawer.js';
import { DocumentsQueuePage } from './DocumentsQueuePage.js';
import { AiConsentModal, AiSettingsModal } from './LightModals.js';
import { OverviewPage } from './OverviewPage.js';

export function AppV4() {
  const bridge = getDesktopV4Bridge();
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState<'overview' | 'documents'>('overview');
  const [members, setMembers] = useState<V4MemberSummary[]>([]);
  const [activeMemberId, setActiveMemberId] = useState<string | null>(null);
  const [overview, setOverview] = useState<V4MemberOverview | null>(null);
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

  // 轻量交互状态：抽屉 + 弹窗
  const [editDrawerTarget, setEditDrawerTarget] = useState<AttentionEditTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [consentRecipient, setConsentRecipient] = useState<string | null>(null);
  const [pendingProcessOpts, setPendingProcessOpts] = useState<{ includeFailed?: boolean; triggerAssessmentForMemberId?: string } | null>(null);
  const [addingMember, setAddingMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberRelation, setNewMemberRelation] = useState('家人');
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const activeMemberIdRef = useRef<string | null>(null);
  const overviewReqIdRef = useRef(0);

  const loadMemberOverview = useCallback(async (memberId: string | null) => {
    const reqId = ++overviewReqIdRef.current;
    if (!memberId) {
      setOverview(null);
      setOverviewError(null);
      return;
    }
    setOverviewError(null);
    const res = await bridge.getMemberOverview(memberId);
    if (reqId !== overviewReqIdRef.current) return;
    if (activeMemberIdRef.current !== null && activeMemberIdRef.current !== memberId) return;
    if (res.ok) {
      setOverview(res.data);
    } else {
      setOverviewError(res.error.message || '加载成员档案失败，请稍后重试');
    }
  }, [bridge]);

  const refreshAll = useCallback(async (preferredMemberId?: string | null) => {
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
    if (docsRes.ok) setQueueData(docsRes.data);
    if (aiRes.ok) setAiSettings(aiRes.data);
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
        await Promise.all([
          loadMemberOverview(res.data.activeMemberId),
          bridge.listDocuments(null).then((d) => {
            if (mounted && d.ok) setQueueData(d.data);
          })
        ]);
      }
      if (mounted) setLoading(false);
    });

    const offDoc = bridge.onDocumentUpdated(() => {
      void refreshAll();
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
    activeMemberIdRef.current = memberId;
    setActiveMemberId(memberId);
    void loadMemberOverview(memberId);
  };

  const handleCreateMember = async () => {
    if (!newMemberName.trim()) return;
    const res = await bridge.saveMember({
      displayName: newMemberName.trim(),
      relation: newMemberRelation
    });
    if (res.ok) {
      setNewMemberName('');
      setAddingMember(false);
      await refreshAll(res.data.id);
    }
  };

  const handleProcessAll = async (opts?: { includeFailed?: boolean; triggerAssessmentForMemberId?: string }) => {
    setNoticeText(null);
    const res = await bridge.processAll(opts);
    if (!res.ok) {
      if (res.error.code === 'CONSENT_REQUIRED') {
        setPendingProcessOpts(opts ?? {});
        setConsentRecipient(res.error.recipientLabel ?? aiSettings?.recipientLabel ?? '已配置的模型服务');
        return;
      }
      if (res.error.code === 'AI_NOT_CONFIGURED' || res.error.code === 'API_KEY_REQUIRED') {
        setNoticeText(res.error.message);
        setSettingsOpen(true);
        return;
      }
      setNoticeText(res.error.message);
      return;
    }
    await refreshAll();
  };

  const handleConsentConfirm = async (recipientLabel: string) => {
    setConsentRecipient(null);
    const opts = pendingProcessOpts ?? {};
    setPendingProcessOpts(null);
    await bridge.processAll({ ...opts, consentAcceptedRecipient: recipientLabel });
    await refreshAll();
  };

  const pendingBadgeCount = queueData.stats.queuedCount + queueData.stats.needsMemberCount + queueData.stats.needsAttentionCount;
  const matchedOverview = overview && activeMemberId && overview.member.id === activeMemberId ? overview : null;

  if (loading) {
    return (
      <div className="app-shell" style={{ placeItems: 'center', gridTemplateColumns: '1fr' }}>
        <p style={{ color: 'var(--warm-600)' }}>正在打开家庭健康看板…</p>
      </div>
    );
  }

  return (
    <div className="app-shell">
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
            onClick={() => setPage('overview')}
          >
            <HeartPulse size={18} />
            <span>健康总览</span>
          </button>
          <button
            type="button"
            className={`side-nav__item ${page === 'documents' ? 'is-active' : ''}`}
            onClick={() => setPage('documents')}
          >
            <FileStack size={18} />
            <span>资料与整理</span>
            {pendingBadgeCount > 0 && <em>{pendingBadgeCount}</em>}
          </button>
        </nav>

        <div className="v4-member-list" aria-label="家庭成员切换">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 8px' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--warm-400)' }}>家庭成员</span>
            <button type="button" className="text-button" style={{ minHeight: 34, fontSize: 13 }} onClick={() => setAddingMember((v) => !v)}>
              <UserPlus size={15} /> 添加
            </button>
          </div>

          {addingMember && (
            <div style={{ padding: 10, borderRadius: 12, background: 'var(--warm-50)', border: '1px solid var(--warm-200)', display: 'grid', gap: 8 }}>
              <input
                aria-label="新成员姓名"
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
                placeholder="成员姓名"
                style={{ minHeight: 38, padding: '0 10px', borderRadius: 8, border: '1px solid var(--warm-200)' }}
              />
              <select
                aria-label="成员关系"
                value={newMemberRelation}
                onChange={(e) => setNewMemberRelation(e.target.value)}
                style={{ minHeight: 38, padding: '0 10px', borderRadius: 8, border: '1px solid var(--warm-200)' }}
              >
                <option value="本人">本人</option>
                <option value="配偶">配偶</option>
                <option value="母亲">母亲</option>
                <option value="父亲">父亲</option>
                <option value="子女">子女</option>
                <option value="家人">家人</option>
              </select>
              <button type="button" className="primary-button" style={{ minHeight: 38 }} onClick={() => void handleCreateMember()}>
                <Plus size={16} /> 确认创建
              </button>
            </div>
          )}

          {members.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`v4-member-btn ${m.id === activeMemberId ? 'is-active' : ''}`}
              onClick={() => handleSelectMember(m.id)}
            >
              <span className="v4-member-btn__main">
                <span className="v4-member-avatar" aria-hidden="true">
                  {m.displayName.trim().slice(0, 1) || '家'}
                </span>
                <span>
                  <strong style={{ display: 'block', fontSize: 15 }}>{m.displayName}</strong>
                  <small style={{ color: 'var(--warm-600)', fontSize: 12 }}>{m.relation} · {m.documentCount} 份</small>
                </span>
              </span>
              {m.attentionCount > 0 && (
                <span className="v4-pill v4-pill--attention" style={{ fontSize: 12 }}>{m.attentionCount}</span>
              )}
            </button>
          ))}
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
            <span className="demo-banner is-personal">
              本地档案 · V4 精简内核
            </span>
            {legacyMigratedCount > 0 && (
              <span className="v4-pill v4-pill--normal">
                已无损迁入 {legacyMigratedCount} 条旧版历史档案
              </span>
            )}
            {noticeText && (
              <span className="v4-pill v4-pill--attention">{noticeText}</span>
            )}
          </div>

          <div className="topbar__actions">
            <button
              type="button"
              className={`ai-state ${aiSettings?.configured ? 'is-connected' : 'is-error'}`}
              onClick={() => setSettingsOpen(true)}
            >
              <span className="ai-state__dot" />
              <Settings size={16} />
              <span>{aiSettings?.configured ? aiSettings.recipientLabel : '设置模型服务'}</span>
            </button>
            <button type="button" className="primary-button" onClick={() => setPage('documents')}>
              <Plus size={18} /> 上传 / 整理资料
            </button>
          </div>
        </header>

        <main className="content-area">
          {page === 'overview' && matchedOverview && (
            <OverviewPage
              overview={matchedOverview}
              onRefresh={() => void refreshAll()}
              onTriggerAssessment={() => void handleProcessAll({ triggerAssessmentForMemberId: matchedOverview.member.id })}
              onOpenEditDrawer={(target) => setEditDrawerTarget(target)}
              onOpenDocuments={() => setPage('documents')}
            />
          )}

          {page === 'overview' && !matchedOverview && activeMemberId && (
            <div className="page-stack">
              <div className="v4-hero-card">
                <h2>{overviewError ? '暂时无法读取该成员档案' : '正在加载成员健康档案…'}</h2>
                <p style={{ margin: 0, color: 'var(--warm-600)' }}>
                  {overviewError ?? '请稍候，正在切换并准备该成员的最新检查与趋势记录。'}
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
            <div className="page-stack">
              <div className="v4-hero-card">
                <h2>欢迎使用新版家庭健康看板</h2>
                <p>请先在左侧点击【添加】创建第一位家庭成员，或切换到“资料与整理”页面直接上传检查报告。</p>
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
            <DocumentsQueuePage
              members={members}
              activeMemberId={activeMemberId}
              queueData={queueData}
              onRefresh={() => void refreshAll()}
              onProcessAll={(opts) => void handleProcessAll(opts)}
              onOpenPreview={(target) => setEditDrawerTarget(target)}
            />
          )}
        </main>
      </div>

      <AttentionEditDrawer
        target={editDrawerTarget}
        onClose={() => setEditDrawerTarget(null)}
        onSaved={() => void refreshAll()}
      />

      <AiConsentModal
        open={Boolean(consentRecipient)}
        recipientLabel={consentRecipient ?? ''}
        onCancel={() => {
          setConsentRecipient(null);
          setPendingProcessOpts(null);
        }}
        onConfirm={(recipient) => void handleConsentConfirm(recipient)}
      />

      {aiSettings && (
        <AiSettingsModal
          open={settingsOpen}
          initialSettings={aiSettings}
          onClose={() => setSettingsOpen(false)}
          onUpdated={(next) => setAiSettings(next)}
        />
      )}
    </div>
  );
}
export default AppV4;
