/**
 * GlowBot Addons — Payment Collection + Appointment Reminders
 * Add these to index.js for extra features (charge more for these!)
 */

const Razorpay = require('razorpay');

// ─── PAYMENT: Collect advance booking deposit ─────────────────────
// Customer says "book" → AI captures booking → send payment link

const razorpay = new Razorpay({
  key_id:     process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

async function createPaymentLink(booking, salon, amount = 500) {
  const link = await razorpay.paymentLink.create({
    amount: amount * 100, // in paise
    currency: 'INR',
    description: `Advance booking: ${booking.service} at ${salon.name}`,
    customer: {
      name:    booking.name,
      contact: booking.customer_phone
    },
    notify: { sms: true, email: false },
    reminder_enable: true,
    notes: { salon_id: salon.id, booking_id: booking.id }
  });
  return link.short_url;
}

// Call this after a booking is captured:
// const payUrl = await createPaymentLink(booking, salon, 300);
// await sendWhatsAppMessage(customerPhone, `To confirm your appointment, please pay ₹300 advance: ${payUrl} 💳`);


// ─── REMINDERS: WhatsApp reminder 24hr before appointment ─────────
// Run this as a cron job (e.g. node reminders.js) or with node-cron

const cron = require('node-cron'); // npm install node-cron

function scheduleReminders(db, sendWhatsAppMessage) {
  // Run every hour
  cron.schedule('0 * * * *', async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const dateStr = tomorrow.toISOString().split('T')[0]; // YYYY-MM-DD

    // Find bookings for tomorrow that haven't been reminded
    const bookings = db.prepare(`
      SELECT b.*, s.name as salon_name
      FROM bookings b
      JOIN salons s ON b.salon_id = s.id
      WHERE b.status = 'confirmed'
        AND b.datetime LIKE ?
        AND b.reminded_at IS NULL
    `).all(`%${dateStr}%`);

    for (const booking of bookings) {
      const msg = `Hi ${booking.customer_name}! 👋 This is a reminder for your appointment at ${booking.salon_name} tomorrow.\n\n📅 Service: ${booking.service}\n⏰ Time: ${booking.datetime}\n\nSee you soon! 💇‍♀️`;

      await sendWhatsAppMessage(booking.customer_phone, msg);

      // Mark as reminded
      db.prepare('UPDATE bookings SET reminded_at = strftime("%s","now") WHERE id = ?').run(booking.id);

      console.log(`✅ Reminder sent to ${booking.customer_phone} for ${booking.service}`);
    }
  });

  console.log('📅 Reminder scheduler started');
}

// Add to your DB schema (run once):
// ALTER TABLE bookings ADD COLUMN reminded_at INTEGER;


// ─── BROADCAST: Send promo to all customers ───────────────────────
// Use sparingly — WhatsApp can ban numbers for spam!

async function sendBroadcast(db, salonId, message, sendWhatsAppMessage) {
  // Get all unique customers for this salon (who messaged in last 30 days)
  const thirtyDaysAgo = Math.floor(Date.now() / 1000) - (30 * 86400);
  const customers = db.prepare(`
    SELECT DISTINCT customer_phone, customer_name
    FROM conversations
    WHERE salon_id = ? AND updated_at > ?
  `).all(salonId, thirtyDaysAgo);

  console.log(`📢 Broadcasting to ${customers.length} customers...`);

  // Send with delay to avoid rate limits
  for (const customer of customers) {
    const personalised = message.replace('{name}', customer.customer_name || 'there');
    await sendWhatsAppMessage(customer.customer_phone, personalised);
    await new Promise(r => setTimeout(r, 1000)); // 1 second delay between messages
  }

  return customers.length;
}

// Example usage — add this as an API endpoint in index.js:
// app.post('/api/salon/:id/broadcast', async (req, res) => {
//   const { message } = req.body;
//   const count = await sendBroadcast(db, req.params.id, message, sendWhatsAppMessage);
//   res.json({ sent: count });
// });

// Sample promo message:
// "Hi {name}! 🌸 Special offer this weekend at Glamour Salon — 20% off all facials! Book now: 9876543210"


// ─── WEBHOOK: Razorpay payment confirmation ───────────────────────
// Add this route to index.js to auto-confirm bookings after payment

function addPaymentWebhook(app, db) {
  app.post('/webhook/razorpay', express.raw({ type: 'application/json' }), (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    const body = req.body.toString();

    // Verify signature
    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(body)
      .digest('hex');

    if (signature !== expected) {
      return res.status(400).json({ error: 'Invalid signature' });
    }

    const event = JSON.parse(body);

    if (event.event === 'payment_link.paid') {
      const bookingId = event.payload.payment_link.entity.notes.booking_id;
      if (bookingId) {
        db.prepare('UPDATE bookings SET status = "confirmed" WHERE id = ?').run(bookingId);
        console.log('💳 Payment received, booking confirmed:', bookingId);
      }
    }

    res.json({ received: true });
  });
}


module.exports = { createPaymentLink, scheduleReminders, sendBroadcast, addPaymentWebhook };
