// ─────────────────────────────────────────────────────────────
// edit.js — the edit-style reel, from a queued deck.
//
// The four series (למה זה זז?, מיתוס או אמת, מה אם השקעת…, מילה אחת)
// are written once a week, by hand or by the weekly producer, and
// stored as rows in agent.queue. Nothing here composes: a deck says
// exactly which words and which numbers appear, and this file only
// sets them in motion — every frame is a screenshot of edit/reel.html
// at a known time, so the same deck always renders the same film.
// ─────────────────────────────────────────────────────────────
import { chromium } from 'playwright';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const run = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const PAGE = pathToFileURL(join(HERE, 'edit', 'reel.html')).href;
const RON = pathToFileURL(join(HERE, 'assets', 'ron', '01-classic-point-right.png')).href;
export const FPS = 30;
/** Breath after a spoken line before the cut. */
const PAD = Number(process.env.EDIT_SAY_PAD_SEC || 0.45);
const BED_UNDER = Number(process.env.EDIT_BED_UNDER || 0.2);
const BED_ALONE = Number(process.env.EDIT_BED_ALONE || 0.8);

/** What a deck must be before a minute of rendering is spent on it. */
export function checkDeck(deck) {
  const bad = [];
  if (!deck?.series) bad.push('no series');
  if (!Array.isArray(deck?.scenes) || deck.scenes.length < 3) bad.push('fewer than three scenes');
  for (const [i, s] of (deck?.scenes ?? []).entries()) {
    if (!Array.isArray(s.items) || !s.items.length) { bad.push(`scene ${i + 1} is empty`); continue; }
    for (const it of s.items) {
      // A line longer than this wraps past the safe area at its size.
      const max = it.size === 's' ? 9 : it.size === 'xl' ? 5 : it.size === 'big' ? 1 : 7;
      if (it.l && it.l.split(/\s+/).length > max) bad.push(`scene ${i + 1}: "${it.l}" is over ${max} words`);
      if (it.n != null && !Number.isFinite(Number(it.n))) bad.push(`scene ${i + 1}: number ${it.n}`);
    }
  }
  return bad;
}

/** The lines the narrator reads, one per scene ('' = silent scene). */
export const sayLines = deck => deck.scenes.map(s => s.say ?? '');

/** Hold each spoken scene for its sentence. */
export function withVoice(deck, secs) {
  return { ...deck, scenes: deck.scenes.map((s, i) => (secs?.[i] ? { ...s, minDur: secs[i] + PAD + 0.1 } : s)) };
}

async function open(deck) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  await page.goto(PAGE + '#' + encodeURIComponent(JSON.stringify({ ...deck, ron: RON })), { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const total = await page.evaluate(() => window.TOTAL);
  const starts = await page.evaluate(() => window.STARTS);
  return { browser, page, total, starts };
}

/** Every frame of the film, as JPEGs in `dir`. */
export async function renderEdit(deck, dir) {
  mkdirSync(dir, { recursive: true });
  const { browser, page, total, starts } = await open(deck);
  const n = Math.round(total * FPS);
  try {
    for (let f = 0; f < n; f++) {
      await page.evaluate(t => window.setT(t), f / FPS);
      await page.screenshot({ path: join(dir, `${String(f).padStart(4, '0')}.jpg`), type: 'jpeg', quality: 92 });
    }
  } finally { await browser.close(); }
  return { pattern: join(dir, '%04d.jpg'), n, total, starts };
}

/** One finished frame: a story board, or a cover. */
export async function renderStill(deck, file, at = null) {
  const { browser, page, total } = await open({ ...deck, still: at == null });
  try {
    await page.evaluate(t => window.setT(t), at ?? total - 0.02);
    await page.screenshot({ path: file, type: 'jpeg', quality: 93 });
  } finally { await browser.close(); }
  return file;
}

/** frames (+ bed, + voice) -> mp4, 1080x1920, H.264/AAC. */
export async function buildEdit(film, out, { audio = null, voices = null } = {}) {
  const total = film.total, spoken = (voices ?? []).filter(Boolean);
  const args = ['-v', 'error', '-y', '-framerate', String(FPS), '-i', film.pattern];
  if (audio) args.push('-stream_loop', '-1', '-i', audio);
  else args.push('-f', 'lavfi', '-t', String(total + 1), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  const vi = [];
  (voices ?? []).forEach((v, i) => { if (!v) return; vi.push({ input: 2 + vi.length, at: film.starts[i] + 0.12 }); args.push('-i', v); });
  let chain = `[1:a]volume=${spoken.length ? BED_UNDER : BED_ALONE},atrim=0:${total.toFixed(3)},`
    + `afade=t=out:st=${Math.max(0, total - 0.8).toFixed(3)}:d=0.8,asetpts=N/SR/TB[bed];`;
  if (!vi.length) chain += '[bed]anull[a]';
  else {
    for (const [k, v] of vi.entries()) { const ms = Math.round(v.at * 1000); chain += `[${v.input}:a]aresample=44100,adelay=${ms}|${ms},volume=1.6[s${k}];`; }
    chain += `${['[bed]', ...vi.map((_, k) => `[s${k}]`)].join('')}amix=inputs=${vi.length + 1}:duration=first:normalize=0,alimiter=limit=0.95[a]`;
  }
  args.push('-filter_complex', chain, '-map', '0:v', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2', '-movflags', '+faststart', '-t', total.toFixed(3), out);
  await run('ffmpeg', args, { maxBuffer: 1 << 26 });
  return { out, seconds: Number(total.toFixed(1)), scenes: film.starts.length,
    audio: audio ? (spoken.length ? `bed+voice x${spoken.length}` : 'bed') : (spoken.length ? `voice x${spoken.length}` : 'silent') };
}
