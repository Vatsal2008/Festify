// lib/refundPolicy.js — refund policies as organizers pick them and
// buyers read them. Keep PRESETS in step with
// backend/app/services/refund_policy.py, which is what is enforced.

/** Cancelling at least `hours_before` hours ahead refunds `percent`. */
export const PRESETS = {
  standard: [
    { hours_before: 168, percent: 100 },
    { hours_before: 72, percent: 75 },
    { hours_before: 24, percent: 50 },
  ],
  flexible: [{ hours_before: 24, percent: 100 }],
  strict: [{ hours_before: 168, percent: 50 }],
  none: [],
};

export const DEFAULT_PRESET = 'standard';

export const POLICY_OPTIONS = [
  { value: 'standard', label: 'Standard', blurb: '100% up to 7 days before, then 75%, then 50% until a day before.' },
  { value: 'flexible', label: 'Flexible', blurb: '100% back until 24 hours before.' },
  { value: 'strict', label: 'Strict', blurb: '50% back until 7 days before, nothing after.' },
  { value: 'none', label: 'No refunds', blurb: 'Tickets are final.' },
  { value: 'custom', label: 'Custom', blurb: 'Set your own refund windows.' },
];

export const ORGANIZER_CANCEL_NOTE = 'If the organizer cancels the event, you get 100% back.';

/** The policy an event follows: its own, or the default for an event
 *  saved before policies existed. */
export function policyOf(event) {
  const p = event?.refund_policy;
  return p && Array.isArray(p.tiers) ? p : { preset: DEFAULT_PRESET, tiers: PRESETS[DEFAULT_PRESET] };
}

/** "7 days", "36 hours", "1 day". */
export function spanLabel(hours) {
  if (hours > 0 && hours % 24 === 0) {
    const d = hours / 24;
    return `${d} day${d === 1 ? '' : 's'}`;
  }
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/** One plain line per window, latest-cancel cut-off last:
 *  ["7+ days before: 100% back", ..., "Less than 1 day before: no refund"]. */
export function describeTiers(tiers) {
  const sorted = [...(tiers ?? [])].sort((a, b) => b.hours_before - a.hours_before);
  if (sorted.length === 0) return ['No refunds once you buy.'];
  const lines = sorted.map((t, i) => {
    const pct = `${t.percent}% back`;
    if (t.hours_before === 0) {
      return i === 0 ? `Any time before it starts: ${pct}` : `Until it starts: ${pct}`;
    }
    const from = spanLabel(t.hours_before);
    if (i === 0) return `${from} or more before: ${pct}`;
    return `${from} to ${spanLabel(sorted[i - 1].hours_before)} before: ${pct}`;
  });
  const last = sorted[sorted.length - 1];
  if (last.hours_before > 0) lines.push(`Less than ${spanLabel(last.hours_before)} before: no refund`);
  return lines;
}
