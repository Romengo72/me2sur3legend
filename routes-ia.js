// C:\Me\AppMoney\MeParisPortifs\routes-ia.js
// v6.4.1 — Utilise ai-client.js pour callAI et safeParseJson (évite les imports circulaires)
const express = require('express');
const rateLimit = require('express-rate-limit');
const { pool } = require('./db');
const { authenticateToken, requireCategory, requireAdmin } = require('./utils');
const logger = require('./logger');

// ⭐ Importation depuis le nouveau module isolé
const { callAI, safeParseJson, getActiveProvider } = require('./ai-client');

const router = express.Router();

/* ═══════════════════════════════════════════════════════════════════ */
/* Rate limits                                                       */
/* ═══════════════════════════════════════════════════════════════════ */
const chatLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.IA_CHAT_RATE_MAX || 30),
  keyGenerator: r => r.user?.email || r.ip,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Limite atteinte (30 messages/heure). Réessayez dans une heure.' }
});

const predictLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.IA_PREDICT_RATE_MAX || 100),
  keyGenerator: r => r.user?.email || r.ip,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Limite atteinte (100 prédictions/heure).' }
});

const adminAutoValidateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.IA_ADMIN_VALIDATE_RATE_MAX || 50),
  keyGenerator: r => r.user?.email || r.ip,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Limite atteinte (50 analyses/heure).' }
});

const adminAutoValidateBatchLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.IA_ADMIN_BATCH_RATE_MAX || 10),
  keyGenerator: r => r.user?.email || r.ip,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Limite atteinte (10 batches/heure = 30 appels IA max).' }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* Seuils de suspension IA (clé ASCII 'legendaire')                  */
/* ═══════════════════════════════════════════════════════════════════ */
const WIN_THRESHOLDS = {
  free:       50_000,
  premium:   100_000,
  vip:       100_000,
  legendaire:100_000
};

const SUSPENSION_DURATION_HOURS = 24 * 7; // 7 jours

/**
 * Vérifie si un utilisateur est suspendu.
 */
async function getUserSuspension(email) {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM ia_suspensions
        WHERE user_email = $1
          AND lifted_at IS NULL
          AND (suspended_until IS NULL OR suspended_until > NOW())
        ORDER BY suspended_at DESC LIMIT 1`,
      [email]);
    return rows[0] || null;
  } catch (e) {
    logger.error('[getUserSuspension]', e.message);
    return null;
  }
}

/**
 * Vérifie si un utilisateur doit être suspendu (gains cumulés 7j).
 */
async function checkAndCreateSuspension(email, category) {
  try {
    const threshold = WIN_THRESHOLDS[category] || WIN_THRESHOLDS.free;
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(montant_eur), 0) AS total, COUNT(*)::int AS nb
         FROM transactions
        WHERE user_email = $1
          AND type = 'win'
          AND date > NOW() - INTERVAL '7 days'`,
      [email]);

    const totalGagne = Number(rows[0].total);

    if (totalGagne < threshold) {
      return { suspended: false, totalGagne, threshold };
    }

    const active = await getUserSuspension(email);
    if (active) {
      return { suspended: true, existing: active, totalGagne, threshold };
    }

    const until = new Date(Date.now() + SUSPENSION_DURATION_HOURS * 3600 * 1000);
    const { rows: susp } = await pool.query(
      `INSERT INTO ia_suspensions(
         user_email, reason, total_won, threshold,
         suspended_at, suspended_until
       ) VALUES ($1, 'successive_wins', $2, $3, NOW(), $4)
       RETURNING *`,
      [email, totalGagne, threshold, until]);

    logger.warn(`[IA Suspension] ${email} suspendu — gains 7j: ${totalGagne.toFixed(2)} XAF >= seuil ${threshold} XAF.`);

    await pool.query(
      `INSERT INTO security_log(user_email, event, severity, details)
       VALUES ($1, 'ia_suspension_created', 'critical', $2)`,
      [email, JSON.stringify({ total_won: totalGagne, threshold, suspended_until: until, category })]);

    return { suspended: true, created: susp[0], totalGagne, threshold };
  } catch (e) {
    logger.error('[checkAndCreateSuspension]', e.message);
    return { suspended: false, error: e.message };
  }
}

/* ═══════════════════════════════════════════════════════════════════ */
/* CHAT IA                                                           */
/* ═══════════════════════════════════════════════════════════════════ */
router.post('/ia/chat', authenticateToken, chatLimiter, async (req, res) => {
  try {
    const { message } = req.body || {};
    if (!message || message.trim().length < 2) {
      return res.status(400).json({ error: 'Message vide' });
    }

    let matchsContext = "Aucun match n'est actuellement disponible.";
    const q = message.toLowerCase();

    try {
      let query = "";
      let params = [];
      const searchTerms = q.split(' ').filter(w => w.length > 3 &&
        !['match','soir','demain','quels','sont','pour','dans','avec','cotes','paris','sport'].includes(w));

      if (searchTerms.length > 0) {
        const likeClauses = searchTerms.map((_, i) =>
          `(equipe1 ILIKE $${i + 1} OR equipe2 ILIKE $${i + 1} OR league ILIKE $${i + 1} OR sport ILIKE $${i + 1})`
        ).join(' OR ');
        params = searchTerms.map(t => `%${t}%`);
        query = `SELECT equipe1, equipe2, league, sport, commence_at, cote_w1, cote_x, cote_w2
                   FROM matches_cache WHERE termine = FALSE AND (${likeClauses})
                   ORDER BY commence_at ASC LIMIT 20`;
      } else {
        query = `SELECT equipe1, equipe2, league, sport, commence_at, cote_w1, cote_x, cote_w2
                   FROM matches_cache WHERE termine = FALSE
                     AND commence_at > NOW()
                     AND commence_at < NOW() + INTERVAL '48 hours'
                   ORDER BY commence_at ASC LIMIT 20`;
      }

      const { rows } = await pool.query(query, params);
      if (rows.length > 0) {
        matchsContext = `Voici les ${rows.length} matchs trouvés :\n`;
        rows.forEach(m => {
          const dateStr = new Date(m.commence_at).toLocaleString('fr-FR', {
            weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
          });
          matchsContext += `- [${m.sport || 'Sport'}] ${m.equipe1} vs ${m.equipe2} (${m.league || 'Compétition'}) le ${dateStr} | Cotes : W1=${m.cote_w1}, X=${m.cote_x}, W2=${m.cote_w2}\n`;
        });
      } else {
        matchsContext = "Aucun match spécifique à cette demande.";
      }
    } catch (dbErr) { logger.warn('[ia/chat] Erreur DB:', dbErr.message); }

    const prompt = `Tu es l'assistant « Pro » de Me2/3Legend. Tu tutoies l'utilisateur.
Voici les données en temps réel :
${matchsContext}

Instructions :
- Si l'utilisateur demande des matchs, liste ceux fournis ci-dessus.
- S'il n'y a pas de match correspondant, propose-lui de vérifier l'onglet "Suggestions".
- Ne JAMAIS inventer un match.

Question : ${message}`;

    const r = await callAI(prompt, { temperature: 0.5, maxTokens: 800 });
    await pool.query(
      `INSERT INTO ia_conversations(user_email, provider, prompt, reponse, tokens)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.email, r.provider, prompt, r.content, r.tokens || 0]);

    res.json({ ok: true, reponse: r.content, provider: r.provider, tokens: r.tokens });
  } catch (e) {
    logger.error('[ia/chat] ❌', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* PRÉDICTION (VIP)                                                  */
/* ═══════════════════════════════════════════════════════════════════ */
router.post('/ia/predict', authenticateToken, requireCategory('vip'), predictLimiter, async (req, res) => {
  try {
    const suspension = await getUserSuspension(req.user.email);
    if (suspension) {
      return res.status(423).json({
        error: `Compte suspendu : gains successifs détectés (${Number(suspension.total_won).toFixed(2)} XAF).`
             + ` Suspension jusqu'au ${new Date(suspension.suspended_until).toLocaleString('fr-FR')}.`,
        code: 'IA_SUSPENDED',
        suspension: {
          total_won: Number(suspension.total_won),
          threshold: Number(suspension.threshold),
          suspended_until: suspension.suspended_until
        }
      });
    }

    const { equipe1, equipe2, cotes } = req.body || {};
    if (!cotes || !cotes['1'] || !cotes['N'] || !cotes['2']) {
      return res.status(400).json({ error: 'Les 3 cotes sont requises' });
    }

    const prompt = `Expert paris : ${equipe1} vs ${equipe2}. Cotes : ${cotes['1']} / ${cotes['N']} / ${cotes['2']}. Résultat probable en JSON : {"prediction":"1|N|2","score":"X-Y","confidence":0-100,"raison":"..."}`;
    const r = await callAI(prompt, { temperature: 0.2, maxTokens: 200 });

    let parsed = null;
    try {
      parsed = safeParseJson(r.content);
      if (!['1', 'N', '2'].includes(String(parsed.prediction))) {
        throw new Error('prediction invalide');
      }
      parsed.confidence = Math.min(100, Math.max(0, Number(parsed.confidence) || 0));
    } catch (err) {
      logger.warn('[ia/predict] Parse invalide:', err.message);
      return res.status(502).json({ error: 'Réponse IA invalide, réessayez.', provider: r.provider });
    }

    res.json({ ok: true, ...parsed, provider: r.provider });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* MATCHS EN ATTENTE (pour l'utilisateur)                            */
/* ═══════════════════════════════════════════════════════════════════ */
router.get('/ia/my-pending-matches', authenticateToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, date, moment, data FROM saisies
        WHERE user_email = $1 AND valide = TRUE
        ORDER BY moment DESC LIMIT 50`,
      [req.user.email]);

    const pending = [];
    for (const s of rows) {
      const validation = s.data.VALIDATION || [];
      for (let idx = 0; idx < validation.length; idx++) {
        const m = validation[idx];
        const hasStatut = m.statuts && (m.statuts['1'] || m.statuts['N'] || m.statuts['2']);
        if (m.valide && !hasStatut) {
          pending.push({
            saisie_id: s.id, idx,
            equipe1: m.equipe1 || '', equipe2: m.equipe2 || '',
            league: m.league || 'Compétition',
            cotes: m.cotes, date: s.date
          });
        }
      }
    }
    res.json(pending);
  } catch (e) {
    logger.error('[ia/my-pending-matches]', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* ADMIN — Validation IA                                             */
/* ═══════════════════════════════════════════════════════════════════ */
router.get('/admin/ia/pending-matches', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, external_id, equipe1, equipe2, sport, league, pays,
              cote_w1, cote_x, cote_w2, commence_at
         FROM matches_cache
        WHERE termine = FALSE AND commence_at IS NOT NULL AND commence_at < NOW()
        ORDER BY commence_at DESC LIMIT 50`);

    const enriched = [];
    for (const m of rows) {
      const s = await pool.query(
        `SELECT COUNT(*)::int AS n FROM saisies
          WHERE valide = TRUE AND data->'VALIDATION' @> $1::jsonb`,
        [JSON.stringify([{ _external_id: m.external_id }])]);
      enriched.push({ ...m, saisies_attente: s.rows[0].n });
    }
    res.json(enriched);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/ia/auto-validate', authenticateToken, requireAdmin, adminAutoValidateLimiter, async (req, res) => {
  try {
    const { match_id } = req.body || {};
    if (!match_id) return res.status(400).json({ error: 'match_id requis' });

    const m = await pool.query(`SELECT * FROM matches_cache WHERE id = $1`, [match_id]);
    if (!m.rows.length) return res.status(404).json({ error: 'Match introuvable' });
    const match = m.rows[0];

    const prompt = `Analyste sportif : ${match.equipe1} vs ${match.equipe2} (${match.league}). Cotes : ${match.cote_w1}/${match.cote_x}/${match.cote_w2}. Résultat probable en JSON : {"resultat":"1|N|2","score":"X-Y","confiance":0-100,"raison":"..."}`;
    const r = await callAI(prompt, { temperature: 0.2, maxTokens: 300 });

    let parsed;
    try {
      parsed = safeParseJson(r.content);
      if (!['1', 'N', '2'].includes(String(parsed.resultat))) {
        throw new Error('resultat invalide');
      }
    } catch (err) {
      logger.warn('[admin/ia/auto-validate] Parse invalide:', err.message);
      return res.status(502).json({ error: 'Réponse IA invalide', raw: r.content.slice(0, 200) });
    }

    res.json({
      ok: true,
      match: { id: match.id, equipe1: match.equipe1, equipe2: match.equipe2, external_id: match.external_id },
      suggestion: parsed
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/ia/auto-validate-batch', authenticateToken, requireAdmin, adminAutoValidateBatchLimiter, async (req, res) => {
  try {
    const max = Math.min(Number(req.body.max) || 3, 5);
    const { rows } = await pool.query(
      `SELECT id, external_id, equipe1, equipe2, league, cote_w1, cote_x, cote_w2
         FROM matches_cache
        WHERE termine = FALSE AND commence_at IS NOT NULL AND commence_at < NOW()
        ORDER BY commence_at DESC LIMIT $1`, [max]);

    const results = [];
    for (const match of rows) {
      try {
        const prompt = `Analyste sportif : ${match.equipe1} vs ${match.equipe2} (${match.league}). Cotes : ${match.cote_w1}/${match.cote_x}/${match.cote_w2}. Résultat probable en JSON : {"resultat":"1|N|2","score":"X-Y","confiance":0-100,"raison":"..."}`;
        const r = await callAI(prompt, { temperature: 0.2, maxTokens: 300 });
        const parsed = safeParseJson(r.content);
        results.push({ match_id: match.id, equipe1: match.equipe1, equipe2: match.equipe2, suggestion: parsed });
      } catch (err) {
        results.push({ match_id: match.id, error: err.message });
      }
    }
    res.json({ ok: true, results });
  } catch (e) {
    logger.error('[admin/ia/auto-validate-batch]', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* ADMIN — Confirmation résultat + crédit gains                      */
/* ═══════════════════════════════════════════════════════════════════ */
router.post('/admin/ia/confirm-result', authenticateToken, requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const { match_id, resultat } = req.body;
    if (!match_id || !['1', 'N', '2'].includes(resultat)) {
      return res.status(400).json({ error: 'match_id et resultat (1, N, 2) requis' });
    }

    const m = await client.query(`SELECT external_id FROM matches_cache WHERE id = $1`, [match_id]);
    if (!m.rows.length) return res.status(404).json({ error: 'Match introuvable' });
    const externalId = m.rows[0].external_id;

    await client.query('BEGIN');
    await client.query(
      `UPDATE matches_cache SET termine = TRUE, resultat = $1, updated_at = NOW() WHERE id = $2`,
      [resultat, match_id]);

    const { rows: saisies } = await client.query(
      `SELECT id, user_email, data FROM saisies
        WHERE valide = TRUE AND data->'VALIDATION' @> $1::jsonb FOR UPDATE`,
      [JSON.stringify([{ _external_id: externalId }])]);

    let updated = 0;
    const usersToCheck = new Set();

    for (const s of saisies) {
      let modified = false;
      const data = s.data;
      let gainTotal = 0;

      for (let idx = 0; idx < (data.VALIDATION || []).length; idx++) {
        const match = data.VALIDATION[idx];
        if (match._external_id !== externalId) continue;
        if (match.statuts && (match.statuts['1'] || match.statuts['N'] || match.statuts['2'])) continue;
        if (!match.valide) continue;

        match.statuts = { '1': null, 'N': null, '2': null };
        if (resultat === '1') match.statuts['1'] = 'vert';
        else if (resultat === 'N') match.statuts['N'] = 'orange';
        else if (resultat === '2') match.statuts['2'] = 'rouge';

        const T = match.tableaux[`T${match.tableauChoisi || 1}`];
        const col = T.find(x => x.col === resultat);
        if (col) {
          const gainBrut = Number(col.mise) * Number(col.cote);
          const margeGain = Number((gainBrut * 0.06).toFixed(2));
          const gainNet = Number((gainBrut - margeGain).toFixed(2));

          match.gainCredite = gainNet;
          match.Ri = gainNet - Number(match.miseDebitee);
          match.validePar = 'IA (Auto)';
          match.valideLe = new Date().toISOString();
          match.settlement_marge = margeGain;
          gainTotal += gainNet;

          if (margeGain > 0) {
            await client.query(
              `INSERT INTO margin_collections(user_email, type, montant, ref_id, note)
               VALUES ($1, 'win', $2, $3, $4)`,
              [s.user_email, margeGain, String(s.id), `Marge 6% sur gain (résultat ${resultat})`]);
          }
        }
        modified = true;
      }

      if (modified) {
        if (gainTotal > 0) {
          await client.query(
            `UPDATE users SET balance = balance + $1, updated_at = NOW() WHERE email = $2`,
            [gainTotal, s.user_email]);
          await client.query(
            `INSERT INTO transactions(user_email, type, montant_eur, ref_id, note)
             VALUES ($1, 'win', $2, $3, $4)`,
            [s.user_email, gainTotal, String(s.id), `Gain IA (résultat ${resultat})`]);
          usersToCheck.add(s.user_email);
        }
        await client.query(`UPDATE saisies SET data = $1 WHERE id = $2`, [data, s.id]);
        updated++;
      }
    }

    await client.query('COMMIT');

    const suspensions = [];
    for (const email of usersToCheck) {
      try {
        const u = await pool.query(`SELECT category FROM users WHERE email = $1`, [email]);
        const result = await checkAndCreateSuspension(email, u.rows[0]?.category || 'free');
        if (result.suspended) suspensions.push({ email, ...result });
      } catch (err) {
        logger.warn('[confirm-result suspension]', err.message);
      }
    }

    res.json({ ok: true, saisies_updated: updated, suspensions_created: suspensions.length, suspensions });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    logger.error('[admin/ia/confirm-result]', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

/* ═══════════════════════════════════════════════════════════════════ */
/* EXPORTS                                                           */
/* ═══════════════════════════════════════════════════════════════════ */
module.exports = router;

// ⭐ Pour compatibilité avec routes-ia-generator.js et les autres modules
module.exports.getUserSuspension = getUserSuspension;
module.exports.checkAndCreateSuspension = checkAndCreateSuspension;
module.exports.WIN_THRESHOLDS = WIN_THRESHOLDS;

// On ré-exporte callAI et safeParseJson pour les modules qui les chercheraient ici
module.exports.callAI = callAI;
module.exports.safeParseJson = safeParseJson;
module.exports.getActiveProvider = getActiveProvider;