// GET /api/stats → the all-time leaderboard (races, wins, median confirmation time, head to head with SomniaX).
// Cached at the CDN for a minute, so page views barely touch the store.
import { loadStats, summarize } from '../lib/stats.js';

export async function GET() {
  try {
    const body = summarize(await loadStats());
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=0, must-revalidate', 'vercel-cdn-cache-control': 'max-age=60' } });
  } catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); }
}
