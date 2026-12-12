// Zanply WhatsApp bot (Vercel serverless). Replaces the earlier webhook file.
// URL (already saved in Meta): https://zaply-gamma.vercel.app/api/whatsapp-webhook
//
// What it does
//   menu / hi / help     -> shows the menu
//   app                  -> sends the Zanply link
//   group <message>      -> posts <message> into your Zanply group (if the bridge is set up)
//   anything else        -> answered by the AI (if AI_API_KEY is set), otherwise a short hint with the menu
// Replies are plain text, which WhatsApp allows for 24 hours after the person messages you (no template needed).
//
// Vercel env vars
//   WA_TOKEN, WA_PHONE_ID, WA_VERIFY_TOKEN       (required)
//   WA_APP_SECRET                                 (recommended: checks the request really comes from Meta)
//   ZP_BRIDGE_GROUP   group number, e.g. 12 for chat "g:12"   (optional: turns on "group <message>")
//   ZP_BRIDGE_SENDER  phone of a Zanply member of that group, e.g. +254712345678 (the bot posts as this member)
//   AI_API_KEY        key from your AI provider (turns the AI on). This ONE is enough: a gsk_ key (Groq) or an xai- key (xAI Grok)
//                     automatically gets the right URL and a default model.
//   AI_MODEL          optional, only to pick a different model (defaults: Groq llama-3.1-8b-instant, xAI grok-3-mini)
//   AI_PROVIDER       'openai' (default: Grok, OpenAI, Groq, etc.) or 'anthropic' (Claude)
//   AI_API_URL        optional, only for a provider other than Groq or xAI
//   AI_SYSTEM         optional, the bot's instructions
//   DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME   (already set for chat.js)
const crypto = require('crypto');

let pool;
function db() {
  if (!pool) {
    pool = require('mysql2/promise').createPool({
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 4000), user: process.env.DB_USER,
      password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
      ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true }, connectionLimit: 1, maxIdle: 1, idleTimeout: 60000
    });
  }
  return pool;
}

// what happened recently (kept in memory while the server instance is warm); shown by the status page
const events = []; const state = { aiErr: '' };
function log(kind, info) { events.unshift({ at: new Date().toISOString().slice(11, 19) + 'Z', kind, info: String(info).slice(0, 200) }); events.length = Math.min(events.length, 25); }

const MENU = 'Hi, I am the Zanply bot.\n\nSend one of these:\n*menu* - show this list\n*app* - get the Zanply link\n*group your message* - post your message in the Zanply group';
const bridgeOn = () => !!(process.env.ZP_BRIDGE_GROUP && process.env.ZP_BRIDGE_SENDER && process.env.DB_HOST);

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); req.on('error', reject);
  });
}

async function reply(to, text) {
  const r = await fetch('https://graph.facebook.com/v21.0/' + process.env.WA_PHONE_ID + '/messages', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.WA_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: String(text).slice(0, 4000) } })
  });
  if (!r.ok) { const t = (await r.text()).slice(0, 300); console.error('WA send failed', r.status, t); log('SEND FAILED', r.status + ' ' + t); } else log('replied', 'to ' + to);
}

async function seenBefore(id) {
  // Meta retries webhooks; remember message ids so nothing is handled twice
  try {
    await db().query('CREATE TABLE IF NOT EXISTS wa_seen (id VARCHAR(120) PRIMARY KEY, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
    const [r] = await db().query('INSERT IGNORE INTO wa_seen (id) VALUES (?)', [id]);
    return r.affectedRows === 0;
  } catch (e) { return false; }
}

async function postToGroup(text, label) {
  const g = Number(process.env.ZP_BRIDGE_GROUP), me = process.env.ZP_BRIDGE_SENDER;
  const [mem] = await db().query('SELECT 1 FROM group_members WHERE group_id = ? AND phone = ? LIMIT 1', [g, me]);
  if (!mem.length) throw new Error('The bridge sender is not a member of that group.');
  const body = '\uD83D\uDCF2 ' + label + ' (WhatsApp): ' + text;
  await db().query('INSERT INTO group_messages (group_id, sender, body) VALUES (?, ?, ?)', [g, me, body]);
  try { // live update for people who have the group open
    const rt = require('./_realtime');
    if (rt.on()) { const [gm] = await db().query('SELECT phone FROM group_members WHERE group_id = ? AND phone <> ?', [g, me]); await rt.signal(gm.map((x) => x.phone), 'msg', { from: 'g:' + g }); }
  } catch (e) { console.error(e); }
}


// ---- AI replies (Grok by default; any OpenAI-compatible API works; Claude also works) ----
const aiOn = () => !!process.env.AI_API_KEY;
const SYSTEM = process.env.AI_SYSTEM || 'You are the Zanply assistant on WhatsApp. Zanply is a chat app with channels and groups. Reply briefly and clearly in the language the person writes in. Plain text only, no markdown tables. If you are not sure, say so.';
let pickedModel = '', modelList = [];
async function listModels(chatUrl, key) { // ask the provider which models this key may use
  try {
    const r = await fetch(chatUrl.replace(/\/chat\/completions\/?$/, '/models'), { headers: { Authorization: 'Bearer ' + key } });
    const j = await r.json().catch(() => ({}));
    modelList = ((j && j.data) || []).map((m) => m.id).filter(Boolean);
  } catch (e) { modelList = []; }
  return modelList;
}
const chatModel = (ids) => { // prefer a normal chat model, skip speech / safety / embedding ones
  const ok = ids.filter((id) => !/whisper|guard|tts|embed|orpheus|playai|moderation|vision-preview|prompt/i.test(id));
  return ok.find((id) => /llama.*(instant|8b)/i.test(id)) || ok.find((id) => /llama|grok|gpt|mixtral|gemma|qwen/i.test(id)) || ok[0] || '';
};
async function aiReply(userText, retried) {
  const key = process.env.AI_API_KEY;
  const groq = /^gsk_/.test(key || ''); // Groq keys start with gsk_, xAI Grok keys with xai-
  const model = process.env.AI_MODEL || pickedModel || (groq ? 'llama-3.1-8b-instant' : 'grok-3-mini');
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    let url, headers, payload, pick;
    if ((process.env.AI_PROVIDER || 'openai') === 'anthropic') {
      url = process.env.AI_API_URL || 'https://api.anthropic.com/v1/messages';
      headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
      payload = { model, max_tokens: 500, system: SYSTEM, messages: [{ role: 'user', content: userText }] };
      pick = (j) => j && j.content && j.content[0] && j.content[0].text;
    } else {
      url = process.env.AI_API_URL || (groq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.x.ai/v1/chat/completions');
      headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
      payload = { model, max_tokens: 500, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userText }] };
      pick = (j) => j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    }
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (!r.ok && !retried && !process.env.AI_MODEL && /model_not_found|does not exist|decommission/i.test(txt)) { // the default model is not available to this key: find one that is, then retry once
      const pick = chatModel(await listModels(url, key)); if (pick && pick !== model) { pickedModel = pick; log('AI', 'model ' + model + ' not available, using ' + pick); clearTimeout(timer); return aiReply(userText, true); }
    }
    if (!r.ok) { console.error('AI error', r.status, txt.slice(0, 300)); state.aiErr = r.status + ' ' + txt.slice(0, 200); log('AI FAILED', state.aiErr); return null; }
    state.aiErr = '';
    const out = pick(j); return out ? String(out).trim().slice(0, 1500) : null;
  } catch (e) { console.error('AI failed', e && e.name); state.aiErr = String(e && e.message || e); log('AI FAILED', state.aiErr); return null; }
  finally { clearTimeout(timer); }
}

async function handle(m, name) {
  if (m.type !== 'text' || !m.text) return reply(m.from, 'I can only read text messages for now.\n\n' + MENU);
  const raw = String(m.text.body || '').trim(), low = raw.toLowerCase();
  if (/^(menu|help|hi|hello|hey|start|\/start)$/.test(low)) return reply(m.from, MENU);
  if (low === 'app') return reply(m.from, 'Open Zanply here: https://zaply-gamma.vercel.app');
  const gm = raw.match(/^group\s+([\s\S]+)/i);
  if (gm) {
    if (!bridgeOn()) return reply(m.from, 'Posting to the group is not switched on yet.');
    try { await postToGroup(gm[1].trim().slice(0, 1500), name || '+' + m.from); return reply(m.from, 'Posted to the Zanply group \u2713'); }
    catch (e) { console.error(e); return reply(m.from, 'Sorry, I could not post that. Try again later.'); }
  }
  if (aiOn()) {
    const out = await aiReply(raw.slice(0, 1000));
    return reply(m.from, out || 'Sorry, I could not think of an answer just now. Please try again.');
  }
  return reply(m.from, 'I did not understand that.\n\n' + MENU);
}


// ---- status page: https://YOUR-BOT.vercel.app/api/whatsapp-webhook?status=1&key=YOUR_WA_VERIFY_TOKEN ----
async function statusPage(res) {
  const E = process.env, out = [], problems = [];
  const has = (k) => !!E[k];
  const need = ['WA_TOKEN', 'WA_PHONE_ID', 'WA_VERIFY_TOKEN', 'AI_API_KEY'];
  out.push('ENVIRONMENT VARIABLES (set in this Vercel project?)');
  need.concat(['AI_API_URL', 'AI_MODEL', 'AI_PROVIDER', 'WA_APP_SECRET', 'WA_WABA_ID', 'ZP_BRIDGE_GROUP', 'ZP_BRIDGE_SENDER', 'DB_HOST']).forEach((k) => out.push('  ' + k + ': ' + (has(k) ? 'yes' : 'NO' + (need.includes(k) ? '  <-- required' : ''))));
  need.forEach((k) => { if (!has(k)) problems.push(k + ' is not set in this project (variables are not shared between Vercel projects), or you have not redeployed since adding it.'); });

  out.push('', 'WHATSAPP NUMBER');
  if (has('WA_TOKEN') && has('WA_PHONE_ID')) {
    try {
      const r = await fetch('https://graph.facebook.com/v21.0/' + E.WA_PHONE_ID + '?fields=display_phone_number,status,quality_rating', { headers: { Authorization: 'Bearer ' + E.WA_TOKEN } });
      const j = await r.json().catch(() => ({}));
      if (r.ok) out.push('  ' + j.display_phone_number + ' status=' + j.status + ' quality=' + j.quality_rating);
      else { out.push('  Meta refused: ' + ((j.error && j.error.message) || r.status)); problems.push('WA_TOKEN or WA_PHONE_ID is wrong or expired: ' + ((j.error && j.error.message) || r.status)); }
    } catch (e) { out.push('  could not reach Meta: ' + e.message); }
  } else out.push('  skipped (WA_TOKEN or WA_PHONE_ID missing)');

  out.push('', 'WEBHOOK SUBSCRIPTION (is your app connected to the WhatsApp account?)');
  if (has('WA_TOKEN') && has('WA_WABA_ID')) {
    try {
      const r = await fetch('https://graph.facebook.com/v21.0/' + E.WA_WABA_ID + '/subscribed_apps', { headers: { Authorization: 'Bearer ' + E.WA_TOKEN } });
      const j = await r.json().catch(() => ({}));
      const apps = (j.data || []).map((a) => (a.whatsapp_business_api_data && a.whatsapp_business_api_data.name) || a.name || a.id);
      if (!r.ok) out.push('  Meta refused: ' + ((j.error && j.error.message) || r.status));
      else if (!apps.length) { out.push('  NO app is subscribed'); problems.push('No app is subscribed to your WhatsApp account, so Meta sends this bot nothing. Subscribe it (POST /WABA_ID/subscribed_apps).'); }
      else out.push('  subscribed apps: ' + apps.join(', '));
    } catch (e) { out.push('  could not reach Meta: ' + e.message); }
  } else out.push('  skipped (add WA_WABA_ID = 1042489854812166 to check this)');

  out.push('', 'AI');
  if (has('AI_API_KEY')) {
    const t = await aiReply('Reply with the single word: ok');
    out.push('  ' + (t ? 'working, it answered: ' + t.slice(0, 40) : 'FAILED: ' + (state.aiErr || 'no answer')));
    if (!t) problems.push('The AI call fails: ' + (state.aiErr || 'no answer') + '. Check AI_API_KEY, AI_API_URL and AI_MODEL.');
  } else out.push('  skipped (AI_API_KEY missing)');

  if (modelList.length) out.push('  models your key can use: ' + modelList.slice(0, 20).join(', ') + (pickedModel ? '\n  bot is now using: ' + pickedModel : ''));
  out.push('', 'MESSAGES SEEN BY THIS BOT (newest first, cleared when the server restarts)');
  if (!events.length) out.push('  nothing yet');
  events.forEach((e) => out.push('  ' + e.at + '  ' + e.kind + '  ' + e.info));
  if (!events.some((e) => e.kind === 'POST')) problems.push('No message from Meta has reached this bot. Check: Meta callback URL is this project\'s /api/whatsapp-webhook, the app is Live, "messages" is ticked under Webhook fields, and the WhatsApp account is subscribed.');
  events.filter((e) => e.kind === 'POST' && /bad signature/i.test(e.info)).length && problems.push('Meta messages arrive but fail the signature check. Delete WA_APP_SECRET or use the app secret from Meta Basic settings.');

  out.unshift(problems.length ? 'PROBLEMS FOUND (' + problems.length + ')' : 'NO PROBLEMS FOUND', ...problems.map((p, i) => ' ' + (i + 1) + '. ' + p), '');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.status(200).send(out.join('\n'));
}

async function handler(req, res) {
  // 1) Meta checks the URL once with a GET
  if (req.method === 'GET') {
    const q = req.query || {};
    if (q.status) {
      if (!process.env.WA_VERIFY_TOKEN || q.key !== process.env.WA_VERIFY_TOKEN) return res.status(403).send('Forbidden');
      if (q.subscribe && process.env.WA_TOKEN && process.env.WA_WABA_ID) { // &subscribe=1 connects your Meta app to the WhatsApp account's webhooks
        try { const r = await fetch('https://graph.facebook.com/v21.0/' + process.env.WA_WABA_ID + '/subscribed_apps', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.WA_TOKEN } }); log('SUBSCRIBE', r.status + ' ' + (await r.text()).slice(0, 150)); } catch (e) { log('SUBSCRIBE FAILED', e.message); }
      }
      return statusPage(res);
    }
    log('GET', 'verify attempt ' + (q['hub.verify_token'] === process.env.WA_VERIFY_TOKEN ? 'ok' : 'token did not match'));
    if (q['hub.mode'] === 'subscribe' && process.env.WA_VERIFY_TOKEN && q['hub.verify_token'] === process.env.WA_VERIFY_TOKEN) return res.status(200).send(String(q['hub.challenge'] || ''));
    return res.status(403).send('Forbidden');
  }
  if (req.method !== 'POST') return res.status(405).send('Method not allowed');

  // 2) Messages arrive as POST
  const raw = await readRaw(req);
  const secret = process.env.WA_APP_SECRET;
  if (secret) {
    const sig = String(req.headers['x-hub-signature-256'] || '');
    const want = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) { log('POST', 'bad signature'); return res.status(401).send('Bad signature'); }
  }
  let body; try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).send('Bad JSON'); }
  log('POST', 'received from Meta');
  try {
    for (const entry of body.entry || []) for (const ch of entry.changes || []) {
      const v = ch.value || {};
      const names = {}; (v.contacts || []).forEach((c) => { names[c.wa_id] = c.profile && c.profile.name; });
      for (const m of v.messages || []) {
        if (await seenBefore(m.id)) continue;
        log('message', 'from ' + m.from + ' type ' + m.type);
        await handle(m, names[m.from]);
      }
    }
  } catch (e) { console.error(e); log('ERROR', e.message); }
  return res.status(200).send('OK'); // always 200 so Meta does not retry
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } }; // must come AFTER the export above, or the setting is lost
