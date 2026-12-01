// Prints what a first visit to "/" has to download, from the production build.
//
//   npm run build && node scripts/measure-bundle.mjs
//
// "Initial" = the scripts and stylesheets index.html references (the entry
// chunk plus the shared chunks it preloads). Everything else is loaded on
// demand when its route is visited.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
const initial = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);

const size = (file) => {
  const bytes = fs.readFileSync(path.join(dist, file));
  return { raw: bytes.length, gzip: zlib.gzipSync(bytes, { level: 9 }).length };
};
const kb = (n) => `${(n / 1024).toFixed(1)} kB`;

let js = { raw: 0, gzip: 0 };
let css = { raw: 0, gzip: 0 };
for (const f of initial) {
  const s = size(f);
  const bucket = f.endsWith('.css') ? css : js;
  bucket.raw += s.raw;
  bucket.gzip += s.gzip;
}
console.log(`Initial JS   ${kb(js.raw).padStart(10)} raw   ${kb(js.gzip).padStart(9)} gzip   (${initial.filter((f) => f.endsWith('.js')).length} files)`);
console.log(`Initial CSS  ${kb(css.raw).padStart(10)} raw   ${kb(css.gzip).padStart(9)} gzip`);

const all = fs.readdirSync(path.join(dist, 'assets')).filter((f) => f.endsWith('.js'));
const deferred = all.map((f) => `/assets/${f}`).filter((f) => !initial.includes(f));
const total = deferred.reduce((n, f) => n + size(f).raw, 0);
console.log(`Deferred JS  ${kb(total).padStart(10)} raw   in ${deferred.length} route/vendor chunks, loaded only when visited`);
