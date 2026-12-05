// C:\Me\AppMoney\MeParisPortifs\scores-sync.js
// v6.4.0 — Synchronisation basée sur score-fetcher (indépendant de The Odds API)
const { pool } = require('./db');
const logger = require('./logger');
const { fetchScoreAvecFallback, determinerIssue } = require('./score-fetcher');

async function syncScoresAndValidate() {
  const start = Date.now();
  logger.info('[Scores-Sync] ▶️ Démarrage...');

  try {
    // Récupère tous les matchs en attente (terminés depuis > 2h, < 7j)
    const { rows: matchs } = await pool.query(
      `SELECT id, external_id, sport, equipe1, equipe2, commence_at
         FROM matches_cache
        WHERE termine = FALSE
          AND commence_at < NOW() - INTERVAL '2 hours'
          AND commence_at > NOW() - INTERVAL '7 days'
          AND external_id IS NOT NULL
        LIMIT 50`
    );

    if (!matchs.length) {
      logger.info('[Scores-Sync] Aucun match en attente.');
      return;
    }
    logger.info(`[Scores-Sync] ${matchs.length} match(s) à vérifier.`);

    let totalValidated = 0;
    let totalSkipped = 0;
    const usersToCheck = new Set();

    for (const match of matchs) {
      try {
        const scoreData = await fetchScoreAvecFallback(match);
        
        if (!scoreData) {
          totalSkipped++;
          continue;
        }

        const resultat = determinerIssue(scoreData.score1, scoreData.score2);
        if (!resultat) {
          logger.warn(`[Scores-Sync] ⚠️ Score invalide pour ${match.external_id}: ${scoreData.score1}-${scoreData.score2}`);
          totalSkipped++;
          continue;
        }

        logger.info(`[Scores-Sync] ✅ ${match.equipe1} ${scoreData.score1}-${scoreData.score2} ${match.equipe2} → ${resultat} (via ${scoreData.source})`);

        await pool.query(
          `UPDATE matches_cache SET termine = TRUE, resultat = $1, score1 = $2, score2 = $3, updated_at = NOW() WHERE id = $4`,
          [resultat, scoreData.score1, scoreData.score2, match.id]
        );

        const validated = await validerSaisiesPourMatch(match.external_id, resultat);
        totalValidated++;
        validated.emails.forEach(em => usersToCheck.add(em));
        
        if (validated.count > 0) {
          logger.info(`[Scores-Sync] 💰 ${validated.count} saisie(s) validée(s) pour ${match.external_id}`);
        }

      } catch (matchErr) {
        logger.error(`[Scores-Sync] ❌ Erreur match ${match.external_id} : ${matchErr.message}`);
      }
    }

    // Vérification des suspensions IA après traitement
    for (const email of usersToCheck) {
      try {
        const iaMod = require('./routes-ia');
        if (iaMod.checkAndCreateSuspension) {
          const u = await pool.query(`SELECT category FROM users WHERE email = $1`, [email]);
          await iaMod.checkAndCreateSuspension(email, u.rows[0]?.category || 'free');
        }
      } catch (err) { logger.warn(`[Scores-Sync suspension] ${email}: ${err.message}`); }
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
          const margeGain = Number((gainBrut * 0.06).toFixed(2)); // Marge 6%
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