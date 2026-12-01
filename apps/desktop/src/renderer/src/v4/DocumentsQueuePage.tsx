import { useState, type DragEvent } from 'react';
import {
  CheckCircle2,
  Eye,
  FileUp,
  FolderPlus,
  Play,
  RefreshCw,
  Trash2,
  UserCheck
} from 'lucide-react';
import type { V4DocumentListItem, V4DocumentsQueuePayload, V4MemberSummary } from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { ConfirmDeleteModal } from './LightModals.js';

const STATUS_BADGES: Record<V4DocumentListItem['status'], { label: string; cls: string }> = {
  unassigned: { label: '待选归属人', cls: 'v4-pill--attention' },
  queued: { label: '等待整理', cls: 'v4-pill--info' },
  extracting: { label: '正在读取…', cls: 'v4-pill--info' },
  needs_member: { label: '请确认归属成员', cls: 'v4-pill--attention' },
  ready: { label: '已整理入账', cls: 'v4-pill--normal' },
  ready_with_attention: { label: '已入账 · 建议对照核对', cls: 'v4-pill--attention' },
  failed: { label: '读取未能完成', cls: 'v4-pill--urgent' },
  non_medical: { label: '非医疗健康资料', cls: 'v4-pill--neutral' }
};

export interface DocumentsQueuePageProps {
  members: V4MemberSummary[];
  activeMemberId: string | null;
  queueData: V4DocumentsQueuePayload;
  onRefresh(): void;
  onProcessAll(opts?: { includeFailed?: boolean }): void;
  onOpenPreview(target: AttentionEditTarget): void;
}

export function DocumentsQueuePage({
  members,
  activeMemberId,
  queueData,
  onRefresh,
  onProcessAll,
  onOpenPreview
}: DocumentsQueuePageProps) {
  const bridge = getDesktopV4Bridge();
  const [uploadMemberId, setUploadMemberId] = useState<string>(activeMemberId ?? '');
  const [dragOver, setDragOver] = useState(false);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [reassignTargets, setReassignTargets] = useState<Record<string, string>>({});
  const [rememberAliasDocIds, setRememberAliasDocIds] = useState<Record<string, boolean>>({});
  const [deleteTarget, setDeleteTarget] = useState<V4DocumentListItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const memberNameMap = new Map(members.map((m) => [m.id, `${m.displayName}（${m.relation}）`]));

  const handlePickUpload = async () => {
    setImportFeedback(null);
    const res = await bridge.pickAndImportDocuments(uploadMemberId || null, true);
    if (!res.ok) {
      setImportFeedback(res.error.message);
      return;
    }
    const { importedCount, deduplicatedCount, rejected } = res.data;
    setImportFeedback(
      `已加入 ${importedCount} 份资料${deduplicatedCount > 0 ? `，跳过 ${deduplicatedCount} 份重复文件` : ''}${rejected.length > 0 ? `，${rejected.length} 份未能导入` : ''}`
    );
    onRefresh();
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    const res = await bridge.importDroppedFiles(uploadMemberId || null, files, true);
    if (!res.ok) {
      setImportFeedback(res.error.message);
      return;
    }
    setImportFeedback(`拖入已接收 ${res.data.importedCount} 份资料${res.data.deduplicatedCount > 0 ? `，跳过 ${res.data.deduplicatedCount} 份重复` : ''}`);
    onRefresh();
  };

  const handleReassign = async (doc: V4DocumentListItem) => {
    const chosen = reassignTargets[doc.id] || doc.suggestedMemberId || members[0]?.id;
    if (!chosen) return;
    const res = await bridge.reassignDocument({
      documentId: doc.id,
      newMemberId: chosen,
      addReportedNameAsAlias: Boolean(rememberAliasDocIds[doc.id]),
      autoStartIfQueued: true
    });
    if (res.ok) {
      setImportFeedback(res.data.reusedChunks ? '已即时完成归属确认并直接入账（未重跑大模型）' : '已确认归属并加入整理队列');
      onRefresh();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await bridge.deleteDocument(deleteTarget.id);
      setDeleteTarget(null);
      onRefresh();
    } finally {
      setDeleting(false);
    }
  };

  const { stats, documents } = queueData;

  return (
    <div className="page-stack">
      <div className="page-title-row">
        <div>
          <span className="eyebrow">收件箱与处理队列</span>
          <h1>健康资料与整理进度</h1>
          <p>支持拖入或选择 PDF、手机拍照、超长截图、HEIC 及 Word 检查报告，单份异常绝不连坐其余报告。</p>
        </div>
        <div className="button-row">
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
            <Play size={18} />
            {stats.isProcessing ? '正在后台整理…' : '整理全部待处理'}
          </button>
        </div>
      </div>

      {/* 状态概要条 */}
      <div className="metric-strip">
        <button type="button" onClick={() => onRefresh()}>
          <span className="metric-strip__icon mint"><CheckCircle2 size={20} /></span>
          <span><strong>{stats.readyCount} 份</strong><small>已完成整理</small></span>
        </button>
        <button type="button" onClick={() => onRefresh()}>
          <span className="metric-strip__icon blue"><FolderPlus size={20} /></span>
          <span><strong>{stats.queuedCount + stats.runningCount} 份</strong><small>待整理 / 读取中</small></span>
        </button>
        <button type="button" onClick={() => onRefresh()}>
          <span className="metric-strip__icon amber"><UserCheck size={20} /></span>
          <span><strong>{stats.needsMemberCount + stats.needsAttentionCount} 项</strong><small>待确认归属或核对</small></span>
        </button>
        <button type="button" onClick={() => onRefresh()}>
          <span className="metric-strip__icon warm"><RefreshCw size={20} /></span>
          <span><strong>{stats.failedCount} 份</strong><small>单份隔离未完成</small></span>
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
              原件保存在本机加密保险箱，同一份文件重复拖入会自动去重。
            </div>
          </div>
        </div>
        <div className="button-row" style={{ alignItems: 'center' }}>
          <select
            aria-label="上传目标成员"
            value={uploadMemberId}
            onChange={(e) => setUploadMemberId(e.target.value)}
            style={{ minHeight: 44, borderRadius: 12, border: '1px solid var(--warm-200)', padding: '0 12px', background: '#fff' }}
          >
            <option value="">暂未指定成员</option>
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
        <div className="v4-pill v4-pill--info" style={{ justifySelf: 'start', padding: '8px 14px' }}>
          {importFeedback}
        </div>
      )}

      {/* 文档列表 */}
      {documents.length === 0 ? (
        <div className="panel">
          <p style={{ margin: 0, color: 'var(--warm-600)' }}>当前还没有上传任何资料。拖入一批报告试一试吧。</p>
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          {documents.map((doc) => {
            const badge = STATUS_BADGES[doc.status];
            const showReassign = doc.status === 'needs_member' || doc.status === 'unassigned';
            const selectedTarget = reassignTargets[doc.id] || doc.suggestedMemberId || members[0]?.id || '';
            return (
              <article key={doc.id} className="v4-doc-card">
                <div className="v4-doc-card__head">
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div className="button-row" style={{ alignItems: 'center' }}>
                      <strong style={{ fontSize: 17 }}>{doc.title ?? doc.displayName}</strong>
                      <span className={`v4-pill ${badge.cls}`}>{badge.label}</span>
                      {doc.excluded && <span className="v4-pill v4-pill--neutral">已暂停计入综合</span>}
                    </div>
                    <div style={{ fontSize: 14, color: 'var(--warm-600)' }}>
                      文件：{doc.displayName}
                      {doc.pageCount > 0 ? ` · 共 ${doc.pageCount} 页` : ''}
                      {doc.examDate ? ` · 日期 ${doc.examDate}` : ''}
                      {doc.memberId ? ` · 所属：${memberNameMap.get(doc.memberId) ?? '未知成员'}` : ''}
                    </div>
                  </div>

                  <div className="button-row">
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ minHeight: 40, fontSize: 14 }}
                      onClick={() => onOpenPreview({ kind: 'document_only', documentId: doc.id, title: doc.title ?? doc.displayName })}
                    >
                      <Eye size={16} /> 查看原图
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ minHeight: 40, fontSize: 14 }}
                      onClick={() => {
                        void bridge.setDocumentExcluded(doc.id, !doc.excluded).then(() => onRefresh());
                      }}
                    >
                      {doc.excluded ? '恢复计入综合' : '暂不计入综合'}
                    </button>
                    <button
                      type="button"
                      className="secondary-button danger-text"
                      style={{ minHeight: 40, fontSize: 14 }}
                      onClick={() => setDeleteTarget(doc)}
                    >
                      <Trash2 size={16} /> 删除
                    </button>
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
                      style={{ minHeight: 40, borderRadius: 10, border: '1px solid var(--warm-200)', padding: '0 10px', background: '#fff' }}
                    >
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>{m.displayName}（{m.relation}）</option>
                      ))}
                    </select>
                    {doc.reportedSubjectName && (
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 14, color: 'var(--warm-600)' }}>
                        <input
                          type="checkbox"
                          checked={Boolean(rememberAliasDocIds[doc.id])}
                          onChange={(e) => setRememberAliasDocIds((prev) => ({ ...prev, [doc.id]: e.target.checked }))}
                        />
                        记住别名“{doc.reportedSubjectName}”
                      </label>
                    )}
                    <button type="button" className="primary-button" style={{ minHeight: 40 }} onClick={() => void handleReassign(doc)}>
                      确认归属并入账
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
