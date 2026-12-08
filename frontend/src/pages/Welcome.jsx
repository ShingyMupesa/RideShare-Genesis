import { Link, useLocation } from 'react-router-dom';
import ShareInstall from '../components/ShareInstall.jsx';
import { useLanguage } from '../context/LanguageContext.jsx';

// Page-specific bilingual copy. Short, global chrome strings (nav, footer,
// hero) live in i18n/translations.js; this page's longer blocks live here,
// the same convention Landing.jsx uses for /matatu, /taxi, /ride.
//
// Kept deliberately lean: one merged "why Genesis" block instead of a
// separate principles + differentiation + live-routes + FAQ stack, so a
// first-time visitor on a brand-new pilot isn't met with more sections
// than the product currently has to back up. Add more back as real usage
// and real numbers exist to support it.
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

const WHY = {
  en: {
    heading: 'Why Genesis',
    points: [
      'You book a seat with a driver already going your way — not a private car sent to you.',
      'The driver sets the fare, and you see it before you book.',
      'Every match comes with a plain-language reason — never a black box.',
      'One-tap SOS, incident reporting, and a full audit trail on every journey.',
    ],
  },
  sw: {
    heading: 'Kwa Nini Genesis',
    points: [
      'Unahifadhi kiti na dereva anayeelekea njia yako — sio gari la kibinafsi linalotumwa kwako.',
      'Dereva anaweka nauli, na unaiona kabla ya kuhifadhi.',
      'Kila ulinganifu unakuja na sababu rahisi kueleweka — sio black box.',
      'SOS kwa mguso mmoja, kuripoti matukio, na rekodi kamili ya kila safari.',
    ],
  },
};

const HOW_IT_WORKS = {
  en: [
    "Tell Genesis where you're headed — as a rider requesting a seat, or a driver offering one.",
    'Genesis shows you why it suggested each match, in plain language.',
    'Book your seat and pay — cash works today; card and M-Pesa are built and rolling out soon — then message your match directly.',
    'Travel with the Safety Centre one tap away.',
  ],
  sw: [
    'Mwambie Genesis unakoelekea — ukiwa abiria unayetaka kiti, au dereva unayetoa kiti.',
    'Genesis hukuonyesha kwa nini imependekeza kila ulinganifu, kwa maneno rahisi.',
    'Hifadhi kiti na ulipe — pesa taslimu inafanya kazi leo; kadi na M-Pesa zimejengwa na zinakaribia kuzinduliwa — kisha ongea na uliyeungana naye moja kwa moja.',
    'Safiri na Kituo cha Usalama kwa mguso mmoja.',
  ],
};

export default function Welcome() {
  const location = useLocation();
  const { t, lang } = useLanguage();
  const tiles = TILES[lang] || TILES.en;
  const why = WHY[lang] || WHY.en;
  const steps = HOW_IT_WORKS[lang] || HOW_IT_WORKS.en;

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
        <p className="muted" style={{ marginTop: 4, fontSize: '0.85rem' }}>{t('welcome.pilotNote')}</p>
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
        <h2 style={{ textAlign: 'center' }}>{why.heading}</h2>
        <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
          {why.points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ol>
      </section>

      <section className="card" style={{ marginTop: 32 }}>
        <p className="eyebrow">{t('welcome.howItWorks')}</p>
        <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </section>
    </div>
  );
}
