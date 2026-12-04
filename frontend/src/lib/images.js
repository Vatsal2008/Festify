// lib/images.js — srcset for cover images, so a phone doesn't download a
// 1600px-wide photo to fill a 375px card.
//
// Unsplash (the fallback covers) resizes by URL. Supabase Storage only
// does with image transformations, a paid-plan feature: set
// VITE_SUPABASE_IMAGE_TRANSFORMS=true once it is on. Until then uploaded
// covers are served as uploaded.
const WIDTHS = [400, 800, 1200];
const SUPABASE_TRANSFORMS = import.meta.env.VITE_SUPABASE_IMAGE_TRANSFORMS === 'true';

/** { src, srcSet?, sizes? } to spread onto an <img>. */
export function responsiveImage(url, sizes) {
  if (!url) return { src: url };
  let at = null;
  try {
    const u = new URL(url);
    if (u.hostname === 'images.unsplash.com') {
      at = (w) => {
        const x = new URL(url);
        x.searchParams.set('w', String(w));
        return x.toString();
      };
    } else if (SUPABASE_TRANSFORMS && u.pathname.includes('/storage/v1/object/public/')) {
      const base = url.replace('/storage/v1/object/public/', '/storage/v1/render/image/public/');
      at = (w) => `${base}${base.includes('?') ? '&' : '?'}width=${w}&quality=75`;
    }
  } catch {
    /* not an absolute URL: serve as is */
  }
  if (!at) return { src: url };
  return { src: at(800), srcSet: WIDTHS.map((w) => `${at(w)} ${w}w`).join(', '), sizes };
}

export const CARD_SIZES = '(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 400px';
