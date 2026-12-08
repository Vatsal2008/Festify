// pages/discovery/HomeIntro.jsx
// The home page's opening: the wordmark pops in where the headline sits,
// flies up into its place in the header, then the headline types itself.
import { Fragment, forwardRef, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const TITLE = [
  { text: 'Your next fest ' },
  { text: 'starts here.', em: true },
];
const TITLE_TEXT = TITLE.map((p) => p.text).join('');
const TYPE_MS = 55;
// A beat after "fest ", before the pink half.
const PAUSE_AT = TITLE[0].text.length;
const PAUSE_MS = 240;

// Once per page load: coming back to Discover from another page shows
// the finished hero straight away.
let played = false;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shouldPlay() {
  if (played || typeof window === 'undefined') return false;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Runs the intro. `phase` goes logo → fly → type → done ('done' at once
 * when the intro is skipped); `typed` is how many title characters show.
 */
export function useHomeIntro() {
  const [phase, setPhase] = useState(() => (shouldPlay() ? 'logo' : 'done'));
  const [typed, setTyped] = useState(0);
  const logoRef = useRef(null);
  const titleRef = useRef(null);
  const animate = phase !== 'done';

  // Before the first paint: hide the header wordmark (the flying one lands
  // on it) and put the big one where the headline will be typed.
  useLayoutEffect(() => {
    if (!animate) return undefined;
    const root = document.documentElement;
    root.classList.add('intro-logo-pending');
    const logo = logoRef.current;
    const title = titleRef.current?.getBoundingClientRect();
    if (logo && title) {
      // Page coordinates, not screen ones: arriving from a scrolled page,
      // the app scrolls to the top right after this, and the logo has to
      // move with the headline.
      logo.style.left = `${title.left + window.scrollX}px`;
      logo.style.top = `${title.top + window.scrollY}px`;
    }
    return () => root.classList.remove('intro-logo-pending');
    // Mount only: the overlay is placed once.
  }, []);

  useEffect(() => {
    if (!animate) return undefined;
    played = true;
    let cancelled = false;
    let seen = false;
    const running = [];
    const root = document.documentElement;

    // Scrolling down during the logo part slides the header off, leaving
    // nothing to land on: skip to the finished hero. Scrolling up (the
    // app's smooth return to the top after a page change) is fine.
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const down = y > lastY;
      lastY = y;
      if (!down || y < 40) return;
      cancelled = true;
      running.forEach((a) => a.cancel());
      root.classList.remove('intro-logo-pending');
      window.removeEventListener('scroll', onScroll);
      setPhase('done');
    };
    window.addEventListener('scroll', onScroll, { passive: true });

    const run = async () => {
      const logo = logoRef.current;
      if (!logo) return;

      const pop = logo.animate(
        [
          { opacity: 0, transform: 'scale(.3) rotate(-6deg)' },
          { opacity: 1, transform: 'scale(1.08) rotate(1deg)', offset: 0.65 },
          { opacity: 1, transform: 'scale(1) rotate(0deg)' },
        ],
        { duration: 700, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' },
      );
      running.push(pop);
      await pop.finished;
      seen = true;
      await wait(380);
      if (cancelled) return;

      setPhase('fly');
      const target = document.querySelector('.top-nav__logo');
      const from = logo.getBoundingClientRect();
      const to = target?.getBoundingClientRect();
      const fly = to && to.width
        ? logo.animate(
          [
            { transform: 'none' },
            {
              transform: `translate(${to.left + to.width / 2 - (from.left + from.width / 2)}px, ${
                to.top + to.height / 2 - (from.top + from.height / 2)}px) scale(${to.width / from.width})`,
            },
          ],
          { duration: 760, easing: 'cubic-bezier(.65,0,.35,1)', fill: 'forwards' },
        )
        // No header wordmark to land on: just fade out.
        : logo.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: 'forwards' });
      running.push(fly);
      await fly.finished;
      if (cancelled) return;

      window.removeEventListener('scroll', onScroll);
      root.classList.remove('intro-logo-pending');
      setPhase('type');
      for (let i = 1; i <= TITLE_TEXT.length; i += 1) {
        await wait(i === PAUSE_AT + 1 ? PAUSE_MS : TYPE_MS);
        if (cancelled) return;
        setTyped(i);
      }
      await wait(500);
      if (cancelled) return;
      setPhase('done');
    };

    // A cancelled animation rejects its `finished` promise: that is the
    // unmount path, nothing to report.
    run().catch(() => {});

    return () => {
      cancelled = true;
      window.removeEventListener('scroll', onScroll);
      running.forEach((a) => a.cancel());
      root.classList.remove('intro-logo-pending');
      // Gone before the logo even showed (or React's dev double mount):
      // let the next visit play it.
      if (!seen) played = false;
    };
  }, []);

  return { phase, typed, logoRef, titleRef };
}

/** The big wordmark, above everything while it pops and flies. */
export const IntroLogo = forwardRef(function IntroLogo(_props, ref) {
  return createPortal(
    <div ref={ref} className="home-intro-logo" aria-hidden="true">
      festify<span>.</span>
    </div>,
    document.body,
  );
});

/**
 * The headline. While typing, every character is already laid out (the
 * untyped ones hidden), so the line breaks never shift; screen readers
 * get the whole sentence once.
 */
export function HeroTitle({ phase, typed }) {
  if (phase === 'done') {
    return <>{TITLE[0].text}<em>{TITLE[1].text}</em></>;
  }
  // The caret is drawn by the last typed letter itself (before the first
  // one while nothing is typed): a caret element of its own would jump to
  // the next line at every wrap point.
  const caretAt = phase === 'type' ? Math.max(typed - 1, 0) : -1;
  const caretClass = typed === 0 ? 'has-caret-start' : 'has-caret';
  let index = 0;
  return (
    <>
      <span className="visually-hidden">{TITLE_TEXT}</span>
      <span aria-hidden="true">
        {TITLE.map((part) => {
          const chars = [...part.text].map((ch) => {
            const i = index;
            index += 1;
            const cls = [i < typed ? '' : 'is-untyped', i === caretAt ? caretClass : '']
              .filter(Boolean).join(' ');
            return <span key={i} className={cls || undefined}>{ch}</span>;
          });
          return part.em
            ? <em key={part.text}>{chars}</em>
            : <Fragment key={part.text}>{chars}</Fragment>;
        })}
      </span>
    </>
  );
}
