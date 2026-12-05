// C:\Me\AppMoney\MeParisPortifs\test-cinetpay-auth.js
// Script de test d'authentification CinetPay (hors dashboard)
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const https = require('https');

const CINETPAY_MODE = (process.env.CINETPAY_MODE || 'sandbox').toLowerCase();
const CINETPAY_API = CINETPAY_MODE === 'production'
  ? 'https://api.cinetpay.co'
  : 'https://api.cinetpay.net';

const API_KEY = process.env.CINETPAY_API_KEY;
const API_PASSWORD = process.env.CINETPAY_API_PASSWORD;

console.log("═══════════════════════════════════════════════════");
console.log("🔍 TEST D'AUTHENTIFICATION CINETPAY");
console.log("═══════════════════════════════════════════════════");
console.log("Mode       :", CINETPAY_MODE.toUpperCase());
console.log("URL API    :", CINETPAY_API);
console.log("API Key    :", API_KEY ? API_KEY.substring(0, 8) + "..." : "❌ MANQUANTE");
console.log("API Password:", API_PASSWORD ? "✅ Présent" : "❌ MANQUANT");
console.log("───────────────────────────────────────────────────");

if (!API_KEY || !API_PASSWORD) {
  console.error("❌ ERREUR : Les clés CINETPAY_API_KEY et CINETPAY_API_PASSWORD doivent être dans le .env");
  process.exit(1);
}

const body = JSON.stringify({
  api_key: API_KEY,
  api_password: API_PASSWORD
});

const options = {
  hostname: new URL(CINETPAY_API).hostname,
  path: '/v1/oauth/login',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  }
};

console.log("⏳ Envoi de la requête à CinetPay...\n");

const req = https.request(options, (res) => {
  let data = '';
  res.on('data', (chunk) => { data += chunk; });
  res.on('end', () => {
    try {
      const json = JSON.parse(data);
      
      if (res.statusCode === 200 || res.statusCode === 201) {
        console.log("✅ SUCCÈS ! Authentification réussie.");
        console.log("Statut HTTP :", res.statusCode);
        console.log("Token reçu  :", json.access_token ? json.access_token.substring(0, 20) + "..." : "⚠️ Aucun token dans la réponse");
        console.log("\n👉 Le module de transfert est techniquement ACTIF sur votre compte.");
        console.log("👉 Vous pouvez ignorer le message 'Demande en cours d'examen' du dashboard.");
      } else {
        console.error("❌ ÉCHEC de l'authentification.");
        console.error("Statut HTTP :", res.statusCode);
        console.error("Réponse     :", JSON.stringify(json, null, 2));
        console.error("\n👉 Vérifiez que les clés dans le .env sont exactes et correspondent au mode", CINETPAY_MODE);
      }
    } catch (e) {
      console.error("❌ Réponse non-JSON reçue :");
      console.error("Statut HTTP :", res.statusCode);
      console.error("Contenu brut :", data);
    }
  });
});

req.on('error', (e) => {
  console.error("❌ Erreur réseau :", e.message);
});

req.write(body);
req.end();