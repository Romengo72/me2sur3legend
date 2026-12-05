// C:\Me\AppMoney\MeParisPortifs\auto-settlement.js
// v6.4.0 — Utilisation du module score-fetcher avec cascade d'API
const { pool } = require('./db');
const logger = require('./logger');
const crypto = require('crypto');
const { fetchScoreAvecFallback, determinerIssue } = require('./score-fetcher');

const SETTLEMENT_INTERVAL_MS = Number(process.env.SETTLEMENT_INTERVAL_MS || 5 * 60 * 1000);
let isRunning = false;

async function appliquerResultat(externalId, resultat, source, scoreData) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const matchCheck = await client.query(
      `SELECT termine, resultat FROM matches_cache WHERE external_id = $1 FOR UPDATE`,
      [externalId]);

    if (!matchCheck.rows.length) { await client.query('ROLLBACK'); return { applied: false, reason: 'match_not_found' }; }
    if (matchCheck.rows[0].termine && matchCheck.rows[0].resultat) {
      await client.query('ROLLBACK');
      return { applied: false, reason: 'already_settled', resultat: matchCheck.rows[0].resultat };
    }

    await client.query(
      `UPDATE matches_cache SET termine = TRUE, resultat = $1, score1 = $2, score2 = $3, updated_at = NOW() WHERE external_id = $4`,
      [resultat, scoreData.score1, scoreData.score2, externalId]);

    const { rows: saisies } = await client.query(
      `SELECT id, user_email, data FROM saisies
        WHERE valide = TRUE AND data->'VALIDATION' @> $1::jsonb FOR UPDATE`,
      [JSON.stringify([{ _external_id: externalId }])]);

    let nbSaisiesModifiees = 0;
    let totalGainCredite = 0;
    let totalMargeGain = 0;
    const usersToCheck = new Set();

    for (const s of saisies) {
      let modified = false;
      const data = s.data;
      let gainTotal = 0;
      let margeTotal = 0;

      for (let idx = 0; idx < (data.VALIDATION || []).length; idx++) {
        const match = data.VALIDATION[idx];
        if (match._external_id !== externalId) continue;
        if (!match.valide) continue;
        if (match.statuts && (match.statuts['1'] || match.statuts['N'] || match.statuts['2'])) continue;

        match.statuts = { '1': null, 'N': null, '2': null };
        if (resultat === '1') match.statuts['1'] = 'vert';
        else if (resultat === 'N') match.statuts['N'] = 'orange';
        else if (resultat === '2') match.statuts['2'] = 'rouge';

        const tableauKey = `T${match.tableauChoisi || 1}`;
        const T = match.tableaux?.[tableauKey] || [];
        const col = T.find(x => x.col === resultat);

        if (col) {
          const gainBrut = Number(col.mise) * Number(col.cote);
          const margeGain = Number((gainBrut * 0.06).toFixed(2)); // Marge 6%
          const gainNet = Number((gainBrut - margeGain).toFixed(2));

          match.gainCredite = gainNet;
          match.margeGain = margeGain;
          match.Ri = gainNet - Number(match.miseDebitee || 0);
          match.validePar = `IA (${source})`;
          match.valideLe = new Date().toISOString();
          
          gainTotal += gainNet;
          margeTotal += margeGain;
        }
        modified = true;
      }

      if (modified) {
        if (gainTotal > 0) {
          await client.query(`UPDATE users SET balance = balance + $1, updated_at = NOW() WHERE email = $2`, [gainTotal, s.user_email]);
          await client.query(
            `INSERT INTO transactions(user_email, type, montant_eur, ref_id, note) VALUES ($1, 'win', $2, $3, $4)`,
            [s.user_email, gainTotal, String(s.id), `Gain Auto (${source}, résultat ${resultat})`]);
          totalGainCredite += gainTotal;
          usersToCheck.add(s.user_email);
        }

        if (margeTotal > 0) {
          await client.query(
            `INSERT INTO margin_collections(user_email, type, montant, ref_id, note) VALUES ($1, 'win', $2, $3, $4)`,
            [s.user_email, margeTotal, String(s.id), `Marge 6% sur gain (settlement ${source})`]);
          totalMargeGain += margeTotal;
        }

        await client.query(`UPDATE saisies SET data = $1 WHERE id = $2`, [data, s.id]);
        nbSaisiesModifiees++;
      }
    }

    await client.query('COMMIT');

    // Vérification des suspensions IA
    for (const email of usersToCheck) {
      try {
        const { checkAndCreateSuspension } = require('./routes-ia');
        if (typeof checkAndCreateSuspension === 'function') {
          const u = await pool.query(`SELECT category FROM users WHERE email = $1`, [email]);
          await checkAndCreateSuspension(email, u.rows[0]?.category || 'free');
        }
      } catch (err) { logger.warn(`[Auto-Settlement suspension] ${email}: ${err.message}`); }
    }

    logger.info(`[Auto-Settlement] ✅ ${externalId} → ${resultat} (source: ${source}, score: ${scoreData.score1}-${scoreData.score2}) | ${nbSaisiesModifiees} saisie(s), ${totalGainCredite.toFixed(2)} XAF crédités`);
    return { applied: true, resultat, source, score: scoreData, saisies_modifiees: nbSaisiesModifiees, total_gain: totalGainCredite };

  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    logger.error(`[Auto-Settlement] ❌ Erreur ${externalId}: ${e.message}`);
    throw e;
  } finally { client.release(); }
}

async function runAutoSettlement() {
  if (isRunning) return;
  isRunning = true;

  try {
    const { rows: matchs } = await pool.query(
      `SELECT DISTINCT mc.id, mc.external_id, mc.sport, mc.equipe1, mc.equipe2, mc.commence_at
         FROM matches_cache mc
         INNER JOIN saisies s ON s.valide = TRUE AND s.data->'VALIDATION' @> jsonb_build_array(jsonb_build_object('_external_id', mc.external_id))
        WHERE mc.termine = FALSE
          AND mc.commence_at < NOW() - INTERVAL '2 hours'
          AND mc.commence_at > NOW() - INTERVAL '7 days'
          AND mc.external_id IS NOT NULL
        ORDER BY mc.commence_at ASC LIMIT 50`);

    if (!matchs.length) return;

    let nbRegles = 0;
    for (const match of matchs) {
      const scoreData = await fetchScoreAvecFallback(match);
      if (!scoreData) continue;

      const resultat = determinerIssue(scoreData.score1, scoreData.score2);
      if (!resultat) continue;

      const result = await appliquerResultat(match.external_id, resultat, scoreData.source, scoreData);
      if (result.applied) nbRegles++;
    }
  } catch (e) {
    logger.error('[Auto-Settlement] ❌ Erreur globale :', e.message);
  } finally {
    isRunning = false;
  }
}

function startAutoSettlementCron() {
  if (process.env.SETTLEMENT_CRON_ENABLED === 'false') return;
  setTimeout(runAutoSettlement, 30000);
  setInterval(runAutoSettlement, SETTLEMENT_INTERVAL_MS);
}

async function injectTestResult(externalId, scoreHome, scoreAway) {
  const resultat = determinerIssue(scoreHome, scoreAway);
  if (!resultat) throw new Error(`Score invalide : ${scoreHome}-${scoreAway}`);
  return await appliquerResultat(externalId, resultat, 'test_manual', { score1: scoreHome, score2: scoreAway, source: 'test_manual' });
}

module.exports = { runAutoSettlement, startAutoSettlementCron, determinerIssue, fetchScoreAvecFallback, injectTestResult, appliquerResultat };