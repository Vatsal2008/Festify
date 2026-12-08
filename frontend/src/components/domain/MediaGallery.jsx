// components/domain/MediaGallery.jsx
// The visitor-facing media strip: video first, then photos.
//
// A YouTube item plays INLINE with YouTube's own controls — play/pause,
// the settings gear (quality, speed) and the captions button when the
// video has them. Those come from the standard embed, so the one thing
// this must not do is pass controls=0.
//
// Nothing loads from YouTube until the visitor taps play: the stage shows
// the video's thumbnail first, so no video starts by itself on a phone.
import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { ChevronDownIcon, XIcon, PlayIcon } from '@/components/icons/Icons';
import './domain.css';

export default function MediaGallery({ media = [], title }) {
  const [index, setIndex] = useState(0);
  const [lightbox, setLightbox] = useState(false);
  // The YouTube item the visitor has tapped to play, if any.
  const [playing, setPlaying] = useState(null);
  const stripRef = useRef(null);

  // Video first, photos after — the order the strip presents, not the
  // order they were uploaded in.
  const items = useMemo(() => {
    const usable = (media ?? []).filter((m) => m && (m.url || m.thumbnail));
    const rank = (m) => (m.kind === 'youtube' || m.kind === 'video' ? 0 : 1);
    return [...usable].sort((a, b) => rank(a) - rank(b));
  }, [media]);

  const count = items.length;
  const current = items[Math.min(index, Math.max(0, count - 1))];
  const isVideo = current?.kind === 'youtube' || current?.kind === 'video';

  const go = useCallback((next) => {
    if (!count) return;
    setIndex(((next % count) + count) % count);
  }, [count]);

  // Arrow keys move through the strip; Escape leaves the lightbox. A
  // slider only reachable by mouse is not a slider for everyone.
  const onKey = useCallback((e) => {
    if (e.key === 'Escape' && lightbox) { setLightbox(false); return; }
    if (e.key === 'ArrowRight') go(index + 1);
    if (e.key === 'ArrowLeft') go(index - 1);
  }, [index, go, lightbox]);

  useEffect(() => {
    document.body.style.overflow = lightbox ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [lightbox]);

  // Keep the active thumbnail in view as the slide changes.
  useEffect(() => {
    const el = stripRef.current?.children?.[index];
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }, [index]);

  if (!count) return null;

  return (
    <section className="gal" aria-label={title || 'Event media'} onKeyDown={onKey}>
      {/* No heading by default: a bare "Gallery" label above obvious
          photographs is a caption for something nobody needed named. */}
      {title && <h2 className="gal__title">{title}</h2>}

      <div className="gal__stage">
        {isVideo ? (
          current.kind === 'youtube' ? (
            playing === current.id ? (
              <iframe
                key={current.id}
                className="gal__media"
                // Played on the visitor's tap, so it starts without a second one.
                src={`${current.watch_embed_url}${current.watch_embed_url?.includes('?') ? '&' : '?'}autoplay=1`}
                title={current.alt_text || 'Event video'}
                // Everything YouTube's own chrome needs to be useful.
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
                allowFullScreen
                frameBorder="0"
              />
            ) : (
              <button
                type="button"
                className="gal__media gal__facade"
                onClick={() => setPlaying(current.id)}
                aria-label={current.alt_text ? `Play video: ${current.alt_text}` : 'Play video on YouTube'}
              >
                {current.thumbnail && <img src={current.thumbnail} alt="" className="gal__facade-img" />}
                <span className="gal__facade-scrim" aria-hidden="true" />
                <span className="gal__play" aria-hidden="true"><PlayIcon size={26} /></span>
                <span className="gal__facade-note">Tap to play · loads from YouTube</span>
              </button>
            )
          ) : (
            <video className="gal__media" src={current.url} controls playsInline preload="metadata" />
          )
        ) : (
          <button
            type="button"
            className="gal__media gal__media--photo"
            onClick={() => setLightbox(true)}
            aria-label={current.alt_text ? `Enlarge: ${current.alt_text}` : 'Enlarge photo'}
          >
            <img src={current.url} alt={current.alt_text || ''} />
          </button>
        )}

        {count > 1 && (
          <>
            <button type="button" className="gal__arrow gal__arrow--prev"
              onClick={() => go(index - 1)} aria-label="Previous">
              <ChevronDownIcon size={20} className="gal__chev gal__chev--prev" aria-hidden="true" />
            </button>
            <button type="button" className="gal__arrow gal__arrow--next"
              onClick={() => go(index + 1)} aria-label="Next">
              <ChevronDownIcon size={20} className="gal__chev gal__chev--next" aria-hidden="true" />
            </button>
          </>
        )}
      </div>

      {count > 1 && (
        <div className="gal__thumbs" ref={stripRef} role="tablist" aria-label="Choose media">
          {items.map((m, i) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={i === index}
              className={`gal__thumb ${i === index ? 'gal__thumb--on' : ''}`}
              onClick={() => go(i)}
              aria-label={m.alt_text || (m.kind === 'youtube' ? 'Video' : `Photo ${i + 1}`)}
            >
              <img src={m.kind === 'youtube' ? m.thumbnail : m.url} alt="" loading="lazy" />
              {(m.kind === 'youtube' || m.kind === 'video') && (
                <span className="gal__thumb-play" aria-hidden="true"><PlayIcon size={16} /></span>
              )}
            </button>
          ))}
        </div>
      )}

      {lightbox && !isVideo && (
        <div className="gal__lightbox" onClick={() => setLightbox(false)} role="dialog" aria-modal="true"
             aria-label={current.alt_text || 'Photo viewer'}>
          <button className="gal__close" onClick={() => setLightbox(false)} aria-label="Close viewer">
            <XIcon size={20} aria-hidden="true" />
          </button>
          <img src={current.url} alt={current.alt_text || ''} onClick={(e) => e.stopPropagation()} />
          <p className="gal__pos">{index + 1} of {count}</p>
        </div>
      )}
    </section>
  );
}
