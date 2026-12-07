import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { useLanguage } from '../context/LanguageContext.jsx';
import { trackEvent } from '../utils/attribution.js';
import { whatsAppShareUrl } from '../utils/whatsapp.js';

// "How is this different?" and "Where Genesis is live" render on /ride only
// (the homepage already shows its own copies); the driver FAQ renders on
// /matatu and /taxi only. Cash is the only payment method that moves real
// money today — card (Stripe) is wired up but test-mode-only in production,
// and M-Pesa has no configured secrets in production, so it never appears
// as an option. See Welcome.jsx / TrustAndSafety.jsx for the same wording.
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

const DRIVER_FAQ = {
  en: {
    heading: 'Driver questions',
    items: [
      {
        q: 'Are there riders on Genesis in my area?',
        a: 'Genesis is a new platform piloting in Kenya, and the rider base is growing. [[TODO: add real local rider numbers once available]].',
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

// Audience landing pages: /matatu, /taxi, /ride. Page-specific link
// previews for these URLs are injected server-side (worker/src/routes/
// landingMeta.js). Every claim here must stay true to what the app does
// today: 10% commission (5% on Pro) after a new driver's first 5 rides or
// 7 days (whichever comes first, 0% until then — see driverBalance.js),
// free to join, drivers set their fares, verified-driver badge, SOS
// safety centre, English + Swahili.

const CONTENT = {
  matatu: {
    en: {
      eyebrow: 'For matatu, PSV and shuttle drivers',
      headline: 'Fill your empty seats. Keep 90% of every fare.',
      body: 'Return trips and off-peak runs often leave seats empty. Post your route on Genesis and riders going your way book a seat ahead of time.',
      points: [
        ['💺', 'Fill empty seats', 'Post a trip in a minute: route, time, seats and your fare. Riders going the same way find you.'],
        ['🎉', 'Your first 5 rides are free', 'No commission on your first 5 rides or your first 7 days — whichever comes first. Keep 100% while you try it out.'],
        ['💰', 'After that, you keep 90%', 'Genesis takes 10%. With Pro Driver it is only 5%. No fee to join, no fee to post.'],
        ['💳', 'Cash today — commission from your balance', 'Pay with cash for now (card and M-Pesa are built and rolling out soon). Genesis never takes a cut from the cash in your hand — your 10% (5% with Pro Driver) is deducted from a prepaid balance you top up, once your free rides end.'],
        ['✅', 'Get the verified badge', 'Upload your licence and insurance once. Verified drivers stand out to riders.'],
        ['🛡️', 'Safety built in', 'One-tap SOS, incident reports and a trusted contact on every trip.'],
      ],
      steps: ['Create a free account', 'Verify your licence and insurance', 'Post your route and seats', 'Riders book, you drive'],
      cta: 'Join free as a driver',
      ctaSecondary: 'Post a trip',
      share: 'Share with other drivers on WhatsApp',
      shareText: 'Matatu drivers: fill empty seats on Genesis — your first 5 rides are commission-free. Free to join:',
      note: 'You must hold a valid driving licence (and PSV licence where required) and insurance for the vehicle you drive.',
    },
    sw: {
      eyebrow: 'Kwa madereva wa matatu, PSV na shuttle',
      headline: 'Jaza viti vilivyo wazi. Baki na 90% ya kila nauli.',
      body: 'Safari za kurudi na saa zisizo na abiria wengi huacha viti wazi. Weka njia yako kwenye Genesis na abiria wanaoelekea huko wahifadhi kiti mapema.',
      points: [
        ['💺', 'Jaza viti wazi', 'Weka safari kwa dakika moja: njia, saa, viti na nauli yako. Abiria wanaoenda njia hiyo wanakupata.'],
        ['🎉', 'Safari zako 5 za kwanza ni bure', 'Hakuna kodi kwa safari zako 5 za kwanza au siku zako 7 za kwanza — lolote litakalofika kwanza. Baki na 100% ukijaribu.'],
        ['💰', 'Baadaye, unabaki na 90%', 'Genesis inachukua 10%. Ukiwa Pro Driver ni 5% tu. Hakuna ada ya kujiunga wala ya kuweka safari.'],
        ['💳', 'Pesa taslimu leo — kodi kutoka salio lako', 'Lipa kwa pesa taslimu kwa sasa (kadi na M-Pesa zimejengwa na zinakaribia kuzinduliwa). Genesis haichukui sehemu kutoka pesa taslimu mkononi mwako — 10% yako (5% ukiwa Pro Driver) hupunguzwa kwenye salio ulilolipia mapema, baada ya safari zako za bure kuisha.'],
        ['✅', 'Pata beji ya kuthibitishwa', 'Pakia leseni na bima mara moja. Madereva waliothibitishwa wanaonekana zaidi kwa abiria.'],
        ['🛡️', 'Usalama ndani yake', 'SOS kwa mguso mmoja, ripoti za matukio na mtu wa kuaminika kwa kila safari.'],
      ],
      steps: ['Fungua akaunti bure', 'Thibitisha leseni na bima', 'Weka njia na viti', 'Abiria wanahifadhi, wewe unaendesha'],
      cta: 'Jiunge bure kama dereva',
      ctaSecondary: 'Weka safari',
      share: 'Shiriki na madereva wengine kwa WhatsApp',
      shareText: 'Madereva wa matatu: jazeni viti wazi kwenye Genesis — safari zenu 5 za kwanza hazina kodi. Kujiunga ni bure:',
      note: 'Lazima uwe na leseni halali ya kuendesha (na leseni ya PSV inapohitajika) na bima ya gari unaloendesha.',
    },
  },
  taxi: {
    en: {
      eyebrow: 'For airport and town taxi drivers',
      headline: 'Get booked before you reach the rank.',
      body: 'JKIA, Wilson, Moi International Mombasa, Kisumu, Eldoret and every town rank. Post your trips and riders going your way book you ahead, at the fare you set.',
      points: [
        ['✈️', 'Airport runs, pre-booked', 'Post your airport trips and return legs so you are not waiting empty at the rank.'],
        ['🎉', 'Your first 5 rides are free', 'No commission on your first 5 rides or your first 7 days — whichever comes first.'],
        ['💰', 'After that, your fare, 90% to you', 'You set the price. Genesis takes 10%, or 5% with Pro Driver.'],
        ['💳', 'Cash today — commission from your balance', 'Pay with cash for now (card and M-Pesa are built and rolling out soon). Genesis never takes a cut from the cash in your hand — your 10% (5% with Pro Driver) is deducted from a prepaid balance you top up, once your free rides end.'],
        ['✅', 'Verified-driver badge', 'Riders, tourists and business travellers look for verified drivers.'],
        ['💬', 'Message riders directly', 'Agree pickup points in the app before the trip, in English or Swahili.'],
      ],
      steps: ['Create a free account', 'Verify your licence and insurance', 'Post airport and town trips', 'Get bookings, keep 90%'],
      cta: 'Join free as a driver',
      ctaSecondary: 'Post a trip',
      share: 'Share with other taxi drivers on WhatsApp',
      shareText: 'Taxi drivers: get pre-booked airport and town rides on Genesis — your first 5 rides are commission-free. Free to join:',
      note: 'You must hold a valid driving licence (and PSV licence where required) and insurance for the vehicle you drive. Follow airport and county rules for pickups.',
    },
    sw: {
      eyebrow: 'Kwa madereva wa teksi wa uwanja wa ndege na mjini',
      headline: 'Pata wateja kabla hujafika stendi.',
      body: 'JKIA, Wilson, Moi International Mombasa, Kisumu, Eldoret na kila stendi ya mji. Weka safari zako na abiria wanaoelekea huko wakuhifadhi mapema, kwa nauli unayoweka.',
      points: [
        ['✈️', 'Safari za uwanja wa ndege', 'Weka safari za uwanja na za kurudi ili usisubiri stendi bila mteja.'],
        ['🎉', 'Safari zako 5 za kwanza ni bure', 'Hakuna kodi kwa safari zako 5 za kwanza au siku zako 7 za kwanza — lolote litakalofika kwanza.'],
        ['💰', 'Baadaye, nauli yako, 90% kwako', 'Wewe unaweka bei. Genesis inachukua 10%, au 5% ukiwa Pro Driver.'],
        ['💳', 'Pesa taslimu leo — kodi kutoka salio lako', 'Lipa kwa pesa taslimu kwa sasa (kadi na M-Pesa zimejengwa na zinakaribia kuzinduliwa). Genesis haichukui sehemu kutoka pesa taslimu mkononi mwako — 10% yako (5% ukiwa Pro Driver) hupunguzwa kwenye salio ulilolipia mapema, baada ya safari zako za bure kuisha.'],
        ['✅', 'Beji ya dereva aliyethibitishwa', 'Abiria, watalii na wasafiri wa biashara hutafuta madereva waliothibitishwa.'],
        ['💬', 'Ongea na abiria moja kwa moja', 'Kubalianeni mahali pa kuchukuliwa kabla ya safari, kwa Kiingereza au Kiswahili.'],
      ],
      steps: ['Fungua akaunti bure', 'Thibitisha leseni na bima', 'Weka safari za uwanja na mjini', 'Pata wateja, baki na 90%'],
      cta: 'Jiunge bure kama dereva',
      ctaSecondary: 'Weka safari',
      share: 'Shiriki na madereva wa teksi kwa WhatsApp',
      shareText: 'Madereva wa teksi: pateni safari za uwanja wa ndege na mjini zilizohifadhiwa mapema kwenye Genesis — safari zenu 5 za kwanza hazina kodi. Ni bure:',
      note: 'Lazima uwe na leseni halali ya kuendesha (na leseni ya PSV inapohitajika) na bima ya gari. Fuata sheria za uwanja na kaunti kuhusu kuchukua abiria.',
    },
  },
  ride: {
    en: {
      eyebrow: 'For commuters and travellers',
      headline: 'Find a driver going your way.',
      body: 'Book a seat to work, upcountry or the airport. See the fare before you book, message your driver, and travel with one-tap SOS.',
      points: [
        ['🔍', 'See who is going your way', 'Genesis matches you with drivers on your route and explains why each match fits.'],
        ['💵', 'Fare shown up front', 'Every price is shown in shillings before you book. No surprises.'],
        ['💳', 'Pay with cash for now', 'Cash is the way to pay today — card and M-Pesa are built and rolling out soon.'],
        ['✅', 'Look for the verified badge', 'Drivers who have had their licence and insurance checked carry a badge. Not every driver is verified yet — check for the badge before you book.'],
        ['🛡️', 'Safety Centre', 'One-tap SOS, incident reports and a trusted contact who can follow your trip.'],
      ],
      steps: ['Create a free account', 'Tell Genesis where you are going', 'Pick a driver and book a seat', 'Travel and rate your trip'],
      cta: 'Join free',
      ctaSecondary: 'Browse trips',
      share: 'Share with friends on WhatsApp',
      shareText: 'Find a driver going your way on Genesis. Fare shown up front, verified drivers and one-tap SOS. Free to join:',
      note: '',
    },
    sw: {
      eyebrow: 'Kwa wanaosafiri kila siku na wasafiri',
      headline: 'Pata dereva anayeelekea unakoenda.',
      body: 'Hifadhi kiti kwenda kazini, mashambani au uwanja wa ndege. Ona nauli kabla ya kuhifadhi, ongea na dereva, na usafiri ukiwa na SOS ya mguso mmoja.',
      points: [
        ['🔍', 'Ona nani anaenda njia yako', 'Genesis inakuunganisha na madereva wa njia yako na inaeleza kwa nini kila mmoja anafaa.'],
        ['💵', 'Nauli inaonekana mapema', 'Kila bei inaonyeshwa kwa shilingi kabla ya kuhifadhi. Hakuna mshangao.'],
        ['💳', 'Lipa kwa pesa taslimu kwa sasa', 'Pesa taslimu ni njia ya kulipa leo — kadi na M-Pesa zimejengwa na zinakaribia kuzinduliwa.'],
        ['✅', 'Tafuta beji ya kuthibitishwa', 'Madereva ambao leseni na bima zao zimeangaliwa wana beji. Si kila dereva ameshathibitishwa — angalia beji kabla ya kuhifadhi.'],
        ['🛡️', 'Kituo cha Usalama', 'SOS kwa mguso mmoja, ripoti za matukio na mtu wa kuaminika anayeweza kufuatilia safari yako.'],
      ],
      steps: ['Fungua akaunti bure', 'Iambie Genesis unakoenda', 'Chagua dereva na uhifadhi kiti', 'Safiri na tathmini safari'],
      cta: 'Jiunge bure',
      ctaSecondary: 'Angalia safari',
      share: 'Shiriki na marafiki kwa WhatsApp',
      shareText: 'Pata dereva anayeenda njia yako kwenye Genesis. Nauli inaonekana mapema, madereva waliothibitishwa na SOS. Ni bure:',
      note: '',
    },
  },
};

export default function Landing({ audience }) {
  const { lang, setLang } = useLanguage();
  const { user } = useAuth();
  const c = CONTENT[audience][lang] || CONTENT[audience].en;
  const isDriver = audience !== 'ride';
  const different = DIFFERENT[lang] || DIFFERENT.en;
  const live = LIVE_STRIP[lang] || LIVE_STRIP.en;
  const faq = DRIVER_FAQ[lang] || DRIVER_FAQ.en;
  const [openFaq, setOpenFaq] = useState(null);
  const shareLink = `https://ridesharegenesis.app/${audience}?utm_source=whatsapp&utm_medium=share&utm_campaign=lp_${audience}`;

  useEffect(() => {
    trackEvent('page_view', `lp_${audience}`);
  }, [audience]);

  const primaryTo = user ? (isDriver ? '/offer' : '/find') : '/register';
  const secondaryTo = isDriver ? (user ? '/profile' : '/login') : '/browse';

  return (
    <div className="landing">
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginBottom: 8 }}>
        <button type="button" className={`btn btn-sm ${lang === 'en' ? 'btn-primary' : ''}`} onClick={() => setLang('en')}>
          English
        </button>
        <button type="button" className={`btn btn-sm ${lang === 'sw' ? 'btn-primary' : ''}`} onClick={() => setLang('sw')}>
          Kiswahili
        </button>
      </div>

      <section className="hero">
        <p className="eyebrow">{c.eyebrow}</p>
        <h1>{c.headline}</h1>
        <p>{c.body}</p>
        <div style={{ marginTop: 24, display: 'flex', gap: 12, justifyContent: 'center', flexWrap: 'wrap' }}>
          <Link to={primaryTo} className="btn btn-primary" onClick={() => trackEvent('cta_click', `lp_${audience}`, 'primary')}>
            {user ? c.ctaSecondary : c.cta}
          </Link>
          {!user && (
            <Link to={secondaryTo} className="btn btn-secondary" onClick={() => trackEvent('cta_click', `lp_${audience}`, 'secondary')}>
              {isDriver ? (lang === 'sw' ? 'Ingia' : 'Log in') : c.ctaSecondary}
            </Link>
          )}
        </div>
      </section>

      <section>
        <div className="principles-grid">
          {c.points.map(([icon, title, body]) => (
            <div className="principle-card" key={title}>
              <div className="icon">{icon}</div>
              <h3 style={{ margin: '8px 0 4px' }}>{title}</h3>
              <p className="muted">{body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="card" style={{ marginTop: 32 }}>
        <p className="eyebrow">{lang === 'sw' ? 'Jinsi inavyofanya kazi' : 'How it works'}</p>
        <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
          {c.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        {c.note && (
          <p className="muted" style={{ fontSize: '0.85rem' }}>
            {c.note}
          </p>
        )}
      </section>

      {!isDriver && (
        <>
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
        </>
      )}

      {isDriver && (
        <section className="card" style={{ marginTop: 32 }}>
          <h2 style={{ textAlign: 'center' }}>{faq.heading}</h2>
          {faq.items.map((item, i) => (
            <div
              key={item.q}
              style={{ borderBottom: i < faq.items.length - 1 ? '1px solid var(--rule, #e2e2e2)' : 'none', padding: '10px 0' }}
            >
              <button
                type="button"
                onClick={() => setOpenFaq((cur) => (cur === i ? null : i))}
                style={{ width: '100%', textAlign: 'left', background: 'none', border: 0, font: 'inherit', fontWeight: 600, cursor: 'pointer', padding: 0 }}
                aria-expanded={openFaq === i}
              >
                {openFaq === i ? '▾' : '▸'} {item.q}
              </button>
              {openFaq === i && (
                <p className="muted" style={{ marginTop: 8 }}>
                  {item.a} {item.link && <Link to={item.link.to}>{item.link.label} →</Link>}
                </p>
              )}
            </div>
          ))}
        </section>
      )}

      <section style={{ textAlign: 'center', margin: '32px 0' }}>
        <a
          className="btn btn-secondary"
          href={whatsAppShareUrl(`${c.shareText} ${shareLink}`)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => trackEvent('cta_click', `lp_${audience}`, 'whatsapp_share')}
        >
          {c.share}
        </a>
        {isDriver && (
          <p className="muted" style={{ marginTop: 12, fontSize: '0.85rem' }}>
            {lang === 'sw'
              ? 'Leta dereva mwingine: akithibitishwa, unapata mwezi mmoja wa Pro Driver bure.'
              : 'Invite another driver: when they are verified, you get a free month of Pro Driver.'}{' '}
            <Link to={user ? '/profile' : '/register'}>{lang === 'sw' ? 'Pata kiungo chako' : 'Get your invite link'}</Link>
          </p>
        )}
      </section>
    </div>
  );
}
