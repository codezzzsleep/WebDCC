import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** 出错时显示的内容；默认是一行提示 */
  fallback?: ReactNode;
  label?: string;
  /** Clear a captured render error when the represented route or session changes. */
  resetKey?: string | number;
}

interface State {
  failed: boolean;
  resetKey?: string | number;
}

/** 局部错误边界（SPEC-M8 F2）：一处渲染失败不能拖垮整个界面 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[webdcc] ${this.props.label ?? 'render'} failed:`, error.message, info.componentStack?.slice(0, 400));
  }

  override render(): ReactNode {
    if (this.state.failed) return this.props.fallback ?? <div className="render-fallback"><span>这条内容无法显示</span><button type="button" className="link-button" onClick={() => this.setState({ failed: false })}>重试</button></div>;
    return this.props.children;
  }
}
