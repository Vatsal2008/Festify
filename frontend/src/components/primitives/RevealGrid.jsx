// components/primitives/RevealGrid.jsx
// Was a staggered spring reveal. The festival look keeps motion for four
// moments only, so the grid now renders its children as they are. The
// API (children, className) is unchanged for every caller.
export default function RevealGrid({ children, className = '' }) {
  return <div className={className}>{children}</div>;
}
