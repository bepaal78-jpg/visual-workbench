import { Component, type ErrorInfo, type ReactNode } from 'react';

/** Keeps a whiteboard render error inside the whiteboard: the rest of the app keeps running. */
export class WhiteboardBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[whiteboard] render error', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-muted">
        <div className="font-medium text-fg">Das Whiteboard konnte nicht angezeigt werden.</div>
        <div className="max-w-[420px] break-words text-[12px]">{this.state.error.message}</div>
        <button
          type="button"
          className="inline-flex h-7 items-center rounded-[8px] bg-white/[0.12] px-3 text-[12px] font-medium text-fg transition-colors active:scale-[0.97] hover:bg-white/[0.17]"
          onClick={() => this.setState({ error: null })}
        >
          Erneut versuchen
        </button>
      </div>
    );
  }
}
