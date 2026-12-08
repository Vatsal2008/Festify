// lib/otpErrors.js — one wording for every emailed-code flow.
//
// The API tells failures apart by `code`; each needs a different next
// step, so each gets its own message instead of one red sentence:
//   email_unavailable  the email didn't go out          → wait, then resend
//   rate_limited       too many requests                → wait retry_after
//   otp_expired        code too old (or never sent)     → send a new one
//   otp_wrong          typo                             → try again (n left)
//   otp_locked         too many wrong tries             → send a new one
import { useEffect, useState } from 'react';
import { errorInfo } from '@/lib/api/client';

export function waitText(seconds) {
  if (!seconds) return 'a moment';
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const m = Math.ceil(seconds / 60);
  return `${m} minute${m === 1 ? '' : 's'}`;
}

/**
 * { kind, title, message, cooldown?, needsNewCode? }
 * cooldown: seconds before sending again is worth trying.
 */
export function describeOtpError(err, fallback = 'Something went wrong. Please try again.') {
  const info = errorInfo(err, fallback);
  switch (info.code) {
    case 'email_unavailable':
      return {
        kind: 'email_unavailable',
        title: "We couldn't send the email",
        message: `Our email service didn't accept it just now. Nothing is wrong with your address. Try again in ${waitText(info.retryAfter || 60)}.`,
        cooldown: info.retryAfter || 60,
      };
    case 'rate_limited':
      return {
        kind: 'rate_limited',
        title: 'Too many attempts',
        message: `For your account's safety, wait ${waitText(info.retryAfter)} before trying again.`,
        cooldown: info.retryAfter || 60,
      };
    case 'otp_expired':
      return {
        kind: 'otp_expired',
        title: 'That code has expired',
        message: 'Codes last 10 minutes. Send a new one and use the latest email.',
        needsNewCode: true,
      };
    case 'otp_locked':
      return {
        kind: 'otp_locked',
        title: 'Too many wrong codes',
        message: 'That code is no longer accepted. Send a new one.',
        needsNewCode: true,
        cooldown: info.retryAfter,
      };
    case 'otp_wrong':
      return {
        kind: 'otp_wrong',
        title: "That code isn't right",
        message: info.attemptsLeft != null
          ? `Check the digits and try again. ${info.attemptsLeft} attempt${info.attemptsLeft === 1 ? '' : 's'} left.`
          : 'Check the digits and try again.',
      };
    default:
      return { kind: 'other', title: null, message: info.message };
  }
}

/** [secondsLeft, start(seconds)] — counts down once a second. */
export function useCooldown() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (seconds <= 0) return undefined;
    const t = setTimeout(() => setSeconds((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [seconds]);
  return [seconds, (n) => setSeconds(Math.max(0, Math.ceil(Number(n) || 0)))];
}
