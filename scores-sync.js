// C:\Me\AppMoney\MeParisPortifs\scores-sync.js
// v4.0 — Optimisé : ne traite que les matchs ayant des paris en attente
const { pool } = require('./db');
const logger = require('./logger');
const { fetchScoreAvecFallback, determinerIssue } = require('./score-fetcher');
const { syncAllMatches } = require('./sports-sync');

async function syncScoresAndValidate() {
  const start = Date.now();
  logger.info('[Scores-Sync] ▶️ Démarrage...');

  try {
    // 1. Synchroniser les matchs et cotes de toutes les sources
    await syncAllMatches();

    // 2. ⭐ Récupérer UNIQUEMENT les matchs qui ont des paris en attente
    const { rows: matchs } = await pool.query(
      `SELECT DISTINCT mc.id, mc.external_id, mc.external_ids, mc.sport, mc.equipe1, mc.equipe2, mc.commence_at
         FROM matches_cache mc
         INNER JOIN saisies s ON s.valide = TRUE
            AND s.data->'VALIDATION' @> jsonb_build_array(jsonb_build_object('_external_id', mc.external_id))
        WHERE mc.termine = FALSE
          AND mc.commence_at < NOW() - INTERVAL '2 hours'
          AND mc.commence_at > NOW() - INTERVAL '7 days'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(s.data->'VALIDATION') AS val
            WHERE val->>'_external_id' = mc.external_id
              AND (val->'statuts'->>'1' IS NULL 
               AND val->'statuts'->>'N' IS NULL 
               AND val->'statuts'->>'2' IS NULL)
          )
        ORDER BY mc.commence_at ASC
        LIMIT 50`
    );

    if (!matchs.length) {
      logger.info('[Scores-Sync] Aucun match parié en attente de résultat.');
      return;
    }

    logger.info(`[Scores-Sync] ${matchs.length} match(s) parié(s) à vérifier.`);

    let totalValidated = 0;
    let totalSkipped = 0;

    for (const match of matchs) {
      try {
        const scoreData = await fetchScoreAvecFallback(match);
        if (!scoreData) {
          totalSkipped++;
          continue;
        }

        const resultat = determinerIssue(scoreData.score1, scoreData.score2);
        if (!resultat) {
          totalSkipped++;
          continue;
        }

        await pool.query(
          `UPDATE matches_cache SET termine = TRUE, resultat = $1, score1 = $2, score2 = $3, updated_at = NOW() WHERE id = $4`,
          [resultat, scoreData.score1, scoreData.score2, match.id]
        );

        const validated = await validerSaisiesPourMatch(match.external_id, resultat);
        totalValidated++;
        
        if (validated.count > 0) {
          logger.info(`[Scores-Sync] 💰 ${validated.count} saisie(s) validée(s) pour ${match.equipe1} vs ${match.equipe2}`);
        }
      } catch (matchErr) {
        logger.error(`[Scores-Sync] ❌ Erreur match ${match.id} : ${matchErr.message}`);
      }
    }

    logger.info(`[Scores-Sync] ✅ Terminé : ${totalValidated} validé(s), ${totalSkipped} ignoré(s) en ${Date.now() - start}ms`);
  } catch (e) {
    logger.error('[Scores-Sync] ❌ Erreur globale :', e.message);
  }
}

async function validerSaisiesPourMatch(externalId, resultat) {
  const client = await pool.connect();
  let nbSaisiesModifiees = 0;
  const emails = new Set();

  try {
    await client.query('BEGIN');
    const { rows: saisies } = await client.query(
      `SELECT id, user_email, data FROM saisies
        WHERE valide = TRUE AND data->'VALIDATION' @> $1::jsonb FOR UPDATE`,
      [JSON.stringify([{ _external_id: externalId }])]
    );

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
          const margeGain = Number((gainBrut * 0.06).toFixed(2));
          const gainNet = Number((gainBrut - margeGain).toFixed(2));

          match.gainCredite = gainNet;
          match.margeGain = margeGain;
          match.Ri = gainNet - Number(match.miseDebitee || 0);
          match.validePar = 'Système (Auto)';
          match.valideLe = new Date().toISOString();
          gainTotal += gainNet;
          margeTotal += margeGain;
        }
        modified = true;
      }

      if (modified) {
        if (gainTotal > 0) {
          await client.query(`UPDATE users SET balance = balance + $1 WHERE email = $2`, [gainTotal, s.user_email]);
          await client.query(
            `INSERT INTO transactions(user_email, type, montant_eur, ref_id, note) VALUES ($1, 'win', $2, $3, $4)`,
            [s.user_email, gainTotal, String(s.id), `Gain Auto (score-sync, résultat ${resultat})`]
          );
          emails.add(s.user_email);
        }
        if (margeTotal > 0) {
          await client.query(
            `INSERT INTO margin_collections(user_email, type, montant, ref_id, note) VALUES ($1, 'win', $2, $3, $4)`,
            [s.user_email, margeTotal, String(s.id), `Marge 6% sur gain (score-sync)`]
          );
        }
        await client.query(`UPDATE saisies SET data = $1 WHERE id = $2`, [data, s.id]);
        nbSaisiesModifiees++;
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    logger.error('[Scores-Sync valider]', e.message);
  } finally {
    client.release();
  }
  return { count: nbSaisiesModifiees, emails: Array.from(emails) };
}

module.exports = { syncScoresAndValidate };