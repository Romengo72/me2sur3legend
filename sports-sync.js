// C:\Me\AppMoney\MeParisPortifs\sports-sync.js
// v2.1 — Fix duplicate key, fusion des external_ids, correction URL BigBalls
const { pool } = require('./db');
const logger = require('./logger');

const TIMEOUT_MS = 15000;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normaliserNom(nom) {
  if (!nom) return '';
  return String(nom)
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/fc|cf|sc|ac|as|afc|united|city|club|de|the|real|atletico|calcio|ssc|ss|us/g, '')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

async function upsertMatch(matchData) {
  const client = await pool.connect();
  try {
    const { source, external_id, sport, league, equipe1, equipe2, c1, cN, c2, commence_at, raw } = matchData;
    
    let existingMatch = null;

    // 1. Chercher par ID exact d'abord (le plus sûr)
    const exact = await client.query(`SELECT id, external_ids, cote_w1, cote_x, cote_w2 FROM matches_cache WHERE external_id = $1`, [external_id]);
    if (exact.rows.length) {
      existingMatch = exact.rows[0];
    } else {
      // 2. Chercher par correspondance approximative (équipes + date)
      const n1 = normaliserNom(equipe1);
      const n2 = normaliserNom(equipe2);
      const dateMatch = new Date(commence_at).toISOString().slice(0, 10);
      const fuzzy = await client.query(
        `SELECT id, external_ids, cote_w1, cote_x, cote_w2 FROM matches_cache 
         WHERE DATE(commence_at) = $1 AND (LOWER(equipe1) LIKE $2 OR LOWER(equipe2) LIKE $3)`,
        [dateMatch, `%${n1.substring(0, 5)}%`, `%${n2.substring(0, 5)}%`]
      );
      if (fuzzy.rows.length) {
        existingMatch = fuzzy.rows[0];
      }
    }

    if (existingMatch) {
      // ⭐ MISE À JOUR : Fusion des IDs et conservation des cotes existantes si valides
      const newIds = { ...(existingMatch.external_ids || {}), [source]: external_id };
      const w1 = existingMatch.cote_w1 > 0 ? existingMatch.cote_w1 : c1;
      const x  = existingMatch.cote_x > 0 ? existingMatch.cote_x : cN;
      const w2 = existingMatch.cote_w2 > 0 ? existingMatch.cote_w2 : c2;

      await client.query(
        `UPDATE matches_cache SET 
          external_ids = $1, 
          cote_w1 = $2, cote_x = $3, cote_w2 = $4,
          updated_at = NOW()
         WHERE id = $5`,
        [JSON.stringify(newIds), w1, x, w2, existingMatch.id]
      );
      return 'updated';
    } else {
      // ⭐ INSERTION avec ON CONFLICT pour éviter les crashs
      await client.query(
        `INSERT INTO matches_cache 
          (external_id, external_ids, sport, league, equipe1, equipe2, cote_w1, cote_x, cote_w2, commence_at, source, raw)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (external_id) DO NOTHING`, 
        [
          external_id, 
          JSON.stringify({ [source]: external_id }), 
          sport, league, equipe1, equipe2, c1, cN, c2, commence_at, source, JSON.stringify(raw)
        ]
      );
      return 'inserted';
    }
  } catch (e) {
    logger.error(`[SportsSync] Erreur upsert ${matchData.equipe1} vs ${matchData.equipe2} : ${e.message}`);
    return 'error';
  } finally {
    client.release();
  }
}

async function syncFromOddsApi() {
  const key = process.env.ODDS_API_KEY;
  if (!key) return 0;
  
  const sports = ['soccer_epl', 'soccer_spain_la_liga', 'soccer_italy_serie_a', 'soccer_uefa_champs_league'];
  let count = 0;

  for (const sport of sports) {
    try {
      const res = await fetchWithTimeout(`https://api.the-odds-api.com/v4/sports/${sport}/odds/?apiKey=${key}&regions=eu&markets=h2h`);
      if (!res.ok) continue;
      const data = await res.json();
      
      for (const game of data) {
        let c1 = 0, cN = 0, c2 = 0;
        for (const b of game.bookmakers || []) {
          for (const m of b.markets || []) {
            if (m.key !== 'h2h') continue;
            for (const o of m.outcomes || []) {
              if (o.name === game.home_team) c1 = Math.max(c1, o.price);
              else if (o.name === game.away_team) c2 = Math.max(c2, o.price);
              else if (o.name === 'Draw') cN = Math.max(cN, o.price);
            }
          }
        }
        if (!c1 || !cN || !c2) continue;

        const result = await upsertMatch({
          source: 'theodds',
          external_id: game.id,
          sport: 'soccer',
          league: game.sport_title,
          equipe1: game.home_team,
          equipe2: game.away_team,
          c1, cN, c2,
          commence_at: game.commence_time,
          raw: game
        });
        if (result === 'inserted') count++;
      }
    } catch (e) { logger.warn(`[OddsApi Sync] Erreur ${sport}: ${e.message}`); }
  }
  logger.info(`[OddsApi Sync] ${count} nouveaux matchs ajoutés.`);
  return count;
}

async function syncFromBigBalls() {
  const key = process.env.BIGBALLSDATA_API_KEY;
  if (!key || key === 'votre_cle_bigballs') return 0;

  try {
    // ⭐ Correction de l'URL (sport=soccer au lieu de football)
    const res = await fetchWithTimeout(`https://api.bigballsdata.com/v1/matches?sport=soccer`, {
      headers: { 'Authorization': `Bearer ${key}` }
    });
    if (!res.ok) {
      logger.warn(`[BigBalls Sync] HTTP ${res.status}`);
      return 0;
    }
    
    const { data } = await res.json();
    let count = 0;
    
    for (const m of data) {
      if (!m.has_odds) continue;

      const result = await upsertMatch({
        source: 'bigballs',
        external_id: `bbs_${m.id}`,
        sport: 'soccer',
        league: m.league,
        equipe1: m.home.name,
        equipe2: m.away.name,
        c1: m.odds?.home, cN: m.odds?.draw, c2: m.odds?.away,
        commence_at: m.kickoff_utc,
        raw: m
      });
      if (result === 'inserted') count++;
    }
    logger.info(`[BigBalls Sync] ${count} nouveaux matchs ajoutés.`);
    return count;
  } catch (e) {
    logger.error(`[BigBalls Sync] Erreur : ${e.message}`);
    return 0;
  }
}

async function syncFromFootballData() {
  const key = process.env.FOOTBALL_DATA_API_KEY;
  if (!key || key === 'votre_cle_football_data') return 0;

  try {
    const today = new Date().toISOString().slice(0,10);
    const nextWeek = new Date(Date.now() + 3*24*3600*1000).toISOString().slice(0,10);
    
    const res = await fetchWithTimeout(`https://api.football-data.org/v4/matches?dateFrom=${today}&dateTo=${nextWeek}`, {
      headers: { 'X-Auth-Token': key }
    });
    if (!res.ok) {
      logger.warn(`[FootballData Sync] HTTP ${res.status}`);
      return 0;
    }
    
    const data = await res.json();
    let count = 0;
    
    for (const m of data.matches || []) {
      const result = await upsertMatch({
        source: 'footballdata',
        external_id: `fd_${m.id}`,
        sport: 'soccer',
        league: m.competition.name,
        equipe1: m.homeTeam.name,
        equipe2: m.awayTeam.name,
        c1: 0, cN: 0, c2: 0, // Pas de cotes depuis l'API gratuite
        commence_at: m.utcDate,
        raw: m
      });
      if (result === 'inserted') count++;
    }
    logger.info(`[FootballData Sync] ${count} nouveaux matchs ajoutés.`);
    return count;
  } catch (e) {
    logger.error(`[FootballData Sync] Erreur : ${e.message}`);
    return 0;
  }
}

async function syncAllMatches() {
  await syncFromOddsApi();
  await syncFromBigBalls();
  await syncFromFootballData();
}

module.exports = { syncAllMatches, normaliserNom };