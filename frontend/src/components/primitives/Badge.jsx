// components/primitives/Badge.jsx
import './Badge.css';

export default function Badge({ children, variant = 'default', size = 'md', className = '' }) {
  return (
    <span className={`badge badge--${variant} badge--${size} ${className}`}>
      {variant === 'state-ongoing' && <span className="live-chip__dot fx-pulse" aria-hidden="true" />}
      {children}
    </span>
  );
}
