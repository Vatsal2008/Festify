// components/ErrorBoundary.jsx
// A render error anywhere below this point would otherwise unmount the
// whole React tree and leave a blank white page with no explanation --
// which is exactly what a single undefined field did on the organizers
// table. This keeps the failure local and legible.
import { Component } from 'react';
import '@/components/primitives/Button.css';
import '@/components/primitives/primitives.css';

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Keep the stack in the console for debugging; the UI stays calm.
    console.error('Render error:', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div role="alert" className="render-error on-ink">
        <div className="render-error__inner">
          <span className="render-error__icon" aria-hidden="true">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v6M12 17h.01" />
            </svg>
          </span>
          <h1 className="render-error__title">This page hit a problem</h1>
          <p className="render-error__sub">
            Something on this screen failed to render. The rest of the app still works.
          </p>
          <code className="render-error__detail">
            {String(this.state.error?.message || this.state.error)}
          </code>
          <div className="render-error__actions">
            <button type="button" className="btn btn--primary" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => { window.location.href = '/'; }}>
              Go home
            </button>
          </div>
        </div>
      </div>
    );
  }
}
