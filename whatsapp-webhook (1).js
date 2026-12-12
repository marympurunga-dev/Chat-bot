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
//   AI_API_KEY        key from your AI provider (turns the AI on)
//   AI_MODEL          model name from the provider's dashboard (default grok-3-mini; check it still exists)
//   AI_PROVIDER       'openai' (default: Grok, OpenAI, Groq, etc.) or 'anthropic' (Claude)
//   AI_API_URL        optional, only if you use a provider other than xAI Grok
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
  if (!r.ok) console.error('WA send failed', r.status, (await r.text()).slice(0, 300));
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
async function aiReply(userText) {
  const key = process.env.AI_API_KEY, model = process.env.AI_MODEL || 'grok-3-mini';
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    let url, headers, payload, pick;
    if ((process.env.AI_PROVIDER || 'openai') === 'anthropic') {
      url = process.env.AI_API_URL || 'https://api.anthropic.com/v1/messages';
      headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
      payload = { model, max_tokens: 500, system: SYSTEM, messages: [{ role: 'user', content: userText }] };
      pick = (j) => j && j.content && j.content[0] && j.content[0].text;
    } else {
      url = process.env.AI_API_URL || 'https://api.x.ai/v1/chat/completions';
      headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
      payload = { model, max_tokens: 500, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userText }] };
      pick = (j) => j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    }
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (!r.ok) { console.error('AI error', r.status, txt.slice(0, 300)); return null; }
    const out = pick(j); return out ? String(out).trim().slice(0, 1500) : null;
  } catch (e) { console.error('AI failed', e && e.name); return null; }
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

async function handler(req, res) {
  // 1) Meta checks the URL once with a GET
  if (req.method === 'GET') {
    const q = req.query || {};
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
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return res.status(401).send('Bad signature');
  }
  let body; try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).send('Bad JSON'); }
  try {
    for (const entry of body.entry || []) for (const ch of entry.changes || []) {
      const v = ch.value || {};
      const names = {}; (v.contacts || []).forEach((c) => { names[c.wa_id] = c.profile && c.profile.name; });
      for (const m of v.messages || []) {
        if (await seenBefore(m.id)) continue;
        await handle(m, names[m.from]);
      }
    }
  } catch (e) { console.error(e); }
  return res.status(200).send('OK'); // always 200 so Meta does not retry
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } }; // must come AFTER the export above, or the setting is lost
