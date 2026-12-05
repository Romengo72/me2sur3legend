// C:\Me\AppMoney\MeParisPortifs\score-fetcher.js
// v3.0 — Récupération des scores via les IDs multiples
const logger = require('./logger');

const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const TIMEOUT_MS = 5000;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function determinerIssue(score1, score2) {
  const s1 = Number(score1), s2 = Number(score2);
  if (!Number.isFinite(s1) || !Number.isFinite(s2) || s1 < 0 || s2 < 0) return null;
  if (s1 > s2) return '1';
  if (s1 < s2) return '2';
  return 'N';
}

async function fetchFromOddsApi(id) {
  const key = process.env.ODDS_API_KEY;
  if (!key) return null;
  try {
    // On doit deviner le sport, on tente soccer par défaut
    const res = await fetchWithTimeout(`https://api.the-odds-api.com/v4/sports/soccer_epl/scores/?apiKey=${key}&daysFrom=3`);
    if (!res.ok) return null;
    const data = await res.json();
    const m = data.find(x => x.id === id);
    if (m && m.completed) {
      const h = m.scores?.find(x => x.name === m.home_team);
      const a = m.scores?.find(x => x.name === m.away_team);
      if (h && a) return { score1: Number(h.score), score2: Number(a.score), source: 'theodds' };
    }
  } catch (e) {}
  return null;
}

async function fetchFromBigBalls(id) {
  const key = process.env.BIGBALLSDATA_API_KEY;
  if (!key) return null;
  try {
    const realId = id.replace('bbs_', '');
    const res = await fetchWithTimeout(`https://api.bigballsdata.com/v1/matches/${realId}`, {
      headers: { 'Authorization': `Bearer ${key}` }
    });
    if (!res.ok) return null;
    const { data } = await res.json();
    if (data.status === 'finished' && data.score) {
      return { score1: data.score.home, score2: data.score.away, source: 'bigballs' };
    }
  } catch (e) {}
  return null;
}

async function fetchFromFootballData(id) {
  const key = process.env.FOOTBALL_DATA_API_KEY;
  if (!key) return null;
  try {
    const realId = id.replace('fd_', '');
    const res = await fetchWithTimeout(`https://api.football-data.org/v4/matches/${realId}`, {
      headers: { 'X-Auth-Token': key }
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.status === 'FINISHED' && data.score?.fullTime) {
      return { score1: data.score.fullTime.home, score2: data.score.fullTime.away, source: 'footballdata' };
    }
  } catch (e) {}
  return null;
}

async function fetchScoreAvecFallback(match) {
  const cacheKey = `score:${match.id}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data;

  const ids = match.external_ids || {};
  let result = null;

  // On essaie dans l'ordre de priorité
  if (ids.theodds) result = await fetchFromOddsApi(ids.theodds);
  if (!result && ids.bigballs) result = await fetchFromBigBalls(ids.bigballs);
  if (!result && ids.footballdata) result = await fetchFromFootballData(ids.footballdata);

  if (result) {
    cache.set(cacheKey, { data: result, timestamp: Date.now() });
    logger.info(`[ScoreFetcher] ✅ ${match.equipe1} vs ${match.equipe2} via ${result.source}`);
    return result;
  }

  logger.warn(`[ScoreFetcher] ⚠️ Aucune source n'a fourni de score pour ${match.equipe1} vs ${match.equipe2}`);
  return null;
}

module.exports = { fetchScoreAvecFallback, determinerIssue };