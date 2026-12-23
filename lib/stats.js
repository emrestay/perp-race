// All-time leaderboard: one small JSON summary in a private Vercel Blob store, updated after every full race
// (not cached replays, not ?vs head to heads, not test rounds). Each venue keeps its race count, wins, how often
// SomniaX (venue id dreamdex) beat it, and its last KEEP confirmation times for a median.
// Without a Blob store (local runs) nothing is written and the summary is the seed.
import { put, get } from '@vercel/blob';
import SEED from './stats-seed.js';

const PATH = 'stats/summary.json', KEEP = 500;
const enabled = () => !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);

export function applyRace(s, r) {
  const out = s ? structuredClone(s) : { since: r.at, races: 0, venues: {} };
  const vs = Object.entries(r.venues).filter(([, v]) => !v.unlisted);
  if (!vs.length) return out;
  out.races++; out.updated = r.at;
  const dd = r.venues.dreamdex && r.venues.dreamdex.confirmed;
  for (const [id, v] of vs) {
    const e = out.venues[id] || (out.venues[id] = { races: 0, finished: 0, wins: 0, beatenBySomniax: 0, beatSomniax: 0, ms: [] });
    e.races++;
    if (v.confirmed != null) { e.finished++; e.ms.push(Math.round(v.confirmed * 10) / 10); if (e.ms.length > KEEP) e.ms.splice(0, e.ms.length - KEEP); }
    if (id !== 'dreamdex') { // head to head with SomniaX, counted only when both finished
      if (dd != null && v.confirmed != null) { if (dd < v.confirmed) e.beatenBySomniax++; else e.beatSomniax++; }
    }
  }
  if (r.winner && out.venues[r.winner]) out.venues[r.winner].wins++;
  return out;
}

const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
// What the page shows: no raw time lists.
export function summarize(s) {
  const venues = Object.fromEntries(Object.entries(s.venues).map(([id, e]) => [id, { races: e.races, finished: e.finished, wins: e.wins, medianMs: median(e.ms), samples: e.ms.length, beatenBySomniax: e.beatenBySomniax, beatSomniax: e.beatSomniax }]));
  return { since: s.since, updated: s.updated, races: s.races, venues };
}

async function read() {
  const r = await get(PATH, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return { data: null, etag: null };
  return { data: JSON.parse(await new Response(r.stream).text()), etag: r.blob && r.blob.etag };
}
export async function loadStats() {
  if (!enabled()) return SEED;
  const { data } = await read(); return data || SEED;
}
// Read, add the race, write back only if nobody wrote in between (ETag); one retry on a clash.
export async function recordRace(r) {
  if (!enabled()) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, etag } = await read();
    const next = applyRace(data || SEED, r);
    try {
      await put(PATH, JSON.stringify(next), { access: 'private', contentType: 'application/json', addRandomSuffix: false, ...(etag ? { ifMatch: etag } : { allowOverwrite: true }) });
      return true;
    } catch (e) { if (attempt || !/precondition/i.test(e.name + ' ' + e.message)) throw e; }
  }
  return false;
}
