import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

/** Root error boundary so an unexpected React exception never leaves a blank/white window. */
export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[workbench] uncaught UI error', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        className="flex h-full min-h-screen w-full flex-col items-center justify-center gap-3 px-6 text-center"
        style={{ background: '#000', color: '#f0f2f5' }}
      >
        <div className="text-[15px] font-semibold">Unerwarteter Darstellungsfehler</div>
        <div className="max-w-lg break-words text-[12px] text-[#9ca3af]">{this.state.error.message}</div>
        <div className="mt-1 flex items-center gap-2">
          <button
            type="button"
            className="inline-flex h-8 items-center rounded-[8px] bg-white/[0.12] px-3.5 text-[12px] font-medium text-white hover:bg-white/[0.18]"
            onClick={() => this.setState({ error: null })}
          >
            Erneut versuchen
          </button>
          <button
            type="button"
            className="inline-flex h-8 items-center rounded-[8px] border border-white/[0.12] px-3.5 text-[12px] font-medium text-[#d1d5db] hover:bg-white/[0.06]"
            onClick={() => window.location.reload()}
          >
            Neu laden
          </button>
        </div>
      </div>
    );
  }
}
