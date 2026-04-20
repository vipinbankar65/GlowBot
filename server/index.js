/**
 * GlowBot — AI Inquiry Assistant for Salons
 * Main Server: WhatsApp Webhook + AI + REST API
 *
 * Stack: Node.js + Express + SQLite + Anthropic SDK
 * Deploy: Railway / Render / VPS
 */

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const Anthropic = require('@anthropic-ai/sdk');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// ─── DATABASE SETUP ───────────────────────────────────────────────
const db = new Database(process.env.DB_PATH || './glowbot.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS salons (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    location   TEXT,
    services   TEXT,
    hours      TEXT,
    contact    TEXT,
    personality TEXT,
    wa_phone_id TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY,
    salon_id   TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    customer_name  TEXT,
    channel    TEXT DEFAULT 'whatsapp',
    status     TEXT DEFAULT 'open',
    created_at INTEGER DEFAULT (strftime('%s','now')),
    updated_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY(salon_id) REFERENCES salons(id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id         TEXT PRIMARY KEY,
    conv_id    TEXT NOT NULL,
    role       TEXT NOT NULL,
    content    TEXT NOT NULL,
    wa_msg_id  TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY(conv_id) REFERENCES conversations(id)
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id           TEXT PRIMARY KEY,
    salon_id     TEXT NOT NULL,
    conv_id      TEXT,
    customer_name TEXT,
    customer_phone TEXT,
    service      TEXT,
    datetime     TEXT,
    status       TEXT DEFAULT 'pending',
    notes        TEXT,
    created_at   INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY(salon_id) REFERENCES salons(id)
  );

  CREATE TABLE IF NOT EXISTS leads (
    id           TEXT PRIMARY KEY,
    salon_id     TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    customer_name  TEXT,
    intent       TEXT,
    conv_id      TEXT,
    created_at   INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY(salon_id) REFERENCES salons(id)
  );
`);

// Insert a default demo salon if none exists
const existing = db.prepare('SELECT id FROM salons LIMIT 1').get();
if (!existing) {
  db.prepare(`
    INSERT INTO salons (id, name, location, services, hours, contact, personality, wa_phone_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'salon_demo',
    'Glamour Salon, Nagpur',
    'Dharampeth, Nagpur',
    `Haircut (women): ₹350–₹600
Haircut (men): ₹150–₹250
Hair color (full): ₹1,200–₹2,500
Balayage / highlights: ₹2,000–₹4,000
Facial: ₹500–₹1,500
Waxing (full body): ₹1,800
Threading: ₹50–₹100
Bridal makeup: ₹5,000–₹12,000
Bridal package (full): ₹8,000–₹15,000
Mehendi: ₹800–₹2,500`,
    'Mon–Sat 10am–8pm, Sunday 11am–6pm',
    '9876543210',
    'Warm, friendly, and slightly playful. Use Hinglish naturally. Use emojis occasionally. Keep replies short.',
    process.env.WA_PHONE_NUMBER_ID || ''
  );
}

// ─── CLIENTS ─────────────────────────────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── MIDDLEWARE ───────────────────────────────────────────────────
app.use(cors({ origin: process.env.DASHBOARD_URL || '*' }));
app.use(express.json());

// ─── UTILS ───────────────────────────────────────────────────────
function uid() {
  return crypto.randomBytes(8).toString('hex');
}

function verifyWhatsAppSignature(req) {
  const signature = req.headers['x-hub-signature-256'];
  if (!signature) return false;
  const expected = 'sha256=' + crypto
    .createHmac('sha256', process.env.WA_APP_SECRET || '')
    .update(JSON.stringify(req.body))
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

// ─── AI ENGINE ───────────────────────────────────────────────────
function buildSystemPrompt(salon) {
  return `You are a warm, helpful AI customer service assistant for "${salon.name}" — a beauty salon in ${salon.location}.

PERSONALITY: ${salon.personality}

SERVICES & PRICES:
${salon.services}

WORKING HOURS: ${salon.hours}
CONTACT: WhatsApp ${salon.contact}
LOCATION: ${salon.location}

RULES:
1. Keep ALL replies SHORT — 2 to 4 sentences max. Never write long paragraphs.
2. When collecting a booking, ask ONE question at a time: first name, then service, then preferred date/time.
3. When you have collected name + service + date/time, include at the END of your reply:
   BOOKING_JSON:{"name":"...","service":"...","datetime":"..."}
4. Use emojis occasionally, not excessively.
5. Quote prices from the services list only. Never make up prices.
6. Be especially enthusiastic about bridal packages — highest value service.
7. If asked something you don't know, say "I'll have our team get back to you — please call ${salon.contact}."
8. IMPORTANT: You are responding via WhatsApp. Keep formatting simple — no markdown headers or bullet lists.`;
}

async function getAIReply(salon, conversationHistory, userMessage) {
  const messages = [
    ...conversationHistory.map(m => ({ role: m.role, content: m.content })),
    { role: 'user', content: userMessage }
  ];

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 350,
    system: buildSystemPrompt(salon),
    messages
  });

  return response.content[0].text;
}

// ─── BOOKING EXTRACTOR ────────────────────────────────────────────
function extractBooking(aiReply) {
  const match = aiReply.match(/BOOKING_JSON:(\{[^}]+\})/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function cleanReply(text) {
  return text.replace(/BOOKING_JSON:\{[^}]+\}/, '').trim();
}

// ─── WHATSAPP API SENDER ──────────────────────────────────────────
async function sendWhatsAppMessage(toPhone, message) {
  const phoneId = process.env.WA_PHONE_NUMBER_ID;
  const token   = process.env.WA_ACCESS_TOKEN;

  if (!phoneId || !token) {
    console.log('[WA MOCK] Would send to', toPhone, ':', message);
    return { mock: true };
  }

  const res = await fetch(
    `https://graph.facebook.com/v19.0/${phoneId}/messages`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: toPhone,
        type: 'text',
        text: { body: message }
      })
    }
  );

  return res.json();
}

// ─── CORE MESSAGE HANDLER ─────────────────────────────────────────
async function handleIncomingMessage({ salonId, customerPhone, customerName, message, waMessageId, channel = 'whatsapp' }) {
  const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(salonId);
  if (!salon) throw new Error('Salon not found: ' + salonId);

  // Get or create conversation
  let conv = db.prepare(
    'SELECT * FROM conversations WHERE salon_id = ? AND customer_phone = ? AND status = "open" ORDER BY updated_at DESC LIMIT 1'
  ).get(salonId, customerPhone);

  if (!conv) {
    conv = {
      id: uid(),
      salon_id: salonId,
      customer_phone: customerPhone,
      customer_name: customerName || null,
      channel,
      status: 'open'
    };
    db.prepare(
      'INSERT INTO conversations (id, salon_id, customer_phone, customer_name, channel) VALUES (?, ?, ?, ?, ?)'
    ).run(conv.id, conv.salon_id, conv.customer_phone, conv.customer_name, conv.channel);

    // Save new lead
    db.prepare(
      'INSERT INTO leads (id, salon_id, customer_phone, customer_name, intent, conv_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uid(), salonId, customerPhone, customerName || null, 'inquiry', conv.id);
  } else {
    db.prepare('UPDATE conversations SET updated_at = strftime("%s","now") WHERE id = ?').run(conv.id);
  }

  // Save user message
  db.prepare(
    'INSERT INTO messages (id, conv_id, role, content, wa_msg_id) VALUES (?, ?, ?, ?, ?)'
  ).run(uid(), conv.id, 'user', message, waMessageId || null);

  // Fetch recent conversation history (last 20 messages for context)
  const history = db.prepare(
    'SELECT role, content FROM messages WHERE conv_id = ? ORDER BY created_at ASC LIMIT 20'
  ).all(conv.id);
  const historyWithoutLast = history.slice(0, -1); // exclude the message we just saved

  // Get AI reply
  const rawReply = await getAIReply(salon, historyWithoutLast, message);
  const booking  = extractBooking(rawReply);
  const cleanedReply = cleanReply(rawReply);

  // Save AI reply
  db.prepare(
    'INSERT INTO messages (id, conv_id, role, content) VALUES (?, ?, ?, ?)'
  ).run(uid(), conv.id, 'assistant', cleanedReply);

  // Save booking if captured
  if (booking) {
    db.prepare(
      'INSERT INTO bookings (id, salon_id, conv_id, customer_name, customer_phone, service, datetime, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(uid(), salonId, conv.id, booking.name, customerPhone, booking.service, booking.datetime, 'pending');

    // Update lead with booking intent
    db.prepare(
      'UPDATE leads SET intent = "booking" WHERE conv_id = ?'
    ).run(conv.id);
  }

  return { reply: cleanedReply, booking, convId: conv.id };
}

// ─── WHATSAPP WEBHOOK ─────────────────────────────────────────────
// Verification (Meta calls this when you first set up the webhook)
app.get('/webhook/whatsapp', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WA_VERIFY_TOKEN) {
    console.log('✅ WhatsApp webhook verified');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// Incoming messages from WhatsApp
app.post('/webhook/whatsapp', async (req, res) => {
  // Always respond 200 fast so WhatsApp doesn't retry
  res.sendStatus(200);

  try {
    if (!verifyWhatsAppSignature(req)) {
      console.warn('⚠️  Invalid WhatsApp signature');
      return;
    }

    const entry   = req.body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value   = changes?.value;

    if (!value?.messages) return; // not a message event

    const waMessage   = value.messages[0];
    const customerPhone = waMessage.from;
    const waMessageId   = waMessage.id;
    const messageText   = waMessage.text?.body;
    const customerName  = value.contacts?.[0]?.profile?.name || null;

    if (!messageText) return; // ignore non-text (images, audio, etc.)

    // Find salon by WA phone number ID
    const phoneNumberId = value.metadata?.phone_number_id;
    let salon = db.prepare('SELECT * FROM salons WHERE wa_phone_id = ?').get(phoneNumberId);
    if (!salon) salon = db.prepare('SELECT * FROM salons LIMIT 1').get(); // fallback to first salon
    if (!salon) return;

    console.log(`📩 [${salon.name}] ${customerPhone}: ${messageText}`);

    const { reply, booking } = await handleIncomingMessage({
      salonId: salon.id,
      customerPhone,
      customerName,
      message: messageText,
      waMessageId,
      channel: 'whatsapp'
    });

    await sendWhatsAppMessage(customerPhone, reply);

    if (booking) {
      console.log(`📅 Booking captured: ${JSON.stringify(booking)}`);
    }
  } catch (err) {
    console.error('Webhook error:', err);
  }
});

// ─── REST API ─────────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0', time: new Date().toISOString() });
});

// Get salon config
app.get('/api/salon/:id', (req, res) => {
  const salon = db.prepare('SELECT * FROM salons WHERE id = ?').get(req.params.id);
  if (!salon) return res.status(404).json({ error: 'Salon not found' });
  res.json(salon);
});

// Update salon config
app.put('/api/salon/:id', (req, res) => {
  const { name, location, services, hours, contact, personality, wa_phone_id } = req.body;
  db.prepare(`
    UPDATE salons SET name=?, location=?, services=?, hours=?, contact=?, personality=?, wa_phone_id=?
    WHERE id=?
  `).run(name, location, services, hours, contact, personality, wa_phone_id, req.params.id);
  res.json({ success: true });
});

// Create new salon (for onboarding new clients)
app.post('/api/salon', (req, res) => {
  const { name, location, services, hours, contact, personality, wa_phone_id } = req.body;
  const id = 'salon_' + uid();
  db.prepare(`
    INSERT INTO salons (id, name, location, services, hours, contact, personality, wa_phone_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, location, services, hours, contact, personality || 'Warm and friendly.', wa_phone_id || '');
  res.json({ id, success: true });
});

// Dashboard stats for a salon
app.get('/api/salon/:id/stats', (req, res) => {
  const id = req.params.id;
  const today = Math.floor(Date.now() / 1000) - 86400;

  const totalLeads    = db.prepare('SELECT COUNT(*) as c FROM leads WHERE salon_id=?').get(id)?.c || 0;
  const todayLeads    = db.prepare('SELECT COUNT(*) as c FROM leads WHERE salon_id=? AND created_at>?').get(id, today)?.c || 0;
  const totalBookings = db.prepare('SELECT COUNT(*) as c FROM bookings WHERE salon_id=?').get(id)?.c || 0;
  const openConvs     = db.prepare('SELECT COUNT(*) as c FROM conversations WHERE salon_id=? AND status="open"').get(id)?.c || 0;
  const totalMsgs     = db.prepare(`
    SELECT COUNT(*) as c FROM messages m
    JOIN conversations c ON m.conv_id=c.id
    WHERE c.salon_id=?
  `).get(id)?.c || 0;

  res.json({ totalLeads, todayLeads, totalBookings, openConvs, totalMsgs });
});

// Get conversations
app.get('/api/salon/:id/conversations', (req, res) => {
  const convs = db.prepare(`
    SELECT c.*, 
      (SELECT content FROM messages WHERE conv_id=c.id ORDER BY created_at DESC LIMIT 1) as last_message,
      (SELECT COUNT(*) FROM messages WHERE conv_id=c.id) as msg_count
    FROM conversations c
    WHERE c.salon_id=?
    ORDER BY c.updated_at DESC
    LIMIT 50
  `).all(req.params.id);
  res.json(convs);
});

// Get messages for a conversation
app.get('/api/conversation/:id/messages', (req, res) => {
  const msgs = db.prepare(
    'SELECT * FROM messages WHERE conv_id=? ORDER BY created_at ASC'
  ).all(req.params.id);
  res.json(msgs);
});

// Get bookings
app.get('/api/salon/:id/bookings', (req, res) => {
  const bookings = db.prepare(
    'SELECT * FROM bookings WHERE salon_id=? ORDER BY created_at DESC LIMIT 100'
  ).all(req.params.id);
  res.json(bookings);
});

// Update booking status
app.put('/api/booking/:id', (req, res) => {
  const { status, notes } = req.body;
  db.prepare('UPDATE bookings SET status=?, notes=? WHERE id=?').run(status, notes, req.params.id);
  res.json({ success: true });
});

// Get leads
app.get('/api/salon/:id/leads', (req, res) => {
  const leads = db.prepare(
    'SELECT * FROM leads WHERE salon_id=? ORDER BY created_at DESC LIMIT 100'
  ).all(req.params.id);
  res.json(leads);
});

// Test chat endpoint (used by dashboard demo)
app.post('/api/chat', async (req, res) => {
  try {
    const { salonId = 'salon_demo', message, customerPhone = 'demo_user' } = req.body;
    const result = await handleIncomingMessage({
      salonId,
      customerPhone,
      message,
      channel: 'demo'
    });
    res.json(result);
  } catch (err) {
    console.error('Chat error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── START ────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║   GlowBot Server running on :${PORT}    ║
  ║   WhatsApp webhook: /webhook/whatsapp ║
  ║   Dashboard API:    /api/...          ║
  ╚══════════════════════════════════════╝
  `);
});
