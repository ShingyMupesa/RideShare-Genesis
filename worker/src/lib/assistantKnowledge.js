// Genesis assistant knowledge base — rule-based answers.
//
// SAME FILE in two places, kept identical (a backend test fails if they drift):
//   worker/src/lib/assistantKnowledge.js   (production Worker)
//   backend/src/ai/assistantKnowledge.js   (reference Node backend)
//
// Every answer here must describe the app as it actually is today. When a
// feature changes (payments go live, verification becomes mandatory, a page
// moves), update the matching answer in the same change — the tests in
// backend/tests/assistant.test.js pin the most important facts.
//
// Intents are checked in order and the first match wins, so specific
// intents (emergency, no-show, Pro Driver price) sit above broad ones
// (payments, fares). Each intent can have a Swahili reply and Swahili
// patterns; Swahili questions get Swahili answers where one exists.

const SW_HINT =
  /\b(habari|jambo|mambo|nawezaje|ninawezaje|naweza|nataka|gari|safari|dereva|abiria|kulipa|malipo|usalama|msaada|tafadhali|asante|nauli|kufuta|akaunti|wapi|lini|ngapi|bei|hatari|kuwa|je|nini|vipi|gani|ndiyo|hapana)\b/i;

export function isSwahili(message) {
  return SW_HINT.test(message);
}

const commissionPct = (ctx) => (Number.isFinite(ctx.commissionPct) ? ctx.commissionPct : 10);

export const INTENTS = [
  {
    name: 'emergency',
    test: /\b(unsafe|danger|dangerous|emergency|attack(ed)?|assault(ed)?|accident|threaten(ed|ing)?|harass(ed|ing|ment)?|scared|help me now|sos)\b/i,
    sw: /\b(hatari|dharura|ajali|nimeshambuliwa|naogopa|msaada sasa)\b/i,
    reply: () =>
      "If you are in danger right now, call emergency services first: 999 or 112 in Kenya. Then use the SOS button in the Safety Centre — it logs the incident immediately and alerts your trusted contact. Genesis's SOS does not contact the police or an ambulance for you.",
    replySw: () =>
      'Ukiwa katika hatari sasa hivi, piga 999 au 112 kwanza. Kisha bonyeza kitufe cha SOS kwenye Safety Centre — kinarekodi tukio mara moja na kumjulisha mtu wako wa dharura. SOS ya Genesis haiwapigii polisi wala ambulensi.',
    link: () => ({ href: '/safety', label: 'Open the Safety Centre' }),
  },
  {
    name: 'no_show',
    test: /no.?show|(didn'?t|did not|never) (show|turn) up|never (arrived|came)|driver (is |was )?(late|missing)|driver cancell?ed|(passenger|rider) (didn'?t|did not|never) (show|come)/i,
    reply: () =>
      'Sorry about that. Open the booking from "My Journeys" and use the Dispute button — choose the "No-show" category and describe what happened; an admin reviews it and can issue a refund where one applies. You can also log it as a report in the Safety Centre. If you feel unsafe at any point, call 999 or 112.',
    link: () => ({ href: '/my-journeys', label: 'Open My Journeys' }),
  },
  {
    name: 'delete_account',
    test: /(delete|close|remove|deactivate|cancel) (my )?(account|profile|data)|erase my data/i,
    sw: /kufuta (akaunti|data)|futa akaunti/i,
    reply: () =>
      'You can do this yourself: open "Delete my account" (linked in the footer), enter your account email, then click the confirmation link we email you. That permanently removes your account and personal data.',
    replySw: () =>
      'Unaweza kufanya hivi mwenyewe: fungua ukurasa wa "Delete my account" (kiungo kiko chini ya ukurasa), weka barua pepe ya akaunti yako, kisha bofya kiungo cha uthibitisho tutakachokutumia.',
    link: () => ({ href: '/data-deletion', label: 'Delete my account' }),
  },
  {
    name: 'password_login',
    test: /\bpassword\b|\blog ?in\b|\bsign ?in\b|can'?t (get in|access)|locked out/i,
    reply: () =>
      'Log in from the "Log in" link at the top of any page with your email and password. Forgotten your password? Use "Forgot password?" on the login page and we\'ll email you a reset link. The eye icon on password fields shows what you\'re typing.',
    link: () => ({ href: '/login', label: 'Go to Log in' }),
  },
  {
    name: 'sign_up',
    test: /\bsign ?up\b|\bregister\b|create (an |my )?account|open (an )?account|join genesis/i,
    reply: () =>
      'Creating an account is free: tap "Sign up", enter your name, email, phone and a password, and accept the Terms. You can then find rides straight away, or verify your licence and insurance in your Profile if you want to drive.',
    link: () => ({ href: '/register', label: 'Sign up' }),
  },
  {
    name: 'driver_verification',
    test: /verif(y|ied|ication)|\blicen[cs]e\b|\binsurance\b|background check|\bbadge\b|is (my|the) driver (safe|legit|real)/i,
    reply: () =>
      'Drivers verify themselves in their Profile under "Driver verification": upload photos of your driving licence and vehicle insurance (and vehicle registration if you have it), and an admin reviews them. Approved drivers get a "Verified Driver" badge shown on their profile and on every journey they post — so riders can check for the badge before booking. Verification isn\'t yet required to post a journey, but it may become required.',
    link: () => ({ href: '/profile', label: 'Open your Profile' }),
  },
  {
    name: 'become_driver',
    test: /become a driver|be a driver|drive (for|with) (genesis|you)|start driving|i (have|own|drive) a (car|matatu|taxi|vehicle|psv)|earn (money )?(as a driver|by driving)|how (do|can) i drive/i,
    sw: /kuwa dereva|nataka kuendesha|nina gari/i,
    reply: (ctx) =>
      `Becoming a driver takes a few minutes: 1) create a free account; 2) in your Profile, verify your licence and insurance to earn the Verified Driver badge; 3) go to "Offer a Journey" and post your route, departure time, seats and your own per-seat fare. Riders going your way book you. Genesis keeps ${commissionPct(ctx)}% of paid fares (less with Pro Driver).`,
    replySw: (ctx) =>
      `Kuwa dereva ni rahisi: 1) fungua akaunti bure; 2) kwenye Profile, thibitisha leseni na bima yako upate beji ya Verified Driver; 3) fungua "Offer a Journey" uweke njia, muda, viti na nauli yako ya kiti. Abiria wanaoelekea huko watakuhifadhi. Genesis inachukua ${commissionPct(ctx)}% ya nauli zinazolipwa.`,
    link: () => ({ href: '/offer', label: 'Offer a Journey' }),
  },
  {
    name: 'pro_driver',
    test: /\bpro( driver)?\b|subscription|subscribe/i,
    reply: (ctx) =>
      `Pro Driver is an optional paid plan for drivers: you pay a monthly or yearly fee and Genesis takes a lower commission on your rides than the standard ${commissionPct(ctx)}%. Current plans, prices and the exact Pro rate are on the Pro Driver page.`,
    link: () => ({ href: '/pro', label: 'See Pro Driver plans' }),
  },
  {
    name: 'commission',
    test: /commission|platform fee|service fee|take a cut|how much do (drivers|you) (keep|earn|take|charge)|keep 90/i,
    reply: (ctx) =>
      commissionPct(ctx) === 0
        ? 'Riders pay no booking fee, and Genesis currently takes no commission from drivers. Whatever rate applies is locked in at the moment of payment, so it never changes for a trip after the fact.'
        : `Riders pay no booking fee. Genesis takes ${commissionPct(ctx)}% of each paid fare from the driver's share, so drivers keep ${100 - commissionPct(ctx)}% (Pro Driver subscribers pay a lower rate). The rate is locked in at the moment of payment, so it never changes for a trip after the fact.`,
    link: () => ({ href: '/pro', label: 'About Pro Driver' }),
  },
  {
    name: 'wallet',
    test: /\bwallet\b|transfer (money|funds)|send money (to|between)|top ?up/i,
    reply: () =>
      "There's no wallet balance or money-transfer feature yet. The \"Wallet\" option you may see at checkout is a test-mode placeholder — no real money moves through it.",
  },
  {
    name: 'refund_dispute',
    test: /refund|dispute|overcharg|(wrong(ly)?|double|twice) (charged|billed)|charged (twice|wrong)|money back/i,
    reply: () =>
      'Open the booking from "My Journeys" and use the Dispute button (available once a payment is made, or the trip is completed or cancelled). Pick a category — fare, no-show, property damage, conduct or other — and describe what happened. An admin reviews it and issues a refund where one applies. Track it under "My Disputes". To simply cancel a booking, open it and tap Cancel — the seats are released automatically.',
    link: () => ({ href: '/my-disputes', label: 'My Disputes' }),
  },
  {
    name: 'fares',
    test: /how much|\bcost(s)?\b|\bprice(s|d)?\b|\bfare(s)?\b|expensive|cheap|surge/i,
    sw: /\bbei\b|\bnauli\b|ngapi/i,
    reply: () =>
      'Each driver sets their own per-seat fare when they post a journey, and it\'s shown upfront before you book — there\'s no surge pricing and no booking fee for riders. To see real fares for your route, check Browse or search on "Find a Journey".',
    replySw: () =>
      'Kila dereva huweka nauli yake ya kiti anapoweka safari, na unaiona kabla ya kuhifadhi — hakuna kupanda kwa bei ghafla wala ada ya kuhifadhi. Angalia "Browse" au "Find a Journey" kuona nauli halisi za njia yako.',
    link: () => ({ href: '/browse', label: 'Browse journeys' }),
  },
  {
    name: 'payments',
    test: /\bpay(ing|ment|ments)?\b|m-?pesa|\bcard\b|\bcash\b|mobile money|stripe|paybill|lipa na/i,
    sw: /kulipa|malipo/i,
    reply: () =>
      "Right now, real payments are made in cash directly to your driver. M-Pesa and card payments are being finalised: the card, mobile money and wallet options in the app currently run in test mode, so no real money is charged through them. Set your preferred payment method in your Profile so your driver knows how you'll settle up.",
    replySw: () =>
      'Kwa sasa, malipo halisi ni pesa taslimu moja kwa moja kwa dereva. M-Pesa na kadi bado zinakamilishwa — chaguo hizo kwenye programu ziko katika majaribio, kwa hivyo hakuna pesa halisi inayotozwa kupitia hizo.',
  },
  {
    name: 'booking_cancel',
    test: /cancel|booking status|my booking|confirm(ed)? (my )?(ride|booking|seat)|how (does|do) booking work/i,
    reply: () =>
      'Bookings move through Requested → Matched → Booking requested → Confirmed → In progress → Completed. You can cancel any time before Completed from the booking\'s page, and the seats are released automatically. To cancel a journey you posted yourself, open its Journey Details page and tap Cancel. Everything is listed under "My Journeys".',
    link: () => ({ href: '/my-journeys', label: 'Open My Journeys' }),
  },
  {
    name: 'coverage',
    test: /where (do|does|are) (you|genesis|it)|operate|which (cities|towns|areas)|available (in|near)|nairobi|mombasa|kisumu|eldoret|nakuru|thika|kenya|outside kenya|other countr/i,
    sw: /\bwapi\b|mnapatikana/i,
    reply: () =>
      "Genesis is piloting in Kenya, starting with Nairobi (Westlands, the CBD and the JKIA corridor). Drivers can post journeys anywhere in Kenya — including Mombasa, Kisumu and Eldoret — so whether a ride is available depends on what drivers have posted. Check Browse for what's on offer now, or post a request so drivers can find you.",
    replySw: () =>
      'Genesis inaanzia Kenya, kwanza Nairobi (Westlands, katikati ya jiji na njia ya JKIA). Madereva wanaweza kuweka safari popote Kenya — ikiwemo Mombasa, Kisumu na Eldoret — kwa hivyo upatikanaji unategemea safari zilizowekwa. Angalia "Browse" kuona zilizopo sasa.',
    link: () => ({ href: '/browse', label: 'Browse journeys' }),
  },
  {
    name: 'decision_dna',
    test: /decision dna|why (was|did) i (get )?match(ed)?|how (does|do) (the )?match(ing)?( algorithm| engine)? work|match (score|explanation)|why this (driver|match)/i,
    reply: () =>
      'Every match is scored across six factors — proximity, timing, price fit, your preferences, driver reliability and environmental fit — using weights you can tune in your Profile under Decision DNA. Each match shows the exact breakdown behind its score, so you can see why it was suggested.',
    link: () => ({ href: '/profile', label: 'Tune your Decision DNA' }),
  },
  {
    name: 'rating',
    test: /\brating(s)?\b|rate (my |the |a )?(driver|trip|ride|passenger)|\bstars?\b|review (my |the )?(driver|trip)/i,
    reply: () =>
      "There are no star ratings yet. Instead, each driver's reliability score comes from their real completed-trip history on Genesis and is shown in every match's Decision DNA breakdown. To tell us about a trip, use the feedback button or the Safety Centre.",
  },
  {
    name: 'preferences',
    test: /preference|chatty|quiet|\bmusic\b|\bpets?\b|\bdogs?\b|\bcats?\b|animal/i,
    reply: () =>
      'In your Profile you can set chattiness (quiet / flexible / chatty), music (off / flexible / on) and whether you\'re comfortable with pets. Genesis uses these, with your Decision DNA weights, to rank matches. If you\'re bringing a pet or something unusual, message your driver after booking to agree it first.',
    link: () => ({ href: '/profile', label: 'Open your Profile' }),
  },
  {
    name: 'messaging',
    test: /\bmessage\b|\bchat\b|\btext\b|contact (my |the )?(driver|passenger|rider)|call (my |the )?(driver|passenger|rider)/i,
    reply: () =>
      'Every booking has its own message thread — open the booking from "My Journeys" and tap Message to talk to your driver or passenger in real time.',
    link: () => ({ href: '/my-journeys', label: 'Open My Journeys' }),
  },
  {
    name: 'install_app',
    test: /\binstall\b|add to home screen|\bpwa\b|\bapp store\b|play store|download (the )?app/i,
    reply: () =>
      'Genesis installs straight from your browser — there\'s no app-store listing yet. On Android or desktop Chrome, tap "📲 Install app" on the home page when it appears. On iPhone, open the site in Safari, tap Share, then "Add to Home Screen".',
    link: () => ({ href: '/', label: 'Go to the home page' }),
  },
  {
    name: 'share_app',
    test: /\bshare\b|\binvite\b|\breferral\b|tell (a )?friend/i,
    reply: () =>
      'Tap "🔗 Share Genesis" on the home page — it opens your phone\'s share sheet (or copies the link) so you can send Genesis to a friend.',
    link: () => ({ href: '/', label: 'Go to the home page' }),
  },
  {
    name: 'feedback',
    test: /\bfeedback\b|\bsuggestion\b|\bcomplain|\bbug\b|not working|broken/i,
    reply: () =>
      "Use the feedback button (the speech-bubble at the bottom right of every page) — no login needed, and every message is read. For anything urgent, message us on WhatsApp from the link in the footer.",
  },
  {
    name: 'contact_support',
    test: /contact (support|you|us|someone|the team)|talk to (a )?(human|person)|customer (service|care)|reach (the team|support)|\bwhatsapp\b|\bemail you\b|phone number/i,
    sw: /msaada|kuwasiliana/i,
    reply: () =>
      'Message us on WhatsApp using the link in the footer of every page, or email founder@ridesharegenesis.app. For non-urgent ideas or problems, the feedback button works too.',
    replySw: () =>
      'Tuandikie kwenye WhatsApp kupitia kiungo kilicho chini ya kila ukurasa, au barua pepe founder@ridesharegenesis.app.',
  },
  {
    name: 'data_safety',
    test: /is my data safe|\bprivacy\b|data protection|personal data|who (can )?sees? my/i,
    reply: () =>
      'Passwords are stored hashed (never in plain text), sensitive actions are recorded in an audit trail, and your exact pick-up details on a ride request are hidden from other users. The Privacy Policy explains what we collect and why, and you can delete your account and data yourself at any time.',
    link: () => ({ href: '/privacy', label: 'Read the Privacy Policy' }),
  },
  {
    name: 'browse',
    test: /\bbrowse\b|see (all |available )?(rides|journeys|offers)|what('s| is) available/i,
    reply: () =>
      'Browse lists every upcoming offered and requested journey — useful if you\'re a driver looking for riders, or a rider checking what\'s on offer.',
    link: () => ({ href: '/browse', label: 'Open Browse' }),
  },
  {
    name: 'offer_ride',
    test: /\b(offer|post|list|give)\b.*\b(ride|journey|lift|seat|trip)s?\b/i,
    reply: () => 'On "Offer a Journey", enter your route, departure time, seats and per-seat fare — riders going your way can then find and book you.',
    link: () => ({ href: '/offer', label: 'Offer a Journey' }),
  },
  {
    name: 'journey_search',
    test: /\b(find|search|look(ing)? for|need|want|book|get)\b.*\b(ride|journey|lift|trip|seat|car)\b|\bride (from|to)\b|\bany (rides?|journeys?) (to|from|available)/i,
    sw: /kupata (gari|safari|usafiri)|nataka (gari|safari|kusafiri)|natafuta (gari|safari)/i,
    reply: () =>
      'Open "Find a Journey", enter your pick-up, drop-off and departure time, and Genesis matches you with drivers going your way — each with a full Decision DNA explanation.',
    replySw: () =>
      'Fungua "Find a Journey", weka unapoanzia, unakoenda na muda wa kuondoka. Genesis itakuonyesha madereva wanaoelekea huko na kueleza kwa nini kila mmoja amechaguliwa.',
    link: (ctx) => ({ href: `/find?q=${encodeURIComponent(ctx.query || '')}`, label: 'Open Find a Journey' }),
  },
];

const GREETING = /^(hi|hello|hey|hiya|good (morning|afternoon|evening)|habari|jambo|mambo|sasa)\b[\s!.,?]*$/i;
const THANKS = /^(thanks|thank you|cheers|asante)\b/i;

const GREETING_REPLY =
  "Hi, I'm Genesis — your journey assistant. Ask me how to find or offer a ride, how payments and fares work, how to become a verified driver, or how the Safety Centre works.";
const GREETING_REPLY_SW =
  'Habari! Mimi ni Genesis, msaidizi wako wa safari. Niulize jinsi ya kupata safari, kuwa dereva, kulipa, au kuhusu usalama.';

const FALLBACK =
  "I'm not sure about that one yet. I can help with finding or offering a ride, fares and payments, becoming a verified driver, Pro Driver, safety, disputes and refunds, and your account. For anything else, message the team on WhatsApp (link in the footer).";
const FALLBACK_SW =
  'Samahani, sijaelewa swali hilo bado. Ninaweza kukusaidia kupata safari, kuwa dereva, nauli na malipo, usalama, au akaunti yako. Kwa mengine, tuandikie kwenye WhatsApp (kiungo kiko chini ya ukurasa).';

// Returns { intent, reply, link } for a message, with no network calls.
export function matchIntent(message, ctx = {}) {
  const text = (message || '').trim();
  const sw = isSwahili(text);
  const context = { ...ctx, query: text };

  if (GREETING.test(text)) return { intent: 'greeting', reply: sw ? GREETING_REPLY_SW : GREETING_REPLY };
  if (THANKS.test(text)) {
    return { intent: 'thanks', reply: sw ? 'Karibu! Safari njema.' : "You're welcome — safe travels!" };
  }

  const intent =
    INTENTS.find((i) => i.test.test(text)) || (sw ? INTENTS.find((i) => i.sw && i.sw.test(text)) : undefined);
  if (!intent) return { intent: 'general', reply: sw ? FALLBACK_SW : FALLBACK };

  const reply = sw && intent.replySw ? intent.replySw(context) : intent.reply(context);
  return { intent: intent.name, reply, link: intent.link ? intent.link(context) : undefined };
}
