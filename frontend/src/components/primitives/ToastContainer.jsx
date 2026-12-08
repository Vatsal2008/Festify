// components/primitives/Toast.jsx + ToastContainer.jsx
import './Modal.css';
import { useUIStore } from '@/store/uiStore';

// A different mark per type, so colour is never the only signal.
const ICON_PATHS = {
  success: 'M5 12.5l4.5 4.5L19 7.5',
  error:   'M7 7l10 10M17 7L7 17',
  warning: 'M12 6.5v7M12 17.5h.01',
  info:    'M12 11v6.5M12 6.5h.01',
};

export function Toast({ id, type = 'info', message, onDismiss }) {
  return (
    <div className={`toast toast--${type}`} role="alert" aria-live="polite">
      <span className="toast__icon" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
          <path d={ICON_PATHS[type] ?? ICON_PATHS.info} />
        </svg>
      </span>
      <p className="toast__message">{message}</p>
      <button className="toast__close" onClick={() => onDismiss(id)} aria-label="Dismiss notification" type="button">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}

export default function ToastContainer() {
  const toasts = useUIStore((s) => s.toasts);
  const removeToast = useUIStore((s) => s.removeToast);
  if (!toasts.length) return null;
  return (
    <div className="toast-container" aria-live="polite" aria-atomic="false">
      {toasts.map((t) => (
        <Toast key={t.id} {...t} onDismiss={removeToast} />
      ))}
    </div>
  );
}
