import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, FileText, LoaderCircle, RefreshCw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { StatusBadge } from './StatusBadge.js';

export const ZOOM_LEVELS = [100, 150, 200, 300] as const;
export type EvidenceZoomLevel = (typeof ZOOM_LEVELS)[number];

export interface EvidenceLightboxProps {
  title: string;
  label: string;
  quote: string;
  meta: string;
  demo: boolean;
  previewImageDataUrl?: string | null;
  previewState?: 'loading' | 'ready' | 'unavailable';
  currentPage?: number | null;
  totalPages?: number | null;
  onPageChange?: (page: number) => void;
  onRetry?: () => void;
  onClose: () => void;
}

/**
 * 原件证据全屏缩放多页灯箱阅读器。
 * 解决侧边窄栏看不清化验单小字的问题，支持 100%–300% 缩放与多页翻阅。
 */
export function EvidenceLightbox({
  title,
  label,
  quote,
  meta,
  demo,
  previewImageDataUrl,
  previewState = 'ready',
  currentPage = null,
  totalPages = null,
  onPageChange,
  onRetry,
  onClose
}: EvidenceLightboxProps) {
  const [zoom, setZoom] = useState<EvidenceZoomLevel>(150);
  const closeRef = useRef<HTMLButtonElement>(null);

  const hasMultiplePages = Boolean(
    onPageChange && currentPage !== null && totalPages !== null && totalPages > 1
  );
  const canPrevPage = hasMultiplePages && currentPage! > 1 && previewState !== 'loading';
  const canNextPage = hasMultiplePages && currentPage! < totalPages! && previewState !== 'loading';

  useEffect(() => {
    closeRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === 'PageUp' && canPrevPage) {
        event.preventDefault();
        onPageChange?.(currentPage! - 1);
      } else if (event.key === 'PageDown' && canNextPage) {
        event.preventDefault();
        onPageChange?.(currentPage! + 1);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [canNextPage, canPrevPage, currentPage, onClose, onPageChange]);

  const stepZoom = (direction: -1 | 1) => {
    const index = ZOOM_LEVELS.indexOf(zoom);
    const next = ZOOM_LEVELS[Math.min(ZOOM_LEVELS.length - 1, Math.max(0, index + direction))];
    if (next) setZoom(next);
  };

  return (
    <div
      className="modal-backdrop evidence-lightbox-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="evidence-lightbox"
        role="dialog"
        aria-modal="true"
        aria-labelledby="evidence-lightbox-title"
      >
        <header className="evidence-lightbox__header">
          <div className="evidence-lightbox__title">
            <span className="eyebrow">高清原件查看</span>
            <h2 id="evidence-lightbox-title">{title}</h2>
            <small>{label}</small>
          </div>

          <div className="evidence-lightbox__toolbar" role="toolbar" aria-label="原件阅读控制">
            {previewImageDataUrl && (
              <div className="evidence-lightbox__zoom-group" role="group" aria-label="画面缩放比例">
                <button
                  type="button"
                  className="icon-button"
                  disabled={zoom === ZOOM_LEVELS[0]}
                  onClick={() => stepZoom(-1)}
                  aria-label="缩小画面"
                >
                  <ZoomOut size={18} />
                </button>
                {ZOOM_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className={`evidence-zoom-chip${zoom === level ? ' is-active' : ''}`}
                    aria-pressed={zoom === level}
                    onClick={() => setZoom(level)}
                  >
                    {level}%
                  </button>
                ))}
                <button
                  type="button"
                  className="icon-button"
                  disabled={zoom === ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
                  onClick={() => stepZoom(1)}
                  aria-label="放大画面"
                >
                  <ZoomIn size={18} />
                </button>
              </div>
            )}

            {hasMultiplePages && (
              <div className="evidence-lightbox__page-group" role="group" aria-label="原件翻页">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!canPrevPage}
                  onClick={() => onPageChange?.(currentPage! - 1)}
                >
                  <ChevronLeft size={18} aria-hidden="true" /> 上一页
                </button>
                <span className="evidence-lightbox__page-indicator" aria-live="polite">
                  第 {currentPage} / {totalPages} 页
                </span>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!canNextPage}
                  onClick={() => onPageChange?.(currentPage! + 1)}
                >
                  下一页 <ChevronRight size={18} aria-hidden="true" />
                </button>
              </div>
            )}

            <button
              ref={closeRef}
              type="button"
              className="secondary-button"
              onClick={onClose}
              aria-label="关闭高清原件查看"
            >
              <X size={18} aria-hidden="true" /> 关闭
            </button>
          </div>
        </header>

        <div className="evidence-lightbox__viewport">
          {previewState === 'loading' ? (
            <div className="table-empty" role="status">
              <LoaderCircle size={28} className="spin" />
              <strong>正在载入高清原件页面…</strong>
            </div>
          ) : previewState === 'unavailable' ? (
            <div className="table-empty" role="status">
              <FileText size={28} />
              <strong>暂时无法打开高清预览</strong>
              <span>原始报告仍保存在本机，可稍后重试。</span>
              {onRetry && (
                <button type="button" className="secondary-button" onClick={onRetry}>
                  <RefreshCw size={17} /> 重试加载
                </button>
              )}
            </div>
          ) : previewImageDataUrl ? (
            <div className="evidence-lightbox__canvas">
              <img
                src={previewImageDataUrl}
                alt={`${title}的高清原始资料页面`}
                style={{ width: `${zoom}%`, maxWidth: 'none' }}
              />
            </div>
          ) : (
            <div className="evidence-page evidence-lightbox__text-page">
              <span>{demo ? '虚构资料摘录' : '原文摘录'}</span>
              {quote && <mark>{quote}</mark>}
            </div>
          )}
        </div>

        {(quote || meta) && (
          <footer className="evidence-lightbox__footer">
            <StatusBadge tone="info">原文定位</StatusBadge>
            <div className="evidence-lightbox__footer-body">
              {quote && <p className="evidence-lightbox__quote">摘录：{quote}</p>}
              {meta && <small>{meta}</small>}
            </div>
          </footer>
        )}
      </section>
    </div>
  );
}
