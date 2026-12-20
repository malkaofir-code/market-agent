// The queued edit reels: every deck in queue/ is fit to render and sourced.
import { readdirSync, readFileSync } from 'fs';
import { checkDeck, sayLines, withVoice } from '../src/edit.js';
let bad = 0;
const check = (name, got, want) => { const ok = got === want; if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` -> ${got} (want ${want})`}`); };
const dir = new URL('../queue/', import.meta.url);
const ADVICE = /תקנו|תמכרו|כדאי לקנות|כדאי למכור|המלצה שלי/;
const slugs = new Set();
for (const f of readdirSync(dir).filter(x => x.endsWith('.json'))) for (const r of JSON.parse(readFileSync(new URL(f, dir), 'utf8'))) {
  check(`${r.slug}: deck fits`, checkDeck(r.deck).join('; '), '');
  check(`${r.slug}: one slug`, slugs.has(r.slug), false); slugs.add(r.slug);
  check(`${r.slug}: due is a date`, /^\d{4}-\d\d-\d\d$/.test(r.due), true);
  check(`${r.slug}: names its source`, /מקור/.test(r.deck.source || '') && /מקור/.test(r.caption), true);
  check(`${r.slug}: says it is not advice`, r.caption.includes('לא ייעוץ השקעות'), true);
  check(`${r.slug}: ends on a send-to line`, !!r.deck.scenes.at(-1).end && /שלחו למי/.test(JSON.stringify(r.deck.scenes.at(-1))), true);
  check(`${r.slug}: every scene is spoken`, sayLines(r.deck).every(Boolean), true);
  check(`${r.slug}: no advice`, ADVICE.test(JSON.stringify(r.deck) + r.caption), false);
}
const d = withVoice({ scenes: [{ items: [] }, { items: [] }] }, [3, 0]);
check('a spoken scene is held for its line', d.scenes[0].minDur > 3 && d.scenes[1].minDur === undefined, true);
console.log(bad ? `\n${bad} FAILED` : '\nall good'); process.exit(bad ? 1 : 0);
