import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import ShareInstall from '../components/ShareInstall.jsx';
import { useLanguage } from '../context/LanguageContext.jsx';
import { SHOW_PROOF } from '../config/flags.js';

// Page-specific bilingual copy. Short, global chrome strings (nav, footer,
// hero) live in i18n/translations.js; this page's longer blocks live here,
// the same convention Landing.jsx already uses for /matatu, /taxi, /ride.
const PRINCIPLES = {
  en: [
    { icon: '🔍', title: 'See why each match fits', body: 'Every match comes with a plain explanation — you always see why Genesis suggested it.' },
    { icon: '🤝', title: 'People, not just routes', body: 'Preferences like chattiness, music, and pets matter as much as distance and price.' },
    { icon: '🛡️', title: 'Safety is foundational', body: 'One-tap SOS, incident reporting, and a full audit trail back every journey.' },
    { icon: '🎛️', title: 'Choose what matters most to you', body: 'Price, distance, music, chattiness, pets — set your own priorities and Genesis adapts to them.' },
  ],
  sw: [
    { icon: '🔍', title: 'Ona kwa nini kila ulinganifu unafaa', body: 'Kila ulinganifu unakuja na maelezo rahisi — unaona kila wakati kwa nini Genesis imependekeza hiyo.' },
    { icon: '🤝', title: 'Watu, sio njia tu', body: 'Mapendeleo kama uzungumzaji, muziki, na wanyama kipenzi ni muhimu kama umbali na bei.' },
    { icon: '🛡️', title: 'Usalama ni msingi', body: 'SOS kwa mguso mmoja, kuripoti matukio, na rekodi kamili inayolinda kila safari.' },
    { icon: '🎛️', title: 'Chagua kinachokuhusu zaidi', body: 'Bei, umbali, muziki, uzungumzaji, wanyama kipenzi — weka vipaumbele vyako na Genesis itabadilika kulingana nayo.' },
  ],
};

const TILES = {
  en: [
    { to: '/matatu', icon: '🚐', title: 'Matatu & PSV drivers', body: 'Fill empty seats. Keep 90% of every fare.' },
    { to: '/taxi', icon: '🚕', title: 'Airport & taxi drivers', body: 'Get booked before you reach the rank.' },
    { to: '/ride', icon: '🧍', title: 'Riders & commuters', body: 'Find a driver going your way.' },
  ],
  sw: [
    { to: '/matatu', icon: '🚐', title: 'Madereva wa Matatu na PSV', body: 'Jaza viti vilivyo wazi. Baki na 90% ya kila nauli.' },
    { to: '/taxi', icon: '🚕', title: 'Madereva wa teksi na uwanja wa ndege', body: 'Pata wateja kabla hujafika stendi.' },
    { to: '/ride', icon: '🧍', title: 'Abiria na wasafiri', body: 'Pata dereva anayeelekea unakoenda.' },
  ],
};

const HOW_IT_WORKS = {
  en: [
    "Tell Genesis where you're headed — as a rider requesting a seat, or a driver offering one.",
    'Genesis shows you why it suggested each match, in plain language — not a black box.',
    'Book your seat and pay — cash works today; card and M-Pesa are built and rolling out soon — then message your match directly.',
    'Travel with the Safety Centre one tap away, and every step logged for accountability.',
  ],
  sw: [
    'Mwambie Genesis unakoelekea — ukiwa abiria unayetaka kiti, au dereva unayetoa kiti.',
    'Genesis hukuonyesha kwa nini imependekeza kila ulinganifu, kwa maneno rahisi — sio black box.',
    'Hifadhi kiti na ulipe — pesa taslimu inafanya kazi leo; kadi na M-Pesa zimejengwa na zinakaribia kuzinduliwa — kisha ongea na uliyeungana naye moja kwa moja.',
    'Safiri na Kituo cha Usalama kwa mguso mmoja, na kila hatua imerekodiwa kwa uwazi.',
  ],
};

const DIFFERENT = {
  en: {
    heading: 'How is this different?',
    points: [
      'You book a seat with a driver already going your way (matatu, shuttle or taxi) — not a private car sent to you.',
      'The driver sets the fare and you see it before you book.',
      'Message the driver to agree the pickup point.',
    ],
  },
  sw: {
    heading: 'Hii ni tofauti vipi?',
    points: [
      'Unahifadhi kiti na dereva anayeelekea njia yako (matatu, shuttle au teksi) — sio gari la kibinafsi linalotumwa kwako.',
      'Dereva anaweka nauli na unaiona kabla ya kuhifadhi.',
      'Ongea na dereva kukubaliana mahali pa kuchukuliwa.',
    ],
  },
};

const LIVE_STRIP = {
  en: { heading: 'Where Genesis is live', intro: 'Genesis is piloting in Kenya. Pilot routes will be listed here as drivers post them.', placeholder: 'TODO: replace with real live routes' },
  sw: { heading: 'Mahali Genesis Inafanya Kazi', intro: 'Genesis iko kwenye awamu ya majaribio Kenya. Njia za majaribio zitaorodheshwa hapa madereva wakiziweka.', placeholder: 'TODO: badilisha na njia za kweli zinazofanya kazi' },
};

// Hidden behind SHOW_PROOF until real numbers and quotes are available —
// never ship invented stats or testimonials.
const PROOF = {
  en: {
    heading: 'Drivers on Genesis',
    stats: ['[[REAL NUMBER]] verified drivers', '[[REAL NUMBER]] routes posted'],
    quote: '"[[REAL DRIVER QUOTE]]" — [[First name]], [[route]]',
    earnings: 'Sample: 3 return seats filled = KSh [[REAL NUMBER]] extra',
  },
  sw: {
    heading: 'Madereva kwenye Genesis',
    stats: ['[[REAL NUMBER]] madereva waliothibitishwa', '[[REAL NUMBER]] njia zilizowekwa'],
    quote: '"[[REAL DRIVER QUOTE]]" — [[Jina]], [[njia]]',
    earnings: 'Mfano: viti 3 vya kurudi vikijazwa = KSh [[REAL NUMBER]] zaidi',
  },
};

const FAQ = {
  en: {
    heading: 'Driver questions',
    items: [
      {
        q: 'Are there riders on Genesis in my area?',
        a: "Genesis is a new platform piloting in Kenya, and the rider base is growing. [[TODO: add real local rider numbers once available]].",
      },
      {
        q: 'Is it legal for me to use Genesis with my PSV/taxi licence?',
        a: 'Genesis has not yet completed Kenyan business registration or an independent legal opinion on whether it operates as carpooling or regulated e-hailing. You are responsible for holding a valid licence and insurance for your vehicle. Read the full, honest picture on the Trust & Safety page.',
        link: { to: '/trust', label: 'Read Trust & Safety' },
      },
      {
        q: 'How do I get paid, and when is the 10% taken?',
        a: "You're not charged per ride on the spot. Your first 5 rides (or first 7 days, whichever comes first) are completely commission-free. After that, 10% (5% with Pro Driver) is deducted from a prepaid balance for each completed ride — not from the cash in your hand. Top up any time from the Balance page; if your balance goes too negative, posting new trips pauses until you top up.",
      },
      {
        q: "What if a rider doesn't show up or cancels?",
        a: "Either side can cancel a booking before the trip starts. A no-show can be reported from the booking thread as a dispute for Genesis to review. [[TODO: a formal no-show fee/penalty policy doesn't exist yet]].",
      },
      {
        q: 'Why use Genesis instead of Uber, Bolt or my WhatsApp group?',
        a: 'You set your own fare and keep 90% (95% with Pro Driver) — more than typical ride-hailing commission. Riders book and pay ahead, so you know who is coming. A verified badge helps you stand out. It is free to join and free to post.',
      },
    ],
  },
  sw: {
    heading: 'Maswali ya madereva',
    items: [
      {
        q: 'Je, kuna abiria kwenye Genesis karibu nami?',
        a: 'Genesis ni jukwaa jipya linalofanya majaribio Kenya, na idadi ya abiria inakua. [[TODO: ongeza idadi halisi ya abiria wa eneo mara itakapopatikana]].',
      },
      {
        q: 'Je, ni halali kutumia Genesis na leseni yangu ya PSV/teksi?',
        a: 'Genesis bado haijakamilisha usajili wa biashara Kenya au kupata maoni ya kisheria kama inafanya kazi kama carpooling au e-hailing inayodhibitiwa. Wewe unawajibika kuwa na leseni halali na bima ya gari lako. Soma hali kamili na ya uwazi kwenye ukurasa wa Uaminifu na Usalama.',
        link: { to: '/trust', label: 'Soma Uaminifu na Usalama' },
      },
      {
        q: 'Ninalipwa vipi, na 10% inachukuliwa lini?',
        a: 'Hautalipishwa kwa safari papo hapo. Safari zako 5 za kwanza (au siku zako 7 za kwanza, lolote litakalofika kwanza) hazina kodi kabisa. Baadaye, 10% (5% ukiwa Pro Driver) hupunguzwa kwenye salio lako ulilolipia mapema kwa kila safari iliyokamilika — sio kwenye pesa taslimu mkononi mwako. Weka salio wakati wowote kwenye ukurasa wa Salio; salio likizidi hasi, kuweka safari mpya husitishwa mpaka ulipie.',
      },
      {
        q: 'Je, abiria akikosa kufika au kughairi?',
        a: 'Pande zote mbili zinaweza kughairi uhifadhi kabla ya safari kuanza. Kukosa kufika kunaweza kuripotiwa kwenye mazungumzo ya uhifadhi kama malalamiko kwa Genesis kukagua. [[TODO: hakuna sera rasmi ya ada/adhabu ya kukosa kufika bado]].',
      },
      {
        q: 'Kwa nini kutumia Genesis badala ya Uber, Bolt au kikundi changu cha WhatsApp?',
        a: 'Unaweka nauli yako mwenyewe na kubaki na 90% (95% ukiwa Pro Driver) — zaidi ya kodi ya kawaida ya ride-hailing. Abiria wanahifadhi na kulipa mapema, hivyo unajua nani anakuja. Beji ya kuthibitishwa inakufanya uonekane zaidi. Ni bure kujiunga na bure kuweka safari.',
      },
    ],
  },
};

function Faq({ lang }) {
  const [open, setOpen] = useState(null);
  const content = FAQ[lang] || FAQ.en;
  return (
    <section className="card" style={{ marginTop: 32 }}>
      <h2 style={{ textAlign: 'center' }}>{content.heading}</h2>
      {content.items.map((item, i) => (
        <div key={item.q} style={{ borderBottom: i < content.items.length - 1 ? '1px solid var(--rule, #e2e2e2)' : 'none', padding: '10px 0' }}>
          <button
            type="button"
            onClick={() => setOpen((cur) => (cur === i ? null : i))}
            style={{ width: '100%', textAlign: 'left', background: 'none', border: 0, font: 'inherit', fontWeight: 600, cursor: 'pointer', padding: 0 }}
            aria-expanded={open === i}
          >
            {open === i ? '▾' : '▸'} {item.q}
          </button>
          {open === i && (
            <p className="muted" style={{ marginTop: 8 }}>
              {item.a} {item.link && <Link to={item.link.to}>{item.link.label} →</Link>}
            </p>
          )}
        </div>
      ))}
    </section>
  );
}

export default function Welcome() {
  const location = useLocation();
  const { t, lang } = useLanguage();
  const principles = PRINCIPLES[lang] || PRINCIPLES.en;
  const tiles = TILES[lang] || TILES.en;
  const steps = HOW_IT_WORKS[lang] || HOW_IT_WORKS.en;
  const different = DIFFERENT[lang] || DIFFERENT.en;
  const live = LIVE_STRIP[lang] || LIVE_STRIP.en;
  const proof = PROOF[lang] || PROOF.en;

  return (
    <div>
      {location.state?.accountDeleted && (
        <div className="alert alert-success" style={{ marginBottom: 16 }}>
          Your account and personal data have been deleted.
        </div>
      )}
      <section className="hero">
        <img className="hero-logo" src="/brand-logo.png" alt="RideShare Genesis logo" width="96" height="96" />
        <p className="eyebrow">{t('welcome.eyebrow')}</p>
        <h1>{t('welcome.headline')}</h1>
        <p>{t('welcome.body')}</p>
        <div style={{ marginTop: 24, display: 'flex', gap: 12, justifyContent: 'center', flexWrap: 'wrap' }}>
          <Link to="/offer" className="btn btn-primary">
            {t('welcome.ctaOffer')}
          </Link>
          <Link to="/find" className="btn btn-secondary">
            {t('welcome.ctaFind')}
          </Link>
        </div>
        <p className="muted" style={{ marginTop: 10, fontSize: '0.9rem' }}>{t('welcome.graceLine')}</p>
        <div className="hero-share-install">
          <ShareInstall />
        </div>
      </section>

      <section className="audience-tiles">
        {tiles.map((tile) => (
          <Link to={tile.to} className="principle-card audience-tile" key={tile.to}>
            <div className="icon">{tile.icon}</div>
            <h3 style={{ margin: '8px 0 4px' }}>{tile.title}</h3>
            <p className="muted">{tile.body}</p>
          </Link>
        ))}
      </section>

      <section className="card" style={{ marginTop: 32 }}>
        <h2 style={{ textAlign: 'center' }}>{different.heading}</h2>
        <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
          {different.points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ol>
      </section>

      <section className="card" style={{ marginTop: 32 }}>
        <h2 style={{ textAlign: 'center' }}>{live.heading}</h2>
        <p className="muted" style={{ textAlign: 'center' }}>{live.intro}</p>
        <ul style={{ listStyle: 'none', padding: 0, textAlign: 'center' }}>
          {[1, 2, 3].map((i) => (
            <li key={i} className="muted" style={{ padding: '4px 0' }}>
              🚧 {live.placeholder}
            </li>
          ))}
        </ul>
      </section>

      {SHOW_PROOF && (
        <section className="card" style={{ marginTop: 32 }}>
          <h2 style={{ textAlign: 'center' }}>{proof.heading}</h2>
          <ul>
            {proof.stats.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
          <p className="muted">{proof.quote}</p>
          <p className="muted">{proof.earnings}</p>
        </section>
      )}

      <section>
        <h2 style={{ textAlign: 'center' }}>{t('welcome.principlesHeading')}</h2>
        <p className="muted" style={{ textAlign: 'center', marginTop: -8 }}>{t('welcome.transparencyNote')}</p>
        <div className="principles-grid">
          {principles.map((p) => (
            <div className="principle-card" key={p.title}>
              <div className="icon">{p.icon}</div>
              <h3 style={{ margin: '8px 0 4px' }}>{p.title}</h3>
              <p className="muted">{p.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="card" style={{ marginTop: 32 }}>
        <p className="eyebrow">{t('welcome.howItWorks')}</p>
        <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </section>

      <Faq lang={lang} />
    </div>
  );
}
