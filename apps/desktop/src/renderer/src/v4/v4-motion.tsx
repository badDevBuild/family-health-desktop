import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';

type FocusableEl = Element & { focus?: (opts?: FocusOptions) => void; isConnected: boolean };

const openModalStack: string[] = [];

function syncBackgroundInert(): void {
  if (typeof document === 'undefined') return;
  const shouldInert = openModalStack.length > 0;
  for (const el of document.querySelectorAll('.app-shell')) {
    (el as HTMLElement & { inert?: boolean }).inert = shouldInert;
  }
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const candidates = container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return Array.from(candidates).filter((el) => {
    if (el.closest('[inert]') || el.closest('[aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

let appReducedMotion = false;

/** 同步应用内“减少界面动画”偏好，与系统 prefers-reduced-motion 共同生效 */
export function setAppReducedMotion(enabled: boolean): void {
  appReducedMotion = enabled;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.reduceMotion = enabled ? 'true' : 'false';
  }
}

/** 判断是否启用了系统或应用内“减少动态效果”（在无 matchMedia 的测试环境中默认按快速直达处理） */
export function prefersReducedMotion(): boolean {
  if (appReducedMotion) return true;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 尊重“减少动态效果”的安全滚动 */
export function scrollIntoViewSafe(
  el: HTMLElement | null | undefined,
  options?: Omit<ScrollIntoViewOptions, 'behavior'> & { behavior?: ScrollBehavior }
): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  el.scrollIntoView({
    block: options?.block ?? 'nearest',
    inline: options?.inline ?? 'nearest',
    behavior: prefersReducedMotion() ? 'auto' : (options?.behavior ?? 'smooth')
  });
}

/** 返回本地时区今日 YYYY-MM-DD */
export function localTodayIso(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 将常见斜杠/点分隔日期规范化为 YYYY-MM-DD（保留 YYYY-MM 月份精度） */
export function normalizeDateInput(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const ymOnly = /^(\d{4})[./-](\d{1,2})$/.exec(trimmed);
  if (ymOnly) {
    return `${ymOnly[1]}-${ymOnly[2]!.padStart(2, '0')}`;
  }
  const full = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(trimmed);
  if (!full) return trimmed;
  return `${full[1]}-${full[2]!.padStart(2, '0')}-${full[3]!.padStart(2, '0')}`;
}

/** 将底层技术报错转为温和可读的中文提示 */
export function humanizeErrorMessage(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return '当前网络或模型服务繁忙，上次结论已为您完整保留。';
  if (/网络波动|将自动重试|timeout|timed out|etimedout|econnrefused|fetch failed|network|502|503|504/i.test(text)) {
    return '上次更新综合解读时遇到网络波动，原有解读已完整保留；请稍后点击右侧“重新尝试”。';
  }
  if (/401|403|unauthorized|invalid api key|api_key/i.test(text)) {
    return '模型服务密钥无效或已过期，请点击顶部模型设置检查后重试。';
  }
  return text;
}

/** 平滑折叠容器：纯合成层 opacity + transform 进退场，零逐帧布局重排，支持打断与退场防聚焦 */
export function SmoothDisclosure({
  open,
  children,
  className = '',
  id,
  role,
  ariaLabel
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  id?: string;
  role?: string;
  ariaLabel?: string;
}) {
  const instant = prefersReducedMotion();
  const [rendered, setRendered] = useState(open);
  const [visible, setVisible] = useState(open && instant);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const exitTimerRef = useRef<number | null>(null);

  if (open && !rendered) {
    setRendered(true);
  }
  if (!open && visible) {
    setVisible(false);
  }
  if (!open && rendered && instant) {
    setRendered(false);
  }
  if (open && !visible && instant) {
    setVisible(true);
  }

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }

    if (open) {
      if (instant) return undefined;
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }

    if (!rendered || instant) return undefined;
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setRendered(false);
    }, 190);
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [open, instant, rendered]);

  useEffect(() => {
    const node = innerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (node) {
      node.inert = !open;
    }
  }, [open, rendered]);

  if (!rendered) return null;

  return (
    <div
      id={id}
      role={role}
      aria-label={ariaLabel}
      aria-hidden={!open}
      className={`v4-disclosure ${visible ? 'is-open' : ''} ${className}`.trim()}
    >
      <div ref={innerRef} className="v4-disclosure__inner">
        {children}
      </div>
    </div>
  );
}

/**
 * 统一轻弹窗 / 右侧抽屉壳层：
 * - 真实浏览器下提供进场与退场动画状态机（退场期间 panel 设为 inert，退场结束后才回调 onExited）
 * - 维护弹窗栈：仅最顶层弹窗响应 Escape 与 Tab/Shift+Tab 焦点锁定，不逃逸到背景
 * - 恢复焦点兼容 SVGElement（如趋势图数据点）与常规 HTMLElement
 */
export function ModalShell({
  open,
  variant = 'modal',
  onRequestClose,
  onExited,
  busy = false,
  ariaLabel,
  panelClassName = '',
  backdropClassName = '',
  initialFocusRef,
  children
}: {
  open: boolean;
  variant?: 'modal' | 'drawer';
  onRequestClose: () => void;
  onExited?: () => void;
  busy?: boolean;
  ariaLabel: string;
  panelClassName?: string;
  backdropClassName?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const shellId = useId();
  const instant = prefersReducedMotion();
  const [rendered, setRendered] = useState(open);
  const [visible, setVisible] = useState(open && instant);
  const internalPanelRef = useRef<HTMLDivElement | null>(null);
  const prevFocusedRef = useRef<FocusableEl | null>(null);
  const wasOpenRef = useRef(false);
  const prevRenderedRef = useRef(rendered);
  const mouseDownOnBackdropRef = useRef(false);
  const exitTimerRef = useRef<number | null>(null);
  const onExitedRef = useRef(onExited);
  const onRequestCloseRef = useRef(onRequestClose);
  const busyRef = useRef(busy);

  useEffect(() => {
    onExitedRef.current = onExited;
    onRequestCloseRef.current = onRequestClose;
    busyRef.current = busy;
  }, [onExited, onRequestClose, busy]);

  if (open && !rendered) {
    setRendered(true);
  }
  if (!open && visible) {
    setVisible(false);
  }
  if (!open && rendered && instant) {
    setRendered(false);
  }
  if (open && !visible && instant) {
    setVisible(true);
  }

  useEffect(() => {
    if (prevRenderedRef.current && !rendered) {
      onExitedRef.current?.();
    }
    prevRenderedRef.current = rendered;
  }, [rendered]);

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }

    if (open) {
      if (instant) return undefined;
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }

    if (!rendered || instant) return undefined;
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setRendered(false);
    }, variant === 'drawer' ? 240 : 190);
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [open, instant, rendered, variant]);

  useEffect(() => {
    const panel = internalPanelRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (panel) {
      panel.inert = !open;
    }
  }, [open, rendered]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = document.activeElement as FocusableEl | null;
      prevFocusedRef.current = active && typeof active.focus === 'function' ? active : null;
      wasOpenRef.current = true;
      const focusTarget = () => {
        const preferred = initialFocusRef?.current;
        if (preferred && preferred.isConnected && !preferred.closest('[inert]')) {
          preferred.focus();
          return;
        }
        internalPanelRef.current?.focus();
      };
      if (instant) {
        focusTarget();
      } else {
        const id = window.requestAnimationFrame(focusTarget);
        return () => window.cancelAnimationFrame(id);
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const prev = prevFocusedRef.current;
      prevFocusedRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        prev.focus();
      }
    }
    return undefined;
  }, [open, instant, initialFocusRef]);

  useEffect(() => () => {
    const idx = openModalStack.indexOf(shellId);
    if (idx !== -1) openModalStack.splice(idx, 1);
    syncBackgroundInert();
    if (wasOpenRef.current) {
      const prev = prevFocusedRef.current;
      prevFocusedRef.current = null;
      wasOpenRef.current = false;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        prev.focus();
      }
    }
  }, [shellId]);

  useEffect(() => {
    if (!open) return undefined;
    if (!openModalStack.includes(shellId)) {
      openModalStack.push(shellId);
    }
    syncBackgroundInert();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (openModalStack[openModalStack.length - 1] !== shellId) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!busyRef.current) onRequestCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const panel = internalPanelRef.current;
        if (!panel) return;
        const focusables = getFocusableElements(panel);
        if (focusables.length === 0) {
          e.preventDefault();
          panel.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!panel.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && (active === first || active === panel)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const idx = openModalStack.indexOf(shellId);
      if (idx !== -1) openModalStack.splice(idx, 1);
      syncBackgroundInert();
    };
  }, [open, shellId]);

  if (!rendered) return null;

  const baseBackdrop = variant === 'drawer' ? 'v4-drawer-backdrop' : 'v4-modal-backdrop';
  const basePanel = variant === 'drawer' ? 'v4-drawer' : 'v4-modal';

  const modalNode = (
    <div
      className={`${baseBackdrop} ${visible ? 'is-open' : ''} ${backdropClassName}`.trim()}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-hidden={!open}
      onMouseDown={(e) => {
        mouseDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && mouseDownOnBackdropRef.current && !busyRef.current) {
          onRequestCloseRef.current();
        }
        mouseDownOnBackdropRef.current = false;
      }}
    >
      <div
        ref={internalPanelRef}
        className={`${basePanel} ${visible ? 'is-open' : ''} ${panelClassName}`.trim()}
        tabIndex={-1}
        style={{ outline: 'none' }}
      >
        {children}
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}

/** 分段控件滑块测量 Hook：目标宽高直达设值，仅以 GPU translate3d 位移不触发逐帧布局过渡 */
export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string,
  layoutKey?: string
): { ready: boolean; style: CSSProperties } {
  const [geom, setGeom] = useState<{ ready: boolean; left: number; width: number; top: number; height: number }>({
    ready: false,
    left: 0,
    width: 0,
    top: 0,
    height: 0
  });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const getTarget = () => container.querySelector<HTMLElement>(`[data-segment-key="${activeKey}"]`);

    const measure = () => {
      const target = getTarget();
      if (!target || target.offsetWidth <= 0 || target.offsetHeight <= 0) {
        setGeom((prev) => (prev.ready ? { ...prev, ready: false } : prev));
        return;
      }
      const next = {
        ready: true,
        left: target.offsetLeft,
        top: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight
      };
      setGeom((prev) =>
        prev.ready === next.ready
        && prev.left === next.left
        && prev.top === next.top
        && prev.width === next.width
        && prev.height === next.height
          ? prev
          : next
      );
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    const activeEl = getTarget();
    if (activeEl) ro.observe(activeEl);
    return () => ro.disconnect();
  }, [containerRef, activeKey, layoutKey]);

  return {
    ready: geom.ready,
    style: geom.ready
      ? {
          width: `${geom.width}px`,
          height: `${geom.height}px`,
          transform: `translate3d(${geom.left}px, ${geom.top}px, 0)`
        }
      : { opacity: 0 }
  };
}
