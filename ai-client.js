// C:\Me\AppMoney\MeParisPortifs\ai-client.js
// Module isolé pour appeler l'IA sans conflit d'importation
const { pool } = require('./db');
const logger = require('./logger');

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

function safeParseJson(text) {
  if (!text || typeof text !== 'string') throw new Error('Réponse IA vide');
  let cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) throw new Error('Aucun objet JSON détecté');
  cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  try { return JSON.parse(cleaned); } catch (_) {}
  throw new Error('Réponse IA invalide (JSON non parsable)');
}

async function getActiveProvider() {
  const { rows } = await pool.query(
    `SELECT key, value FROM company_settings WHERE key IN ('active_ai_provider','openai_key','deepseek_key','anthropic_key')`);
  const cfg = {};
  rows.forEach(r => { cfg[r.key] = r.value; });
  const provider = cfg.active_ai_provider || 'openai';
  const keyMap = {
    openai: cfg.openai_key,
    deepseek: cfg.deepseek_key,
    anthropic: cfg.anthropic_key
  };
  return { provider, apiKey: keyMap[provider] };
}

async function callAI(prompt, opts = {}) {
  const { provider, apiKey } = await getActiveProvider();
  if (!apiKey || !apiKey.trim()) {
    throw new Error(`Clé API pour « ${provider} » non configurée.`);
  }

  const temperature = opts.temperature ?? 0.4;
  const maxTokens = opts.maxTokens ?? 800;

  if (provider === 'openai' || provider === 'deepseek') {
    const url = provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.deepseek.com/v1/chat/completions';
    const model = provider === 'openai' ? 'gpt-4o-mini' : 'deepseek-chat';

    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey.trim()}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature, max_tokens: maxTokens })
    });

    if (!r.ok) throw new Error(`${provider} erreur : ${await r.text()}`);
    const data = await r.json();
    return { content: data.choices?.[0]?.message?.content?.trim() || '', provider };
  }

  if (provider === 'anthropic') {
    const r = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey.trim(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-3-5-sonnet-20241022', max_tokens: maxTokens, temperature, messages: [{ role: 'user', content: prompt }] })
    });
    if (!r.ok) throw new Error('Anthropic erreur');
    const data = await r.json();
    return { content: data.content?.[0]?.text?.trim() || '', provider };
  }

  throw new Error(`Provider inconnu : ${provider}`);
}

module.exports = { callAI, safeParseJson, getActiveProvider };