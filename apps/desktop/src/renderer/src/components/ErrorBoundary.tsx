import { Component, type ErrorInfo, type ReactNode } from 'react';
import { HeartPulse, RefreshCw, ShieldCheck } from 'lucide-react';

export interface ErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * 渲染层根部防崩自愈边界。
 * 发生意外渲染异常时给出温和、平静的中文恢复引导，不暴露堆栈或个人健康内容。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    // 仅记录错误类型名称用于本机排障，不输出任何业务状态或健康文本。
    console.error('[ErrorBoundary] 界面渲染异常:', error.name);
  }

  private handleRecover = (): void => {
    this.setState({ hasError: false });
    this.props.onReset?.();
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="error-boundary-shell" role="alert">
        <section className="panel error-boundary-card">
          <div className="error-boundary-card__icon" aria-hidden="true">
            <HeartPulse size={28} />
          </div>
          <span className="eyebrow">页面显示恢复</span>
          <h1>刚才页面显示遇到了一点小问题</h1>
          <p>
            请放心，保存在这台电脑上的家庭健康档案、原始检查报告和个人记录都完好无损，没有任何资料丢失或外发。
          </p>
          <div className="info-callout compact">
            <ShieldCheck size={20} aria-hidden="true" />
            <div>
              <strong>本机档案完好保留</strong>
              <p>点击下方按钮即可恢复界面显示。如果正在后台整理报告，已保存的结果也会继续保留。</p>
            </div>
          </div>
          <div className="button-row error-boundary-card__actions">
            <button type="button" className="primary-button" onClick={this.handleRecover}>
              <RefreshCw size={18} aria-hidden="true" /> 恢复页面显示
            </button>
            <button type="button" className="secondary-button" onClick={this.handleReload}>
              重新加载应用窗口
            </button>
          </div>
        </section>
      </div>
    );
  }
}
