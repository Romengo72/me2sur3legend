// C:\Me\AppMoney\MeParisPortifs\ai-odds-auto.js
// v1.1 — Importation sécurisée de routes-ia
const { pool } = require('./db');
const logger = require('./logger');

async function genererCotesManquantes() {
  logger.info('[AI-Odds] ▶️ Recherche des matchs sans cotes...');
  
  // ⭐ Importation sécurisée pour éviter "callAI is not a function"
  const iaModule = require('./routes-ia');
  const callAI = iaModule.callAI;
  const safeParseJson = iaModule.safeParseJson;

  if (typeof callAI !== 'function') {
    logger.error('[AI-Odds] ❌ Impossible d\'importer callAI depuis routes-ia.js');
    return;
  }
  
  try {
    // On cherche les matchs sans cotes de marché, non générés par l'IA, et à venir
    const { rows: matchs } = await pool.query(`
      SELECT id, equipe1, equipe2, league, pays, sport, commence_at 
      FROM matches_cache
      WHERE (cote_w1 IS NULL OR cote_w1 <= 0)
        AND ia_generated = FALSE
        AND termine = FALSE
        AND commence_at > NOW()
      ORDER BY commence_at ASC
      LIMIT 5
    `);

    if (!matchs.length) {
      logger.info('[AI-Odds] Aucun match sans cotes à traiter.');
      return;
    }

    logger.info(`[AI-Odds] ${matchs.length} match(s) à traiter par l'IA.`);

    for (const m of matchs) {
      try {
        const prompt = `Tu es un analyste sportif professionnel. Génère des cotes réalistes pour ce match :
        Match : ${m.equipe1} vs ${m.equipe2}
        Compétition : ${m.league} (${m.pays})
        Sport : ${m.sport}
        
        Contraintes : La marge doit être d'environ 6% et les cotes comprises entre 1.60 et 15.00.
        Réponds STRICTEMENT en JSON :
        {
          "ia_cote_w1": 2.10,
          "ia_cote_x": 3.40,
          "ia_cote_w2": 3.20,
          "confidence": 75,
          "raison": "Explication courte de l'analyse"
        }`;

        const r = await callAI(prompt, { temperature: 0.3, maxTokens: 300 });
        const parsed = safeParseJson(r.content);

        if (!parsed.ia_cote_w1 || !parsed.ia_cote_x || !parsed.ia_cote_w2) {
          throw new Error('Cotes manquantes dans la réponse IA');
        }

        // On sauvegarde les cotes IA dans la base
        await pool.query(`
          UPDATE matches_cache SET
            ia_cote_w1 = $1, ia_cote_x = $2, ia_cote_w2 = $3,
            ia_raison = $4, ia_confidence = $5, ia_provider = $6,
            ia_generated = TRUE, ia_generated_at = NOW(), updated_at = NOW()
          WHERE id = $7
        `, [
          Number(parsed.ia_cote_w1), 
          Number(parsed.ia_cote_x), 
          Number(parsed.ia_cote_w2),
          parsed.raison || 'Génération automatique', 
          Number(parsed.confidence) || 50,
          r.provider || 'deepseek',
          m.id
        ]);

        logger.info(`[AI-Odds] ✅ Cotes générées pour ${m.equipe1} vs ${m.equipe2}`);

      } catch (err) {
        logger.warn(`[AI-Odds] ❌ Échec pour ${m.equipe1} vs ${m.equipe2} : ${err.message}`);
        // En cas d'échec, on marque comme "généré" pour ne pas boucler indéfiniment
        await pool.query(`UPDATE matches_cache SET ia_generated = TRUE, ia_raison = 'Échec génération' WHERE id = $1`, [m.id]);
      }
    }
  } catch (e) {
    logger.error(`[AI-Odds] Erreur globale : ${e.message}`);
  }
}

function startAiOddsCron() {
  logger.info('[AI-Odds] Cron démarré (toutes les 60 min)');
  setTimeout(genererCotesManquantes, 60000); // Premier lancement après 1 min
  setInterval(genererCotesManquantes, 60 * 60 * 1000);
}

module.exports = { genererCotesManquantes, startAiOddsCron };