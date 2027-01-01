import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t } from '../i18n';

export interface ErrorBoundaryProps {
  children: ReactNode;
  scope?: 'root' | 'panel' | 'modal';
  onError?: (error: Error, info: ErrorInfo) => void;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(`[ErrorBoundary:${this.props.scope ?? 'panel'}]`, error, info.componentStack);
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const scope = this.props.scope ?? 'panel';

    return (
      <div
        role="alert"
        data-testid={`error-boundary-${scope}`}
        className={`error-boundary error-boundary--${scope}`}
        style={{
          padding: scope === 'root' ? '2rem' : '1rem',
          margin: scope === 'root' ? '2rem auto' : '0.5rem',
          maxWidth: scope === 'root' ? '32rem' : undefined,
          borderRadius: '8px',
          border: '1px solid rgba(239, 68, 68, 0.45)',
          background: 'rgba(127, 29, 29, 0.16)',
          color: 'inherit'
        }}
      >
        <h2 style={{ margin: '0 0 0.5rem', fontSize: scope === 'root' ? '1.15rem' : '0.95rem' }}>
          {scope === 'root' ? t('errorBoundary.rootTitle') : t('errorBoundary.panelTitle')}
        </h2>
        <p style={{ margin: '0 0 0.75rem', fontSize: '0.875rem', opacity: 0.9 }}>
          {t('errorBoundary.description')}
        </p>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" onClick={this.handleRetry}>
            {t('errorBoundary.retry')}
          </button>
          {scope === 'root' ? (
            <button type="button" onClick={() => window.location.reload()}>
              {t('errorBoundary.reload')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }
}
