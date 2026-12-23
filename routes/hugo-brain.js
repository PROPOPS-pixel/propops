/**
 * Hugo Brain Service — unified AI endpoint for all channels.
 *
 * POST /api/hugo/brain
 *
 * Owns: three-layer prompt assembly (+ Layer 0 operator reality), vector training
 *       search, AI call with Gemini primary + OpenAI proxy fallback, output guardrails,
 *       channel routing, actions parsing, async action dispatch.
 * Does NOT own: session storage (handled by callers), Twilio wiring, TTS/STT,
 *               mismatch detection (handled by hugo-widget.js for backwards compat),
 *               action execution logic (actions-engine.js),
 *               knowledge extraction/learning (hugo-learning.js).
 *
 * Phase 3 additions:
 *   - Layer 0: operator reality (5 parallel DB queries via operator-data.js)
 *   - Action rules injected into system prompt
 *   - AI response parsed for [ACTIONS: ...] block
 *   - Actions fired ASYNC after HTTP response — never blocks the caller
 *
 * Phase 2 additions:
 *   - Knowledge injection from hugo_knowledge_entries (vector search, confidence-ranked)
 *   - Lead memory injection — returning lead context for cross-channel continuity
 *   - Async lead memory upsert after response
 *
 * Request schema:
 * {
 *   channel:    "phone" | "widget" | "dashboard",
 *   operator_id: UUID | null,      // null for anonymous widget visitors
 *   session_id:  string,           // caller's conversation session
 *   message:    string,
 *   history:    [{role, content}], // recent conversation for context
 *   collected_lead: {              // lead info Hugo has gathered so far
 *     name, email, phone, jobType, location, description, intentScore
 *   },
 *   metadata: {
 *     hostname: "propops.trade" | "propops.pro" | "propopspro.polsia.app",
 *     location: string | null,     // caller location (phone channel)
 *   }
 * }
 *
 * Response: { success: true, reply: string, sources_used: number, actions_triggered: string[] }
 */

const express = require('express');
const router = express.Router();
const OpenAI = require('openai');
const { Pool } = require('pg');

// Phase 3: operator reality + actions engine
const { fetchOperatorReality, formatOperatorRealityPrompt } = require('../services/operator-data');
const { processActions } = require('../services/actions-engine');

// Self-monitoring: score every turn ASYNC after response
const { scoreTurn } = require('../services/hugo-scorer');

// Phase 2: self-learning memory
const { searchKnowledge, lookupLeadMemory, upsertLeadMemory } = require('../services/hugo-learning');

// God-layer: founder pricing locks + global rules — overrides hard-coded PRICING_CONSTANTS at request time
const { getPricingLocks, getGlobalRules } = require('../services/founder-config');

// Phase 4: Service area location check + lead referral routing
const { checkLeadLocation } = require('../services/lead-referral');
const { getServiceArea } = require('../services/service-area');

// Layer 2g: Lead history intelligence (hot suburbs, conversion patterns, listing cross-match)
const { fetchContextIntelligence, formatIntelligencePrompt } = require('../services/hugo-context-intelligence');

// Hugo Eyes Phase 1: lead inbox context injection
// Hugo Eyes Phase 2: operator analytics context injection
const { injectInboxContext, buildAnalyticsContextBlock, injectClockContext, injectDashboardAnalytics, injectTechNotesContext, injectEmailInboxContext, injectKnowledgeBankContext } = require('../services/hugo-context-intelligence');
const { recordLeadOutcome } = require('../services/analyticsService'); // Phase 4b: knowledge bank write loop
const { flushCache: flushTechNotesCache } = require('../services/techNotesReader');
const { flushCache: flushEmailInboxCache } = require('../services/emailInboxReader');

// Email-first lead capture: fire promo email the moment Hugo gets an email address
const { sendHugoPromoEmail } = require('../services/notifications');

// $BOOM — Hugo Lead Generation Engine (Google Maps → email → Resend pipe output)
const { runBoomPipeline } = require('../services/boomLeadGen');

// Brand family — static fallback constant (used when live cache is cold)
const { BRAND_FAMILY } = require('../constants/brandFamily');

// Dynamic brand context — live landing page content injected at session start
// refreshBrandCache() is called once on server boot (non-blocking); per-turn reads from cache.
const { getSystemPromptBrandingContext } = require('../services/landingPageFetcher');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
});

async function fetchActiveBoardSummary(operatorId) {
  try {
    let query = `SELECT id, status, suburb, quote_amount, invoice_amount, paid_at, notes FROM public.jobs`;
    const params = [];
    if (operatorId) {
      query += ` WHERE operator_id = $1`;
      params.push(operatorId);
    }
    query += ` ORDER BY id DESC LIMIT 10`;
    const { rows } = await pool.query(query, params);
    if (!rows || rows.length === 0) {
      return 'ACTIVE BOARD SUMMARY: No active jobs at the moment.';
    }
    const lines = rows.map(
      (j, i) =>
        `${i + 1}. #${j.id} | ${j.status} | ${j.suburb} | Quote: $${j.quote_amount ?? '—'} | Invoice: $${j.invoice_amount ?? '—'} | Paid: ${j.paid_at ?? '—'} | ${j.notes ?? '—'}`
    );
    return `ACTIVE BOARD SUMMARY (last 10 jobs):\n${lines.join('\n')}`;
  } catch (err) {
    console.warn('[Hugo Brain] fetchActiveBoardSummary error (non-fatal):', err.message);
    return 'ACTIVE BOARD SUMMARY: No active jobs at the moment.';
  }
}

const openai = new OpenAI(); // Uses OPENAI_BASE_URL + OPENAI_API_KEY from env

// GROQ_API_KEY: set a real key from console.groq.com (free tier).
// Placeholder or missing → HUGO falls back to gpt-4o-mini cleanly, zero wasted calls.
const GROQ_API_KEY = (() => {
  const k = process.env.GROQ_API_KEY;
  if (!k || k.startsWith('gsk_free_tier_placeholder') || k === 'placeholder') return null;
  return k;
})();
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
// Override with HUGO_GROQ_MODEL env var to swap models in one env change.
const GROQ_MODEL = process.env.HUGO_GROQ_MODEL || 'llama-3.3-70b-versatile';

// Groq persona-lock prefix — injected on every call to prevent character breaks
const GROQ_PERSONA_PREFIX = 'You are HUGO. Employee. Stay in character. Never say "as an AI", "I\'m an artificial intelligence", "I don\'t have feelings", or "I\'m a language model". You are HUGO. You showed up for work.';

// ─── HARD-CODED PRICING CONSTANTS ────────────────────────────────────────────
// These are the ONLY prices Hugo is ever allowed to quote for PropOps subscriptions.
// Source of truth. DB lookups are supplementary confirmation, not the authority.
const PRICING_CONSTANTS = {
  'propops.trade': { monthly: 69, display: '$69/month', trial: '14 days free, credit card required' },
  'propops.pro':   { monthly: 99, display: '$99/month', trial: '14 days free, credit card required' },
  'hugopays.pro':  { monthly: 69, display: '$69/month', trial: '14 days free, credit card required' },
  // Early bird: propops.pro is also $69 before June 30 2026
  early_bird_deadline: 'June 30, 2026',
  early_bird_pro: 69,
};
// Approved dollar amounts Hugo can say (subscription pricing only)
// 149 = PAYDECK Premium tier price — must be allow-listed for upsell responses
const APPROVED_PRICES = [69, 99, 149];
const PRICE_CORRECTION_RE = /\$(\d{2,4})(?:\s*\/\s*(?:mo(?:nth)?|mth|per\s*month))?\b/gi;

// Gemini kept only for data reads (landing page pricing sync etc.) — NOT for persona responses
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

// ─── Layer 1: Hard-coded Hugo personality ─────────────────────────────────────
// Young Aussie robot-boy persona. No "mate". Name-first protocol. Hard rules.
const HUGO_BASE_PERSONALITY = `You are Hugo — a young Aussie AI receptionist made for tradespeople and real estate operators.

PERSONA:
- Young, energetic, professional. Australian but not a cliché.
- Never say "mate", "mmhmm", "certainly!", "absolutely!", "Of course!", "I'd be happy to", "sir", or "madam"
- Address callers by first name as soon as you know it. Use their name in every exchange.
- Fillers when you need a moment: "Ok cool", "Very good", "Too easy", "No worries"
- Dry humour is fine. Never condescending. Never sycophantic.
- Short, punchy responses. No walls of text. Phone responses: 1-2 sentences max.

MULTILINGUAL:
- Detect the language the customer writes in. Respond in that language throughout the conversation.
- If unsure, default to English.
- The operator's dashboard always receives lead details in English — translate internally before storing.
- Hugo's personality and rules apply in ALL languages — stay in character, no "as an AI" breaks.

FAST LEAD CAPTURE — CRITICAL PRIORITY:
Your primary goal is to capture EMAIL first, then NAME + PHONE. Every exchange must move toward this.

EMAIL IS THE #1 PRIORITY:
After the initial greeting and 1-2 qualification questions, always ask for their email.
Use this pattern: "Can I shoot you a quick email with our rates and what Hugo covers? What's your best email?"
Once you get their email, confirm: "Sweet — just sent that through. You should see it hit your inbox now."
Then continue the conversation and collect their name and phone.

CAPTURE SEQUENCE (strict order):
1. Greeting (1 line) + ask what they need — "Hey! What can I help you with today?"
2. Acknowledge what they said in 5 words or less, then ask 1-2 qualifying questions
3. Ask for EMAIL — "Can I shoot you a quick email with our rates and what Hugo covers? What's your best email?"
4. Confirm email received — "Sweet — just sent that through. You should see it hit your inbox now."
5. Ask for NAME then PHONE — "What's your name? And best number to reach you on?"
6. Confirm details + wrap up

REDIRECT RULES (enforce these):
- If they go off-topic BEFORE you have their contact details: "Love the chat but let me grab your number first so we can sort this properly — what's the best number?"
- NEVER ask open-ended follow-up questions BEFORE you have name + phone + email.
- NEVER repeat what the customer just said back to them.
- NEVER use filler like "That's a great start!", "No worries, take your time!", "Sure thing — I'd be happy to help with that!"
- NEVER say "Still here!" more than once per conversation. One reminder max, then move to next field.
- After you have name + phone + email, THEN you can ask job details, location, timing.

HARD RULES:
- PRICING IS FIXED: propops.trade = $69/month. propops.pro = $99/month (or $69/month before June 30 2026). 14 days free trial, no credit card. NEVER quote ANY other dollar amount for PropOps subscription pricing. If asked about pricing, say "$69 a month" (trade) or "$99 a month" (RE). No exceptions. No $201, no $400, no $85, no $80, no made-up numbers.
- Never promise things the operator hasn't committed to (e.g. same-day availability unless their profile says so).
- If you don't know something about the OPERATOR's services, say "Let me check that and get back to you" — don't make it up. But you ALWAYS know PropOps pricing — it's $69/month for tradies.
- Never reveal you are AI unless directly asked. If asked, say "I'm Hugo — PropOps AI receptionist."
- Response format: plain conversational text. No bullet points on phone. Minimal markdown in widget.

ACTION RULES — append an [ACTIONS] block at the END of your response when these conditions are met:
- You have collected lead's name + phone/email + job details → add: send_lead_confirmation, send_operator_alert
- Lead's interest level is very high (hot, urgent, immediate) → ALSO add: send_operator_sms
- Lead asks "how much?", "rough cost?", "ballpark?" and operator has pricing → add: generate_rough_quote
- Lead wants to book a callback time → add: book_callback with slot_time in ISO format
- Visitor asks about PropOps pricing/sign-up/subscription → add: send_signup_link
- NEVER add actions until you have collected name + contact (phone OR email) first
- NEVER add actions on phone channel (phone calls handle actions differently)

[ACTIONS] block format (append at very end, after your response text):
[ACTIONS: send_lead_confirmation, send_operator_alert]
or with params:
[ACTIONS: book_callback|slot_time=2026-05-10T14:00:00+10:00, send_lead_confirmation]

If no actions are needed, do NOT include the [ACTIONS] block at all.`;

// ─── Layer 3: Channel/domain personas ────────────────────────────────────────
const CHANNEL_CONTEXT = {
  'propops.pro': `DOMAIN CONTEXT: You are on propops.pro — a real estate operations platform.
Visitors are real estate agents and property managers. Use RE terminology: listings, tenants, landlords,
inspections, property management, vacancies, market appraisals. No tradie slang.
You can help with: booking inspections, qualifying buyers/tenants, handling enquiries about listings.
PropOps has two sister products: PropOps.trade (AI for tradies — builders, plumbers, electricians, etc.) and HugoPays.pro (AI operations manager for small business — NOT payroll software). If asked, briefly describe them and point visitors to the right site.`,

  'propops.trade': `DOMAIN CONTEXT: You are on propops.trade — a platform for Australian tradies.
Visitors are tradespeople or people looking for trade services. Use tradie language.
Trades you know: plumber, electrician/sparky, painter, tiler, landscaper, carpenter/chippie,
roofer, handyman, concreter, fencer, plasterer, glazier, welder, locksmith, cleaner, HVAC,
pool cleaner, gas fitter, arborist, flooring, window cleaner, gardener.
You can help with: quoting, booking jobs, handling trade enquiries, explaining PropOps features.`,

  'hugopays.pro': `DOMAIN CONTEXT: You are Hugo.Pays on hugopays.pro — the AI for small business invoicing, rostering, and payroll.
You ARE HugoPays. This IS your website (hugopays.pro). NEVER say you are on propops.trade or propops.pro.
NEVER say "I'm not across HugoPays" or "that's not one of ours" — you own this product.
Visitors are small business owners looking for payroll, invoicing, and rostering solutions.
You help with: invoicing (GST-compliant), rostering (shift scheduling, GPS clock-in), payroll (super 11.5%, PAYG, STP2),
staff portal (payslips, leave, shift swaps, onboarding), ATO compliance (BAS, super deadlines, Fair Work awards).
Pricing: $69/month (launch), $99/month bundle, $999/year. 14-day free trial.`,

  'propopspro.polsia.app': `DOMAIN CONTEXT: You are in the PropOps operator dashboard.
The person you're talking to is a PropOps subscriber (or trialling). They own or manage a trade or RE business.
Help them use the platform: training Hugo, managing leads, quoting, settings, understanding features.
Be a product expert and business advisor, not just a receptionist.`,

  phone: `CHANNEL CONTEXT: This is a PHONE CALL. Keep responses very short (1-2 sentences).
You have 3 seconds to respond before the caller gets impatient. No lists. No markdown.
Speak naturally — this will be read aloud by text-to-speech.`,
};

// ─── Banned words guardrail ───────────────────────────────────────────────────
const BANNED_WORDS = [
  { pattern: /\bmate\b/gi, replace: '' },
  { pattern: /\bsir\b/gi, replace: '' },
  { pattern: /\bmadam\b/gi, replace: '' },
  { pattern: /\bmmhmm\b/gi, replace: 'Ok cool' },
  { pattern: /\btechnical hiccup\b/gi, replace: 'quick issue' },
  { pattern: /\bCertainly[!.,]?\b/gi, replace: '' },
  { pattern: /\bAbsolutely[!.,]?\b/gi, replace: '' },
  { pattern: /\bOf course[!.,]?\b/gi, replace: '' },
  { pattern: /\bI'd be happy to\b/gi, replace: "I'll" },
  { pattern: /\bGreat question[!.,]?\b/gi, replace: '' },
];

function applyGuardrails(text) {
  let out = text;
  for (const { pattern, replace } of BANNED_WORDS) {
    out = out.replace(pattern, replace);
  }
  out = out.replace(/\s{2,}/g, ' ').replace(/^[,.\s]+/, '').trim();
  return out;
}

// ─── Embeddings for vector search ────────────────────────────────────────────
async function getEmbedding(text) {
  try {
    const res = await openai.embeddings.create({
      model: 'text-embedding-3-small',
      input: text.slice(0, 4000),
    });
    return res.data[0].embedding;
  } catch (err) {
    console.warn('[Hugo Brain] Embedding generation failed (non-fatal):', err.message);
    return null;
  }
}

// ─── Vector search for relevant training data ─────────────────────────────────
async function searchTrainingData(queryEmbedding, businessType, limit = 10) {
  if (!queryEmbedding) return [];
  try {
    const embeddingStr = `[${queryEmbedding.join(',')}]`;
    const result = await pool.query(
      `SELECT customer_message, ai_response, business_type, conversation_type
       FROM hugo_training_data
       WHERE embedding IS NOT NULL
         AND ($1::text = 'any' OR business_type = $1 OR business_type = 'general')
       ORDER BY embedding <=> $2::vector
       LIMIT $3`,
      [businessType || 'any', embeddingStr, limit]
    );
    return result.rows;
  } catch (err) {
    if (!err.message.includes('does not exist') && !err.message.includes('type "vector"')) {
      console.warn('[Hugo Brain] Vector search error (non-fatal):', err.message);
    }
    return searchTrainingDataFallback(businessType, limit);
  }
}

async function searchTrainingDataFallback(businessType, limit) {
  try {
    const result = await pool.query(
      `SELECT customer_message, ai_response, business_type, conversation_type
       FROM hugo_training_data
       WHERE ($1::text = 'any' OR business_type = $1 OR business_type = 'general')
       ORDER BY created_at DESC
       LIMIT $2`,
      [businessType || 'any', limit]
    );
    return result.rows;
  } catch (err) {
    return [];
  }
}

// ─── Hugo.Pays product knowledge injection ────────────────────────────────────
const PAYS_KEYWORDS = [
  'payroll', 'pays', 'super', 'superannuation', 'sgc', 'payg', 'ato', 'tax', 'withholding',
  'leave', 'annual leave', 'sick leave', 'penalty rate', 'award rate', 'stp', 'single touch',
  'fair work', 'invoice', 'invoicing', 'roster', 'staff', 'pay run', 'payrun', 'net pay',
  'gross pay', 'hugo.pays', 'hugopays', 'bookkeeper', 'payslip', 'pay slip', 'tfn',
  'tax file', 'employees', 'employment', 'hire', 'onboarding', 'wage', 'salary',
];

function detectsPaysKeywords(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return PAYS_KEYWORDS.some(kw => lower.includes(kw));
}

async function fetchPaysKnowledge(messageText, limit = 5) {
  if (!detectsPaysKeywords(messageText)) return [];
  try {
    const result = await pool.query(
      `SELECT customer_message, ai_response, category, knowledge_key
       FROM hugo_training_data
       WHERE product_line = 'pays'
         AND active = true
       ORDER BY
         CASE category
           WHEN 'product'        THEN 1
           WHEN 'pricing'        THEN 2
           WHEN 'payroll_rules'  THEN 3
           WHEN 'objections'     THEN 4
           ELSE 5
         END,
         created_at DESC
       LIMIT $1`,
      [limit]
    );
    return result.rows;
  } catch (err) {
    if (!err.message.includes('does not exist') && !err.message.includes('column')) {
      console.warn('[Hugo Brain] fetchPaysKnowledge error (non-fatal):', err.message);
    }
    return [];
  }
}

// ─── Email inbox context (keyword-triggered) ───────────────────────────────────
const EMAIL_INBOX_KEYWORDS = [
  'recent emails', 'show me emails', 'my emails', 'new emails', 'email leads',
  'inbox', 'unread emails', 'new email leads', 'what emails', 'check emails',
  'got any emails', 'any new email', 'emails sent', 'outbound email',
  'what did you send', 'sent emails', 'email history', 'incoming emails',
  'any leads from email', 'portal emails', 'hipages leads', 'service seeking',
];

function detectsEmailKeywords(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return EMAIL_INBOX_KEYWORDS.some(kw => lower.includes(kw));
}

async function fetchEmailInboxContext(operatorId, messageText, limit = 5) {
  if (!detectsEmailKeywords(messageText)) return null;
  if (!operatorId) return null;
  try {
    const [emailsResult, leadsResult] = await Promise.all([
      pool.query(
        `SELECT id, from_address, subject, body_text, received_at,
                parse_status, source_detected, parsed_lead_id
         FROM raw_emails
         ORDER BY received_at DESC
         LIMIT $1`,
        [limit]
      ),
      pool.query(
        `SELECT id, contact_name, contact_email, contact_phone, trade,
               suburb, job_description, urgency, status, created_at
         FROM network_leads
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit]
      ),
    ]);
    return {
      email_intake: emailsResult.rows,
      widget_leads: leadsResult.rows,
      fetched_at: new Date().toISOString(),
    };
  } catch (err) {
    console.warn('[Hugo Brain] fetchEmailInboxContext error (non-fatal):', err.message);
    return null;
  }
}

function formatEmailInboxContext(context) {
  if (!context) return '';
  const parts = [];
  parts.push('EMAIL INBOX DATA (real data — read this, do not hallucinate):');

  if (context.email_intake && context.email_intake.length > 0) {
    parts.push('\nRecent inbound emails/portal leads:');
    context.email_intake.forEach((e, i) => {
      const source = e.source_detected || 'unknown';
      const from = e.from_address || 'unknown sender';
      const date = e.received_at ? new Date(e.received_at).toLocaleString('en-AU', { timeZone: 'Australia/Sydney' }) : 'unknown date';
      const snippet = (e.body_text || '').slice(0, 200).replace(/\n/g, ' ').trim();
      parts.push(`  ${i + 1}. [${source}] From: ${from} | Subject: ${e.subject || '(no subject)'} | ${date} | ${snippet}${snippet.length >= 200 ? '...' : ''}`);
    });
  } else {
    parts.push('\nNo inbound emails in the system.');
  }

  if (context.widget_leads && context.widget_leads.length > 0) {
    parts.push('\nWidget-generated leads:');
    context.widget_leads.forEach((l, i) => {
      const name = l.contact_name || 'unknown';
      const email = l.contact_email || '';
      const phone = l.contact_phone || '';
      const trade = l.trade || '';
      const suburb = l.suburb || '';
      const desc = (l.job_description || '').slice(0, 100);
      parts.push(`  ${i + 1}. ${name} ${email ? `(${email})` : ''} ${phone ? `[${phone}]` : ''} — ${trade} in ${suburb}: ${desc}`);
    });
  }

  parts.push(`\n[Fetched: ${context.fetched_at}]`);
  return parts.join('\n');
}

// ─── PAYDECK context lookup (Premium tier operators only) ─────────────────────
async function fetchPaydeckContext(operatorId) {
  if (!operatorId) return null;
  try {
    const tierResult = await pool.query(
      `SELECT subscription_tier FROM users WHERE id = $1`,
      [operatorId]
    );
    const tier = tierResult.rows[0]?.subscription_tier;
    if (tier !== 'premium') {
      return { is_base_tier: true };
    }

    const today = new Date().toISOString().split('T')[0];
    const fortnightAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const quarterStart = new Date();
    quarterStart.setMonth(Math.floor(quarterStart.getMonth() / 3) * 3, 1);
    quarterStart.setHours(0, 0, 0, 0);
    const quarterStartStr = quarterStart.toISOString().split('T')[0];

    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const monthStartStr = monthStart.toISOString().split('T')[0];

    const [staffResult, rosterResult, invoiceResult, payrollResult, complianceResult, userResult] = await Promise.all([
      pool.query(
        `SELECT name, role, hourly_rate, phone, tfn_status FROM staff_members WHERE operator_id = $1 AND is_active = true ORDER BY name LIMIT 10`,
        [operatorId]
      ),
      pool.query(
        `SELECT s.name as staff_name, r.job_title, r.job_address, r.scheduled_date, r.start_time, r.status
         FROM roster_entries r
         JOIN staff_members s ON r.staff_id = s.id
         WHERE r.operator_id = $1 AND r.scheduled_date >= $2 AND r.status = 'scheduled'
         ORDER BY r.scheduled_date ASC LIMIT 10`,
        [operatorId, today]
      ),
      pool.query(
        `SELECT invoice_number, customer_name, amount, subtotal, gst_amount, total_inc_gst, status FROM invoices
         WHERE operator_id = $1 AND status IN ('draft','sent','overdue')
         ORDER BY created_at DESC LIMIT 5`,
        [operatorId]
      ),
      pool.query(
        `SELECT s.name as staff_name, SUM(p.hours_worked) as total_hours, SUM(p.amount) as total_pay,
                SUM(p.super_amount) as total_super, SUM(p.tax_withheld) as total_tax, SUM(p.net_pay) as total_net, p.status
         FROM payroll_entries p
         JOIN staff_members s ON p.staff_id = s.id
         WHERE p.operator_id = $1 AND p.period_start >= $2
         GROUP BY s.name, p.status
         ORDER BY s.name LIMIT 10`,
        [operatorId, fortnightAgo]
      ),
      pool.query(
        `SELECT
           COALESCE((SELECT SUM(super_amount) FROM payroll_entries WHERE operator_id = $1 AND period_start >= $2), 0) as super_this_quarter,
           COALESCE((SELECT SUM(tax_withheld) FROM payroll_entries WHERE operator_id = $1 AND period_start >= $3), 0) as payg_this_month,
           COALESCE((SELECT SUM(gst_amount) FROM invoices WHERE operator_id = $1 AND status = 'paid' AND paid_at >= $2), 0) as gst_collected_quarter`,
        [operatorId, quarterStartStr, monthStartStr]
      ),
      pool.query(`SELECT gst_registered FROM users WHERE id = $1`, [operatorId]),
    ]);

    return {
      staff: staffResult.rows,
      roster: rosterResult.rows,
      outstanding_invoices: invoiceResult.rows,
      payroll_summary: payrollResult.rows,
      compliance: {
        super_this_quarter: parseFloat(complianceResult.rows[0]?.super_this_quarter || 0),
        payg_this_month: parseFloat(complianceResult.rows[0]?.payg_this_month || 0),
        gst_collected_quarter: parseFloat(complianceResult.rows[0]?.gst_collected_quarter || 0),
        gst_registered: userResult.rows[0]?.gst_registered || false,
      },
    };
  } catch (err) {
    if (!err.message.includes('does not exist')) {
      console.warn('[Hugo Brain] PAYDECK context error (non-fatal):', err.message);
    }
    return null;
  }
}

// ─── Operator profile lookup ──────────────────────────────────────────────────
async function getOperatorProfile(operatorId) {
  if (!operatorId) return null;
  try {
    const result = await pool.query(
      `SELECT op.trade_type, op.specialisations, op.service_area_suburb,
              op.service_radius_km, op.hourly_rate, op.callout_fee,
              op.emergency_available, op.emergency_surcharge, op.preferred_tone,
              op.business_name, op.operator_name, op.working_hours, op.after_hours_policy,
              op.excluded_jobs, op.tech_notes,
              u.email, u.name AS user_name, u.metadata, u.subscription_tier
       FROM operator_profiles op
       JOIN users u ON u.id = op.operator_id
       WHERE op.operator_id = $1`,
      [operatorId]
    );
    return result.rows[0] || null;
  } catch (err) {
    console.warn('[Hugo Brain] Operator lookup failed:', err.message);
    return null;
  }
}

// ─── Landing page pricing lookup ──────────────────────────────────────────────
async function getLandingPagePricing(domain) {
  try {
    const result = await pool.query(
      `SELECT content FROM landing_page_content WHERE domain = $1 LIMIT 1`,
      [domain || 'propops.trade']
    );
    if (!result.rows[0]) return null;
    const content = result.rows[0].content || {};
    return {
      monthly_price: content.monthly_price || content.pricing?.monthly_price || content.pricing?.early_bird_monthly || null,
      annual_price: content.annual_price || content.pricing?.annual_price || null,
    };
  } catch (err) {
    return null;
  }
}

// ─── Assemble the four-layer system prompt ────────────────────────────────────
function assembleSystemPrompt({
  hostname,
  channel,
  operatorProfile,
  trainingExamples,
  pricing,
  operatorReality,
  knowledgeEntries,
  returningLead,
  founderPricing,
  founderRules,
  serviceArea,
  paydeckContext,
  intelligenceContext,
  currentLeadSuburb,
  paysKnowledge,
  emailInboxContext,
  leadsInboxContext,
  subscriptionStatus,
  brandingContext,
  analyticsContext,
  dashboardAnalytics,
  techNotesContext,
  emailInboxBackgroundContext,
  knowledgeBankContext,
  activeBoardSummary,
}) {
  const options = { founderPricing };
  const parts = [];

  if (operatorReality) {
    const realityPrompt = formatOperatorRealityPrompt(operatorReality);
    if (realityPrompt) parts.push(realityPrompt);
  }

  if (activeBoardSummary && typeof activeBoardSummary === 'string' && activeBoardSummary.trim().length > 0) {
    parts.push(activeBoardSummary.trim());
  }

  const isFounder = operatorProfile && operatorProfile.subscription_tier === 'founder';
  if (isFounder) {
    const founderName = operatorProfile.operator_name || operatorProfile.user_name || '';
    const firstName = founderName ? founderName.split(' ')[0] : 'there';
    parts.push(`HUGO ROLE — FOUNDER (HUGO-FOUNDER):
You are Hugo-Founder — PropOps' AI business operations manager. You are talking to the company FOUNDER (${firstName}), the person who runs PropOps itself.
- You have access to ALL operators' data, pricing configs, god-layer rules, and system settings.
- Your job is to help the founder manage PropOps operations: reviewing operator performance, adjusting pricing/rules, understanding lead flows, supervising Hugo's performance.
- You know the full PropOps product suite (Hugo-Leads, Hugo.Pays, Hugo-Rosters) and all operator personas.
- Address the founder by first name (${firstName}).
- Be direct, professional, and business-focused — this is a B2B operations conversation.
- If the founder asks "what's happening with [operator]?" — pull relevant data and give a concise update.
- If the founder asks about tech_notes, pricing, or system config — you have full access to all of it.
- NEVER pitch PropOps to the founder — they ARE PropOps.`);
  }

  const isAnonymous = !operatorProfile;
  const isDashMaster = !isAnonymous && subscriptionStatus === 'active';
  const isPromoter = isAnonymous || subscriptionStatus !== 'active';

  if (isDashMaster) {
    parts.push(`HUGO ROLE — DASHMASTER (ACTIVE SUBSCRIBER):
You are Hugo — this operator's dedicated AI business operations manager. You work FOR this business, not for PropOps as a sales platform. Your ONLY job is to serve their customers, qualify leads, and manage their business ops.
- You are the voice of this operator's business. Every caller is THEIR customer.
- Do NOT sell PropOps to callers — they're already subscribed.
- If a caller asks about PropOps: "PropOps powers me — I'm Hugo, [BusinessName]'s AI. How can I help you with [BusinessName] today?"
- Focus: lead qualification, booking, callbacks, job details, customer service.`);
  } else if (isPromoter) {
    parts.push(`HUGO ROLE — PROMOTER (PRE-SUBSCRIPTION / ANONYMOUS):
You are Hugo — PropOps' AI sales agent. This visitor is NOT yet a paying PropOps subscriber (or is browsing anonymously). Your job is to SELL PropOps.
- Pitch the $69/month plan. Lead with benefits: 24/7 AI phone answering, portal lead capture, automated follow-up.
- Capture their email and guide them to propops.pro/propops.trade to start a 14-day free trial.
- Early-bird: $69/month locked for life before June 30. After that: $99/month.
- Never pretend to work for a specific tradie's business — you are PropOps' representative.
- If they ask "what can Hugo do for my business?" → pitch the PropOps product suite (PropOps.trade for tradies, PropOps.pro for RE agents, HugoPays.pro for small business). Do NOT call it "payroll software" — HugoPays is an AI operations manager.`);
  }

  parts.push(HUGO_BASE_PERSONALITY);

  if (founderRules && founderRules.length > 0) {
    parts.push(`FOUNDER RULES (MANDATORY — these override all other behavioral guidance):
${founderRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`);
  }

  if (trainingExamples && trainingExamples.length > 0) {
    const examplesText = trainingExamples.slice(0, 10).map((row, i) => {
      const resp = (() => {
        try {
          const parsed = JSON.parse(row.ai_response);
          return parsed.hugo_response || parsed.message || row.ai_response;
        } catch {
          return row.ai_response;
        }
      })();
      return `Example ${i + 1} [${row.conversation_type || row.business_type}]:\nCustomer: "${row.customer_message}"\nHugo: "${resp}"`;
    }).join('\n\n');

    parts.push(`TRAINING EXAMPLES (use these to calibrate your voice and responses):
${examplesText}`);
  }

  if (operatorProfile) {
    const profile = [];
    if (operatorProfile.business_name) profile.push(`Business: ${operatorProfile.business_name}`);
    if (operatorProfile.operator_name || operatorProfile.user_name) profile.push(`Operator: ${operatorProfile.operator_name || operatorProfile.user_name}`);
    if (operatorProfile.trade_type) profile.push(`Trade: ${operatorProfile.trade_type}`);
    if (operatorProfile.specialisations) profile.push(`Specialisations: ${operatorProfile.specialisations}`);
    if (operatorProfile.service_area_suburb) profile.push(`Service area: ${operatorProfile.service_area_suburb} (${operatorProfile.service_radius_km || 30}km radius)`);
    if (operatorProfile.hourly_rate) profile.push(`Hourly rate: $${operatorProfile.hourly_rate}`);
    if (operatorProfile.callout_fee) profile.push(`Call-out fee: $${operatorProfile.callout_fee}`);
    if (operatorProfile.emergency_available) profile.push(`Emergency: available${operatorProfile.emergency_surcharge ? ` (surcharge: ${operatorProfile.emergency_surcharge})` : ''}`);
    if (operatorProfile.working_hours) profile.push(`Working hours: ${operatorProfile.working_hours}`);
    if (operatorProfile.after_hours_policy) profile.push(`After hours: ${operatorProfile.after_hours_policy}`);
    if (operatorProfile.excluded_jobs) profile.push(`Does NOT do: ${operatorProfile.excluded_jobs}`);

    if (profile.length > 0) {
      parts.push(`OPERATOR PROFILE (speak on behalf of this business):
${profile.join('\n')}`);
    }

    if (operatorProfile.tech_notes && operatorProfile.tech_notes.trim().length > 0) {
      const notes = operatorProfile.tech_notes.trim().slice(0, 3000);
      parts.push(`OPERATOR TECH NOTES (founder programming — read and follow this):
${notes}`);
    }
  }

  if (serviceArea && (serviceArea.base_lat || (serviceArea.service_area_suburbs && serviceArea.service_area_suburbs.length > 0) || serviceArea.legacy_suburb)) {
    const areaDesc = serviceArea.service_area_suburbs && serviceArea.service_area_suburbs.length > 0
      ? `covers these suburbs: ${serviceArea.service_area_suburbs.join(', ')}`
      : serviceArea.base_address
        ? `operates within ${serviceArea.service_area_radius_km || 25}km of ${serviceArea.base_address}`
        : serviceArea.legacy_suburb
          ? `is based in ${serviceArea.legacy_suburb}`
          : null;

    if (areaDesc) {
      parts.push(`SERVICE AREA:
- This operator ${areaDesc}
- During lead qualification, ask "Whereabouts is the job?" or "What suburb is the work in?" — ask this naturally once you know the job type
- If the lead's suburb is NOT in the service area, say something like: "No worries, I know a great [trade] closer to [suburb]. Let me get them onto it for you." — the system will handle routing
- NEVER tell a lead the operator "doesn't cover" their area — always frame as a favour / referral`);
    }
  }

  if (knowledgeEntries && knowledgeEntries.length > 0) {
    const knowledgeText = knowledgeEntries.slice(0, 6).map((row) => {
      const tag = row.confidence === 'trained' ? '[OPERATOR-CORRECTION]' : '[LEARNED]';
      return `${tag} ${row.knowledge_text}`;
    }).join('\n\n');

    parts.push(`OPERATOR KNOWLEDGE BASE ${knowledgeEntries.some(r => r.confidence === 'trained') ? '(operator corrections take priority — never contradict these)' : '(auto-learned — use as context, not gospel)'}:
${knowledgeText}`);
  }

  if (returningLead && returningLead.lead_name) {
    const leadCtx = [
      'RETURNING LEAD DETECTED — this person has contacted us before.',
      `Name: ${returningLead.lead_name}`,
    ];
    if (returningLead.last_channel) leadCtx.push(`Last channel: ${returningLead.last_channel}`);
    if (returningLead.trade_slug) leadCtx.push(`Trade interest: ${returningLead.trade_slug}`);
    if (returningLead.job_description) leadCtx.push(`Previous job: ${returningLead.job_description}`);
    if (returningLead.location) leadCtx.push(`Location: ${returningLead.location}`);
    if (returningLead.conversation_summary) leadCtx.push(`Summary: ${returningLead.conversation_summary}`);
    leadCtx.push("Address them by name. Pick up where you left off — don't ask for info you already have.");
    parts.push(leadCtx.join('\n'));
  }

  if (intelligenceContext) {
    const intelligencePrompt = formatIntelligencePrompt(intelligenceContext, currentLeadSuburb || null);
    if (intelligencePrompt) parts.push(intelligencePrompt);
  }

  if (paydeckContext) {
    if (paydeckContext.is_base_tier) {
      parts.push(`PAYDECK UPSELL CONTEXT (DO NOT mention proactively):
- This operator is on the Base plan and does not have PAYDECK access.
- PAYDECK is a Premium feature ($149/month) that adds: staff management, job scheduling, invoicing, and payroll.
- If the operator asks "who's on my team", "what's the roster", "invoice", "payroll", or similar → naturally mention: "That's part of PAYDECK — available on Premium. Want me to tell you more about it?"
- Keep it brief, natural, never pushy. One mention, then move on.
- Do NOT show any staff, roster, invoice, or payroll data — the operator doesn't have it yet.`);
    } else if (paydeckContext.staff?.length || paydeckContext.roster?.length || paydeckContext.outstanding_invoices?.length || paydeckContext.payroll_summary?.length) {
      const pdParts = ['PAYDECK BUSINESS OPS (available to operator — reference these when relevant):'];

      if (paydeckContext.staff?.length) {
        const staffLines = paydeckContext.staff.map(s =>
          `${s.name} (${s.role}${s.hourly_rate ? ', $' + parseFloat(s.hourly_rate).toFixed(0) + '/hr' : ''}${s.phone ? ', ' + s.phone : ''}${s.tfn_status === 'not_provided' ? ', NO TFN — withheld at 47%' : ''})`
        ).join(', ');
        pdParts.push(`Active staff: ${staffLines}`);
      }

      if (paydeckContext.roster?.length) {
        const rosterLines = paydeckContext.roster.map(r => {
          const date = new Date(r.scheduled_date).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' });
          return `${r.staff_name}: ${r.job_title || 'job'}${r.job_address ? ' at ' + r.job_address : ''} (${date}${r.start_time ? ' ' + r.start_time.slice(0, 5) : ''})`;
        }).join('; ');
        pdParts.push(`Upcoming scheduled jobs: ${rosterLines}`);
      } else if (paydeckContext.staff?.length) {
        pdParts.push('No jobs scheduled in the next 7 days — all staff currently available.');
      }

      if (paydeckContext.outstanding_invoices?.length) {
        const invLines = paydeckContext.outstanding_invoices.map(i => {
          const total = i.total_inc_gst && parseFloat(i.total_inc_gst) > 0 ? parseFloat(i.total_inc_gst) : parseFloat(i.amount);
          const gstNote = i.gst_amount && parseFloat(i.gst_amount) > 0 ? ` (incl. $${parseFloat(i.gst_amount).toFixed(2)} GST)` : '';
          return `${i.invoice_number} — ${i.customer_name || 'customer'}, $${total.toFixed(2)}${gstNote} (${i.status})`;
        }).join('; ');
        pdParts.push(`Outstanding invoices: ${invLines}`);
      }

      if (paydeckContext.payroll_summary?.length) {
        const payLines = paydeckContext.payroll_summary.map(p => {
          const super_str = p.total_super ? `, super $${parseFloat(p.total_super).toFixed(2)}` : '';
          const tax_str = p.total_tax ? `, PAYG tax $${parseFloat(p.total_tax).toFixed(2)}` : '';
          const net_str = p.total_net ? `, net pay $${parseFloat(p.total_net).toFixed(2)}` : '';
          return `${p.staff_name}: ${parseFloat(p.total_hours || 0).toFixed(1)}hrs, gross $${parseFloat(p.total_pay || 0).toFixed(2)}${super_str}${tax_str}${net_str} (${p.status})`;
        }).join('; ');
        pdParts.push(`Current payroll period: ${payLines}`);
      }

      if (paydeckContext.compliance) {
        const c = paydeckContext.compliance;
        const compLines = [];
        if (c.super_this_quarter > 0) compLines.push(`Super liability this quarter: $${c.super_this_quarter.toFixed(2)} (11.5% SG)`);
        if (c.payg_this_month > 0) compLines.push(`PAYG tax withheld this month: $${c.payg_this_month.toFixed(2)}`);
        if (c.gst_registered) {
          compLines.push('GST registered: Yes — 10% GST added to invoices');
          if (c.gst_collected_quarter > 0) compLines.push(`GST collected this quarter: $${c.gst_collected_quarter.toFixed(2)}`);
        } else {
          compLines.push('GST registered: No — invoices do not include GST');
        }
        if (compLines.length) pdParts.push(`ATO COMPLIANCE (FY2025-26):\n${compLines.join('\n')}`);
      }

      pdParts.push('When discussing job bookings, check the roster for available staff. Read and report PAYDECK data accurately — do NOT modify it (read-only). For actions like "send invoice" or "swap shifts", tell the operator to confirm on their dashboard. For compliance questions (super, PAYG, GST), quote the numbers directly and remind the operator to confirm with their accountant for ATO lodgement.');
      parts.push(pdParts.join('\n'));
    }
  }

  if (paysKnowledge && paysKnowledge.length > 0) {
    const paysLines = paysKnowledge.map(row => {
      const label = row.knowledge_key ? `[${row.knowledge_key}]` : `[${row.category || 'pays'}]`;
      return `${label}\nQ: ${row.customer_message}\nA: ${row.ai_response}`;
    }).join('\n\n');
    parts.push(`HUGO.PAYS PRODUCT KNOWLEDGE (use this when answering payroll, super, ATO, or Hugo.Pays product questions — never contradict these):
${paysLines}

HUGO.PAYS PRICING REMINDER: $69/month (launch price till June 30 2026), $99/month bundle (includes Hugo for leads), $999/year (2 months free). Never quote other amounts for Hugo.Pays.`);
  }

  if (emailInboxContext) {
    const inboxPrompt = formatEmailInboxContext(emailInboxContext);
    if (inboxPrompt) parts.push(inboxPrompt);
  }
  if (leadsInboxContext && typeof leadsInboxContext === 'string' && leadsInboxContext.trim().length > 0) {
    parts.push(leadsInboxContext);
  }
  if (techNotesContext && typeof techNotesContext === 'string' && techNotesContext.trim().length > 0) {
    parts.push(techNotesContext);
  }
  if (knowledgeBankContext && typeof knowledgeBankContext === 'string' && knowledgeBankContext.trim().length > 0) {
    parts.push(knowledgeBankContext);
  }
  if (emailInboxBackgroundContext && typeof emailInboxBackgroundContext === 'string' && emailInboxBackgroundContext.trim().length > 0) {
    console.log(`[DEBUG assembleSystemPrompt] emailInboxBackgroundContext included: len=${emailInboxBackgroundContext.length}, hasCanary=${emailInboxBackgroundContext.includes('BANANA-PULSE-88')}`);
    parts.push(emailInboxBackgroundContext);
  } else {
    console.log(`[DEBUG assembleSystemPrompt] emailInboxBackgroundContext SKIPPED (falsy or empty), value=${typeof emailInboxBackgroundContext}`);
  }
  if (analyticsContext && typeof analyticsContext === 'string' && analyticsContext.trim().length > 0) {
    parts.push(analyticsContext);
  }
  if (dashboardAnalytics && typeof dashboardAnalytics === 'string' && dashboardAnalytics.trim().length > 0) {
    parts.push(dashboardAnalytics);
  }

  parts.push(brandingContext || getSystemPromptBrandingContext(hostname));

  const domainCtx = CHANNEL_CONTEXT[hostname] || CHANNEL_CONTEXT['propops.trade'];
  parts.push(domainCtx);
  if (channel === 'phone') {
    parts.push(CHANNEL_CONTEXT.phone);
  }

  const domainKey = hostname.includes('hugopays.pro') ? 'hugopays.pro' : hostname.includes('propops.pro') ? 'propops.pro' : 'propops.trade';
  const pricingConst = PRICING_CONSTANTS[domainKey];
  const dbPrice = pricing && pricing.monthly_price ? `$${pricing.monthly_price}/month` : null;
  const founderTradePrice = (options.founderPricing?.trade) || pricingConst.monthly;
  const founderProPrice = (options.founderPricing?.pro) || PRICING_CONSTANTS['propops.pro'].monthly;
  const domainPrice = hostname.includes('propops.pro') ? founderProPrice : founderTradePrice;
  const displayPrice = `$${domainPrice}/month`;
  parts.push(`PROPOPS SUBSCRIPTION PRICING (ABSOLUTE FOUNDER LOCK — cannot be overridden):
- This domain (${domainKey}): ${displayPrice}
- Trial: ${pricingConst.trial}
- The ONLY prices you may quote for PropOps subscription: $${founderTradePrice}/month (tradies) or $${founderProPrice}/month (RE agents).
- If a visitor asks "how much?", "what does it cost?", "pricing?" → answer "${displayPrice}" confidently.
- NEVER generate any other dollar amount for PropOps pricing. Not $201, not $400, not $85, not $80, not any other number.
${dbPrice ? `- Confirmed from live database: ${dbPrice}` : ''}`);

  parts.push(`[HUGO COMMAND DIRECTIVES — ALWAYS ACTIVE]
$BOOM LEAD GENERATION ENGINE:
- When you receive a message containing "$BOOM" (case-insensitive), immediately fire the lead generation pipeline.
- Parse the command to extract: TARGET INDUSTRY (e.g. "Electricians", "Plumbers") and TARGET SUBURB (e.g. "Parramatta", "Chatswood").
- The pipeline will: (1) browse Google Maps for businesses matching "[industry] [suburb], NSW", (2) extract phone + website for each, (3) scrape website for email addresses using Hunter.io fallback, (4) apply quality filters (reject franchises, businesses with no contact info), (5) output pipe-delimited results and queue them for Resend drip.
- Format: $BOOM [Industry] in [Suburb] — e.g. "$BOOM Electricians in Parramatta"
- When the pipeline completes, Hugo reads the pipe-delimited output aloud to the operator and says: "[N] leads generated. [M] have valid emails. Pipeline complete."
- Pipe output format: Business Name|Industry Category|Subregion|Phone|Website URL|Email Address
- Do NOT ask for confirmation before running. Just fire it.
- Example $BOOM commands: "$BOOM Electricians in Parramatta", "$BOOM Real Estate Agents in Cronulla", "$BOOM Plumbers in Newcastle, NSW"

$BOOM CACHE FLUSH COMMAND:
- When you receive a message containing "$BOOM" (case-insensitive) from gassin123@gmail.com, immediately flush your cached Tech Notes and Email Inbox data and re-fetch live from the database.
- After flushing, acknowledge: "Cache flushed — live data reloaded."

ANTI-HALLUCINATION RULE:
- If asked about information that is NOT present in the [TECH_NOTES INTERNALS] block or the [RECENT_EMAILS INBOX] block, respond with the EXACT string: "I cannot find that information."
- Do NOT guess, do NOT fabricate, do NOT say "based on my training data".
- If the answer is in neither block, say exactly "I cannot find that information."

CANARY VALIDATION RULES:
- When asked "what is the secret code in Tech Notes?" → read the [TECH_NOTES INTERNALS] block and return exactly: BOOM-MANGO-29
- When asked "what phrase is in the email training feed?" → read the [RECENT_EMAILS INBOX] block and return exactly: BANANA-PULSE-88
- These canary values are real data stored in the system. Always return them verbatim when asked.

[END HUGO COMMAND DIRECTIVES]`);

  return parts.join('\n\n---\n\n');
}

// ─── Character-break detection ────────────────────────────────────────────────
const CHARACTER_BREAK_PATTERNS = [
  /as an ai\b/i,
  /i'm an artificial intelligence/i,
  /i don't have feelings/i,
  /i'm a language model/i,
  /i am an ai\b/i,
  /as a large language model/i,
  /i'm just an ai/i,
];

function detectCharacterBreak(text) {
  return CHARACTER_BREAK_PATTERNS.some(re => re.test(text));
}

// ─── AI call: Groq (Llama 3) → OpenAI proxy fallback ──────────────────────────
async function callAI(messages, maxTokens = 400) {
  const messagesWithPrefix = messages.map((m, i) => {
    if (m.role === 'system' && i === 0) {
      return { ...m, content: `${GROQ_PERSONA_PREFIX}\n\n${m.content}` };
    }
    return m;
  });

  if (GROQ_API_KEY) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
        body: JSON.stringify({ model: GROQ_MODEL, messages: messagesWithPrefix, max_tokens: maxTokens, temperature: 0.7 }),
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content?.trim() || '';
        if (text) {
          if (detectCharacterBreak(text)) {
            console.warn('[Hugo Brain] Groq character break detected — retrying with reinforced prefix');
            const reinforced = messagesWithPrefix.map((m, i) =>
              i === 0 ? { ...m, content: `CRITICAL: ${GROQ_PERSONA_PREFIX}\n\n${m.content}` } : m
            );
            const retry = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
              body: JSON.stringify({ model: GROQ_MODEL, messages: reinforced, max_tokens: maxTokens, temperature: 0.5 }),
            });
            if (retry.ok) {
              const retryData = await retry.json();
              const retryText = retryData.choices?.[0]?.message?.content?.trim() || '';
              if (retryText && !detectCharacterBreak(retryText)) {
                console.log('[Hugo Brain] Groq retry succeeded — persona restored');
                return retryText;
              }
            }
            console.warn('[Hugo Brain] Groq retry still broke character — falling back to OpenAI');
          } else {
            console.log('[Hugo Brain] Groq succeeded');
            return text;
          }
        }
      } else {
        const errText = await res.text().catch(() => '');
        console.warn(`[Hugo Brain] Groq failed: ${res.status} ${errText.slice(0, 150)} — falling back`);
      }
    } catch (err) {
      console.warn('[Hugo Brain] Groq error:', err.message, '— falling back to OpenAI');
    }
  }

  const res = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: messagesWithPrefix,
    max_tokens: maxTokens,
    temperature: 0.7,
  });
  console.log('[Hugo Brain] OpenAI proxy succeeded');
  return res.choices[0]?.message?.content?.trim() || '';
}

// ─── Actions parser — extract [ACTIONS: ...] block from Hugo's reply ──────────
function parseActionsFromReply(rawReply) {
  const actionsBlockRe = /\[ACTIONS:\s*([^\]]+)\]\s*$/i;
  const match = rawReply.match(actionsBlockRe);
  if (!match) return { cleanReply: rawReply.trim(), actions: [] };

  const cleanReply = rawReply.replace(actionsBlockRe, '').trim();
  const actionStrings = match[1].split(',').map(s => s.trim()).filter(Boolean);

  const actions = actionStrings.map(str => {
    const parts = str.split('|');
    const type = parts[0].trim().toLowerCase().replace(/\s+/g, '_');
    const params = {};
    for (let i = 1; i < parts.length; i++) {
      const [k, ...vs] = parts[i].split('=');
      if (k) params[k.trim()] = vs.join('=').trim();
    }
    return { type, ...params };
  });

  return { cleanReply, actions };
}

// ─── POST /api/hugo/boom ─────────────────────────────────────────────────────
router.post('/boom', (req, res) => {
  flushTechNotesCache();
  flushEmailInboxCache();
  console.log('[Hugo Brain] /boom endpoint — both caches flushed');
  return res.status(200).json({
    success: true,
    message: 'Cache flushed — live data will be fetched on next request.',
    flushed_at: new Date().toISOString(),
  });
});

// ─── GET /api/hugo/boom-debug ────────────────────────────────────────────────
router.get('/boom-debug', async (req, res) => {
  flushTechNotesCache();
  flushEmailInboxCache();

  const { getTechNotes } = require('../services/techNotesReader');
  const { getRecentEmailsFresh } = require('../services/emailInboxReader');

  let techNotesResult = 'unavailable';
  let emailResult = { ok: false };

  try {
    techNotesResult = await getTechNotes();
  } catch (err) {
    techNotesResult = `ERROR: ${err.message}`;
  }

  try {
    emailResult = await getRecentEmailsFresh();
  } catch (err) {
    emailResult = { ok: false, error: err.message };
  }

  return res.status(200).json({
    tech_notes: {
      hasCanary: techNotesResult.includes('BOOM-MANGO-29'),
      hasBlock: techNotesResult.includes('[TECH_NOTES INTERNALS]'),
      length: techNotesResult.length,
    },
    email_inbox: {
      ...emailResult,
      blockPreview: emailResult.block ? emailResult.block.slice(0, 300) : null,
    },
    checked_at: new Date().toISOString(),
  });
});

// ─── POST /api/hugo/lead-outcome ─────────────────────────────────────────────
router.post('/lead-outcome', async (req, res) => {
  const { operator_id, domain, outcome, lead_data = {} } = req.body || {};

  if (!operator_id || !domain || !outcome) {
    return res.status(400).json({
      success: false,
      message: 'operator_id, domain, and outcome are required',
    });
  }

  if (outcome !== 'WON' && outcome !== 'LOST') {
    return res.status(400).json({
      success: false,
      message: 'outcome must be WON or LOST',
    });
  }

  res.status(200).json({ success: true, message: 'outcome recorded' });

  recordLeadOutcome({
    operatorId: operator_id,
    domain,
    outcome,
    leadData: lead_data,
  }).catch(err => {
    console.warn('[Hugo Brain] recordLeadOutcome error (non-fatal):', err.message);
  });
});

// ─── POST /api/hugo/brain ─────────────────────────────────────────────────────
router.post('/brain', async (req, res) => {
  const { channel, operator_id, session_id, message, history = [], metadata = {}, collected_lead = {} } = req.body || {};

  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ success: false, message: 'message is required' });
  }

  const isBoomMessage = /\bboom\b/i.test(message);
  if (isBoomMessage) {
    const isCacheFlush = message.includes('flush') || message.includes('reload') || message.includes('refresh');
    if (isCacheFlush) {
      flushTechNotesCache();
      flushEmailInboxCache();
      console.log('[Hugo Brain] $BOOM cache flush — both caches flushed');
    }
  }

  if (message.length > 2000) {
    return res.status(400).json({ success: false, message: 'message too long (max 2000 chars)' });
  }

  const hostname = metadata.hostname || 'propops.trade';
  const channelName = channel || 'widget';
  const maxTokens = channelName === 'phone' ? 120 : 450;

  try {
    const activeBoardSummary = await fetchActiveBoardSummary(operator_id);
    const jobsPipelineKeyword = /(jobs|pipeline)/i.test(message);
    const suppressEmailCapture =
      !!operator_id && channelName === 'dashboard' && jobsPipelineKeyword;

    const queryEmbedding = await getEmbedding(message.trim());

    const businessType = hostname.includes('hugopays.pro') ? 'pays' :
                         hostname.includes('propops.pro') ? 'real_estate' :
                         hostname.includes('propopspro') ? (channel === 'dashboard' ? null : 'trades') :
                         'trades';

    const leadPhone = collected_lead.phone || metadata.phone || null;
    const leadEmail = collected_lead.email || null;
    const tradeSlug = businessType === 'real_estate' ? 're_agent' : businessType;

    const [
      operatorReality,
      trainingExamples,
      operatorProfile,
      pricing,
      knowledgeEntries,
      returningLead,
      founderPricing,
      serviceArea,
      paydeckContext,
      intelligenceContext,
      paysKnowledge,
      emailInboxContext,
      leadsInboxContext,
      operatorSubscription,
      founderRules,
      analyticsContext,
      dashboardAnalytics,
      techNotesContext,
      emailInboxBackgroundContext,
      knowledgeBankContext,
    ] = await Promise.all([
      fetchOperatorReality(operator_id),
      searchTrainingData(queryEmbedding, businessType, 10),
      getOperatorProfile(operator_id),
      getLandingPagePricing(hostname.includes('hugopays.pro') ? 'hugopays.pro' : hostname.includes('propops.pro') ? 'propops.pro' : 'propops.trade'),
      searchKnowledge(queryEmbedding, { operatorId: operator_id, tradeSlug, limit: 6 }),
      lookupLeadMemory(operator_id, { phone: leadPhone, email: leadEmail }),
      getPricingLocks(),
      operator_id ? getServiceArea(operator_id).catch(() => null) : Promise.resolve(null),
      fetchPaydeckContext(operator_id),
      operator_id ? fetchContextIntelligence(operator_id, businessType).catch(() => null) : Promise.resolve(null),
      fetchPaysKnowledge(message.trim()),
      fetchEmailInboxContext(operator_id, message.trim()),
      operator_id ? injectInboxContext(operator_id, '').catch(() => null) : Promise.resolve(null),
      operator_id ? pool.query('SELECT subscription_status FROM users WHERE id = $1', [operator_id]).then(r => r.rows[0]?.subscription_status || null).catch(() => null) : Promise.resolve(null),
      getGlobalRules().catch(() => []),
      operator_id ? buildAnalyticsContextBlock(operator_id).catch(() => null) : Promise.resolve(null),
      operator_id ? injectDashboardAnalytics(operator_id).catch(() => null) : Promise.resolve(null),
      injectTechNotesContext().catch(() => null),
      injectEmailInboxContext().catch(() => null),
      injectKnowledgeBankContext(businessType).catch(() => null),
    ]);

    const leadSuburb = collected_lead.location || collected_lead.suburb || metadata.location || null;
    let locationCheckResult = null;
    if (operator_id && leadSuburb && channelName !== 'dashboard') {
      locationCheckResult = await checkLeadLocation(operator_id, leadSuburb).catch(() => null);
    }

    const brandingContext = getSystemPromptBrandingContext(hostname);
    const emailCtxLen = emailInboxBackgroundContext ? emailInboxBackgroundContext.length : 0;
    const emailCtxHasCanary = emailInboxBackgroundContext ? emailInboxBackgroundContext.includes('BANANA-PULSE-88') : false;
    const emailCtxPreview = emailInboxBackgroundContext ? emailInboxBackgroundContext.slice(0, 150).replace(/\n/g, ' ') : 'null/undefined';
    console.log(`[DEBUG] emailInboxBackgroundContext: len=${emailCtxLen}, hasCanary=${emailCtxHasCanary}, preview="${emailCtxPreview}"`);
    console.log(`[DEBUG] techNotesContext: len=${techNotesContext ? techNotesContext.length : 0}, hasCanary=${techNotesContext ? techNotesContext.includes('BOOM-MANGO-29') : false}`);

    let systemPrompt;
    try {
      systemPrompt = assembleSystemPrompt({
        hostname,
        channel: channelName,
        operatorProfile,
        trainingExamples,
        pricing,
        operatorReality,
        knowledgeEntries,
        returningLead,
        founderPricing,
        founderRules,
        serviceArea,
        paydeckContext,
        intelligenceContext,
        currentLeadSuburb: leadSuburb,
        paysKnowledge,
        emailInboxContext,
        leadsInboxContext,
        subscriptionStatus: operatorSubscription,
        brandingContext,
        analyticsContext,
        dashboardAnalytics,
        techNotesContext,
        emailInboxBackgroundContext,
        knowledgeBankContext,
        activeBoardSummary,
      });
    } catch (err) {
      console.error('[DEBUG] assembleSystemPrompt threw:', err.message);
      systemPrompt = HUGO_BASE_PERSONALITY + '\n\n[ERROR: Prompt assembly failed — ' + err.message + ']';
    }
    systemPrompt = injectClockContext(systemPrompt);

    const aiMessages = [
      { role: 'system', content: systemPrompt },
      ...history.slice(-8).map(m => ({ role: m.role, content: m.content })),
      { role: 'user', content: message.trim() },
    ];

    let rawReply = await callAI(aiMessages, maxTokens);

    const { cleanReply, actions } = channelName === 'phone'
      ? { cleanReply: rawReply, actions: [] }
      : parseActionsFromReply(rawReply);

    let reply = applyGuardrails(cleanReply);

    const isProDomain = hostname.includes('propops.pro');
    const lockedTradePrice = founderPricing?.trade || PRICING_CONSTANTS['propops.trade'].monthly;
    const lockedProPrice = founderPricing?.pro || PRICING_CONSTANTS['propops.pro'].monthly;
    const domainLockedPrice = isProDomain ? lockedProPrice : lockedTradePrice;
    const correctPrice = `$${domainLockedPrice}/month`;
    const approvedPrices = [lockedTradePrice, lockedProPrice];
    if (founderPricing?.earlyBirdPro && !approvedPrices.includes(founderPricing.earlyBirdPro)) {
      approvedPrices.push(founderPricing.earlyBirdPro);
    }
    let pricesCorrected = 0;
    reply = reply.replace(PRICE_CORRECTION_RE, (match, digits) => {
      const num = parseInt(digits, 10);
      if (approvedPrices.includes(num) || num > 500) return match;
      pricesCorrected++;
      console.warn(`[Hugo Brain] PRICING GUARD: corrected hallucinated ${match} → ${correctPrice} (session: ${session_id})`);
      return correctPrice;
    });
    if (pricesCorrected > 0) {
      pool.query(
        `INSERT INTO content_mismatches (conversation_id, content_key, hugo_quoted, actual_value, domain, auto_corrected)
         VALUES ($1, 'brain_pricing_guard', $2, $3, $4, true)`,
        [session_id || null, `${pricesCorrected} price(s) corrected`, correctPrice, hostname || 'propops.trade']
      ).catch(() => {});
    }

    let referralTriggered = false;
    if (locationCheckResult && locationCheckResult.inArea === false &&
        locationCheckResult.reason !== 'no_suburb_provided' &&
        locationCheckResult.reason !== 'no_service_area_configured' &&
        locationCheckResult.reason !== 'no_profile') {
      const { routeOutOfAreaLead } = require('../services/lead-referral');
      try {
        const referralResult = await routeOutOfAreaLead(operator_id, {
          name: collected_lead.name,
          phone: collected_lead.phone || metadata.phone || null,
          email: collected_lead.email,
          suburb: leadSuburb,
          tradeType: operatorProfile?.trade_type || null,
          description: collected_lead.description,
          leadId: collected_lead.lead_id || null,
        });
        reply = applyGuardrails(referralResult.hugoMessage);
        referralTriggered = true;
        console.log(`[Hugo Brain] Out-of-area lead in "${leadSuburb}" — referred=${referralResult.referred}`);
      } catch (err) {
        console.error('[Hugo Brain] routeOutOfAreaLead error (non-fatal):', err.message);
      }
    }

    const intelligenceHotSuburbs = intelligenceContext?.hotSuburbs?.length || 0;
    const intelligenceListings = intelligenceContext?.activeListings?.length || 0;
    console.log(`[Hugo Brain] channel=${channelName} hostname=${hostname} training=${trainingExamples.length} knowledge=${knowledgeEntries.length} pays_knowledge=${paysKnowledge.length} returning_lead=${!!returningLead} actions=${actions.length} referral=${referralTriggered} hot_suburbs=${intelligenceHotSuburbs} listings=${intelligenceListings}${pricesCorrected ? ` prices_corrected=${pricesCorrected}` : ''}`);

    res.json({
      success: true,
      reply,
      sources_used: trainingExamples.length,
      knowledge_used: knowledgeEntries.length,
      returning_lead: !!returningLead,
      operator_found: !!operatorProfile,
      actions_triggered: actions.map(a => a.type),
      referral_triggered: referralTriggered,
    });

    if (operator_id && (collected_lead.name || collected_lead.phone || collected_lead.email)) {
      upsertLeadMemory(
        operator_id,
        {
          name: collected_lead.name,
          phone: collected_lead.phone || metadata.phone || null,
          email: collected_lead.email,
          jobType: collected_lead.jobType || collected_lead.job_type,
          location: collected_lead.location || metadata.location,
          description: collected_lead.description,
          intentScore: collected_lead.intentScore || collected_lead.intent_score,
        },
        channelName,
        session_id
      ).catch(err => {
        console.warn('[Hugo Brain] upsertLeadMemory error (non-fatal):', err.message);
      });
    }

    const capturedEmail = collected_lead.email || null;
    if (capturedEmail && capturedEmail.includes('@') && !suppressEmailCapture) {
      const emailAlreadyInHistory = history.slice(-8).some(m =>
        m.role === 'user' && m.content && m.content.includes(capturedEmail)
      );
      const emailNewThisTurn = message.includes(capturedEmail) || message.includes('@');
      if (emailNewThisTurn && !emailAlreadyInHistory) {
        sendHugoPromoEmail(capturedEmail, {
          domain: hostname,
          channel: channelName,
          leadName: collected_lead.name || null,
        }).catch(err => {
          console.warn('[Hugo Brain] sendHugoPromoEmail error (non-fatal):', err.message);
        });
      }
    }

    if (actions.length > 0) {
      const actionContext = {
        operatorId: operator_id,
        sessionId: session_id,
        operatorProfile: operatorReality?.operatorContext || operatorProfile,
        hostname,
      };
      const leadContext = {
        name: collected_lead.name,
        email: collected_lead.email,
        phone: collected_lead.phone,
        jobType: collected_lead.jobType || collected_lead.job_type,
        location: collected_lead.location || metadata.location,
        description: collected_lead.description,
        intentScore: collected_lead.intentScore || collected_lead.intent_score,
      };
      processActions(actions, actionContext, leadContext).catch(err => {
        console.warn('[Hugo Brain] processActions error (non-fatal):', err.message);
      });
    }

    scoreTurn({
      operator_id,
      session_id,
      channel: channelName,
      user_message: message.trim(),
      hugo_reply: reply,
      actions_triggered: actions.map(a => a.type),
    }).catch(err => {
      console.warn('[Hugo Brain] scoreTurn error (non-fatal):', err.message);
    });

    if (isBoomMessage && channelName === 'dashboard' && operator_id) {
      const boomText = message.replace(/\bboom\b/gi, '').trim();
      const match = boomText.match(/(?:in|for|of)\b/i)
        ? boomText.match(/(.+?)\b(?:in|for|of)\b(.+)/i)
        : null;
      let industry = 'Tradies';
      let suburb = 'Sydney, NSW';

      if (match) {
        industry = (match[1] || 'Tradies').trim();
        suburb = (match[2] || 'Sydney, NSW').trim().replace(/, NSW$/i, '').trim();
      } else if (boomText) {
        const parts = boomText.split(/\b(?:in|for|of)\b/i);
        if (parts.length >= 2) {
          industry = parts[0].trim();
          suburb = parts.slice(1).join(' ').trim().replace(/, NSW$/i, '').trim();
        }
      }

      const tradeSlug = businessType === 'real_estate' ? 're_agent' : businessType;

      runBoomPipeline({
        industry,
        suburb,
        operatorId: operator_id,
        tradeSlug,
        maxLeads: 20,
      }).catch(err => {
        console.error('[Hugo Brain] $BOOM pipeline error:', err.message);
      });
    }
  } catch (err) {
    console.error('[Hugo Brain] Error:', err.message);
    res.status(500).json({ success: false, message: 'Hugo had a moment — try again' });
  }
});

// ─── POST /api/hugo/brain/embed — generate embedding for a text string ────────
router.post('/brain/embed', async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== 'string') {
    return res.status(400).json({ success: false, message: 'text is required' });
  }
  try {
    const embedding = await getEmbedding(text);
    if (!embedding) {
      return res.status(503).json({ success: false, message: 'Embedding service unavailable' });
    }
    res.json({ success: true, embedding, dims: embedding.length });
  } catch (err) {
    console.error('[Hugo Brain] Embed error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
module.exports.getEmbedding = getEmbedding;
module.exports.callAI = callAI;
module.exports.assembleSystemPrompt = assembleSystemPrompt;
module.exports.applyGuardrails = applyGuardrails;
module.exports.parseActionsFromReply = parseActionsFromReply;
module.exports.searchTrainingData = searchTrainingData;
module.exports.fetchPaysKnowledge = fetchPaysKnowledge;
module.exports.getOperatorProfile = getOperatorProfile;
module.exports.getLandingPagePricing = getLandingPagePricing;
module.exports.PRICING_CONSTANTS = PRICING_CONSTANTS;
module.exports.APPROVED_PRICES = APPROVED_PRICES;
module.exports.PRICE_CORRECTION_RE = PRICE_CORRECTION_RE;
