import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';

// Pro Driver sign-ups are paused while Genesis is in pilot phase — see the
// homepage/landing pages for the public framing. This only hides the
// shopping/checkout UI; nothing here touches commission or subscription
// logic, so an existing subscriber (if any) keeps their plan and rate.
export default function DriverPro() {
  const { user } = useAuth();
  const [mine, setMine] = useState(null);

  useEffect(() => {
    if (!user) return;
    api
      .proMe()
      .then(setMine)
      .catch(() => {});
  }, [user]);

  const sub = mine?.subscription;

  return (
    <div className="page">
      <h1>Genesis Pro Driver</h1>

      {sub ? (
        <div className="alert alert-success">
          You're on <strong>{sub.planName}</strong>
          {sub.commissionRatePct != null && <> — paying {sub.commissionRatePct}% commission</>}
          {sub.endsAt ? <> until {new Date(sub.endsAt.replace(' ', 'T') + 'Z').toLocaleDateString()}</> : null}.
        </div>
      ) : (
        <div className="card">
          <p className="muted">
            Pro Driver is paused for new sign-ups while Genesis is in pilot phase. We'll open it once there's a
            solid base of active drivers on the platform. Until then, keep driving at the standard 10%
            commission — free for your first 5 rides or your first 7 days, whichever comes first.
          </p>
        </div>
      )}
    </div>
  );
}
