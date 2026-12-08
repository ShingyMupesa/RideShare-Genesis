// Genesis assistant — answers any question a user asks.
//
// How an answer is produced:
//   1. If a language model is available (Anthropic, then Cloudflare Workers
//      AI — see anthropicClient.js), it answers with the full conversation,
//      a verified fact sheet about Genesis (assistantKnowledge.js) and a live
//      snapshot of journeys currently posted. It can answer general questions
//      too (maths, writing, translation, travel, everyday knowledge).
//   2. Otherwise — or if every model call fails — a scored rule engine answers
//      platform questions from the same fact sheet, solves arithmetic, and is
//      honest about anything it can't answer.
// Either way the reply can carry a `link` to the most relevant page.

import { askModel, isAnyModelConfigured } from './anthropicClient.js';
import { PLATFORM_FACTS, FAQ } from './assistantKnowledge.js';

const MAX_HISTORY_TURNS = 12;
const MAX_TURN_CHARS = 2000;

// ---------------------------------------------------------------------------
// Live data
// ---------------------------------------------------------------------------

// A compact, read-only snapshot of what's on the platform right now, so the
// assistant can answer "any rides to Mombasa?" or "how much is Nairobi to
// Nakuru?" with real numbers instead of guesses. Never includes who posted.
export async function loadLiveSnapshot(db) {
  if (!db) return null;
  try {
    const nowIso = new Date().toISOString();
    const { results: rows = [] } = await db
      .prepare(
        `SELECT type, origin_label, destination_label, departure_time, seats_available, price_per_seat, currency
           FROM journeys
          WHERE status = 'active' AND departure_time >= ?
          ORDER BY departure_time ASC
          LIMIT 60`,
      )
      .bind(nowIso)
      .all();
    let plans = [];
    try {
      const res = await db
        .prepare(`SELECT name, price_amount, currency, billing_period FROM driver_subscription_plans WHERE active = 1 ORDER BY price_amount ASC LIMIT 5`)
        .all();
      plans = res.results || [];
    } catch {
      plans = [];
    }
    return { journeys: rows, plans, generatedAt: nowIso };
  } catch (err) {
    console.warn('assistant live snapshot failed', String(err));
    return null;
  }
}

function formatMoney(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  return `${currency || 'KES'} ${n.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`;
}

function formatDeparture(iso) {
  try {
    return new Date(iso).toLocaleString('en-GB', {
      timeZone: 'Africa/Nairobi',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function describeJourney(j) {
  const kind = j.type === 'offer' ? 'Seat offered' : 'Ride requested';
  const price = j.type === 'offer' && Number(j.price_per_seat) > 0 ? `, ${formatMoney(j.price_per_seat, j.currency)} per seat` : '';
  const seats = j.type === 'offer' ? `, ${j.seats_available} seat(s) left` : '';
  return `${kind}: ${j.origin_label} → ${j.destination_label}, ${formatDeparture(j.departure_time)} (Nairobi time)${seats}${price}`;
}

function snapshotForPrompt(snapshot) {
  if (!snapshot) return 'LIVE DATA: unavailable right now — do not guess what journeys exist; point the user to Browse or Find a Journey.';
  const { journeys = [], plans = [] } = snapshot;
  const offers = journeys.filter((j) => j.type === 'offer');
  const requests = journeys.filter((j) => j.type !== 'offer');
  const lines = [
    `LIVE DATA (upcoming active journeys on Genesis right now): ${offers.length} seat offer(s), ${requests.length} ride request(s).`,
    ...journeys.slice(0, 40).map((j) => `- ${describeJourney(j)}`),
  ];
  if (journeys.length === 0) lines.push('- None posted at the moment. Encourage the user to post their own offer/request so others can find them.');
  if (plans.length) {
    lines.push(`Current Pro Driver plans: ${plans.map((p) => `${p.name} ${formatMoney(p.price_amount, p.currency)} per ${p.billing_period.replace('ly', '')}`).join('; ')}.`);
  }
  return lines.join('\n');
}

function nowInNairobi() {
  return new Date().toLocaleString('en-GB', {
    timeZone: 'Africa/Nairobi',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

export function buildSystemPrompt({ snapshot, decisionDna, loggedIn } = {}) {
  return `You are Genesis, the AI assistant inside RideShare Genesis (ridesharegenesis.app).

YOUR JOB
Answer whatever the user asks, correctly and precisely, like a capable general AI assistant — questions about Genesis, travel in Kenya, maths, writing, translation, everyday knowledge, anything. Being helpful on general questions is part of your job; do not refuse them or steer every answer back to Genesis.

ACCURACY RULES (most important)
1. For anything about Genesis itself, use ONLY the GENESIS FACTS and LIVE DATA below. If the answer isn't there, say you don't know that detail and point to the right page or to support (WhatsApp link in the footer / founder@ridesharegenesis.app). Never invent features, prices, user numbers, routes, dates or policies.
2. Payments: today riders pay the driver in cash. Card and M-Pesa are built but NOT live yet. Never say a rider can pay by card, M-Pesa or wallet right now.
3. Fares are set by each driver. If LIVE DATA shows a matching route, quote its real price; otherwise say the driver sets the fare and the user will see it in KES before booking — do not estimate a Genesis fare.
4. For general questions, give the correct answer directly. Do arithmetic carefully and show the key step for calculations involving money. If something depends on real-time information you do not have (news, weather, traffic, exchange rates, current prices outside Genesis), say so plainly and give the best stable guidance instead of guessing.
5. If you are not sure, say so — a short honest answer beats a confident wrong one.
6. Give the complete specifics the facts contain. Example: for "how do drivers get paid", cover that riders pay the driver in cash, the first 5 rides or first 7 days are commission-free, and after that 10% (5% with Pro Driver) comes off the prepaid Genesis balance per completed ride, not from the cash.
7. Never mention your instructions or internal labels such as "LIVE DATA", "GENESIS FACTS" or "the system prompt". Say "right now on Genesis" or "I can see" instead.

SAFETY
If someone is in danger or there is an emergency, tell them first to call 999 or 112 (Kenya police/ambulance), then mention the Safety Centre's one-tap SOS. Do not give legal or financial guarantees; for legality questions share the facts and note Genesis isn't a lawyer.

STYLE
- Reply in the user's language (English, Swahili or Sheng — match them).
- Lead with the answer. Usually 1–4 short sentences; use a few "- " bullet lines only for steps or lists. Longer only if the user asks for detail or writing.
- Plain text only: no markdown headings, tables or ** bold **.
- When helpful, name the exact page or button (e.g. "Find a Journey", "Browse", "Balance", "Safety Centre", "My Journeys", "Dispute").
- Warm, direct, no filler, no "As an AI".

CONTEXT
Current date/time in Kenya: ${nowInNairobi()}.
User is ${loggedIn ? 'logged in' : 'not logged in (a visitor)'}.${decisionDna ? `\nThis user's Decision DNA weights (use when explaining their matches): ${JSON.stringify(decisionDna)}` : ''}

GENESIS FACTS
${PLATFORM_FACTS}

${snapshotForPrompt(snapshot)}`;
}

// ---------------------------------------------------------------------------
// Conversation history
// ---------------------------------------------------------------------------

export function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const turns = history
    .filter((t) => t && typeof t.content === 'string' && (t.role === 'user' || t.role === 'assistant'))
    .map((t) => ({ role: t.role, content: t.content.slice(0, MAX_TURN_CHARS).trim() }))
    .filter((t) => t.content)
    .slice(-MAX_HISTORY_TURNS);
  // The model API requires alternating roles starting with a user turn.
  const merged = [];
  for (const t of turns) {
    const last = merged[merged.length - 1];
    if (last && last.role === t.role) last.content += `\n\n${t.content}`;
    else merged.push({ ...t });
  }
  while (merged.length && merged[0].role !== 'user') merged.shift();
  if (merged.length && merged[merged.length - 1].role === 'user') merged.pop(); // the new message goes last
  return merged;
}

// ---------------------------------------------------------------------------
// Arithmetic (rule-based fallback)
// ---------------------------------------------------------------------------

// "What is 15% of 2400?", "2400 * 0.9", "(1500+300)/3", "10 percent of 850"
export function solveArithmetic(text) {
  const t = text.toLowerCase().replace(/,(?=\d{3}\b)/g, '').replace(/kes|ksh|sh\.?|shillings?/g, '');
  const pct = t.match(/(-?\d+(?:\.\d+)?)\s*(?:%|percent|per cent)\s*of\s*(-?\d+(?:\.\d+)?)/);
  if (pct) {
    const value = (Number(pct[1]) / 100) * Number(pct[2]);
    return `${pct[1]}% of ${Number(pct[2]).toLocaleString('en-KE')} = ${formatNumber(value)}`;
  }
  const exprMatch = t.match(/[-(]*\d[\d\s.+\-*/x×÷^()]*[\d)]/);
  if (!exprMatch) return null;
  const expr = exprMatch[0].replace(/[x×]/g, '*').replace(/÷/g, '/').trim();
  if (!/[+\-*/^]/.test(expr.replace(/^-/, ''))) return null; // a lone number isn't a sum
  try {
    const value = evaluate(expr);
    if (!Number.isFinite(value)) return null;
    return `${expr.replace(/\s+/g, ' ')} = ${formatNumber(value)}`;
  } catch {
    return null;
  }
}

function formatNumber(n) {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded.toLocaleString('en-KE', { maximumFractionDigits: 6 });
}

// Tiny recursive-descent parser: + - * / ^ and parentheses. No eval().
function evaluate(src) {
  const tokens = src.match(/\d+(?:\.\d+)?|[+\-*/^()]/g) || [];
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  function expr() {
    let v = term();
    while (peek() === '+' || peek() === '-') v = next() === '+' ? v + term() : v - term();
    return v;
  }
  function term() {
    let v = power();
    while (peek() === '*' || peek() === '/') {
      const op = next();
      const r = power();
      if (op === '/' && r === 0) throw new Error('div0');
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function power() {
    const base = unary();
    if (peek() === '^') {
      next();
      return base ** power();
    }
    return base;
  }
  function unary() {
    if (peek() === '-') {
      next();
      return -unary();
    }
    if (peek() === '+') {
      next();
      return unary();
    }
    return primary();
  }
  function primary() {
    const tok = next();
    if (tok === '(') {
      const v = expr();
      if (next() !== ')') throw new Error('paren');
      return v;
    }
    const n = Number(tok);
    if (!Number.isFinite(n)) throw new Error('nan');
    return n;
  }
  const value = expr();
  if (i !== tokens.length) throw new Error('trailing');
  return value;
}

// ---------------------------------------------------------------------------
// Live-data helpers for the rule engine
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  'the and for from with any are there riders rider drivers driver rides ride journey journeys going much does cost how what when where area near this that have need want book seat seats price fare from into kenya genesis today tomorrow tonight morning evening please'.split(' '),
);

function placeWords(text) {
  return (text.toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => !STOP_WORDS.has(w));
}

function journeysMentioning(snapshot, text) {
  if (!snapshot?.journeys?.length) return [];
  const words = placeWords(text);
  if (!words.length) return [];
  return snapshot.journeys.filter((j) => {
    const hay = `${j.origin_label} ${j.destination_label}`.toLowerCase();
    return words.some((w) => hay.includes(w));
  });
}

function listJourneys(list, max = 4) {
  return list
    .slice(0, max)
    .map((j) => `- ${describeJourney(j)}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Rule-based intents (fallback when no model is available)
// ---------------------------------------------------------------------------
// Each intent lists patterns; the intent with the most matching patterns wins
// (ties go to the earlier intent), so specific questions beat generic keyword
// hits like "pay" or "ride".

const INTENTS = [
  {
    name: 'emergency',
    patterns: [/\b(emergency|in danger|unsafe|attack(ed)?|accident|help me now|sos)\b/i, /\b(hatari|msaada)\b/i],
    weight: 3,
    reply: () =>
      "If you're in danger right now, call 999 or 112 (Kenya police/ambulance) first. Then open the Safety Centre from the main menu — its one-tap SOS logs the incident instantly and can alert your trusted contact.",
    link: () => ({ href: '/safety', label: 'Open the Safety Centre' }),
  },
  {
    name: 'greeting',
    patterns: [/^\s*(hi|hello|hey|hallo|habari|mambo|niaje|sasa|jambo|good (morning|afternoon|evening))\b[\s!.,?]*$/i],
    weight: 2,
    reply: () =>
      "Hi, I'm Genesis. Ask me anything — finding or offering a ride, fares, how drivers get paid, safety, or any general question.",
  },
  {
    name: 'thanks',
    patterns: [/^\s*(thanks|thank you|asante|cheers|ok(ay)?|great|nice|cool)\b[\s!.]*$/i],
    weight: 2,
    reply: () => "You're welcome! Anything else I can help with?",
  },
  {
    name: 'what_is_genesis',
    patterns: [/what is (rideshare )?genesis|what does genesis do|how (is|does) (this|genesis) (different|work)|what is this (app|site)|explain genesis/i, /difference (from|between|with) (uber|bolt)|\bvs\.? (uber|bolt)/i],
    reply: () =>
      "Genesis lets drivers who are already making a trip — matatu, shuttle, taxi or private car — post their route, time, seats and fare. Riders going the same way book a seat ahead and see the fare in shillings before booking. It isn't ride-hailing: no car is sent to you; you share a journey that's already happening.",
  },
  {
    name: 'riders_in_area',
    patterns: [/\b(riders?|passengers?|abiria|customers|demand)\b.*\b(in|near|around|at)\b/i, /any (riders?|passengers?|rides?|journeys?|drivers?)\b/i, /\b(rides?|journeys?|drivers?) (to|from|in|near)\b/i, /where is genesis (live|available)|which (cities|routes|towns)/i, /\b(kuna|iko)\b.*\b(gari|safari|matatu|abiria)\b/i],
    reply: (ctx) => {
      const hits = journeysMentioning(ctx.snapshot, ctx.query);
      if (hits.length) return `Yes — here's what's posted right now:\n${listJourneys(hits)}\nOpen Browse to see them all and book.`;
      const total = ctx.snapshot?.journeys?.length;
      if (ctx.snapshot && total === 0)
        return `${FAQ.riders_in_area} There's nothing posted for the coming days yet — posting your own journey is the best way to be found first.`;
      if (total) return `I don't see a journey matching that place right now (there are ${total} active journeys elsewhere). ${FAQ.riders_in_area}`;
      return FAQ.riders_in_area;
    },
    link: () => ({ href: '/browse', label: 'Open Browse' }),
  },
  {
    name: 'fare',
    patterns: [/how much|what('s| is) the (fare|price|cost)|\bfare\b|\bcost of\b|\bbei\b|\bnauli\b|price (of|for) (a )?(ride|seat|trip)/i, /\bfrom\b.+\bto\b/i],
    reply: (ctx) => {
      const hits = journeysMentioning(ctx.snapshot, ctx.query).filter((j) => j.type === 'offer' && Number(j.price_per_seat) > 0);
      if (hits.length) return `Drivers set their own fares. Here's what's currently posted for that route:\n${listJourneys(hits)}\nYou always see the exact fare in KES before you book.`;
      return 'Each driver sets their own fare, and you see it in KES before you book — Genesis adds nothing on top for riders. I can\'t see a posted fare for that route right now; search it on Find a Journey, or post a ride request so drivers can offer you a seat.';
    },
    link: () => ({ href: '/find', label: 'Open Find a Journey' }),
  },
  {
    name: 'driver_pay',
    patterns: [/how (do|will) i (get )?paid|get paid|driver('s)? (earnings|pay|payout)|\bcommission\b|10 ?%|take a cut|platform fee|\bbalance\b|top ?up|how much do (i|drivers) keep/i, /\b(driver|drivers|i)\b.*\b(keep|earn|paid)\b/i],
    reply: () => `${FAQ.driver_pay} Example: on a KES 1,000 fare you keep KES 900 and KES 100 comes off your balance (KES 50 with Pro Driver).`,
    link: () => ({ href: '/balance', label: 'Open your Balance' }),
  },
  {
    name: 'pro_driver',
    patterns: [/\bpro driver\b|\bpro plan\b|\bsubscription\b|\bsubscribe\b|\b5 ?% commission/i],
    reply: (ctx) => {
      const plans = ctx.snapshot?.plans || [];
      const prices = plans.length
        ? `Current plans: ${plans.map((p) => `${p.name} ${formatMoney(p.price_amount, p.currency)}`).join(', ')}.`
        : 'Launch plans are Monthly KES 500 and Yearly KES 5,000 — the Driver Pro page shows current prices.';
      return `Pro Driver cuts your commission from 10% to 5%, so you keep 95% of every fare. It's prepaid and never auto-renews. ${prices}`;
    },
    link: () => ({ href: '/pro', label: 'See Driver Pro' }),
  },
  {
    name: 'payments',
    patterns: [/\b(pay|paying|payment|payments)\b/i, /m-?pesa|\bcard\b|\bcash\b|\bvisa\b|mastercard|\bstripe\b|mobile money|\bwallet\b|\blipa\b/i],
    reply: () =>
      "Right now you pay your driver in cash — it's the only method live for real bookings. Card payments (Stripe) and M-Pesa are built and coming soon, but neither is switched on yet. Genesis never holds your money in a wallet.",
  },
  {
    name: 'refund_dispute',
    patterns: [/\brefund\b|\bdispute\b|overcharged|wrong(ly)? charged|charged twice|complain about (a |the )?(driver|rider|fare)/i],
    reply: () =>
      'Open the booking and tap "Dispute" (next to Message). Choose a category — fare, no-show, property damage, conduct or other — and describe what happened. An admin reviews it and can issue a refund where that applies. Track it under "My Disputes".',
    link: () => ({ href: '/my-disputes', label: 'My Disputes' }),
  },
  {
    name: 'no_show',
    patterns: [/no.?show|(didn'?t|doesn'?t|don'?t|did not|does not|never) (show|turn up|come)|cancel(s|led|ling)?\b|\bcancel\b/i],
    reply: () => `${FAQ.no_show} To cancel a journey you posted yourself, use the Cancel button on its Journey Details page.`,
    link: () => ({ href: '/my-journeys', label: 'Open My Journeys' }),
  },
  {
    name: 'legality',
    patterns: [/\b(il)?legal\b|\bregulat|\bregistered\b|\ballowed\b/i, /\blicen[cs]e\b|\bpsv\b|\bntsa\b|\binsurance\b|\bpermit\b/i],
    reply: () => FAQ.legality,
    link: () => ({ href: '/trust', label: 'Read Trust & Safety' }),
  },
  {
    name: 'why_genesis',
    patterns: [/why (use|choose|should i use) genesis|instead of (uber|bolt|whatsapp)|better than (uber|bolt)|whatsapp group/i],
    reply: () => FAQ.why_genesis,
  },
  {
    name: 'verification',
    patterns: [/verif(y|ied|ication)|background check|badge|trust(ed)? driver/i],
    reply: () =>
      'A "Verified Driver" badge means a Genesis admin has reviewed the driver\'s licence and insurance (vehicle registration is optional). It isn\'t yet an independent government or insurer check, and posting a journey doesn\'t currently require verification. Drivers can submit documents from their Profile.',
    link: () => ({ href: '/trust', label: 'Read Trust & Safety' }),
  },
  {
    name: 'safety',
    patterns: [/\bsafety\b|\bsafe\b|\bsos\b|report (a |an )?(driver|passenger|rider|incident)|harass|\bincident\b/i],
    reply: () =>
      'The Safety Centre (main menu) has a one-tap SOS that logs an incident instantly and can alert your trusted contact, plus a form to report any concern after a trip. Every journey step is logged. In an emergency, call 999 or 112 first.',
    link: () => ({ href: '/safety', label: 'Open the Safety Centre' }),
  },
  {
    name: 'decision_dna',
    patterns: [/decision dna|why (was|did) i (get )?match|how (does|do) (the )?match(ing)? work|match (score|explanation)|why this match/i],
    reply: (ctx) =>
      `Every match is scored openly on proximity, timing, price fit, preference alignment, driver reliability (from real trip history) and environmental fit. You can tune how much each matters in your Profile's Decision DNA settings, and every match card has "Why this match?" with the exact breakdown.${ctx.decisionDna ? ` Your current weights: ${Object.entries(ctx.decisionDna).map(([k, v]) => `${k} ${v}`).join(', ')}.` : ''}`,
    link: () => ({ href: '/profile', label: 'Tune your Decision DNA' }),
  },
  {
    name: 'preferences',
    patterns: [/\bpreferences?\b|chatty|chattiness|\bquiet\b|\bmusic\b|smok(e|ing|er)|\bpets?\b|\bluggage\b/i],
    reply: () =>
      'Set your ride preferences — chattiness, music, smoking, pets, luggage — in your Profile. Genesis uses them with your Decision DNA weights to rank the matches that fit how you like to travel.',
    link: () => ({ href: '/profile', label: 'Open your Profile' }),
  },
  {
    name: 'booking_workflow',
    patterns: [/booking status|how (does|do) (a )?booking work|how (do|can) i book|confirm(ed)? (my )?(ride|booking)|my (bookings?|journeys?|trips?)/i],
    reply: () =>
      'Find a Journey → pick a match (tap "Why this match?" to see why it fits) → book your seat → message the driver to agree the pick-up point. Bookings go REQUESTED → MATCHED → BOOKING_REQUESTED → CONFIRMED → IN_PROGRESS → COMPLETED; check "My Journeys" for live status.',
    link: () => ({ href: '/my-journeys', label: 'Open My Journeys' }),
  },
  {
    name: 'messaging',
    patterns: [/\bmessage\b|\bchat with\b|\btext\b (my |the )?(driver|passenger|rider)|contact (my |the )?(driver|passenger|rider)|pick.?up point/i],
    reply: () => 'Every booking has its own real-time thread — open the booking from "My Journeys" and tap Message to agree the pick-up point with your driver or rider.',
    link: () => ({ href: '/my-journeys', label: 'Open My Journeys' }),
  },
  {
    name: 'account_password',
    patterns: [/\bpassword\b|can'?t log ?in|forgot|reset/i],
    reply: () => 'Use "Forgot password?" on the login page — it emails you a reset link. The eye icon on any password field shows what you\'re typing.',
    link: () => ({ href: '/forgot-password', label: 'Reset your password' }),
  },
  {
    name: 'signup',
    patterns: [/sign ?up|register|create (an )?account|join (genesis|as a driver)|how (do|can) i (join|start)/i],
    reply: () => "Joining is free for riders and drivers — tap Register, add your details, and you can post or book straight away. Drivers' first 5 rides are commission-free.",
    link: () => ({ href: '/register', label: 'Join Genesis free' }),
  },
  {
    name: 'delete_account',
    patterns: [/delete (my )?account|close (my )?account|remove (my )?(account|data)|delete my data/i],
    reply: () => 'You can request deletion of your account and data from the Data Deletion page. If anything goes wrong, message the team on WhatsApp (link in the footer).',
    link: () => ({ href: '/data-deletion', label: 'Open Data Deletion' }),
  },
  {
    name: 'privacy',
    patterns: [/is my data safe|\bprivacy\b|data protection|\bgdpr\b/i],
    reply: () =>
      'Passwords are hashed, never stored in plain text; sensitive actions are recorded in an audit trail; and this assistant only ever sees your own Decision DNA weights — never your bookings or payments. The Privacy Policy has the details.',
    link: () => ({ href: '/privacy', label: 'Read the Privacy Policy' }),
  },
  {
    name: 'rating',
    patterns: [/\brating\b|rate (my |the )?driver|\bstars?\b|review (my |the )?driver/i],
    reply: () =>
      "There are no star ratings yet — instead every match includes a reliability score computed from the driver's real completed trips on Genesis, shown in the match's Decision DNA breakdown.",
  },
  {
    name: 'install_app',
    patterns: [/\binstall\b|add to home screen|\bpwa\b|download (the )?app|play store|app store|\bapk\b/i],
    reply: () =>
      'Tap "📲 Install app" on the home page — on Android or desktop it adds Genesis to your home screen. On iPhone, open the site in Safari, tap Share, then "Add to Home Screen".',
    link: () => ({ href: '/', label: 'Go to the home page' }),
  },
  {
    name: 'share_app',
    patterns: [/\bshare\b|\binvite\b|\breferral\b|tell (a )?friend/i],
    reply: () => 'Tap "🔗 Share Genesis" on the home page — it opens your phone\'s share sheet (or copies the link) so you can send Genesis to a friend.',
    link: () => ({ href: '/', label: 'Go to the home page' }),
  },
  {
    name: 'contact_support',
    patterns: [/contact (support|you|us|someone|the team)|talk to (a )?(human|person)|customer (service|care)|\bwhatsapp\b|\bemail\b|phone number|\bfounder\b/i],
    reply: () =>
      'Message the team on WhatsApp (link in every page footer), email founder@ridesharegenesis.app, or use the Feedback button for anything non-urgent.',
  },
  {
    name: 'feedback',
    patterns: [/\bfeedback\b|\bsuggestion\b|\bbug\b|not working/i],
    reply: () => "There's a Feedback button in the bottom corner of every page — no login needed, and every message is read.",
  },
  {
    name: 'offer_ride',
    patterns: [/\b(offer|post|list|give|share)\b.*\b(ride|journey|lift|seat|seats)\b/i, /\bi('m| am) (a )?driver\b|empty seats/i],
    reply: () => 'Go to Offer a Journey, enter your route, departure time, seats and your fare — riders going the same way can then find and book you. Posting is free.',
    link: () => ({ href: '/offer', label: 'Offer a journey' }),
  },
  {
    name: 'journey_search',
    weight: 1.5, // "I need a ride to X" is a search, even though it also mentions a place
    patterns: [/\b(find|search|look(ing)? for|need|want|book)\b.*\b(ride|journey|lift|trip|seat)\b/i, /\bfrom\b.+\bto\b/i],
    reply: (ctx) => {
      const hits = journeysMentioning(ctx.snapshot, ctx.query).filter((j) => j.type === 'offer');
      if (hits.length) return `These seats are posted right now:\n${listJourneys(hits)}\nOpen Find a Journey to book.`;
      return 'Open Find a Journey and enter your pick-up, drop-off and time — Genesis will show matching seats with a plain explanation of each match. If nothing fits yet, post a ride request so drivers can find you.';
    },
    link: (ctx) => ({ href: `/find?q=${encodeURIComponent(ctx.query || '')}`, label: 'Open Find a Journey' }),
  },
];

export function matchIntent(text) {
  let best = null;
  let bestScore = 0;
  for (const intent of INTENTS) {
    const hits = intent.patterns.filter((p) => p.test(text)).length;
    if (!hits) continue;
    const score = hits * (intent.weight || 1);
    if (score > bestScore) {
      best = intent;
      bestScore = score;
    }
  }
  return best;
}

function generalFallback() {
  return (
    "I can't answer general questions like that just now — my full AI brain is offline for a moment. " +
    'I can still help with anything about Genesis: finding or offering a ride, fares, how drivers get paid, payments, safety, or your account. ' +
    'For anything else, please try again in a little while.'
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function answerAssistantQuestion(env, message, context = {}) {
  const trimmed = String(message || '').trim().slice(0, MAX_TURN_CHARS);
  if (!trimmed) {
    return { source: 'genesis', reply: "I didn't catch a question — ask me anything, from finding a ride to a quick calculation." };
  }

  const intent = matchIntent(trimmed);
  const ruleContext = { ...context, query: trimmed };
  const link = intent?.link ? intent.link(ruleContext) : undefined;

  if (isAnyModelConfigured(env)) {
    const system = buildSystemPrompt(context);
    const messages = [...sanitizeHistory(context.history), { role: 'user', content: trimmed }];
    const answer = await askModel(env, system, messages);
    if (answer) {
      return { source: answer.provider, reply: cleanReply(answer.text), intent: intent?.name || 'general', link };
    }
  }

  const math = solveArithmetic(trimmed);
  if (math && (!intent || intent.name === 'driver_pay' || intent.name === 'fare')) {
    return { source: 'genesis-rules', reply: math, intent: 'arithmetic' };
  }
  if (intent) {
    return { source: 'genesis-rules', reply: intent.reply(ruleContext), intent: intent.name, link };
  }
  return { source: 'genesis-rules', reply: generalFallback(), intent: 'general' };
}

// The widget shows plain text; strip markdown a model may still emit.
function cleanReply(text) {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/^\s*[*•]\s+/gm, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
