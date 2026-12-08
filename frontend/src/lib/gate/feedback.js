// lib/gate/feedback.js — a sound and a buzz for each verdict, so the
// person at the gate doesn't have to read the screen in a loud queue.
let ctx;

function tone(freq, start, duration, type = 'sine') {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, ctx.currentTime + start);
  gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + duration);
  osc.connect(gain).connect(ctx.destination);
  osc.start(ctx.currentTime + start);
  osc.stop(ctx.currentTime + start + duration + 0.02);
}

// As on the gate results board. A tone covers more than one result
// (warn: already scanned or not checked; bad: blocked or invalid), so
// each plays the board's pattern for the first of those.
const PATTERNS = {
  // Admitted: one bright ding, one 80 ms tap.
  ok: { tones: [[1320, 0, 0.3]], vibrate: [80] },
  // Already scanned: two short low beeps, two 120 ms pulses.
  warn: { tones: [[440, 0, 0.12], [440, 0.2, 0.12]], vibrate: [120, 100, 120] },
  // Blocked: one long low buzz (600 ms), one 400 ms buzz.
  bad: { tones: [[150, 0, 0.6, 'square']], vibrate: [400] },
};

export function signal(tone_, { sound = true } = {}) {
  const p = PATTERNS[tone_];
  if (!p) return;
  if (navigator.vibrate) navigator.vibrate(p.vibrate);
  if (!sound) return;
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    p.tones.forEach(([f, s, d, type]) => tone(f, s, d, type));
  } catch {
    /* no audio on this device: the colour and the buzz still work */
  }
}
