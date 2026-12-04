// lib/gate/feedback.js — a sound and a buzz for each verdict, so the
// person at the gate doesn't have to read the screen in a loud queue.
let ctx;

function tone(freq, start, duration) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, ctx.currentTime + start);
  gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + duration);
  osc.connect(gain).connect(ctx.destination);
  osc.start(ctx.currentTime + start);
  osc.stop(ctx.currentTime + start + duration + 0.02);
}

const PATTERNS = {
  ok: { tones: [[880, 0, 0.12], [1320, 0.12, 0.14]], vibrate: [60] },
  warn: { tones: [[520, 0, 0.14], [520, 0.22, 0.14]], vibrate: [80, 80, 80] },
  bad: { tones: [[220, 0, 0.4]], vibrate: [250, 100, 250] },
};

export function signal(tone_, { sound = true } = {}) {
  const p = PATTERNS[tone_];
  if (!p) return;
  if (navigator.vibrate) navigator.vibrate(p.vibrate);
  if (!sound) return;
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    p.tones.forEach(([f, s, d]) => tone(f, s, d));
  } catch {
    /* no audio on this device: the colour and the buzz still work */
  }
}
