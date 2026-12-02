import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  Eye,
  FileUp,
  FolderPlus,
  Play,
  RefreshCw,
  Trash2,
  UserCheck,
  X
} from 'lucide-react';
import type { V4DocumentListItem, V4DocumentsQueuePayload, V4MemberSummary } from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { ConfirmDeleteModal } from './LightModals.js';

type DocStatusFilter = 'all' | 'ready' | 'pending' | 'attention' | 'failed';

const STATUS_BADGES: Record<V4DocumentListItem['status'], { label: string; cls: string }> = {
  unassigned: { label: '待选归属人', cls: 'v4-pill--attention' },
  queued: { label: '等待整理', cls: 'v4-pill--info' },
  extracting: { label: '正在读取…', cls: 'v4-pill--info' },
  needs_member: { label: '请确认归属成员', cls: 'v4-pill--attention' },
  ready: { label: '已收入档案', cls: 'v4-pill--normal' },
  ready_with_attention: { label: '已收入档案 · 建议核对', cls: 'v4-pill--attention' },
  failed: { label: '未能读取', cls: 'v4-pill--urgent' },
  non_medical: { label: '非医疗检查资料', cls: 'v4-pill--neutral' }
};

const FILTER_LABELS: Record<Exclude<DocStatusFilter, 'all'>, string> = {
  ready: '已完成整理',
  pending: '待整理 / 读取中',
  attention: '待确认归属或核对',
  failed: '未能读取'
};

function matchesDocFilter(doc: V4DocumentListItem, filter: DocStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'ready') {
    return doc.status === 'ready' || doc.status === 'ready_with_attention' || doc.status === 'non_medical';
  }
  if (filter === 'pending') {
    return doc.status === 'unassigned' || doc.status === 'queued' || doc.status === 'extracting';
  }
  if (filter === 'attention') {
    return doc.status === 'needs_member' || doc.status === 'ready_with_attention';
  }
  return doc.status === 'failed';
}

export interface DocumentsQueuePageProps {
  members: V4MemberSummary[];
  activeMemberId: string | null;
  queueData: V4DocumentsQueuePayload;
  onRefresh(): void;
  onProcessAll(opts?: { includeFailed?: boolean }): void;
  onOpenPreview(target: AttentionEditTarget): void;
  onBackToOverview?(): void;
  onToast?(message: string): void;
}

export function DocumentsQueuePage({
  members,
  activeMemberId,
  queueData,
  onRefresh,
  onProcessAll,
  onOpenPreview,
  onBackToOverview,
  onToast
}: DocumentsQueuePageProps) {
  const bridge = getDesktopV4Bridge();
  const [manualUploadMemberId, setManualUploadMemberId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<DocStatusFilter>('all');
  const [dragOver, setDragOver] = useState(false);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [reassignTargets, setReassignTargets] = useState<Record<string, string>>({});
  const [rememberAliasDocIds, setRememberAliasDocIds] = useState<Record<string, boolean>>({});
  const [deleteTarget, setDeleteTarget] = useState<V4DocumentListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const feedbackTimerRef = useRef<number | null>(null);

  const showFeedback = (msg: string) => {
    setImportFeedback(msg);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setImportFeedback(null);
    }, 4500);
  };

  useEffect(() => () => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
  }, []);

  const uploadMemberId = manualUploadMemberId ?? activeMemberId ?? (members.length === 1 ? (members[0]?.id ?? '') : '');

  const memberNameMap = new Map(members.map((m) => [m.id, `${m.displayName}（${m.relation}）`]));

  const handlePickUpload = async () => {
    setImportFeedback(null);
    const res = await bridge.pickAndImportDocuments(uploadMemberId || null, true);
    if (!res.ok) {
      showFeedback(res.error.message);
      return;
    }
    const { importedCount, deduplicatedCount, rejected, startedProcessing } = res.data;
    showFeedback(
      `已加入 ${importedCount} 份资料${deduplicatedCount > 0 ? `，跳过 ${deduplicatedCount} 份重复文件` : ''}${rejected.length > 0 ? `，${rejected.length} 份未能导入` : ''}`
    );
    onRefresh();
    if (importedCount > 0 && !startedProcessing) {
      onProcessAll();
    }
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    const res = await bridge.importDroppedFiles(uploadMemberId || null, files, true);
    if (!res.ok) {
      showFeedback(res.error.message);
      return;
    }
    showFeedback(`拖入已接收 ${res.data.importedCount} 份资料${res.data.deduplicatedCount > 0 ? `，跳过 ${res.data.deduplicatedCount} 份重复` : ''}`);
    onRefresh();
    if (res.data.importedCount > 0 && !res.data.startedProcessing) {
      onProcessAll();
    }
  };

  const handleReassign = async (doc: V4DocumentListItem) => {
    const chosen = reassignTargets[doc.id] ?? doc.suggestedMemberId ?? '';
    if (!chosen) return;
    const res = await bridge.reassignDocument({
      documentId: doc.id,
      newMemberId: chosen,
      addReportedNameAsAlias: Boolean(rememberAliasDocIds[doc.id]),
      autoStartIfQueued: true
    });
    if (res.ok) {
      const msg = res.data.reusedChunks
        ? '已归入成员名下，原有识别内容已直接生效'
        : '已确认归属并加入整理队列';
      showFeedback(msg);
      onToast?.(msg);
      onRefresh();
    }
  };

  const handleToggleExcluded = async (doc: V4DocumentListItem) => {
    const res = await bridge.setDocumentExcluded(doc.id, !doc.excluded);
    if (res.ok) {
      onToast?.(
        res.data.excluded
          ? '已暂停计入综合（可随时恢复）；如需更新总览结论请点“更新综合解读”'
          : '已恢复计入综合档案'
      );
      onRefresh();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await bridge.deleteDocument(deleteTarget.id);
      if (res.ok) {
        onToast?.(`已删除“${deleteTarget.title ?? deleteTarget.displayName}”`);
      }
      setDeleteTarget(null);
      onRefresh();
    } finally {
      setDeleting(false);
    }
  };

  const { stats, documents } = queueData;
  const pendingCount = stats.queuedCount + stats.runningCount;
  const attentionCount = stats.needsMemberCount + stats.needsAttentionCount;
  const visibleDocuments = documents.filter((d) => matchesDocFilter(d, statusFilter));
  const toggleFilter = (key: Exclude<DocStatusFilter, 'all'>) => {
    setStatusFilter((cur) => (cur === key ? 'all' : key));
  };

  return (
    <div className="page-stack">
      <div className="page-title-row">
        <div>
          <span className="eyebrow">报告上传与整理</span>
          <h1>健康资料与整理进度</h1>
          <p>支持拖入或选择 PDF、手机拍照、超长截图、HEIC 及 Word 检查报告，单份异常不影响其他报告。</p>
        </div>
        <div className="button-row">
          {onBackToOverview && (
            <button type="button" className="secondary-button" onClick={onBackToOverview}>
              <ChevronLeft size={18} /> 返回健康总览
            </button>
          )}
          {stats.failedCount > 0 && (
            <button type="button" className="secondary-button" onClick={() => onProcessAll({ includeFailed: true })}>
              <RefreshCw size={18} /> 重试未完成 ({stats.failedCount})
            </button>
          )}
          <button
            type="button"
            className="primary-button"
            disabled={stats.isProcessing && stats.queuedCount === 0}
            onClick={() => onProcessAll()}
          >
            {stats.isProcessing ? <RefreshCw size={18} className="v4-spin" /> : <Play size={18} />}
            {stats.isProcessing ? '正在后台整理…' : '整理全部待处理'}
          </button>
        </div>
      </div>

      {/* 可交互状态筛选条（点击筛选对应状态，再点恢复全部） */}
      <div className="metric-strip" role="group" aria-label="按整理状态筛选资料">
        <button
          type="button"
          className={statusFilter === 'ready' ? 'is-selected' : undefined}
          aria-pressed={statusFilter === 'ready'}
          disabled={stats.readyCount === 0 && statusFilter !== 'ready'}
          onClick={() => toggleFilter('ready')}
        >
          <span className="metric-strip__icon mint"><CheckCircle2 size={20} /></span>
          <span><strong>{stats.readyCount} 份</strong><small>已完成整理</small></span>
        </button>
        <button
          type="button"
          className={statusFilter === 'pending' ? 'is-selected' : undefined}
          aria-pressed={statusFilter === 'pending'}
          disabled={pendingCount === 0 && statusFilter !== 'pending'}
          onClick={() => toggleFilter('pending')}
        >
          <span className="metric-strip__icon blue"><FolderPlus size={20} /></span>
          <span><strong>{pendingCount} 份</strong><small>待整理 / 读取中</small></span>
        </button>
        <button
          type="button"
          className={statusFilter === 'attention' ? 'is-selected' : undefined}
          aria-pressed={statusFilter === 'attention'}
          disabled={attentionCount === 0 && statusFilter !== 'attention'}
          onClick={() => toggleFilter('attention')}
        >
          <span className="metric-strip__icon amber"><UserCheck size={20} /></span>
          <span><strong>{attentionCount} 项</strong><small>待确认归属或核对</small></span>
        </button>
        <button
          type="button"
          className={statusFilter === 'failed' ? 'is-selected' : undefined}
          aria-pressed={statusFilter === 'failed'}
          disabled={stats.failedCount === 0 && statusFilter !== 'failed'}
          onClick={() => toggleFilter('failed')}
        >
          <span className="metric-strip__icon warm"><RefreshCw size={20} /></span>
          <span><strong>{stats.failedCount} 份</strong><small>未能读取</small></span>
        </button>
      </div>

      {/* 拖拽导入区 */}
      <div
        className={`v4-dropzone ${dragOver ? 'is-dragover' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => void handleDrop(e)}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <span className="metric-strip__icon mint"><FileUp size={22} /></span>
          <div>
            <strong style={{ fontSize: 17 }}>将体检报告直接拖到这里，或点击右侧选择文件</strong>
            <div style={{ fontSize: 14, color: 'var(--warm-600)' }}>
              原件保存在本机应用目录，同一份文件重复拖入会自动去重。
            </div>
          </div>
        </div>
        <div className="button-row" style={{ alignItems: 'center' }}>
          <select
            aria-label="上传目标成员"
            value={uploadMemberId}
            onChange={(e) => {
              setManualUploadMemberId(e.target.value);
            }}
            style={{ minHeight: 44, borderRadius: 12, border: '1px solid var(--warm-200)', padding: '0 12px', background: '#fff' }}
          >
            {members.length !== 1 && <option value="">暂未指定成员</option>}
            {members.map((m) => (
              <option key={m.id} value={m.id}>{m.displayName}（{m.relation}）</option>
            ))}
          </select>
          <button type="button" className="primary-button" onClick={() => void handlePickUpload()}>
            <FileUp size={18} /> 选择文件上传
          </button>
        </div>
      </div>

      {importFeedback && (
        <div className="v4-pill v4-pill--info" style={{ justifySelf: 'start', padding: '4px 6px 4px 14px', gap: 6 }}>
          <span>{importFeedback}</span>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭导入提示"
            onClick={() => setImportFeedback(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}

      {statusFilter !== 'all' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <span className="v4-pill v4-pill--info">
            正在筛选：{FILTER_LABELS[statusFilter]}（{visibleDocuments.length} 份）
          </span>
          <button type="button" className="secondary-button" onClick={() => setStatusFilter('all')}>
            显示全部报告 ({documents.length})
          </button>
        </div>
      )}

      {/* 文档列表 */}
      {documents.length === 0 ? (
        <div className="panel">
          <p style={{ margin: 0, color: 'var(--warm-600)' }}>当前还没有上传任何资料。拖入一份体检报告或点击上方“选择文件上传”试一试吧。</p>
        </div>
      ) : visibleDocuments.length === 0 ? (
        <div className="panel" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <p style={{ margin: 0, color: 'var(--warm-600)' }}>当前状态下没有对应的报告。</p>
          <button type="button" className="secondary-button" onClick={() => setStatusFilter('all')}>
            查看全部报告
          </button>
        </div>
      ) : (
        <div key={statusFilter} className="v4-panel-enter" style={{ display: 'grid', gap: 12 }}>
          {visibleDocuments.map((doc) => {
            const isWaitingAuth = doc.jobStatus === 'waiting_auth';
            const badge = isWaitingAuth
              ? { label: '需检查模型授权', cls: 'v4-pill--urgent' }
              : STATUS_BADGES[doc.status];
            const showSpinning = doc.status === 'extracting' && stats.isProcessing && !isWaitingAuth;
            const showReassign = doc.status === 'needs_member' || doc.status === 'unassigned';
            const selectedTarget = reassignTargets[doc.id] ?? doc.suggestedMemberId ?? '';
            return (
              <article key={doc.id} className="v4-doc-card">
                <div className="v4-doc-card__head">
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div className="button-row" style={{ alignItems: 'center' }}>
                      <strong style={{ fontSize: 17 }}>{doc.title ?? doc.displayName}</strong>
                      <span className={`v4-pill ${badge.cls}`}>
                        {showSpinning && <RefreshCw size={12} className="v4-spin" />}
                        {badge.label}
                      </span>
                      {doc.excluded && <span className="v4-pill v4-pill--neutral">已暂停计入综合</span>}
                    </div>
                    <div style={{ fontSize: 14, color: 'var(--warm-600)' }}>
                      文件：{doc.displayName}
                      {doc.pageCount > 0 ? ` · 共 ${doc.pageCount} 页` : ''}
                      {doc.examDate ? ` · 日期 ${doc.examDate}` : ''}
                      {doc.memberId ? ` · 所属：${memberNameMap.get(doc.memberId) ?? '未知成员'}` : ''}
                    </div>
                    {isWaitingAuth && (
                      <div style={{ fontSize: 14, color: '#9c3e20' }}>
                        模型服务鉴权失败，请点击顶部【设置模型服务】核对密钥或接口后再点「整理全部待处理」。
                      </div>
                    )}
                  </div>

                  <div className="button-row" style={{ alignItems: 'center' }}>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ fontSize: 14 }}
                      onClick={() => onOpenPreview({
                        kind: 'document_only',
                        documentId: doc.id,
                        title: doc.title ?? doc.displayName,
                        documentStatus: doc.status,
                        suggestedMemberId: doc.suggestedMemberId,
                        reportedSubjectName: doc.reportedSubjectName
                      })}
                    >
                      <Eye size={16} /> 查看原图
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ fontSize: 14 }}
                      onClick={() => void handleToggleExcluded(doc)}
                    >
                      {doc.excluded ? '恢复计入综合' : '暂不计入综合'}
                    </button>
                    <div className="v4-doc-actions-sep">
                      <button
                        type="button"
                        className="text-button danger-text"
                        style={{ fontSize: 14 }}
                        onClick={() => setDeleteTarget(doc)}
                      >
                        <Trash2 size={16} /> 删除
                      </button>
                    </div>
                  </div>
                </div>

                {doc.attentionReason && (
                  <div className="v4-pill v4-pill--attention" style={{ justifySelf: 'start' }}>
                    {doc.attentionReason}
                  </div>
                )}

                {doc.status === 'failed' && doc.errorMessage && (
                  <div className="v4-pill v4-pill--urgent" style={{ justifySelf: 'start' }}>
                    {doc.errorMessage}
                  </div>
                )}

                {doc.status === 'non_medical' && doc.nonMedicalReason && (
                  <div style={{ fontSize: 14, color: 'var(--warm-600)' }}>
                    说明：{doc.nonMedicalReason}
                  </div>
                )}

                {showReassign && members.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, paddingTop: 6, borderTop: '1px solid var(--warm-100)' }}>
                    <span style={{ fontSize: 14, color: 'var(--warm-700)' }}>归属给：</span>
                    <select
                      aria-label={`选择 ${doc.displayName} 的归属成员`}
                      value={selectedTarget}
                      onChange={(e) => setReassignTargets((prev) => ({ ...prev, [doc.id]: e.target.value }))}
                      style={{ minHeight: 44, borderRadius: 10, border: '1px solid var(--warm-200)', padding: '0 10px', background: '#fff' }}
                    >
                      <option value="">请选择所属成员…</option>
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>{m.displayName}（{m.relation}）</option>
                      ))}
                    </select>
                    {doc.reportedSubjectName && (
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 44, fontSize: 14, color: 'var(--warm-600)' }}>
                        <input
                          type="checkbox"
                          checked={Boolean(rememberAliasDocIds[doc.id])}
                          onChange={(e) => setRememberAliasDocIds((prev) => ({ ...prev, [doc.id]: e.target.checked }))}
                        />
                        记住别名“{doc.reportedSubjectName}”
                      </label>
                    )}
                    <button
                      type="button"
                      className="primary-button"
                      disabled={!selectedTarget}
                      onClick={() => void handleReassign(doc)}
                    >
                      确认归属并保存
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      <ConfirmDeleteModal
        target={deleteTarget ? {
          title: `删除“${deleteTarget.title ?? deleteTarget.displayName}”？`,
          description: '删除后将同步移除该报告关联的原件副本、化验指标与临床记录，且不可撤销。'
        } : null}
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
