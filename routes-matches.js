// C:\Me\AppMoney\MeParisPortifs\routes-matches.js
// v6.4.3 — Vérification en ligne + statut match (termine/en_cours/a_venir)
const express = require('express');
const { pool } = require('./db');
const { authenticateToken, requireAdmin } = require('./utils');
const { syncUpcomingMatches } = require('./matches-sync');
const logger = require('./logger');

const router = express.Router();

const SPORTRADAR_API_KEY = process.env.SPORTRADAR_API_KEY;
const SPORTRADAR_LEVEL = process.env.SPORTRADAR_LEVEL || 'trial';
const SPORTRADAR_BASE = 'https://api.sportradar.com';

const STATUTS_PARIBLES = new Set(['not_started', 'match_about_to_start', 'delayed', 'postponed']);
const STATUTS_TERMINES = new Set(['ended', 'closed']);
const STATUTS_EN_COURS = new Set(['live', 'interrupted', 'suspended', 'abandoned']);

/* ═══════════════════════════════════════════════════════════════════ */
/* Helpers                                                           */
/* ═══════════════════════════════════════════════════════════════════ */

function normaliserNom(nom) {
  return String(nom || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|cf|sc|ac|as|afc|united|city|club|real|atletico|de|the)\b/g, '')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

function similarite(a, b) {
  const na = normaliserNom(a);
  const nb = normaliserNom(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  }
  let communs = 0;
  for (let i = 0; i < Math.min(na.length, nb.length); i++) {
    if (na[i] === nb[i]) communs++;
    else break;
  }
  return communs / Math.max(na.length, nb.length);
}

function chercherMatch(events, equipe1, equipe2) {
  let meilleur = null;
  let meilleurScore = 0;
  for (const ev of events) {
    const se = ev.sport_event || ev;
    const competitors = se.competitors || [];
    const home = competitors.find(c => c.qualifier === 'home');
    const away = competitors.find(c => c.qualifier === 'away');
    if (!home || !away) continue;
    const s1 = similarite(home.name, equipe1);
    const s2 = similarite(away.name, equipe2);
    const s1inv = similarite(away.name, equipe1);
    const s2inv = similarite(home.name, equipe2);
    const score = Math.max((s1 + s2) / 2, (s1inv + s2inv) / 2);
    if (score > meilleurScore) {
      meilleurScore = score;
      meilleur = { se, home, away, score };
    }
  }
  return { meilleur, score: meilleurScore };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    logger.warn(`[Sportradar] ${url}: ${e.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDailySchedules(dateStr) {
  if (!SPORTRADAR_API_KEY) return null;
  const url = `${SPORTRADAR_BASE}/soccer/${SPORTRADAR_LEVEL}/v4/en/schedules/${dateStr}/schedules.json`;
  const data = await fetchWithTimeout(url, {
    headers: { 'accept': 'application/json', 'x-api-key': SPORTRADAR_API_KEY }
  }, 15000);
  return data?.schedules || data?.sport_events || [];
}

async function fetchMatchStatus(externalId) {
  if (!SPORTRADAR_API_KEY || !externalId) return null;
  const url = `${SPORTRADAR_BASE}/soccer/${SPORTRADAR_LEVEL}/v4/en/sport_events/${externalId}/summary.json`;
  const data = await fetchWithTimeout(url, {
    headers: { 'accept': 'application/json', 'x-api-key': SPORTRADAR_API_KEY }
  }, 12000);
  const status = data?.sport_event_status?.status || null;
  const matchStatus = data?.sport_event_status?.match_status || null;
  return status ? { status, match_status: matchStatus } : null;
}

/* ⭐ v6.4.3 : helper statut consolidé */
function determinerStatut(matchDb, sportradarStatus) {
  if (matchDb?.termine) return 'termine';
  if (sportradarStatus && STATUTS_TERMINES.has(sportradarStatus)) return 'termine';
  if (sportradarStatus && STATUTS_EN_COURS.has(sportradarStatus)) return 'en_cours';
  if (matchDb?.commence_at && new Date(matchDb.commence_at) <= new Date()) return 'en_cours';
  return 'a_venir';
}

/* ═══════════════════════════════════════════════════════════════════ */
/* POST /matches/verify-manual — Vérification base + internet        */
/* ═══════════════════════════════════════════════════════════════════ */
router.post('/matches/verify-manual', authenticateToken, async (req, res) => {
  try {
    const { equipe1, equipe2, date } = req.body || {};
    if (!equipe1 || !equipe2) return res.status(400).json({ error: 'equipe1 et equipe2 requis' });

    /* 1. Vérification locale (cache) */
    const local = await pool.query(
      `SELECT id, external_id, commence_at, termine, equipe1, equipe2
         FROM matches_cache
        WHERE termine = FALSE
          AND ((equipe1 ILIKE $1 AND equipe2 ILIKE $2) OR (equipe1 ILIKE $2 AND equipe2 ILIKE $1))
        LIMIT 1`,
      [`%${equipe1}%`, `%${equipe2}%`]
    );

    if (local.rows.length) {
      const m = local.rows[0];
      let srStatus = null;
      if (m.external_id) {
        const live = await fetchMatchStatus(m.external_id);
        if (live) srStatus = live.status;
      }
      const statut = determinerStatut(m, srStatus);
      return res.json({
        trouve: true,
        source: 'cache',
        statut,
        termine: statut === 'termine',
        peut_parier: statut === 'a_venir' && STATUTS_PARIBLES.has(srStatus || 'not_started'),
        match: {
          external_id: m.external_id,
          equipe1: m.equipe1,
          equipe2: m.equipe2,
          commence_at: m.commence_at,
          termine: m.termine
        },
        raison: statut !== 'a_venir'
          ? `Le match est ${statut}. Les paris sont fermés.`
          : null
      });
    }

    /* 2. Vérification en ligne via Sportradar */
    if (!SPORTRADAR_API_KEY) {
      return res.json({
        trouve: false, source: 'aucune', peut_parier: false,
        message: 'SPORTRADAR_API_KEY non configurée — vérification en ligne impossible.'
      });
    }

    const dateStr = date || new Date().toISOString().slice(0, 10);
    const events = await fetchDailySchedules(dateStr);
    if (!events || events.length === 0) {
      return res.json({
        trouve: false, source: 'sportradar', peut_parier: false,
        message: `Aucun match trouvé le ${dateStr} sur Sportradar.`
      });
    }

    const { meilleur, score } = chercherMatch(events, equipe1, equipe2);
    if (meilleur && score >= 0.65) {
      const externalId = meilleur.se.id;
      const statutData = await fetchMatchStatus(externalId);
      const srStatus = statutData?.status || 'not_started';
      const statut = determinerStatut({ commence_at: meilleur.se.start_time, termine: false }, srStatus);
      return res.json({
        trouve: true,
        source: 'sportradar',
        score: Number(score.toFixed(3)),
        statut,
        termine: statut === 'termine',
        peut_parier: statut === 'a_venir' && STATUTS_PARIBLES.has(srStatus),
        match: {
          external_id: externalId,
          equipe1: meilleur.home.name,
          equipe2: meilleur.away.name,
          commence_at: meilleur.se.start_time,
          competition: meilleur.se.sport_event_context?.competition?.name || null
        },
        raison: statut !== 'a_venir' ? `Le match est ${statut}. Les paris sont fermés.` : null
      });
    }

    return res.json({
      trouve: false, source: 'sportradar', score: Number(score.toFixed(3)), peut_parier: false,
      message: score > 0
        ? `Correspondance partielle (${(score * 100).toFixed(0)}%). Vérifiez les noms d'équipes.`
        : `Aucun match correspondant trouvé le ${dateStr}.`
    });
  } catch (e) {
    logger.error('[matches/verify-manual]', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* POST /matches/sync — Synchronisation manuelle (admin)             */
/* ═══════════════════════════════════════════════════════════════════ */
router.post('/matches/sync', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    await syncUpcomingMatches();
    const log = await pool.query(`SELECT * FROM matches_sync_log ORDER BY id DESC LIMIT 1`);
    const data = log.rows[0] || { nb_fetched: 0, nb_inserted: 0, nb_updated: 0 };
    res.json({ ok: true, fetched: data.nb_fetched, inserted: data.nb_inserted, updated: data.nb_updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* GET /matches — Liste (filtre termine optionnel)                   */
/* ═══════════════════════════════════════════════════════════════════ */
router.get('/matches', authenticateToken, async (req, res) => {
  try {
    const { search = '', pays = '', sport = '', date = '', sort = 'commence_asc', limit = 100, offset = 0, termine = '' } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    let where = '';
    const params = [];

    /* ⭐ v6.4.3 : filtre "termine" explicite pour l'admin */
    if (termine === 'true') {
      where = `WHERE termine = TRUE`;
    } else if (termine === 'false') {
      where = `WHERE termine = FALSE`;
    } else {
      where = `WHERE termine = FALSE`;
    }

    if (search) { params.push(`%${search}%`); where += ` AND (equipe1 ILIKE $${params.length} OR equipe2 ILIKE $${params.length})`; }
    if (pays) { params.push(pays); where += ` AND pays = $${params.length}`; }
    if (sport) { params.push(`%${sport}%`); where += ` AND (sport ILIKE $${params.length} OR league ILIKE $${params.length})`; }
    if (date) { params.push(date); where += ` AND commence_at::date = $${params.length}::date`; }
    else if (termine !== 'true') { where += ` AND commence_at > NOW()`; }

    const SORT_MAP = {
      commence_asc: 'commence_at ASC NULLS LAST',
      commence_desc: 'commence_at DESC NULLS LAST',
      updated_desc: 'updated_at DESC NULLS LAST',
      id_asc: 'id ASC',
      id_desc: 'id DESC'
    };
    const orderBy = SORT_MAP[sort] || SORT_MAP.commence_asc;

    const countQ = `SELECT COUNT(*)::int AS total FROM matches_cache ${where}`;
    const countResult = await pool.query(countQ, params);
    const total = countResult.rows[0].total;

    const q = `SELECT * FROM matches_cache ${where} ORDER BY ${orderBy}
               LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    const pageParams = [...params, safeLimit, safeOffset];

    const { rows } = await pool.query(q, pageParams);

    const [sportsList, paysList] = await Promise.all([
      pool.query(`SELECT DISTINCT sport FROM matches_cache WHERE sport IS NOT NULL AND sport <> '' ORDER BY sport`),
      pool.query(`SELECT DISTINCT pays FROM matches_cache WHERE pays IS NOT NULL AND pays <> '' ORDER BY pays`)
    ]);

    res.json({
      matches: rows, total, limit: safeLimit, offset: safeOffset,
      hasMore: safeOffset + rows.length < total,
      facettes: { sports: sportsList.rows.map(r => r.sport), pays: paysList.rows.map(r => r.pays) }
    });
  } catch (e) {
    logger.error('[matches/get]', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* GET /matches/vip-ia — Matchs IA (VIP/Légendaire)                  */
/* ═══════════════════════════════════════════════════════════════════ */
router.get('/matches/vip-ia', authenticateToken, async (req, res) => {
  try {
    const { rows: userRows } = await pool.query(`SELECT category, role FROM users WHERE email = $1`, [req.user.email]);
    const category = userRows[0]?.category || 'free';
    const role = userRows[0]?.role || 'user';
    if (role !== 'admin' && !['vip', 'legendaire'].includes(category)) {
      return res.status(403).json({ error: '🔒 Accès réservé aux membres VIP/Légendaire.' });
    }

    const { search = '', pays = '', league = '', limit = 200 } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);

    let where = `WHERE termine = FALSE
                   AND commence_at > NOW()
                   AND ia_generated = TRUE
                   AND cote_w1 IS NOT NULL
                   AND cote_x IS NOT NULL
                   AND cote_w2 IS NOT NULL`;
    const params = [];

    if (search) { params.push(`%${search}%`); where += ` AND (equipe1 ILIKE $${params.length} OR equipe2 ILIKE $${params.length})`; }
    if (pays) { params.push(pays); where += ` AND pays = $${params.length}`; }
    if (league) { params.push(`%${league}%`); where += ` AND league ILIKE $${params.length}`; }

    const q = `SELECT id, external_id, sport, league, pays, equipe1, equipe2,
                      cote_w1, cote_x, cote_w2, ia_cote_w1, ia_cote_x, ia_cote_w2,
                      ia_generated, ia_confidence, ia_raison, commence_at, source
                 FROM matches_cache ${where} ORDER BY commence_at ASC LIMIT $${params.length + 1}`;
    params.push(safeLimit);

    const { rows } = await pool.query(q, params);
    const [paysList, leaguesList] = await Promise.all([
      pool.query(`SELECT DISTINCT pays FROM matches_cache WHERE pays IS NOT NULL AND pays <> '' AND ia_generated = TRUE ORDER BY pays`),
      pool.query(`SELECT DISTINCT league FROM matches_cache WHERE league IS NOT NULL AND league <> '' AND ia_generated = TRUE ORDER BY league`)
    ]);

    const matches = rows.map(m => ({
      id: m.id, external_id: m.external_id, sport: m.sport, league: m.league, pays: m.pays,
      equipe1: m.equipe1, equipe2: m.equipe2,
      cote_w1: m.ia_cote_w1 || m.cote_w1, cote_x: m.ia_cote_x || m.cote_x, cote_w2: m.ia_cote_w2 || m.cote_w2,
      marche_w1: m.cote_w1, marche_x: m.cote_x, marche_w2: m.cote_w2,
      ia_generated: m.ia_generated, ia_confidence: m.ia_confidence, ia_raison: m.ia_raison,
      commence_at: m.commence_at, source: m.source
    }));

    res.json({
      matches, total: matches.length,
      facettes: { pays: paysList.rows.map(r => r.pays), leagues: leaguesList.rows.map(r => r.league) }
    });
  } catch (e) {
    logger.error('[matches/vip-ia]', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;