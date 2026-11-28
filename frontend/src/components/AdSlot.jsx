import { useEffect, useRef, useState } from 'react';
import { api } from '../services/api.js';

// Renders the active ad for a placement, or nothing at all if there isn't
// one — no empty box reserving space for an ad that never shows. Logs one
// impression per ad shown and one click per click-through; see
// worker/src/routes/ads.js for the server side and worker/src/routes/
// admin/screens/adSlots.js for where an admin defines what shows here.
export default function AdSlot({ placement }) {
  const [ad, setAd] = useState(null);
  const loggedFor = useRef(null);

  useEffect(() => {
    let cancelled = false;
    api
      .activeAd(placement)
      .then((res) => {
        if (!cancelled) setAd(res.ad || null);
      })
      .catch(() => {
        if (!cancelled) setAd(null);
      });
    return () => {
      cancelled = true;
    };
  }, [placement]);

  useEffect(() => {
    if (ad && loggedFor.current !== ad.id) {
      loggedFor.current = ad.id;
      api.adImpression(ad.id).catch(() => {});
    }
  }, [ad]);

  if (!ad) return null;

  const handleClick = () => {
    api.adClick(ad.id).catch(() => {});
  };

  const content = (
    <>
      {ad.creativeUrl && <img src={ad.creativeUrl} alt={ad.name} style={{ width: '100%', display: 'block', borderRadius: '8px 8px 0 0' }} />}
      <div style={{ padding: '8px 12px' }}>
        <span className="muted" style={{ fontSize: '0.68rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          Sponsored
        </span>
        <div style={{ fontWeight: 600 }}>{ad.name}</div>
      </div>
    </>
  );

  const style = { display: 'block', textDecoration: 'none', color: 'inherit', marginBottom: 16, padding: 0, overflow: 'hidden' };

  if (!ad.targetUrl) {
    return <div className="card" style={style}>{content}</div>;
  }

  return (
    <a href={ad.targetUrl} target="_blank" rel="noopener" onClick={handleClick} className="card" style={style}>
      {content}
    </a>
  );
}
