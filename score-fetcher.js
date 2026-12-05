// C:\Me\AppMoney\MeParisPortifs\score-fetcher.js
// v1.3 — Intégration de The Odds API (avec cache par sport) + filtre sports + désactivation payants
const logger = require('./logger');

const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const TIMEOUT_MS = 5000;

const USE_PAID_SOURCES = process.env.USE_PAID_SOURCES === 'true';

// Cache Football-Data (1 appel par jour max)
const fdDailyCache = { date: null, matches: [] };

// ⭐ Cache pour The Odds API (1 appel par sport toutes les 5 min)
const oddsApiCache = new Map();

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

// ─── SOURCE 1 : The Odds API (Payant mais déjà actif) ───
async function fetchTheOddsApi(match) {
  const key = process.env.ODDS_API_KEY;
  if (!key) return null;

  // On ne l'utilise que si l'ID ressemble à celui de The Odds API (chaîne hexa sans "sr:")
  if (match.external_id.startsWith('sr:')) return null;

  try {
    const sport = match.sport || 'soccer';
    const cacheKey = `odds_sport:${sport}`;
    const cached = oddsApiCache.get(cacheKey);

    let scores = [];
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      scores = cached.data;
    } else {
      const url = `https://api.the-odds-api.com/v4/sports/${sport}/scores/?apiKey=${key}&daysFrom=3`;
      const res = await fetchWithTimeout(url);
      
      if (!res.ok) {
        if (res.status === 401) logger.warn(`[TheOddsAPI] ⚠️ HTTP 401 — Quota épuisé ou clé invalide`);
        return null; 
      }
      
      scores = await res.json();
      oddsApiCache.set(cacheKey, { data: scores, timestamp: Date.now() });
    }

    // On cherche le match dans le cache par son ID
    const s = scores.find(x => x.id === match.external_id);
    if (s && s.completed) {
      const home = s.scores?.find(x => x.name === s.home_team);
      const away = s.scores?.find(x => x.name === s.away_team);
      
      if (home && away && home.score !== undefined && away.score !== undefined) {
        return { score1: Number(home.score), score2: Number(away.score), source: 'the-odds-api' };
      }
    }
  } catch (e) { /* Silencieux */ }
  return null;
}

// ─── SOURCE 2 : Big Balls (Gratuit) ───
async function fetchBigBalls(match) {
  const key = process.env.BIGBALLSDATA_API_KEY;
  if (!key || key === 'votre_cle_bigballs') return null;
  try {
    const res = await fetchWithTimeout(
      `https://api.bigballsdata.com/v1/matches?team1=${encodeURIComponent(match.equipe1)}&team2=${encodeURIComponent(match.equipe2)}`,
      { headers: { 'Authorization': `Bearer ${key}` } }
    );
    if (!res.ok) return null; 
    
    const data = await res.json();
    const m = Array.isArray(data) ? data[0] : data;
    if (m && m.status === 'finished' && m.home_score !== undefined) {
      return { score1: m.home_score, score2: m.away_score, source: 'bigballs' };
    }
  } catch (e) { /* Silencieux */ }
  return null;
}

// ─── SOURCE 3 : Football-Data.org (Gratuit) ───
async function fetchFootballDataOrg(match) {
  const key = process.env.FOOTBALL_DATA_API_KEY;
  if (!key || key === 'votre_cle_football_data') return null;
  
  if (match.sport && !['soccer', 'football', 'foot'].includes(match.sport.toLowerCase())) return null; 

  try {
    const dateStr = match.commence_at ? new Date(match.commence_at).toISOString().slice(0,10) : '';
    if (!dateStr) return null;

    if (fdDailyCache.date !== dateStr) {
      const res = await fetchWithTimeout(
        `https://api.football-data.org/v4/matches?dateFrom=${dateStr}&dateTo=${dateStr}`,
        { headers: { 'X-Auth-Token': key } }
      );
      if (!res.ok) return null;
      const data = await res.json();
      fdDailyCache.date = dateStr;
      fdDailyCache.matches = data.matches || [];
    }

    const m = fdDailyCache.matches.find(x => 
      (x.homeTeam.name.includes(match.equipe1) || match.equipe1.includes(x.homeTeam.name)) &&
      (x.awayTeam.name.includes(match.equipe2) || match.equipe2.includes(x.awayTeam.name))
    );

    if (m && m.status === 'FINISHED' && m.score?.fullTime) {
      return { score1: m.score.fullTime.home, score2: m.score.fullTime.away, source: 'football-data.org' };
    }
  } catch (e) { /* Silencieux */ }
  return null;
}

// ─── SOURCE 4 : Sportradar (Payant - Désactivé par défaut) ───
async function fetchSportradar(match) {
  if (!USE_PAID_SOURCES) return null; 
  const key = process.env.SPORTRADAR_API_KEY;
  if (!key) return null;
  try {
    let urn = match.external_id.startsWith('sr:') ? match.external_id : `sr:sport_event:${match.external_id}`;
    const level = process.env.SPORTRADAR_LEVEL || 'trial';
    const res = await fetchWithTimeout(
      `https://api.sportradar.com/soccer/${level}/v4/en/sport_events/${urn}/summary.json`,
      { headers: { 'x-api-key': key } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const status = data?.sport_event_status;
    if (status?.status === 'ended' || status?.status === 'closed') {
      return { score1: status.home_score, score2: status.away_score, source: 'sportradar' };
    }
  } catch (e) { /* Silencieux */ }
  return null;
}

// ─── SOURCE 5 : OddsPapi (Payant - Désactivé par défaut) ───
async function fetchOddsPapi(match) {
  if (!USE_PAID_SOURCES) return null; 
  const key = process.env.ODDSPAPI_KEY;
  if (!key) return null;
  try {
    const res = await fetchWithTimeout(
      `https://v5.oddspapi.io/en/fixtures/settlement?fixtureId=${encodeURIComponent(match.external_id)}&apiKey=${key}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const scores = data?.scores?.result;
    if (scores) {
      return { score1: scores.participant1Score, score2: scores.participant2Score, source: 'oddspapi' };
    }
  } catch (e) { /* Silencieux */ }
  return null;
}

// ─── Chaîne de fallback ───
async function fetchScoreAvecFallback(match) {
  const cacheKey = `score:${match.external_id}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data;

  const sources = [
    { name: 'the-odds-api', fn: fetchTheOddsApi },
    { name: 'bigballs', fn: fetchBigBalls },
    { name: 'football-data.org', fn: fetchFootballDataOrg },
    { name: 'sportradar', fn: fetchSportradar },
    { name: 'oddspapi', fn: fetchOddsPapi }
  ];

  for (const source of sources) {
    const result = await source.fn(match);
    if (result) {
      cache.set(cacheKey, { data: result, timestamp: Date.now() });
      logger.info(`[ScoreFetcher] ✅ ${match.external_id} via ${source.name} : ${result.score1}-${result.score2}`);
      return result;
    }
  }

  logger.warn(`[ScoreFetcher] ⚠️ Aucune source n'a fourni de score pour ${match.external_id} (${match.equipe1} vs ${match.equipe2})`);
  return null;
}

module.exports = { fetchScoreAvecFallback, determinerIssue };