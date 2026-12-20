// ─────────────────────────────────────────────────────────────
// run.js — one window, end to end.
//   pick -> compose -> render -> upload -> publish -> record
//
// Safe to run repeatedly and safe to run anywhere: all state lives in
// Postgres, so a GitHub Actions runner that keeps nothing between
// invocations behaves exactly like a long-lived machine.
//
//   node src/run.js --ingest                      pull new messages first
//   node src/run.js --dry                         everything but publish
//   node src/run.js --dry --window=2026-08-26T08:00
// ─────────────────────────────────────────────────────────────
import { existsSync } from 'fs';
import { join, basename } from 'path';
import 'dotenv/config';
import {
  putMessages, messagesIn, messagesInAll, oldestUnconsumedBefore, markConsumed,
  storyMessagesIn, oldestUnstoriedBefore, markStoried, storiesToday, retireStories, unretireStoriesSince,
  setPublished, publishedSince, putInsight, performanceBy,
  lastStoryAt, reelsToday, lastReelAt,
  upsertWindow, setWindow, getWindow, postsToday, lastPostAt, recentOutcomes, clearFailed,
  putClaims, bestHit, markClaimShown, claimScore, claimRecord, settledForecasts, settledForecastsAll, analystPostsSince, callbacksToday, publishedMessages,
  provenSince, markClaimsPosted, callbackPostsToday, provenForReel, markClaimReeled,
  provenLately,
  logRun, getState, setState, getToken, setToken, close, putPrices, closesFor,
} from './db.js';
import { composeEvening, composeStories, composeWeekReel, composeWhyReel, composeProofReel, composeAcademy, HEAT, windowOf, WIN } from './compose.js';
import { composeCallback, composeCallbackPost, rankRecord } from './proof.js';
import { headlineOf } from './story.js';
import { chartSymbolFor } from './chart.js';
import { pickTemplate, pickStoryTemplate, remember, byId } from './templates.js';
import { renderDeck } from './render.js';
import { connect, alert, deliver } from './tg.js';

const DRY = process.argv.includes('--dry') || process.env.DRY_RUN === '1';
// Two tracks over the same channel. A digest summarises the hours
// since the last one; stories tell the last hour as it happened. They
// read the same messages through separate cursors, so neither one
// starves the other.
const STORIES = process.argv.includes('--stories') || process.env.MODE === 'stories';
const INSIGHTS = process.argv.includes('--insights') || process.env.MODE === 'insights';
const REEL = process.argv.includes('--reel') || process.env.MODE === 'reel';
// The fourth track. Not a news track at all: it reads what the account
// already published and asks the market whether it was right.
const CALLBACK = process.argv.includes('--callback') || process.env.MODE === 'callback';
// The sixth: Ron's academy, three lessons a week, in order.
const ACADEMY = process.argv.includes('--academy') || process.env.MODE === 'academy';
// The edit-style reels, written a week ahead and queued in agent.queue.
const EDIT = process.argv.includes('--edit') || process.env.MODE === 'edit';
// The fifth: once a week, what the investment banks said, with their
// names on it. Attributed third-party views, never our recommendation.

// Scheduled ticks render for review only; publishing needs a person.
const REVIEW = process.env.REVIEW === '1';
// The card rollout (Nov 2026): until REVIEW_UNTIL (a local date,
// YYYY-MM-DD), the evening carousel and the stories render, go to the
// owner on Telegram, and publish nothing. Live from that date on.
const localDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.TZ || 'Asia/Jerusalem' }).format(new Date());
const reviewing = () => REVIEW || (!!process.env.REVIEW_UNTIL && localDate() < process.env.REVIEW_UNTIL);

/** Review renders go to the owner's Telegram, so "look at it" needs no GitHub. */
async function sendForReview(files, caption) {
  let c = null;
  try {
    c = await connect(); await c.connect();
    for (const [i, f] of files.entries()) await deliver(c, f, i === 0 ? String(caption ?? '').slice(0, 1000) : '');
    say(`review: sent ${files.length} render(s) to Telegram`);
  } catch (e) { say(`review: telegram send failed — ${e.message}`); }
  finally { if (c) { try { await c.disconnect(); } catch {} try { await c.destroy(); } catch {} } }
}
// Telling an hour late, on purpose.
//
// The story track drops any hour it did not tell at the time — that
// is the design, and it is right: a story is about the hour it
// belongs to. But when the track itself was the thing that broke, the
// day's news was never told at all, and dropping it a second time
// just to honour a rule about timeliness serves nobody. Catch-up is
// therefore explicit and never scheduled: it reaches back to this
// morning, not into last week, and every board it makes is stamped
// with the hour it is ABOUT rather than announcing itself as "now".
const CATCHUP = process.env.CATCHUP === '1';
let recovered = false;   // the catch-up recovers once, not once per window

/** Local midnight, in unix seconds — the floor a catch-up reaches to. */
function dayStart() {
  const tz = process.env.TZ || 'Asia/Jerusalem';
  const [d, m, y] = new Intl.DateTimeFormat('en-GB', { timeZone: tz,
    day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date()).split('/');
  // Midnight local, found by asking what UTC instant wears that wall clock.
  const guess = Date.parse(`${y}-${m}-${d}T00:00:00Z`) / 1000;
  const offMin = (guess - Math.floor(Date.parse(
    new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' })
      .format(new Date(guess * 1000)).replace(' ', 'T') + 'Z') / 1000));
  return guess + offMin;
}
/** The local wall clock as YYYY-MM-DDTHH — a key that is unique per hour. */
function stampKey(at = Math.floor(Date.now() / 1000)) {
  const tz = process.env.TZ || 'Asia/Jerusalem';
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
    .formatToParts(new Date(at * 1000))
    .reduce((a, x) => (a[x.type] = x.value, a), {});
  return `${p.year}-${p.month}-${p.day}T${p.hour}`;
}

/** The local hour, as a number. Every schedule gate reads this. */
const localHour = () => Number(new Intl.DateTimeFormat('en-GB',
  { timeZone: process.env.TZ || 'Asia/Jerusalem', hour: '2-digit', hour12: false })
  .format(new Date()));

/** 'Sun' … 'Sat', in Israel — the scoreboard reel's one slot a week. */
const localDayName = () => new Intl.DateTimeFormat('en-GB',
  { timeZone: process.env.TZ || 'Asia/Jerusalem', weekday: 'short' })
  .format(new Date());

const TZ = process.env.TZ || 'Asia/Jerusalem';

const CARRY_KEY = 'tape-carry';
// One shared memory across BOTH tracks. Separate lists would let an
// hour's stories and the digest that follows them land on the same
// template, which is exactly the repetition the rotation exists to
// prevent — the two appear side by side on the profile.
const TPL_KEY = 'template-recent';
// Boards told since the last Telegram card. A set is two or three
// boards, so "every sixth" only means anything if the count survives
// between runs.
const TALLY_KEY = 'story-tally';
// The source channel's numeric identity, kept so a rename of its
// @username cannot cut the agent off from it again.
const PEER_KEY = 'tg-peer';

/**
 * The next look, and the promise not to reuse it.
 *
 * Seeded from the window key so a replay reproduces the deck it
 * replayed instead of inventing a new one.
 */
async function nextTemplate(key) {
  const recent = (await getState(TPL_KEY)) ?? [];
  const seed = [...key].reduce((a, c) => a + c.charCodeAt(0), 0);
  const t = pickTemplate(recent, seed);
  return { t, recent };
}
const keepTemplate = (recent, id) => setState(TPL_KEY, remember(recent, id));

// Stories rotate on their own memory. Sharing the posts' list would
// have been quietly wrong once the two stopped drawing from the same
// pool: a story template is a LAYOUT, a post template is an opening
// plus two grounds, and the ids do not overlap — one shared "recent"
// would have let a post exclude a story it has nothing to do with.
const STORY_TPL_KEY = 'story-template-recent';
async function nextStoryTemplate(key) {
  const recent = (await getState(STORY_TPL_KEY)) ?? [];
  const seed = [...key].reduce((a, c) => a + c.charCodeAt(0), 0);
  return { t: pickStoryTemplate(recent, seed), recent };
}
const keepStoryTemplate = (recent, id) => setState(STORY_TPL_KEY, remember(recent, id));
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// A stray rejection must never take the run down mid-publish.
//
// gramJS's update loop outlives the ingest that started it and throws
// TIMEOUT into the void about forty seconds later. Node's default is
// to treat that as fatal, so on 30 Aug it killed the process between
// story 2 and story 3 — two boards on Instagram, the third never
// built, and no row written to say any of it had happened.
//
// Every real failure path below is awaited and recorded. Nothing that
// reaches here is load-bearing, so it is logged and stepped over.
process.on('unhandledRejection', e => {
  say('unhandled rejection ignored:', e?.message ?? e);
});

// ── rails ────────────────────────────────────────────────────
async function blocked({ stories = false, reel = false } = {}) {
  const ks = process.env.KILL_SWITCH || './PAUSED';
  if (existsSync(ks)) return `kill switch present (${ks})`;

  const hour = Number(new Intl.DateTimeFormat('en-GB',
    { timeZone: process.env.TZ || 'Asia/Jerusalem', hour: '2-digit', hour12: false })
    .format(new Date()));
  const from = Number(process.env.ACTIVE_FROM_HOUR ?? 7);
  const to = Number(process.env.ACTIVE_TO_HOUR ?? 24);
  if (hour < from || hour >= to) return `outside active hours (${hour}:00, active ${from}-${to})`;

  // The post-rate rails are about POSTS. A story is a different thing
  // on a different clock — three of them at :16 must not be silenced
  // because a digest went out at 15:31, and they have their own cap
  // inside runStories(). A reel is a third thing again, on a clock of
  // hours rather than minutes, with its rails inside runReel(). The
  // kill switch, the active hours and the failure latch apply to all
  // three.
  if (!stories && !reel) {
    const cap = Number(process.env.MAX_POSTS_PER_DAY || 12);
    const n = await postsToday();
    if (n >= cap) return `daily cap reached (${n}/${cap})`;

    const gap = Number(process.env.MIN_MINUTES_BETWEEN_POSTS || 12);
    const last = await lastPostAt();
    if (last && (Date.now() / 1000 - last) < gap * 60)
      return `only ${Math.round((Date.now() / 1000 - last) / 60)}min since last post (min ${gap})`;
  }

  const need = Number(process.env.PAUSE_AFTER_FAILURES || 2);
  const within = Number(process.env.PAUSE_WINDOW_MIN || 180);
  const recent = await recentOutcomes(need, within);
  if (recent.length >= need && recent.every(s => s === 'failed'))
    return `${need} consecutive failures in the last ${within}min — paused. `
         + `Fix, then re-run with resume ticked (or wait ${within}min).`;

  return null;
}

// ── the window to work on ────────────────────────────────────
// The OLDEST closed window still holding unconsumed messages, not
// simply the last one. A scheduler that misses ticks (a sleeping
// laptop, a late GitHub cron) would otherwise drop those bursts
// permanently. MAX_WINDOW_AGE_MIN stops the catch-up from publishing
// stale news.
async function pickWindow() {
  const arg = process.argv.find(a => a.startsWith('--window='));
  if (arg) {
    const key = arg.slice(9);
    const start = Math.floor(Date.parse(key + ':00+03:00') / 1000);
    if (!Number.isFinite(start)) throw new Error(`bad --window (want 2026-08-26T08:00): ${key}`);
    return { key, start, end: start + WIN * 60, replay: true,
      rows: await messagesInAll(start, start + WIN * 60) };
  }
  const nowWindow = windowOf(Math.floor(Date.now() / 1000)).start;   // still open, skip it
  const oldest = await oldestUnconsumedBefore(nowWindow);
  if (!oldest) return null;
  const w = windowOf(Number(oldest));
  return { key: w.key, start: w.start, end: w.end,
    rows: await messagesIn(w.start, w.end),
    backlog: Math.floor((nowWindow - w.start) / (WIN * 60)) };
}

/**
 * The story track, end to end.
 *
 * Deliberately simpler than the digest: no retire loop, no
 * merge-forward, no review gate. A story is about the hour it belongs
 * to, so an hour that went by unstoried is not worth telling later —
 * it is skipped, and the digest will still summarise it.
 */
async function runStories() {
  const nowWindow = windowOf(Math.floor(Date.now() / 1000)).start;
  const maxBehind = Number(process.env.MAX_STORY_LAG_WINDOWS ?? 2);

  // Everything too old to be "now", retired in one statement before
  // anything else happens.
  //
  // This used to retire a SINGLE window per run and return. The cursor
  // arrived null on every message in the table, so the track opened on
  // a backlog of weeks and advanced one hour per hour — it would have
  // spent a fortnight walking through August and never once reached
  // today. That is why the first day of stories posted nothing at all.
  // Catch-up still retires — just at a different line. Yesterday and
  // everything before it is gone either way; what it spares is the
  // hours of TODAY that the track owed and never delivered.
  // Today's hours were discarded by the very ticks that could not
  // publish them, so they are sitting in the table marked retired.
  // Hand them back before anything else looks for work — otherwise a
  // catch-up would faithfully find nothing to catch up on.
  if (CATCHUP && !recovered) {
    recovered = true;
    const back = await unretireStoriesSince(dayStart());
    if (back) say(`recovered ${back} message(s) the failed ticks had retired`);
  }

  const cutoff = CATCHUP ? dayStart() : nowWindow - maxBehind * WIN * 60;
  const retired = await retireStories(cutoff);
  if (retired) say(`retired ${retired} message(s) older than the story window`);

  const oldest = await oldestUnstoriedBefore(nowWindow);
  if (oldest == null) { say('SKIP — nothing unstoried'); return 'none'; }

  const w = windowOf(Number(oldest));

  const rows = await storyMessagesIn(w.start, w.end);
  if (!rows.length) { say(`SKIP — ${w.key} has nothing unstoried`); return 'none'; }

  const cap = Number(process.env.MAX_STORIES_PER_DAY || 40);
  const told = await storiesToday();
  if (!DRY && told >= cap) { say(`SKIP — story cap reached (${told}/${cap})`); return 'none'; }

  // The cron sets the ninety-minute rhythm; this is the belt that
  // holds it if a dispatch fires twice or a catch-up run lands early.
  // The gap is the cron's ninety minutes held in code. A catch-up is
  // deliberately telling several hours in one sitting, so the rail
  // that exists to stop that is the one thing it must not obey.
  const gap = CATCHUP ? 0 : Number(process.env.MIN_MINUTES_BETWEEN_STORIES || 0);
  if (!DRY && gap) {
    const last = await lastStoryAt();
    const since = last ? Math.round((Date.now() / 1000 - last) / 60) : null;
    if (since != null && since < gap) {
      say(`SKIP — only ${since}min since the last story (min ${gap})`);
      return 'none';
    }
  }

  const { t: tpl, recent: tplRecent } = await nextStoryTemplate(`S:${w.key}`);
  const tally = Number((await getState(TALLY_KEY)) ?? 0);
  const deck = composeStories(rows, {
    carry: (await getState(CARRY_KEY)) ?? {}, endTs: w.end, template: null, tally,
    catchup: CATCHUP });
  const consumed = deck.consumed.map(Number);
  if (deck.skip) {
    say('SKIP —', w.key, `(${deck.skip})`);
    await markStoried(deck.key ?? `S:${w.key}`, consumed);
    return 'done';
  }
  // The carry is the tape's running level and belongs to whichever
  // track saw the snapshot last — both write it, and both are right.
  if (deck.carry) await setState(CARRY_KEY, deck.carry);

  say(`${deck.key} — ${rows.length} msgs -> ${deck.slides.length} story(ies) `
    + `[${deck.slides.map(x => x.beat ?? x.type)}]`
    + (tpl ? ` · template ${tpl.id} ${tpl.name}` : ' · proof'));

  const dir = join('./out', deck.key.replace(/[:]/g, '').replace('S', 'S-'));
  const { files } = await renderDeck(deck, dir, { format: 'jpeg', story: true });
  say('rendered', files.length, 'story board(s)');

  if (reviewing()) {
    say(`REVIEW — ${files.length} stories rendered for ${deck.key}, NOT published`);
    if (!DRY) await sendForReview(files, `🖼️ סטורי לבדיקה · ${deck.key}`);
    await markStoried(deck.key, consumed);
    await upsertWindow(deck.key, w.start, w.end);
    await setWindow({ key: deck.key, status: 'review', slides: files.length });
    return 'done';
  }

  const { upload, remove, publishStory } = await import('./publish/api.js');
  const prefix = deck.key.replace(/[:]/g, '');
  const urls = await upload(files, prefix);
  say('uploaded', urls.length);

  // Claim the hour BEFORE publishing, not after.
  //
  // The digest marks its messages once the post is safely up, because
  // a digest that is lost can simply be told again. A story cannot:
  // if the run dies part-way through the set — which is exactly what
  // happened on 30 Aug — the messages stay unclaimed, the next tick
  // finds the same hour still inside its lag window, and re-tells the
  // boards that are already live. Duplicates on the account are worse
  // than a missed hour, and the digest still carries the content
  // either way.
  // A dry run claims nothing — it is a rehearsal, and the hour still
  // belongs to whoever tells it for real.
  if (!DRY) {
    await upsertWindow(deck.key, w.start, w.end);
    await markStoried(deck.key, consumed);
  }

  // One at a time, and a failure on the third does not undo the first
  // two. Instagram counts each story against the same 100-per-24h
  // ceiling as a post, which is why they are capped separately above.
  let posted = 0, failure = null, firstId = null;
  try {
    for (const [i, url] of urls.entries()) {
      try {
        const r = await publishStory(url, { dryRun: DRY });
        posted++;
        firstId ??= r.id ?? null;
        say(DRY ? `  DRY story ${i + 1}/${urls.length} built, NOT published`
                : `  STORY ${i + 1}/${urls.length} posted ${r.id}`);
      } catch (e) { failure = e; say(`  story ${i + 1} FAILED — ${e.message}`); break; }
    }
  } finally {
    await remove(files, prefix);
  }

  if (DRY) { say(`DRY RUN OK — ${files.length} stories built`); return 'done'; }

  if (posted) {
    await keepStoryTemplate(tplRecent, tpl.id);
    // Only after something actually went up — a set that failed on its
    // first board must not push the card an hour further away.
    if (deck.tally != null) await setState(TALLY_KEY, deck.tally);
    await setWindow({ key: deck.key, status: 'posted', slides: posted,
      posted_at: Math.floor(Date.now() / 1000),
      error: failure ? `${posted}/${urls.length}: ${failure.message}` : null });
    // A set is one board now, so the first id IS the set. If it grows
    // back to three this still measures the opener, which is the board
    // that decides whether the other two are ever seen.
    if (firstId) await setPublished(deck.key, { media_id: firstId,
      choices: { template: String(tpl.id), name: tpl.name, cover: deck.slides[0]?.type,
        types: deck.slides.map(x => x.type) } });
    await recordClaims(rows, deck, { wkey: deck.key, media_id: firstId,
      posted_at: Math.floor(Date.now() / 1000) }, files);
    await logRun(deck.key, 'stories', true, `${posted}/${urls.length}`);
    say(`POSTED ${posted} story(ies)`);
    // Stories used to report only their failures, which made "three
    // went up" and "the track is stuck in August" look identical from
    // the outside — for a whole day.
    await notify(`📱 ${deck.key} — ${posted} story(ies) live`);
  } else {
    await setWindow({ key: deck.key, status: 'failed', slides: 0, error: failure?.message });
    await logRun(deck.key, 'stories', false, failure?.message ?? 'nothing posted');
    await notify(`❌ stories ${deck.key}\n${failure?.message ?? 'nothing posted'}`);
    process.exitCode = 1;
    return 'failed';
  }
  return 'done';
}

/**
 * Reading the account back.
 *
 * Runs once a day and pulls the numbers for everything published in
 * the last fortnight, then says which choices paid. Ranked on saves
 * and shares against reach, never on likes: a like is the cheapest
 * thing a viewer can do and predicts least about whether the next
 * post reaches anyone at all.
 *
 * Two pulls matter and this makes both: a post an hour old and the
 * same post three days later are different questions, and the rows
 * are a series rather than an overwrite so the difference survives.
 *
 * Nothing here writes to the publishing tables and nothing it
 * discovers changes a decision on its own. The agent does not get to
 * tune itself on three data points; the numbers are for a person to
 * read and decide with.
 */

/**
 * File every checkable claim the post just made.
 *
 * Only messages that actually reached the board are read. A claim is
 * the account saying something in public; a message that sat in the
 * window and never appeared on a slide or in the caption said nothing,
 * and a callback card built on one would quote a headline nobody was
 * ever shown. The deck as published is the evidence, so that is what
 * is searched — slides and caption together.
 */
async function recordClaims(rows, deck, meta, files = []) {
  if (process.env.CLAIMS === '0') return 0;
  try {
    const { claimsFrom } = await import('./claims.js');
    const shown = JSON.stringify(deck);
    const slideJson = deck.slides.map(x => JSON.stringify(x));
    const kept = new Map();
    const out = [];
    for (const r of rows) {
      const head = headlineOf(r.text);
      // 24 characters, not the whole headline: a reel card trims to
      // nine words and a story board can squeeze, so an exact match
      // would file nothing at all from the two tracks that publish most.
      if (head.length < 12 || !shown.includes(head.slice(0, 24))) continue;
      // The slide that carried the headline is kept, so the proof card
      // can later show the post that made the call. Best effort: no
      // slide, no file, or no storage means a text-only card, never a
      // lost claim.
      let src = null;
      const at = slideJson.findIndex(j => j.includes(head.slice(0, 24)));
      if (at >= 0 && files[at] && process.env.CLAIM_ARCHIVE !== '0' && !/\.mp4$/i.test(files[at])) {
        const dest = `archive/${String(meta.wkey).replace(/[:]/g, '')}/${basename(files[at])}`;
        try {
          if (!kept.has(dest)) kept.set(dest, await (await import('./host/supabase.js')).archive(files[at], dest));
          src = kept.get(dest);
        } catch (e) { say('  archive skipped —', e.message); }
      }
      out.push(...claimsFrom(r).map(c => ({ ...c, src_img: src })));
    }
    const n = await putClaims(out, meta);
    if (n) say(`filed ${n} claim(s) from ${meta.wkey}`);
    return n;
  } catch (e) {
    // A claim that failed to file costs a callback in three days. It
    // must never cost the post that is already live.
    say('claims NOT filed —', e.message);
    return 0;
  }
}

const CHECK_KEY = 'callback-checked';

/**
 * Score at most once an hour on the off-hour dispatches.
 *
 * The cron fires every hour so the two publishing slots land at the
 * right LOCAL time all year; that is eighteen dispatches a day and
 * there is no reason for eighteen rounds of quote fetching. The
 * publishing hours always score, whatever this says.
 */
async function checkDue() {
  const last = Number((await getState(CHECK_KEY)) ?? 0);
  const mins = Number(process.env.CALLBACK_CHECK_MIN || 60);
  return (Date.now() / 1000 - last) > mins * 60;
}

/**
 * The callback track — the only thing on this account that looks back.
 *
 * Everything else answers "what just happened". This answers "and were
 * we right", which is the only question that compounds: a stranger who
 * sees a board saying what we published on Monday and what the market
 * did by Wednesday learns something about the account, not about the
 * news. It runs once a day, publishes at most one board, and publishes
 * nothing at all on a day when no claim settled — which will be most
 * days, and is the correct behaviour.
 */
async function runCallback() {
  // One slot a day, gated on the LOCAL hour — the cron dispatches
  // hourly because pg_cron is UTC and Israel moves its clocks twice a
  // year. Morning, because the number on the board is a CLOSE: at
  // 09:00 Israel last night's US session is settled and final, and
  // anything earlier in the day would be quoting a price that is
  // still moving.
  const list = k => (process.env[k] || '').split(',').map(x => x.trim()).filter(Boolean);
  const storyHours = list('CALLBACK_HOURS').length ? list('CALLBACK_HOURS') : ['9', '17'];
  const postHours = list('CALLBACK_POST_HOURS').length ? list('CALLBACK_POST_HOURS') : ['12'];
  const forced = process.env.IGNORE_SCHEDULE === '1' || DRY;
  const hour = String(localHour());
  // The claim STORY track is off.
  //
  // Stories reach followers, who already saw the call when it was
  // made; being told again that we were right is the least useful
  // thing that surface can carry. The record belongs on the two
  // surfaces a stranger reaches — the weekly carousel and the weekly
  // film — and nowhere else. '0' is off; unset keeps the old hours.
  const storyOff = process.env.CALLBACK_STORY === '0';
  // And the claim POST is weekly, not daily. A record published every
  // day is not a record, it is a drumbeat; once a week it is a
  // summary of everything that settled since the last one.
  const postDay = (process.env.CALLBACK_POST_DAY || '').trim();
  const postDayOk = !postDay || localDayName() === postDay;
  const doStory = !storyOff && (forced || storyHours.includes(hour));
  const doPost = forced || (postHours.includes(hour) && postDayOk);
  // The hour gates PUBLISHING, never CHECKING.
  //
  // It used to gate both, and that is why the first proof reel never
  // happened: 26 claims sat in the table for days, every one of them
  // still 'open', because the only code that scores a claim lived
  // behind a gate that opened twice a day — and the reel, which asks
  // for a PROVEN call, ran at 17:06, before the 17:41 dispatch that
  // would have proven one. A claim nobody scores is not a claim.
  //
  // Scoring is cheap and has no side effect on the account: a handful
  // of quote fetches and an UPDATE. So every dispatch scores, and the
  // hours only decide whether anything goes out.
  const checking = doStory || doPost || await checkDue();

  // ── the backfill ─────────────────────────────────────────
  // Without it the first callback card is three days away, on an
  // account that has been publishing for weeks and already has the
  // claims sitting in its own archive. Runs once — the unique key on
  // (tg_id, symbol, kind) makes a second pass a no-op — and reaches
  // only as far back as a claim could still be settling.
  const backDays = Number(process.env.BACKFILL_DAYS || 0);
  if (backDays > 0) {
    const { claimsFrom } = await import('./claims.js');
    const rows = await publishedMessages(backDays);
    let filed = 0;
    for (const r of rows) {
      const cs = claimsFrom(r);
      if (!cs.length) continue;
      filed += await putClaims(cs, { wkey: r.wkey, media_id: r.media_id,
        permalink: r.permalink, posted_at: Number(r.posted_at) });
    }
    say(`backfill — ${rows.length} published message(s) read, ${filed} claim(s) filed`);
  }

  const { checkAll } = await import('./callback.js');
  let res = { checked: 0, hits: 0, misses: 0, open: 0 };
  if (checking) {
    res = await checkAll(say);
    await setState(CHECK_KEY, Math.floor(Date.now() / 1000));
  } else say('skipped the check — scored within the last hour');
  say(`checked ${res.checked} claim(s) — ${res.hits} hit, ${res.misses} miss, ${res.open ?? 0} still open`);

  const score = await claimScore(30);
  for (const r of score) say(`  30d ${r.kind}: ${r.hit} hit / ${r.miss} miss / ${r.open} open`);

  // The post first: it needs two proven calls, and a story published
  // seconds earlier has not consumed them — but a post is the bigger
  // surface, and on the one hour a day it runs it gets first refusal.
  // This used to sit AFTER the two returns below, so the one line
  // that tells you a dispatch scored and published nothing on purpose
  // never printed once.
  if (!doStory && !doPost) {
    say(`checked only — ${hour}:xx is not a publishing hour `
      + `(stories ${storyOff ? 'off' : storyHours.join(', ')} · `
      + `post ${postHours.join(', ')}${postDay ? ` on ${postDay}` : ''})`);
    return 'none';
  }

  if (doPost) {
    const out = await runCallbackPost();
    if (out !== 'none' || !doStory) return out;
  }
  if (!doStory) return 'none';

  const cap = Number(process.env.MAX_CALLBACKS_PER_DAY || 2);
  const done = await callbacksToday();
  if (!DRY && done >= cap) { say(`SKIP — callback cap reached (${done}/${cap})`); return 'none'; }

  const hit = await bestHit();
  if (!hit) { say('SKIP — nothing settled worth showing'); return 'none'; }

  const deck = composeCallback(hit);
  say(`${deck.key} — ${hit.kind} on ${hit.symbol}: ${hit.move_pct}% in ${hit.days_after} session(s)`);

  const dir = join('./out', deck.key.replace(/[:]/g, '').replace('C', 'C-'));
  const { files } = await renderDeck(deck, dir, { format: 'jpeg', story: true });
  if (!files.length) { say('SKIP — nothing rendered'); return 'none'; }

  if (DRY || REVIEW) {
    say(`${DRY ? 'DRY' : 'REVIEW'} — callback board rendered, NOT published (${files[0]})`);
    return 'done';
  }

  const { upload, remove, publishStory } = await import('./publish/api.js');
  const prefix = deck.key.replace(/[:]/g, '');
  const urls = await upload(files, prefix);

  // The claim is marked BEFORE the board goes up, for the same reason
  // the story track claims its hour first: a run that dies half way
  // must not show the same callback again tomorrow.
  await upsertWindow(deck.key, Number(hit.posted_at), Math.floor(Date.now() / 1000));
  await markClaimShown(hit.id);

  let r = null, failure = null;
  try { r = await publishStory(urls[0], { dryRun: false }); }
  catch (e) { failure = e; }
  finally { await remove(files, prefix); }

  if (r) {
    await setWindow({ key: deck.key, status: 'posted', slides: 1,
      posted_at: Math.floor(Date.now() / 1000) });
    await setPublished(deck.key, { media_id: r.id ?? null,
      choices: { kind: hit.kind, symbol: hit.symbol, move: hit.move_pct,
        days: hit.days_after, claim: hit.id } });
    await logRun(deck.key, 'callback', true, `${hit.symbol} ${hit.move_pct}%`);
    say(`POSTED callback ${r.id}`);
    await notify(`🎯 ${hit.kind === 'forecast' ? 'אמרנו והתממש' : 'עדכון המשך'} — `
      + `${hit.asset} ${hit.move_pct}% תוך ${hit.days_after} ימי מסחר\n${hit.headline ?? ''}`);
  } else {
    await setWindow({ key: deck.key, status: 'failed', slides: 0, error: failure?.message });
    await logRun(deck.key, 'callback', false, failure?.message ?? 'nothing posted');
    await notify(`❌ callback ${deck.key}\n${failure?.message ?? 'nothing posted'}`);
  }
  return 'done';
}

/**
 * The proof carousel — the one proof surface that reaches the grid.
 *
 * A stranger meets this account on the grid, and "here is what we
 * said and here is what the market did, twice, with the closes" is
 * the strongest two seconds it has. Never built from a single call:
 * one proven call is a story, a record needs at least two, and the
 * last board is the method rather than another number.
 */
async function runCallbackPost() {
  const cap = Number(process.env.MAX_CALLBACK_POSTS_PER_DAY || 1);
  const done = await callbackPostsToday();
  if (!DRY && done >= cap) { say(`SKIP — proof post cap reached (${done}/${cap})`); return 'none'; }

  const need = Number(process.env.PROOF_POST_MIN || 2);
  const days = Number(process.env.PROOF_POST_DAYS || 7);
  const hits = await provenSince(days, Number(process.env.PROOF_POST_MAX || 3));
  if (hits.length < need) {
    say(`SKIP — only ${hits.length} proven call(s) in ${days}d (need ${need})`);
    return 'none';
  }

  // A post is a post: it keeps the feed's spacing even though it does
  // not spend the digest's daily budget.
  const gap = Number(process.env.MIN_MINUTES_BETWEEN_POSTS || 12);
  const last = await lastPostAt();
  if (!DRY && last && (Date.now() / 1000 - last) < gap * 60) {
    say(`SKIP — only ${Math.round((Date.now() / 1000 - last) / 60)}min since the last post`);
    return 'none';
  }

  const score = await claimRecord(30);
  const board = rankRecord(await settledForecastsAll(30, 500), { hits: 10, misses: 5 });
  // The post that made each call, inlined so the render needs no
  // network. A call with no archived post stays a text-only card.
  if (process.env.PROOF_ORIGINALS !== '0') {
    const { archiveData } = await import('./host/supabase.js');
    for (const h of hits) if (h.src_img) h.src_url = await archiveData(h.src_img);
  }
  const deck = composeCallbackPost(hits, { score, board });
  if (deck.skip) { say(`SKIP — ${deck.skip}`); return 'none'; }
  say(`${deck.key} — ${hits.length} proven call(s) -> ${deck.slides.length} slides `
    + `[${deck.slides.map(x => x.type)}]`);

  const dir = join('./out', deck.key.replace(/[:]/g, ''));
  const { files } = await renderDeck(deck, dir, { format: 'jpeg' });
  if (!files.length) { say('SKIP — nothing rendered'); return 'none'; }

  if (DRY || REVIEW) {
    say(`${DRY ? 'DRY' : 'REVIEW'} — ${files.length} proof slides rendered, NOT published`);
    return 'done';
  }

  const { upload, remove, publish } = await import('./publish/api.js');
  const prefix = deck.key.replace(/[:]/g, '');
  const urls = await upload(files, prefix);

  await upsertWindow(deck.key, Number(hits[hits.length - 1].posted_at),
    Math.floor(Date.now() / 1000));
  await markClaimsPosted(hits.map(h => h.id));

  let r = null, failure = null;
  try { r = await publish(urls, deck.caption); }
  catch (e) { failure = e; }
  finally { await remove(files, prefix); }

  if (r) {
    await setWindow({ key: deck.key, status: 'posted', slides: files.length,
      posted_at: Math.floor(Date.now() / 1000) });
    await setPublished(deck.key, { media_id: r.id ?? null, permalink: r.permalink ?? null,
      choices: { kind: 'proof', calls: hits.length, record: `${score.hit}/${score.hit + score.miss}`,
        types: deck.slides.map(x => x.type) } });
    await logRun(deck.key, 'proof-post', true, `${hits.length} calls`);
    say(`POSTED proof carousel ${r.id}`);
    await notify(`🧾 פוסט הוכחות — ${hits.length} קריאות\n${r.permalink ?? ''}`);
    return 'done';
  }
  await setWindow({ key: deck.key, status: 'failed', slides: 0, error: failure?.message });
  await logRun(deck.key, 'proof-post', false, failure?.message ?? 'nothing posted');
  await notify(`❌ proof post ${deck.key}\n${failure?.message ?? 'nothing posted'}`);
  return 'done';
}

/**
 * 21:00 · "השוק בערב" — the day as three cards.
 *
 * Reads every message not yet used by a digest from the last day,
 * whatever window it fell in: the old hour-window machinery (pick the
 * oldest window, merge forward) is how a single photo-only message
 * froze this track for ten days. Everything read is consumed, used or
 * not, so nothing can block the next evening.
 */
async function runEvening() {
  const now = Math.floor(Date.now() / 1000);
  const key = `E:${stampKey(now)}`;
  const back = Number(process.env.EVENING_LOOKBACK_HOURS || 26) * 3600;
  const rows = await messagesIn(now - back, now);
  const ids = rows.map(r => Number(r.tg_id));
  if (!rows.length) { say('SKIP — no new messages since the last evening post'); return; }

  // The chart of the day: closes for the index the day is about. Soft:
  // no quotes means no chart slide, never no post.
  // Live quotes first (and kept in agent.prices); when the quote
  // sources are down, the closes already stored there.
  let series = null;
  const reads = rows.filter(r => /🧭|📊/u.test(String(r.text ?? ''))).map(r => r.text).join(' ');
  const sym = chartSymbolFor(reads || rows.map(r => r.text).join(' '));
  try {
    const { closes } = await import('./quotes.js');
    series = { sym, points: (await closes(sym)).slice(-90) };
    if (!DRY) await putPrices(sym, series.points.slice(-10)).catch(e => say('prices not stored —', e.message));
  } catch (e) {
    say('live closes failed —', e.message);
    try {
      const from = new Date((now - 140 * 86400) * 1000).toISOString().slice(0, 10);
      const pts = await closesFor(sym, from);
      if (pts.length >= 20) series = { sym, points: pts.slice(-90) };
      else say('chart skipped — only', pts.length, 'stored closes');
    } catch (e2) { say('chart skipped —', e2.message); }
  }

  // The map of the day: the last session's move for two indices and
  // eight names. Each one soft; fewer than six and the cover falls
  // back to the big number.
  const heat = [];
  try {
    const { closes } = await import('./quotes.js');
    const got = await Promise.allSettled(HEAT.map(h => closes(h.sym)));
    const latest = got.map(g => (g.status === 'fulfilled' ? g.value.at(-1)?.d : null)).filter(Boolean).sort().at(-1);
    got.forEach((g, i) => {
      if (g.status !== 'fulfilled') return;
      const p = g.value, a = p.at(-2), b = p.at(-1);
      // Only names that traded on the same last session: a stale close
      // beside fresh ones is a wrong tile.
      if (a && b && b.d === latest && a.c > 0) heat.push({ sym: HEAT[i].sym, chg: (b.c - a.c) / a.c * 100 });
    });
    say(`map: ${heat.length}/${HEAT.length} moves for ${latest ?? '—'}`);
  } catch (e) { say('map skipped —', e.message); }

  const carry = (await getState(CARRY_KEY)) ?? {};
  const deck = composeEvening(rows, { now, carry, series, heat });
  if (deck.carry) await setState(CARRY_KEY, deck.carry);
  await upsertWindow(key, now - back, now);
  if (deck.skip) {
    say('SKIP —', key, `(${deck.skip})`);
    if (!DRY) { await markConsumed(key, ids); await setWindow({ key, status: deck.skip, slides: 0 }); }
    return;
  }
  say(`${key} — ${rows.length} msgs -> ${deck.slides.length} cards `
    + `[${deck.slides.map(c => `${c.photo ? 'img' : 'txt'}:${String(c.headline).slice(0, 24)}`).join(' | ')}]`);

  const dir = join('./out', key.replace(/:/g, ''));
  const { files, shed } = await renderDeck(deck, dir, { format: 'jpeg' });
  if (shed.length) say('render review:', shed.map(x => `${x.slide}:${x.note}`).join(' · '));
  if (!files.length) { say('SKIP — nothing rendered'); return; }

  // Review: render, consume, publish nothing. The cards go up as the
  // run's artifact for a person to look at.
  if (reviewing() || DRY) {
    say(`${DRY ? 'DRY' : 'REVIEW'} — ${files.length} card(s) rendered, NOT published`);
    if (!DRY) {
      await sendForReview(files, `🖼️ השוק בערב לבדיקה · ${key}\n\n${deck.caption}`);
      await markConsumed(key, ids);
      await setWindow({ key, status: 'review', slides: files.length, shed });
      await logRun(key, 'review', true, `${files.length} card(s)`);
      await notify(`🖼️ ${key} — ${files.length} cards rendered for review (not posted)`);
    }
    return;
  }

  const { upload, remove, publish } = await import('./publish/api.js');
  const prefix = key.replace(/:/g, '');
  let result = null, failure = null;
  try {
    const urls = await upload(files, prefix);
    result = await publish(urls, deck.caption);
  } catch (e) { failure = e; }
  finally { await remove(files, prefix); }

  // Consumed either way: a failed evening must not become a stuck one.
  await markConsumed(key, ids);
  if (!result) {
    await setWindow({ key, status: 'failed', slides: files.length, shed, error: failure?.message });
    await logRun(key, 'publish', false, failure?.message ?? 'nothing posted');
    await notify(`❌ ${key}\n${failure?.message ?? 'nothing posted'}`);
    process.exitCode = 1;
    return;
  }
  await setWindow({ key, status: 'posted', slides: files.length, shed, posted_at: Math.floor(Date.now() / 1000) });
  await setPublished(key, { media_id: result.id ?? null, permalink: result.permalink ?? null,
    choices: { kind: 'evening', cover: deck.cover ?? null, slides: deck.slides.length,
      types: deck.slides.map(c => (c.photo ? 'card-img' : c.type)) } });
  await recordClaims(rows, deck, { wkey: key, media_id: result.id, permalink: result.permalink ?? null,
    posted_at: Math.floor(Date.now() / 1000) }, files);
  await logRun(key, 'publish', true, result.permalink ?? result.id);
  await notify(`✅ ${key} — ${files.length} cards\n${result.permalink ?? ''}`);
}

/**
 * Mon · Wed · Fri — "האקדמיה של רון".
 *
 * Thirty hand-written lessons, in order, then round again. The number
 * of the next lesson lives in agent.state and only advances when a
 * lesson is actually published, so a failed or reviewed run repeats
 * the same lesson rather than skipping it.
 */
const ACADEMY_KEY = 'academy:next';
async function runAcademy() {
  const forced = process.env.IGNORE_SCHEDULE === '1';
  const days = (process.env.ACADEMY_DAYS || 'Mon,Wed,Fri').split(',').map(x => x.trim());
  const hours = (process.env.ACADEMY_HOURS || '13').split(',').map(x => x.trim());
  if (!forced && !DRY && !(days.includes(localDayName()) && hours.includes(String(localHour())))) {
    say(`SKIP — the academy runs ${days.join(', ')} at ${hours.join(', ')}:00`); return;
  }
  const st = (await getState(ACADEMY_KEY)) ?? { n: 1, day: null };
  const todayKey = localDate();
  if (!forced && !DRY && st.day === todayKey) { say('SKIP — today\'s lesson already went out'); return; }
  const now = Math.floor(Date.now() / 1000);
  const deck = composeAcademy(st.n, { now });
  const key = `A:${stampKey(now)}`;
  say(`${key} — lesson ${deck.lesson} -> ${deck.slides.length} pages`);
  const dir = join('./out', key.replace(/:/g, ''));
  const { files, shed } = await renderDeck({ ...deck, key }, dir, { format: 'jpeg' });
  if (!files.length) { say('SKIP — nothing rendered'); return; }
  if (reviewing() || DRY) {
    say(`${DRY ? 'DRY' : 'REVIEW'} — lesson rendered, NOT published`);
    if (!DRY) {
      await sendForReview(files, `🖼️ האקדמיה של רון לבדיקה · שיעור ${deck.lesson}\n\n${deck.caption}`);
      await setState(ACADEMY_KEY, { ...st, day: todayKey });
    }
    return;
  }
  const { upload, remove, publish } = await import('./publish/api.js');
  const prefix = key.replace(/:/g, '');
  let result = null, failure = null;
  try { result = await publish(await upload(files, prefix), deck.caption); }
  catch (e) { failure = e; }
  finally { await remove(files, prefix); }
  await upsertWindow(key, now, now);
  if (!result) {
    await setWindow({ key, status: 'failed', slides: files.length, shed, error: failure?.message });
    await logRun(key, 'academy', false, failure?.message ?? 'nothing posted');
    await notify(`❌ ${key}\n${failure?.message ?? 'nothing posted'}`);
    process.exitCode = 1; return;
  }
  await setState(ACADEMY_KEY, { n: deck.lesson + 1, day: todayKey });
  await setWindow({ key, status: 'posted', slides: files.length, shed, posted_at: Math.floor(Date.now() / 1000) });
  await setPublished(key, { media_id: result.id ?? null, permalink: result.permalink ?? null,
    choices: { kind: 'academy', lesson: deck.lesson, slides: files.length } });
  await logRun(key, 'academy', true, result.permalink ?? result.id);
  await notify(`📘 ${key} — שיעור ${deck.lesson}\n${result.permalink ?? ''}`);
  await shareToChannel(result.permalink, `האקדמיה של רון · שיעור ${deck.lesson}`);
}

/**
 * The edit track: one queued reel a day, at its hour.
 *
 * The four series are written a week ahead and stored as decks in
 * agent.queue. This renders the next one that is due, narrates it,
 * publishes it, and posts its story board. It shares the reel track's
 * key (R:) on purpose: the daily reel's own "one went out in the last
 * 18 hours" gate then stands down by itself on a day this has posted.
 */
async function runEdit() {
  const forced = process.env.IGNORE_SCHEDULE === '1';
  const hours = (process.env.EDIT_HOURS || '19').split(',').map(x => x.trim());
  if (!forced && !DRY && !hours.includes(String(localHour()))) {
    say(`SKIP — ${localHour()}:xx is not an edit hour (${hours.join(', ')})`); return;
  }
  const { nextQueued, queuePostedOn, setQueue, seedQueue } = await import('./db.js');
  const today = localDate();
  // Reels committed to the repo join the queue here, once each.
  try {
    const { readdirSync, readFileSync } = await import('fs');
    const qdir = new URL('../queue/', import.meta.url);
    let added = 0;
    for (const f of readdirSync(qdir).filter(x => x.endsWith('.json')).sort())
      for (const r of JSON.parse(readFileSync(new URL(f, qdir), 'utf8'))) added += await seedQueue(r);
    if (added) say(`queued ${added} reel(s) from the repo`);
  } catch (e) { if (e.code !== 'ENOENT') say(`queue files not read — ${e.message}`); }
  if (!forced && !DRY && await queuePostedOn(today)) { say('SKIP — today\'s queued reel already went out'); return; }
  const item = await nextQueued(today);
  if (!item) { say('SKIP — nothing queued for today'); return; }

  const { checkDeck, sayLines, withVoice, renderEdit, renderStill, buildEdit } = await import('./edit.js');
  const { haveFfmpeg, audioBed } = await import('./reel.js');
  if (!await haveFfmpeg()) {
    say('SKIP — ffmpeg not on this runner');
    if (!DRY) { await notify('❌ edit — ffmpeg is not installed on the runner, so no reel was built.'); process.exitCode = 1; }
    return;
  }
  let deck = typeof item.deck === 'string' ? JSON.parse(item.deck) : item.deck;
  const story = typeof item.story === 'string' ? JSON.parse(item.story) : item.story;
  const bad = checkDeck(deck);
  if (bad.length) {
    say(`queue #${item.id} refused — ${bad.join('; ')}`);
    if (!DRY) { await setQueue(item.id, { status: 'refused', error: bad.join('; ').slice(0, 500) });
      await notify(`❌ queue #${item.id} (${item.series}) refused\n${bad.join('\n')}`); process.exitCode = 1; }
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const key = `R:${stampKey(now)}`;
  const dir = join('./out', key.replace(/:/g, '').replace('R', 'Q-'));
  say(`${key} — queue #${item.id} · ${item.series} #${item.ep} · ${deck.scenes.length} scenes`);

  // ── the narration: soft, as on the reel track ─────────────
  let voices = null;
  if (process.env.REEL_VOICE !== '0' && sayLines(deck).some(Boolean)) {
    const { haveHebrew, sayAllHe, seconds } = await import('./voice.js');
    try {
      if (!await haveHebrew()) throw new Error('no Hebrew voice on this runner');
      const { mkdirSync } = await import('fs'); mkdirSync(dir, { recursive: true });
      voices = await sayAllHe(sayLines(deck), dir);
      if (!voices.some(Boolean)) throw new Error('no line was spoken');
      const secs = [];
      for (const wav of voices) secs.push(wav ? await seconds(wav).catch(() => 0) : 0);
      // A line that runs past twelve seconds is a fault, not a sentence.
      secs.forEach((x, i) => { if (x > 12) { voices[i] = null; secs[i] = 0; } });
      deck = withVoice(deck, secs);
      say(`narrated ${voices.filter(Boolean).length}/${deck.scenes.length} scene(s)`);
    } catch (e) { say(`voice failed — ${e.message}; the reel goes out with the bed alone`); voices = null; }
  }

  const film = await renderEdit(deck, join(dir, 'fr'));
  const mp4 = join(dir, 'reel.mp4');
  const built = await buildEdit(film, mp4, { audio: audioBed(deck.bed || 'tape'), voices });
  say(`encoded ${built.seconds}s · ${built.scenes} scenes · ${built.audio}`);
  // The cover is the hook, finished: the last frame of the first scene.
  const cover = await renderStill(deck, join(dir, 'cover.jpg'), Math.max(0, film.starts[1] - 0.05));
  let storyFile = null;
  if (story) { try { storyFile = await renderStill(story, join(dir, 'story.jpg')); } catch (e) { say(`story board failed — ${e.message}`); } }

  if (DRY) { say('DRY RUN OK —', mp4); return; }
  if (reviewing()) {
    say('REVIEW — the reel goes to Telegram, NOT published');
    await handOff(mp4, `🖼️ ${item.series} #${item.ep} לבדיקה\n\n${item.caption}`);
    return;
  }

  const { upload, remove, publishReel, publishStory } = await import('./publish/api.js');
  const prefix = key.replace(/:/g, '');
  const files = [mp4, cover, ...(storyFile ? [storyFile] : [])];
  try {
    const urls = await upload(files, prefix);
    await upsertWindow(key, now, now);
    const r = await publishReel(urls[0], item.caption, { coverUrl: urls[1] });
    say(`POSTED ${r.permalink ?? r.id}`);
    await setQueue(item.id, { status: 'posted', day: today, media_id: r.id ?? null, permalink: r.permalink ?? null });
    await setWindow({ key, status: 'posted', slides: deck.scenes.length, posted_at: Math.floor(Date.now() / 1000) });
    await setPublished(key, { media_id: r.id, permalink: r.permalink,
      choices: { kind: 'edit-reel', series: item.series, ep: item.ep, queue: item.id,
        seconds: built.seconds, audio: built.audio, voice: voices ? voices.filter(Boolean).length : 0 } });
    await logRun(key, 'reel', true, r.permalink ?? r.id);
    await notify(`🎬 ${item.series} #${item.ep} — reel live (${built.seconds}s)\n${r.permalink ?? ''}`);
    await shareToChannel(r.permalink, `${item.series} · פרק ${item.ep}`);
    if (urls[2]) {
      try { await publishStory(urls[2]); say('story board posted'); }
      catch (e) { say(`story board not posted — ${e.message}`); }
    }
  } catch (e) {
    say('EDIT REEL FAILED —', e.message);
    await setQueue(item.id, { status: 'queued', error: String(e.message).slice(0, 500) });
    await logRun(key, 'reel', false, e.message);
    await notify(`❌ ${item.series} #${item.ep}\n${e.message}`);
    process.exitCode = 1;
  } finally {
    await remove(files, prefix);
  }
}

async function runInsights() {
  const { mediaInsights, accountInsights } = await import('./publish/insights.js');
  const days = Number(process.env.INSIGHT_DAYS || 14);
  const rows = await publishedSince(days);
  if (!rows.length) {
    say('SKIP — nothing published with a media id yet.');
    say('       Media ids are recorded from this build forward; the');
    say('       first numbers arrive after the next post goes out.');
    return;
  }

  let got = 0, gone = 0;
  for (const r of rows) {
    let data = null;
    try { data = await mediaInsights(r.media_id, r.kind); }
    catch (e) { say(`  ${r.key} — ${e.message}`); continue; }
    // A story past its 24 hours reports nothing. That is not a
    // failure, it is the medium.
    if (!data) { gone++; continue; }
    await putInsight({
      media_id: r.media_id, wkey: r.key, kind: r.kind,
      age_min: Math.round((Date.now() / 1000 - Number(r.posted_at)) / 60),
      reach: data.reach ?? null, views: data.views ?? null,
      likes: data.likes ?? null, comments: data.comments ?? null,
      saved: data.saved ?? null, shares: data.shares ?? null,
      replies: data.replies ?? null,
      profile_visits: data.profile_visits ?? null, follows: data.follows ?? null,
      raw: data,
    });
    got++;
  }
  say(`pulled ${got} of ${rows.length}${gone ? ` (${gone} expired)` : ''}`);

  try {
    const acc = await accountInsights(7);
    if (acc) say('account, 7d:', Object.entries(acc).map(([k, v]) => `${k} ${v}`).join(' · '));
  } catch (e) { say('account insights unavailable:', e.message); }

  // ── what paid ────────────────────────────────────────────
  // Two of anything is not a finding, so the grouping drops any
  // bucket with fewer than two posts in it rather than announcing
  // that template 17 is the best on the strength of one lucky
  // afternoon.
  const lines = [];
  for (const [label, field] of [['opening', 'cover'], ['template', 'template']]) {
    const by = await performanceBy(field, 30, 'post').catch(() => []);
    if (!by.length) continue;
    lines.push(`${label}:`);
    for (const b of by.slice(0, 6))
      lines.push(`  ${String(b.k).padEnd(12)} n=${b.n}  reach ${b.reach}  saves+shares ${b.spread} (${b.spread_pct}%)`);
  }
  if (lines.length) { say('— what paid, 30d —'); lines.forEach(l => say(l)); }
  else say('not enough posts measured yet to rank anything — needs two per bucket.');
}

/**
 * The reel track: one a day, and the only thing this account
 * publishes that a stranger can see.
 *
 * It reads the same window a digest would and consumes nothing —
 * deliberately. A reel is a second telling of the day for a different
 * audience, not a competitor for the carousel's material, so it never
 * marks a message used and never blocks a digest.
 */
async function runReel() {
  const { haveFfmpeg, buildReel, audioBed } = await import('./reel.js');
  // Loud, not quiet. A reel track that skips itself every day because
  // the encoder is missing looks exactly like a reel track that has
  // nothing to say — which is the failure mode that cost this account
  // seven silent hours in September.
  if (!await haveFfmpeg()) {
    say('SKIP — ffmpeg not on this runner');
    if (!DRY) {
      await notify('❌ reel — ffmpeg is not installed on the runner, so no reel was built.');
      process.exitCode = 1;
    }
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  const day = dayStart();

  // ── the reel's own two rails ─────────────────────────────
  // One or two a day, hours apart. The cron owns the rhythm; these
  // are the belt that holds it when a dispatch fires twice or a hand
  // dispatches one on top of the schedule. Same shape as the story
  // rails, and counted from local midnight for the same reason.
  // 'now' lifts the daily cap as well as the spacing.
  //
  // The cap is a real limit for the SCHEDULE — two films a day split
  // the same audience across both — and it is exactly wrong for the
  // one thing a person does at the console: publish the format they
  // just built, today, rather than waiting for tomorrow's slot. A
  // forced reel is somebody deciding on purpose; the cron cannot
  // reach this branch.
  const forcedReel = process.env.IGNORE_SCHEDULE === '1';
  const hourList = k => (process.env[k] || '').split(',').map(x => x.trim()).filter(Boolean);
  const hourNow = String(localHour());
  const scoreHours = hourList('REEL_SCORE_HOURS');
  const scoreDay = (process.env.REEL_SCORE_DAY || 'Sun').trim();
  const scoreToday = localDayName() === scoreDay;
  const scoreSlot = scoreHours.includes(hourNow) && scoreToday;
  // The weekly record does not come out of the daily budget.
  //
  // Two films a day is the rhythm; the scoreboard is a different
  // thing that happens once a week, and making it compete with the
  // day's news for the same two slots means the week the record is
  // worth publishing is the week the news gets dropped.
  //
  // The bonus is for the whole DAY, not for the scoreboard's own
  // hour. Spending it only at 09:00 would let the record through and
  // then bounce the evening news off a cap that had already counted
  // it — the scoreboard would have eaten a news slot anyway, one step
  // further along, where it was harder to see.
  const cap = Number(process.env.MAX_REELS_PER_DAY || 2) + (scoreToday ? 1 : 0);
  const made = await reelsToday();
  if (!DRY && !forcedReel && made >= cap) { say(`SKIP — reel cap reached (${made}/${cap})`); return; }
  if (forcedReel && made >= cap) say(`cap already spent today (${made}/${cap}) — forced, going anyway`);

  // 'now' on the dispatch lifts the spacing rail as well as the hour
  // gate — the same way 'catchup' lifts the story gap. Deliberately
  // telling a hand-dispatched reel to wait three hours makes the one
  // thing a person does at the console (test the change they just
  // pushed) the one thing the rails forbid. The daily cap still holds:
  // two is a real limit, three hours is a rhythm.
  const forced = process.env.IGNORE_SCHEDULE === '1';
  const gap = forced ? 0 : Number(process.env.MIN_MINUTES_BETWEEN_REELS || 180);
  const last = await lastReelAt();
  const since = last ? Math.round((now - last) / 60) : null;
  if (!DRY && gap && since != null && since < gap) {
    say(`SKIP — only ${since}min since the last reel (min ${gap})`);
    return;
  }

  // A reel covers what has happened SINCE the last one, not the whole
  // day over again. Both of the day's runs read the same table, so a
  // floor at midnight would have handed the evening reel the same four
  // beats the afternoon one already used — the same film twice, which
  // is worse than one film.
  // A forced dispatch reads the whole day, not just since the last
  // reel.
  //
  // The floor is right for the schedule — the evening reel should
  // cover what happened since the afternoon one, not repeat it — and
  // exactly wrong for a person testing a change they just pushed. At
  // 22:43 tonight it said "only 0 message(s) since the last reel",
  // which was true and completely useless: the reel had gone out
  // half an hour earlier and no news arrives in half an hour at that
  // time of night. A forced reel re-telling the day is a duplicate
  // nobody scheduled; a forced reel that cannot run at all is a
  // feature nobody can test.
  // "The day" at five in the afternoon is not midnight to now.
  //
  // The US session runs 16:30 to 23:00 local, so a reel at 17:00 that
  // reads from midnight has the day's build-up and almost none of its
  // trading. A rolling window catches last night's close as well as
  // this morning, which is what somebody means when they ask what the
  // market did.
  const back = Number(process.env.REEL_LOOKBACK_HOURS || 24) * 3600;
  const floor = (!forced && last && last > day) ? Number(last)
    : Math.min(day, now - back);
  // ── one reel a day (Nov 2026 rebrand) ────────────────────
  // Reels are the only format here that reaches strangers (median
  // reach 13 against 4 for a carousel), so the daily show is a reel:
  //   Sunday    השבוע בדקה        the week
  //   Thursday  צדקנו או טעינו?   the record, misses first
  //   otherwise למה זה זז?        the day's move and the story behind it
  const reelDays = (process.env.REEL_DAYS || 'Sun,Mon,Tue,Wed,Thu,Fri,Sat').split(',').map(x => x.trim()).filter(Boolean);
  const weekDay = (process.env.REEL_DAY_WEEK || 'Sun').trim();
  const proofDay = (process.env.REEL_DAY_PROOF || 'Thu').trim();
  const today = localDayName();
  if (!forced && !DRY && !reelDays.includes(today)) {
    say(`SKIP — reels go out on ${reelDays.join(', ')}`); return;
  }
  if (!forced && !DRY && last && now - Number(last) < 18 * 3600) {
    say('SKIP — a reel went out in the last 18 hours'); return;
  }
  // A day with a queued edit reel belongs to it: one reel a day.
  if (!forced && !DRY) {
    const { queueOn } = await import('./db.js');
    if (await queueOn(localDate()).catch(() => 0)) { say('SKIP — today belongs to the queued edit reel'); return; }
  }
  const kind = process.env.REEL_KIND || (today === weekDay ? 'week' : today === proofDay ? 'proof' : 'why');
  let rows = [], tpl = null, tplRecent = null, proofHit = null, deck = null;
  if (kind === 'proof') {
    const board = rankRecord(await settledForecastsAll(7, 500), { hits: 2, misses: 1 });
    deck = composeProofReel(board, { now, score: await claimRecord(30) });
    if (deck.skip) say(`proof reel skipped (${deck.skip}) — telling the day instead`);
  }
  if (kind === 'week') {
    rows = await messagesInAll(now - 7 * 86400, now);
    deck = composeWeekReel(rows, { now, score: await claimRecord(7), span: 'week' });
    if (deck.skip) say(`week reel skipped (${deck.skip}) — telling the day instead`);
  }
  if (!deck || deck.skip) {
    rows = await messagesInAll(now - Number(process.env.REEL_LOOKBACK_HOURS || 24) * 3600, now);
    deck = composeWhyReel(rows, { now, carry: (await getState(CARRY_KEY)) ?? {} });
  }
  if (deck.skip) { say('SKIP — reel', `(${deck.skip})`); return; }
  const reelKind = deck.proof ? 'proof-reel' : deck.week ? 'week-reel' : 'why-reel';

  // One row per reel, not one row per day.
  deck.key = `R:${stampKey(now)}`;

  say(`${deck.key} — ${rows.length} msgs -> ${deck.slides.length} frames `
    + `[${deck.slides.map(x => x.beat ?? x.type)}]`
    + (tpl ? ` · template ${tpl.id} ${tpl.name}` : ' · proof'));

  // ── the headlines, in English ─────────────────────────────
  // The structured line — "Chip stocks, up three point seven five
  // percent" — is true and safe and is not news. A stranger scrolling
  // past learns that a number moved, never what happened. So the
  // headline itself gets translated, and the translation is checked
  // rather than trusted: any English line carrying a digit the Hebrew
  // does not have is thrown away and that card keeps the structured
  // line it already had. The account's own cards, the tape read and
  // the closing ask, are never sent at all.
  //
  // The translator is a small free model running on this machine. An
  // ANTHROPIC_API_KEY, if one is ever set, upgrades it and changes
  // nothing else — the guards are the same either way, because the
  // guards are the part that matters.
  // Translation exists to be SPOKEN. With the voice off nothing reads
  // these lines aloud and nothing puts them on screen — the cards are
  // Hebrew by design — so running a model to produce English that no
  // one will ever hear is a minute of runner time and a class of bug
  // for nothing. One condition rather than two env flags that can
  // disagree with each other.
  const HEBREW = (process.env.REEL_VOICE_LANG || 'he') === 'he';
  if (!HEBREW && process.env.REEL_TRANSLATE !== '0' && process.env.REEL_VOICE !== '0') {
    try {
      const { translate, speakable } = await import('./translate.js');
      const src = deck.slides.map(sl => (sl.own ? null : sl.headline ?? null));
      const r = await translate(src);
      if (r) {
        const { connective } = await import('./compose.js');
        let used = 0;
        r.lines.forEach((en, i) => {
          if (!en) return;
          deck.slides[i].say = speakable(en);
          used++;
        });
        // The connectives go on LAST, over whatever each card ended up
        // saying — a translated headline or the structured line it
        // fell back to. Numbering only the translated ones produced
        // "Also," on the second story and nothing on the third when
        // the middle one had been rejected, which is the join sounding
        // like a fault rather than a sentence.
        let beat = 0;
        deck.slides.forEach(sl => {
          if (sl.own || !sl.say) return;
          sl.say = connective(beat++) + sl.say;
        });
        say(`translated ${used}/${src.filter(Boolean).length} headline(s) · ${r.backend}`);
        // A rejection is the guard doing its job, and it is the single
        // most interesting line this run can print — it means a model
        // tried to state a number the source never gave.
        for (const bad of r.rejected)
          say(`  REJECTED (${bad.why}) — ${bad.en || '(empty)'}\n     source: ${bad.he}`);
      }
    } catch (e) {
      say(`translation unavailable — ${e.message}; keeping the structured lines`);
    }
  }

  const dir = join('./out', deck.key.replace(/[:]/g, '').replace('R', 'R-'));
  // Two passes over the same deck: the market, then him and the line
  // on nothing. Rendered apart so they can be moved apart.
  const { files: bgs } = await renderDeck(deck, dir, { format: 'jpeg', layer: 'bg' });
  const { files: fgs } = await renderDeck(deck, dir, { format: 'png', layer: 'fg' });
  say('rendered', bgs.length, 'scene(s) in two planes');

  // ── the narration ────────────────────────────────────────
  // English over Hebrew boards, from lines compose built out of
  // figures the parser matched — never a translation, because a
  // paraphrased financial headline is a machine for inventing
  // numbers, and this account has already published one.
  //
  // Every failure here is soft on purpose. A missing Piper, a slow
  // model download, a line that will not synthesise: each costs the
  // narration and nothing else. A silent reel is a reel; no reel is
  // the day's only chance at a stranger, gone.
  const { holdsFor, MAX_HOLD, moodOf } = await import('./reel.js');
  let voices = null, holds = null;
  if (process.env.REEL_VOICE !== '0') {
    const { ensureVoice, sayAll, seconds, haveHebrew, sayAllHe } = await import('./voice.js');
    const t0 = Date.now();
    if (HEBREW ? await haveHebrew() : await ensureVoice()) {
      try {
        // All six lines in one process. One model load, not six.
        voices = await (HEBREW ? sayAllHe : sayAll)(deck.slides.map(sl => sl.say), dir);
        if (!voices.some(Boolean)) throw new Error('no line was spoken');
        const secs = [];
        for (const [i, wav] of voices.entries()) {
          const len = wav ? await seconds(wav).catch(() => 0) : 0;
          // Silence beats a cut word. A line longer than a scene can
          // hold is dropped whole rather than played and chopped —
          // half a sentence over a card reads as broken; silence
          // reads as a choice.
          if (len > MAX_HOLD) {
            say(`  voice ${i + 1} dropped — ${len.toFixed(1)}s exceeds the ${MAX_HOLD}s scene cap`);
            voices[i] = null; secs.push(0);
          } else secs.push(len);
        }
        holds = holdsFor(secs, deck.slides.length);
        say(`narrated ${voices.filter(Boolean).length}/${deck.slides.length} scene(s)`
          + ` in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } catch (e) {
        // Narration is the one part of a reel that is optional.
        say(`voice failed — ${e.message}; the reel goes out with the bed alone`);
        voices = null; holds = null;
      }
    } else {
      say('no voice on this runner — the reel goes out with the bed alone');
    }
  }

  const mp4 = join(dir, 'reel.mp4');
  // A proof film does not take its mood from the market.
  //
  // moodOf reads the direction of the day's numbers and picks the bed
  // to match — right for a bulletin, wrong here: a call that correctly
  // predicted a crash is a GOOD day for this account, and scoring it
  // with the falling-market bed tells the viewer the opposite of the
  // thing the film is about. The proof reel always gets its own bed.
  const mood = proofHit ? 'proof' : moodOf(deck.slides);
  const built = await buildReel(bgs, fgs, mp4, { audio: audioBed(mood), voices, holds });
  say(`encoded ${built.seconds}s · ${built.scenes} scenes · ${built.audio} · ${mood}`);

  if (DRY) { say('DRY RUN OK —', mp4); return; }
  if (reviewing()) {
    say('REVIEW — the reel goes to Telegram, NOT published');
    await handOff(mp4, `🖼️ רילס לבדיקה (${reelKind}${voices ? ', עם קול' : ', בלי קול'})\n\n${deck.caption}`);
    return;
  }

  const { upload, remove, publishReel } = await import('./publish/api.js');
  const prefix = deck.key.replace(/[:]/g, '');
  // The cover goes up as an image beside the video so the profile
  // grid shows the hook rather than whatever frame Instagram picks.
  const urls = await upload([mp4, bgs[0]], prefix);
  say('uploaded');
  // The row exists BEFORE the attempt, so a reel that Meta refuses
  // leaves a record instead of vanishing. It counts toward nothing
  // until it is 'posted', so a failure never eats the day's second
  // slot — it just stops the failure from being invisible.
  await upsertWindow(deck.key, floor, Math.floor(Date.now() / 1000));
  try {
    const r = await publishReel(urls[0], deck.caption, { coverUrl: urls[1] });
    say(`POSTED ${r.permalink ?? r.id}`);
    // A proof reel has no template — it has a claim. Rotating the
    // wardrobe on one would push the news templates out of order for
    // a film that never used them.
    if (tpl) await keepTemplate(tplRecent, tpl.id);
    if (proofHit) await markClaimReeled(proofHit.id);
    // The scoreboard RE-tells calls on purpose — it is the record, not
    // a new claim — so it never spends them.
    await setWindow({ key: deck.key, status: 'posted', slides: bgs.length,
      posted_at: Math.floor(Date.now() / 1000) });
    await setPublished(deck.key, { media_id: r.id, permalink: r.permalink,
      choices: { kind: reelKind,
        ...(tpl ? { template: String(tpl.id), name: tpl.name } : {}),
        ...(proofHit ? { claim: proofHit.id, symbol: proofHit.symbol,
                         move: proofHit.move_pct, days: proofHit.days_after } : {}),
        seconds: built.seconds, audio: built.audio, mood,
        // Whether a reel was narrated is the whole question this
        // format is asking, so it is recorded beside the result
        // rather than inferred from the log later.
        voice: voices ? voices.filter(Boolean).length : 0 } });
    await recordClaims(rows, deck, { wkey: deck.key, media_id: r.id,
      permalink: r.permalink ?? null, posted_at: Math.floor(Date.now() / 1000) });
    await handOff(mp4, deck.caption);
    await logRun(deck.key, 'reel', true, r.permalink ?? r.id);
    await notify(`🎬 ${deck.key} — reel live (${built.seconds}s)\n${r.permalink ?? ''}`);
    await shareToChannel(r.permalink, deck.caption.split('\n')[0]);
  } catch (e) {
    say('REEL FAILED —', e.message);
    await setWindow({ key: deck.key, status: 'failed', slides: bgs.length, error: e.message });
    await logRun(deck.key, 'reel', false, e.message);
    await notify(`❌ reel ${deck.key}\n${e.message}`);
    process.exitCode = 1;
  } finally {
    await remove([mp4, bgs[0]], prefix);
  }
}

async function main() {
  // Reading the account back is not publishing: it ingests nothing,
  // and the kill switch, the active hours and the failure latch have
  // no opinion about a run that only asks questions. It does still
  // need the live token, so it sits after that and before every rail.
  if (process.argv.includes('--ingest') && !INSIGHTS) {
    try {
      const { fetchRecent } = await import('./ingest.js');
      const { withMedia } = await import('./db.js');
      const pinned = (await getState(PEER_KEY)) ?? null;
      const { rows, peer } = await fetchRecent(80, await withMedia(), pinned);
      const fresh = await putMessages(rows);
      if (peer) await setState(PEER_KEY, peer);
      // "ingested 80" for four days running, while nothing published.
      //
      // 80 was the number FETCHED, and fetchRecent always fetches 80.
      // The log said the same thing whether the channel had posted
      // thirty times or not at all since the last tick, so the one
      // number that mattered — how many were NEW — was the one number
      // it did not print. Every track then went quiet in its own
      // vocabulary ("nothing unstoried", "nothing unconsumed", "only
      // 2 messages in the window") and none of them said why.
      say(`ingested ${rows.length} message(s), ${fresh} new`);

      // And if the source has stopped talking, say so out loud —
      // but only when silence would actually be strange.
      //
      // The first version of this alarm used "nothing new for eight
      // hours", which is wrong twice over and would have cried wolf
      // until it was ignored. The channel posts US market news: it
      // goes quiet overnight for twelve hours as a matter of course,
      // and all weekend, because the market it reports on is shut. It
      // was exactly that weekend silence — Saturday the 12th and
      // Sunday the 13th — that looked like a dead pipeline and was
      // not one.
      //
      // So the question is not "how long has it been quiet" but "has
      // it been quiet when it had no business being". On a US trading
      // day, by early afternoon in Israel, a live channel has posted.
      // That is the only moment worth checking.
      const { newestMessageTs } = await import('./db.js');
      const newest = await newestMessageTs();
      const staleH = Number(process.env.STALE_SOURCE_HOURS || 6);
      const ageH = newest ? (Date.now() / 1000 - newest) / 3600 : Infinity;
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ,
        weekday: 'short', hour: '2-digit', hour12: false })
        .formatToParts(new Date()).reduce((a, x) => (a[x.type] = x.value, a), {});
      // Saturday and Sunday the US market is closed and so is the
      // channel. Friday is a trading day and is checked like any other.
      const tradingDay = !['Sat', 'Sun'].includes(parts.weekday);
      const afternoon = Number(parts.hour) >= Number(process.env.STALE_CHECK_HOUR || 14);
      if (tradingDay && afternoon && ageH > staleH) {
        const hrs = Number.isFinite(ageH) ? ageH.toFixed(1) : '∞';
        say(`SOURCE STALE — newest message is ${hrs}h old on a trading afternoon`);
        const last = Number((await getState('stale-alert')) ?? 0);
        // One alert a day, not one an hour.
        if (Date.now() / 1000 - last > 20 * 3600) {
          await setState('stale-alert', Math.floor(Date.now() / 1000));
          await notify(`⚠️ המקור שקט — ההודעה החדשה ביותר בת ${hrs} שעות.\n\n`
            + `הערוץ הפסיק לפרסם, שונה שמו, או שה-session של טלגרם מת. `
            + `כל עוד זה כך, אין סטוריז, אין דייג׳סט ואין ריל — והריצות ימשיכו להיות ירוקות.`);
        }
      }
    } catch (e) {
      // This used to be swallowed with a log line and nothing else.
      //
      // On 6 September the source channel renamed itself and this threw
      // on every tick for seven hours. Every run stayed green, the
      // dashboards looked healthy, and the account simply stopped —
      // the failure mode that takes longest to notice is the one that
      // does not announce itself. A dead source is worth waking
      // somebody for.
      say('INGEST FAILED —', e.message);
      await notify(`❌ ingest failed\n${e.message}\n\nThe source channel may have been renamed or the session may be dead. Nothing new will be posted until this is fixed.`);
      process.exitCode = 1;
    }
  }

  // .env seeds the token once; after that Postgres holds the live one
  // (refresh-token.js writes there, and a runner has no disk).
  const stored = await getToken();
  if (stored) process.env.IG_ACCESS_TOKEN = stored;
  else if (process.env.IG_ACCESS_TOKEN) {
    await setToken(process.env.IG_ACCESS_TOKEN, null);
    say('seeded Instagram token into the database');
  }

  if (INSIGHTS) return runInsights();
  if (ACADEMY) return runAcademy();
  if (EDIT) return runEdit();

  // A review run publishes nothing, so the post-rate guards have no
  // opinion about it — let it render even at the daily cap.
  const stop = (DRY || REVIEW) ? null : await blocked({ stories: STORIES || CALLBACK, reel: REEL });
  if (stop) { say('SKIP —', stop); return; }

  // A reel publishes, so unlike insights it sits BEHIND the kill
  // switch, the active hours and the failure latch — not in front of
  // them with the read-only mode.
  if (CALLBACK) return runCallback();

  if (REEL) {
    // Two slots a day, gated on the LOCAL hour for the same reason the
    // digest is: pg_cron thinks in UTC and Israel moves its clocks
    // twice a year, so a cron expression pinned to the right minute in
    // August is an hour wrong in November. The cron dispatches every
    // hour; this is what makes only two of them do anything.
    const hours = (process.env.REEL_HOURS || '').split(',').map(x => x.trim()).filter(Boolean);
    // The weekly scoreboard sits on an hour of its own, on one day of
    // the week, precisely so it does not eat a news slot — which means
    // this gate has to know about it, or the only run that could ever
    // build it is turned away at the door.
    const scoreHours = (process.env.REEL_SCORE_HOURS || '').split(',')
      .map(x => x.trim()).filter(Boolean);
    const scoreToday = localDayName() === (process.env.REEL_SCORE_DAY || 'Sun').trim();
    const open = scoreToday ? [...hours, ...scoreHours] : hours;
    if (hours.length && process.env.IGNORE_SCHEDULE !== '1' && !DRY
        && !open.includes(String(localHour()))) {
      say(`SKIP — ${localHour()}:xx is not a reel hour (${open.join(', ')})`);
      return;
    }
    return runReel();
  }

  // The story track shares the kill switch, the active hours and the
  // failure latch above, and nothing else: its own cap lives inside.
  if (STORIES && !CATCHUP) return runStories();
  if (STORIES) {
    // One window per run is the normal rhythm; a catch-up walks the
    // day until it runs out of untold hours or hits the daily cap,
    // whichever comes first. The guard is the number of windows in a
    // day, so a bug here costs one wasted run and not an afternoon of
    // stories.
    say('CATCH-UP — telling every hour of today the track still owes');
    for (let i = 0; i < 24; i++) {
      const r = await runStories();
      if (r !== 'done') { say(`catch-up stopped after ${i} set(s) — ${r}`); return; }
    }
    say('catch-up hit its 24-window guard'); return;
  }

  // Three digests a day, not one an hour — stories carry the hour now,
  // and a digest that repeats them an hour later is the same news
  // twice. The gate is HERE rather than in the cron expression
  // because pg_cron thinks in UTC and Israel moves twice a year; this
  // reads the local hour, so 08:31 stays 08:31 through the change.
  const hours = (process.env.DIGEST_HOURS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (hours.length && process.env.IGNORE_SCHEDULE !== '1' && !DRY
      && !process.argv.some(a => a.startsWith('--window='))) {
    const hour = new Intl.DateTimeFormat('en-GB',
      { timeZone: process.env.TZ || 'Asia/Jerusalem', hour: '2-digit', hour12: false })
      .format(new Date());
    if (!hours.includes(String(Number(hour)))) {
      say(`SKIP — ${hour}:xx is not a digest hour (${hours.join(', ')})`);
      return;
    }
  }

  return runEvening();
}

/**
 * Hand the finished film to a person, with its caption.
 *
 * TikTok and YouTube both gate automated PUBLIC posting behind an app
 * audit, so until one is granted the second audience is reached by a
 * human spending thirty seconds — and the only thing standing between
 * them and that is having the file and the words on the phone. This
 * costs nothing and needs nobody's approval.
 *
 * Soft in every direction: a failure here must never touch a reel
 * that is already live.
 */
async function handOff(file, caption) {
  if (process.env.REEL_HANDOFF === '0') return;
  let c = null;
  try {
    c = await connect(); await c.connect();
    const to = await deliver(c, file, caption);
    say(`handed the mp4 to Telegram (${to}) for cross-posting`);
  } catch (e) { say(`telegram hand-off failed — ${e.message}`); }
  finally {
    if (c) { try { await c.disconnect(); } catch {} try { await c.destroy(); } catch {} }
  }
}

/**
 * The post, shared where the audience already is: the Telegram
 * channel the news comes from. Only when TG_SHARE_TARGET is set and
 * this session may write there; soft in every direction.
 */
async function shareToChannel(permalink, title) {
  const to = process.env.TG_SHARE_TARGET;
  if (!to || !permalink) return;
  let c = null;
  try {
    c = await connect(); await c.connect();
    await c.sendMessage(to, { message: `${title}\n\nעכשיו באינסטגרם 👇\n${permalink}` });
    say(`shared to Telegram (${to})`);
  } catch (e) { say(`telegram share skipped — ${e.message}`); }
  finally { if (c) { try { await c.disconnect(); } catch {} try { await c.destroy(); } catch {} } }
}

async function notify(text) {
  let c = null;
  try {
    c = await connect(); await c.connect();
    await alert(c, text);
  } catch (e) { console.warn('telegram alert failed:', e.message); }
  finally {
    if (c) { try { await c.disconnect(); } catch {} try { await c.destroy(); } catch {} }
  }
}

// gramJS keeps an update loop alive after the work is done — without an
// explicit exit the process idles until the runner's job timeout, which
// is how one failed tick ate seven minutes of a one-hour slot.
// RESUME=1 lifts a pause without anyone touching SQL — it is a
// checkbox on the workflow, because the person who needs it is
// looking at a red run, not a psql prompt.
if (process.env.RESUME === '1') {
  const n = await clearFailed();
  say(`resume — retired ${n} failed window(s)`);
}

try { await main(); } finally { await close(); }
process.exit(process.exitCode ?? 0);
