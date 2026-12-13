import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';

const MPESA_POLL_INTERVAL_MS = 3000;
const MPESA_POLL_TIMEOUT_MS = 90000;
const ENTRY_LABELS = {
  topup: 'Top-up',
  commission_debit: 'Cash ride commission',
  commission_reversal: 'Commission refunded',
  admin_adjustment: 'Admin adjustment',
  wallet_ride_payment: 'Paid for a ride',
  wallet_ride_refund: 'Ride refunded to Wallet',
};

function money(currency, amount) {
  return `${currency} ${Number(amount || 0).toLocaleString()}`;
}

export default function DriverBalance() {
  const { user } = useAuth();
  const [data, setData] = useState(null);
  const [amount, setAmount] = useState('500');
  const [method, setMethod] = useState('');
  const [phone, setPhone] = useState(user?.phone || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [stripeConfig, setStripeConfig] = useState({ enabled: false, publishableKey: null });

  const cardMountRef = useRef(null);
  const cardElementRef = useRef(null);
  const stripeObjRef = useRef(null);
  const pollRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const [me, methods] = await Promise.all([api.driverBalanceMe(), api.paymentMethods()]);
      setData(me);
      if (methods.stripe?.enabled) setStripeConfig(methods.stripe);
      setMethod((cur) => cur || (me.checkout.mpesa ? 'mpesa' : me.checkout.stripe ? 'card_stripe' : ''));
    } catch (err) {
      setError(err.message || 'Could not load your balance');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => () => clearInterval(pollRef.current), []);

  useEffect(() => {
    if (method !== 'card_stripe' || !stripeConfig.enabled || !cardMountRef.current) return undefined;
    if (!window.Stripe) {
      setError('Stripe failed to load — check your connection and reload.');
      return undefined;
    }
    if (!stripeObjRef.current) stripeObjRef.current = window.Stripe(stripeConfig.publishableKey);
    const card = stripeObjRef.current.elements().create('card');
    card.mount(cardMountRef.current);
    cardElementRef.current = card;
    return () => {
      card.unmount();
      cardElementRef.current = null;
    };
  }, [method, stripeConfig]);

  function onToppedUp() {
    setNotice('Top-up received — your balance is updated.');
    load();
  }

  async function payByCard() {
    const amt = Number(amount);
    if (!cardElementRef.current || !stripeObjRef.current || !(amt > 0)) return;
    setBusy(true);
    setError('');
    try {
      const { topupId, clientSecret } = await api.driverBalanceStripeCheckout(amt, 'KES');
      const result = await stripeObjRef.current.confirmCardPayment(clientSecret, { payment_method: { card: cardElementRef.current } });
      if (result.error) {
        setError(result.error.message || 'Card payment failed');
        return;
      }
      const { topup } = await api.driverBalanceStripeConfirm(topupId);
      if (topup.status === 'CAPTURED') onToppedUp();
      else setError('Your card payment has not been confirmed yet. Refresh in a moment.');
    } catch (err) {
      setError(err.message || 'Payment failed');
    } finally {
      setBusy(false);
    }
  }

  async function payByMpesa() {
    const amt = Number(amount);
    if (!(amt > 0)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { topupId, customerMessage } = await api.driverBalanceMpesaCheckout(amt, phone);
      setNotice(`${customerMessage || 'Check your phone'} — enter your M-Pesa PIN to complete the top-up.`);
      const startedAt = Date.now();
      clearInterval(pollRef.current);
      pollRef.current = setInterval(async () => {
        if (Date.now() - startedAt > MPESA_POLL_TIMEOUT_MS) {
          clearInterval(pollRef.current);
          setBusy(false);
          setNotice('');
          setError('We did not get a confirmation from M-Pesa in time. If you paid, refresh this page shortly.');
          return;
        }
        try {
          const { topup } = await api.driverBalanceMpesaStatus(topupId);
          if (topup.status === 'CAPTURED') {
            clearInterval(pollRef.current);
            setBusy(false);
            onToppedUp();
          } else if (topup.status === 'FAILED') {
            clearInterval(pollRef.current);
            setBusy(false);
            setNotice('');
            setError('M-Pesa top-up was not completed — cancelled, timed out, or declined.');
          }
        } catch {
          // transient poll failure — try again on the next tick
        }
      }, MPESA_POLL_INTERVAL_MS);
    } catch (err) {
      setError(err.message || 'Could not start the M-Pesa payment');
      setNotice('');
      setBusy(false);
    }
  }

  if (!data) return error ? <div className="alert alert-error">{error}</div> : <p className="muted">Loading your balance…</p>;

  const noCheckout = !data.checkout.stripe && !data.checkout.mpesa;
  const kesBalance = data.balances.find((b) => b.currency === 'KES');

  return (
    <div className="page">
      <h1>Wallet</h1>
      <p className="muted">
        Top up by card or mobile money and spend it directly on rides — instant, no waiting on a provider at booking
        time. If you drive, the same balance also covers the commission owed on a cash ride (debited here instead of
        out of the fare) and keeps you clear of the posting threshold below. This balance is spend-only: it can't be
        withdrawn as cash — looking for your ride earnings instead? Visit <Link to="/payouts">Payouts</Link>.
      </p>

      {data.grace?.active && (
        <div className="alert alert-success">
          🎉 You're in your free-rides period: <strong>{data.grace.ridesRemaining} free ride{data.grace.ridesRemaining === 1 ? '' : 's'}</strong>{' '}
          or <strong>{data.grace.daysRemaining} day{data.grace.daysRemaining === 1 ? '' : 's'}</strong> left, whichever comes first — 0% commission,
          you keep every shilling.
        </div>
      )}
      {data.blocked && (
        <div className="alert alert-error">
          Your balance is below {kesBalance?.currency || 'KES'} {data.threshold} — top up now to keep posting new trips.
        </div>
      )}
      {notice && <div className="alert alert-success">{notice}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      <div className="method-grid" style={{ marginTop: 16 }}>
        {data.balances.length ? (
          data.balances.map((b) => (
            <div key={b.currency} className="method-card" style={{ textAlign: 'left', cursor: 'default' }}>
              <div className="muted">Balance</div>
              <div style={{ fontSize: '1.3rem', fontWeight: 600, color: b.balance < 0 ? '#e05a5a' : undefined }}>
                {money(b.currency, b.balance)}
              </div>
            </div>
          ))
        ) : (
          <div className="method-card" style={{ textAlign: 'left', cursor: 'default' }}>
            <div className="muted">Balance</div>
            <div style={{ fontSize: '1.3rem', fontWeight: 600 }}>KES 0</div>
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 20 }}>
        <h2 style={{ fontSize: '1.05rem' }}>Top up</h2>
        {noCheckout ? (
          <p className="muted">Online top-up isn't available yet. Please check back soon.</p>
        ) : (
          <>
            <div className="form-group">
              <label htmlFor="balanceAmount">Amount (KES)</label>
              <input id="balanceAmount" type="number" min="1" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div className="method-grid" style={{ marginTop: 10 }}>
              {data.checkout.mpesa && (
                <button type="button" className={`method-card ${method === 'mpesa' ? 'selected' : ''}`} onClick={() => setMethod('mpesa')}>
                  M-Pesa
                </button>
              )}
              {data.checkout.stripe && (
                <button type="button" className={`method-card ${method === 'card_stripe' ? 'selected' : ''}`} onClick={() => setMethod('card_stripe')}>
                  Card
                </button>
              )}
            </div>

            {method === 'mpesa' && (
              <div className="form-group" style={{ marginTop: 12 }}>
                <label htmlFor="balancePhone">M-Pesa phone number</label>
                <input id="balancePhone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="07XX XXX XXX" />
                <button className="btn btn-primary" style={{ marginTop: 10 }} disabled={busy || !phone || !(Number(amount) > 0)} onClick={payByMpesa}>
                  {busy ? 'Waiting for confirmation…' : `Top up ${money('KES', amount)}`}
                </button>
              </div>
            )}
            {method === 'card_stripe' && (
              <div style={{ marginTop: 12 }}>
                <div ref={cardMountRef} className="card" style={{ padding: 12 }} />
                <p className="muted" style={{ fontSize: '0.8rem', margin: '8px 0' }}>
                  Test mode — use card number 4242 4242 4242 4242, any future expiry, any CVC.
                </p>
                <button className="btn btn-primary" disabled={busy || !(Number(amount) > 0)} onClick={payByCard}>
                  {busy ? 'Processing…' : `Top up ${money('KES', amount)}`}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <div className="card" style={{ marginTop: 20 }}>
        <h2 style={{ fontSize: '1.05rem' }}>Recent activity</h2>
        {data.entries.length ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {data.entries.map((e) => (
              <div key={e.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 }}>
                <div>
                  <div>{ENTRY_LABELS[e.entryType] || e.entryType}{e.note ? ` — ${e.note}` : ''}</div>
                  <div className="muted" style={{ fontSize: '0.8rem' }}>{new Date(e.createdAt.replace(' ', 'T') + 'Z').toLocaleDateString()}</div>
                </div>
                <div style={{ color: e.amount < 0 ? '#e05a5a' : '#2f9e5b', fontWeight: 600, whiteSpace: 'nowrap' }}>
                  {e.amount > 0 ? '+' : ''}{money(e.currency, e.amount)}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted">No activity yet.</p>
        )}
      </div>
    </div>
  );
}
