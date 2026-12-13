import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api.js';

const ENTRY_LABELS = {
  earning_credit: 'Ride earning',
  earning_clawback: 'Earning reversed (dispute)',
  withdrawal_reserved: 'Withdrawal requested',
  withdrawal_paid: 'Withdrawal paid out',
  withdrawal_released: 'Withdrawal rejected, funds released',
};

function money(currency, amount) {
  return `${currency} ${Number(amount || 0).toLocaleString()}`;
}

// Withdrawable earnings from card/Wallet-paid rides — separate from the
// Wallet (see DriverBalance.jsx), which is spend-only and never cashable.
// A captured ride's earning sits "pending" for a configurable hold before
// it becomes "available" to request as a payout; an admin then sends the
// money by hand (M-Pesa/bank) and marks it paid.
export default function DriverPayouts() {
  const [data, setData] = useState(null);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('mpesa');
  const [destination, setDestination] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api.driverPayoutsMe());
    } catch (err) {
      setError(err.message || 'Could not load your payouts');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function submitWithdrawal(e) {
    e.preventDefault();
    setError('');
    setNotice('');
    const amt = Number(amount);
    if (!(amt > 0)) {
      setError('Enter a valid amount');
      return;
    }
    if (!destination.trim()) {
      setError('Enter a mobile money number or bank account number');
      return;
    }
    setBusy(true);
    try {
      await api.requestDriverPayout({ amount: amt, currency: kes?.currency || 'KES', method, destination: destination.trim() });
      setNotice('Withdrawal requested — an admin will review and send the money.');
      setAmount('');
      setDestination('');
      await load();
    } catch (err) {
      setError(err.message || 'Could not request the withdrawal');
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <div className="page">{error ? <div className="alert alert-error">{error}</div> : <p className="muted">Loading…</p>}</div>;

  const kes = data.balances.find((b) => b.currency === 'KES') || data.balances[0];

  return (
    <div className="page">
      <h1>Payouts</h1>
      <p className="muted">
        Real earnings from card- and Wallet-paid rides (fare minus the platform's commission) — cash rides pay you
        directly in person instead, so they never appear here. A new earning is held for a few days before it's
        withdrawable, the same anti-fraud buffer real payment platforms use.
      </p>

      {!data.verified && (
        <div className="alert alert-error">
          Your driver identity isn't verified yet — withdrawals are locked until it is.{' '}
          <Link to="/profile">Submit your documents</Link> from your profile.
        </div>
      )}
      {!data.payoutsEnabled && <div className="alert alert-error">Payouts aren't configured on this server yet.</div>}
      {notice && <div className="alert alert-success">{notice}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      <div className="card" style={{ marginTop: 16 }}>
        <h2 style={{ fontSize: '1.05rem' }}>Balance</h2>
        {data.balances.length === 0 ? (
          <p className="muted">No earnings yet.</p>
        ) : (
          data.balances.map((b) => (
            <div key={b.currency} className="method-grid" style={{ marginTop: 8 }}>
              <div className="method-card">
                <div style={{ fontSize: '0.8rem' }} className="muted">Available</div>
                <div style={{ fontSize: '1.2rem', fontWeight: 600 }}>{money(b.currency, b.available)}</div>
              </div>
              <div className="method-card">
                <div style={{ fontSize: '0.8rem' }} className="muted">Held (pending)</div>
                <div style={{ fontSize: '1.2rem' }}>{money(b.currency, b.pending)}</div>
              </div>
              <div className="method-card">
                <div style={{ fontSize: '0.8rem' }} className="muted">Reserved (withdrawing)</div>
                <div style={{ fontSize: '1.2rem' }}>{money(b.currency, b.reserved)}</div>
              </div>
            </div>
          ))
        )}
      </div>

      {data.verified && data.payoutsEnabled && kes && kes.available > 0 && (
        <form className="card" style={{ marginTop: 16 }} onSubmit={submitWithdrawal}>
          <h2 style={{ fontSize: '1.05rem' }}>Withdraw</h2>
          <div className="form-field">
            <label htmlFor="payoutAmount">Amount ({kes.currency})</label>
            <input id="payoutAmount" type="number" min="1" max={kes.available} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={`Up to ${kes.available}`} />
          </div>
          <div className="form-field">
            <label htmlFor="payoutMethod">Method</label>
            <select id="payoutMethod" value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="mpesa">M-Pesa</option>
              <option value="bank">Bank transfer</option>
            </select>
          </div>
          <div className="form-field">
            <label htmlFor="payoutDestination">{method === 'mpesa' ? 'M-Pesa phone number' : 'Bank account number'}</label>
            <input id="payoutDestination" value={destination} onChange={(e) => setDestination(e.target.value)} placeholder={method === 'mpesa' ? '07XXXXXXXX' : 'Account number'} />
          </div>
          <p className="muted" style={{ fontSize: '0.8rem' }}>
            Stored encrypted — an admin only ever sees it when actually sending the money, and that lookup is logged.
          </p>
          <button className="btn btn-primary" disabled={busy}>
            {busy ? 'Requesting…' : 'Request withdrawal'}
          </button>
        </form>
      )}

      {data.payouts.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2 style={{ fontSize: '1.05rem' }}>Withdrawal history</h2>
          {data.payouts.map((p) => (
            <p key={p.id} className="muted">
              {money(p.currency, p.amount)} via {p.method} ···{p.destinationLast4} · <strong>{p.status}</strong>
              {p.resolutionNote ? ` — ${p.resolutionNote}` : ''}
            </p>
          ))}
        </div>
      )}

      {data.entries.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2 style={{ fontSize: '1.05rem' }}>Recent activity</h2>
          {data.entries.map((e) => (
            <p key={e.id} className="muted">
              {ENTRY_LABELS[e.entryType] || e.entryType} · {money(e.currency, e.amount)}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
