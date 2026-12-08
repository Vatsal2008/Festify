// components/primitives/Modal.jsx
import { useEffect, useRef } from 'react';
import './Modal.css';

export default function Modal({
  isOpen, onClose, title, children, footer,
  size = 'md', closeOnOverlayClick = true, closeOnEsc = true,
  tone = 'paper', // 'paper' | 'ink' -- look only
}) {
  const panelRef = useRef(null);
  const previousFocusRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement;
    // Focus first focusable element
    const focusable = panelRef.current?.querySelector('button,input,select,textarea,[href],[tabindex]:not([tabindex="-1"])');
    setTimeout(() => focusable?.focus(), 50);
    // Lock body scroll
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
      previousFocusRef.current?.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!closeOnEsc) return;
    const handler = (e) => { if (e.key === 'Escape' && isOpen) onClose(); };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isOpen, onClose, closeOnEsc]);

  if (!isOpen) return null;

  return (
    <div className="modal-overlay" onClick={closeOnOverlayClick ? onClose : undefined} role="presentation">
      <div
        ref={panelRef}
        className={`modal-panel modal-panel--${size}${tone === 'ink' ? ' modal-panel--ink' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? 'modal-title' : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="modal-handle" aria-hidden="true" />
        <div className="modal-header">
          {title && <h2 id="modal-title" className="modal-title">{title}</h2>}
          <button className="modal-close" onClick={onClose} aria-label="Close modal" type="button">
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
