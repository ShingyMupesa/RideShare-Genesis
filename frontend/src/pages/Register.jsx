import { useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import PasswordField from '../components/PasswordField.jsx';
import { api } from '../services/api.js';

export default function Register() {
  const { register, user } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ fullName: '', email: '', password: '', phone: '' });
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Fires once, on this user's first submit attempt — the simplest honest
  // signal that they've actually started trying to register, rather than
  // just having loaded the page.
  const startedTrackedRef = useRef(false);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!startedTrackedRef.current) {
      startedTrackedRef.current = true;
      api.trackFunnelEvent('signup_started');
    }
    if (!acceptedTerms) {
      setError('You must accept the Terms & Conditions to create an account');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await register({ ...form, acceptedTerms });
      navigate('/profile');
    } catch (err) {
      setError(err.message || 'Could not create account');
    } finally {
      setSubmitting(false);
    }
  }

  // Already signed in: there's no second account to create here.
  if (user && !submitting) return <Navigate to="/profile" replace />;

  return (
    <div className="card" style={{ maxWidth: 420, margin: '0 auto' }}>
      <p className="eyebrow">Join Genesis</p>
      <h1>Create your account</h1>
      {error && <div className="alert alert-error">{error}</div>}
      <form onSubmit={handleSubmit}>
        <div className="form-field">
          <label htmlFor="fullName">Full name</label>
          <input
            id="fullName"
            required
            value={form.fullName}
            onChange={(e) => setForm({ ...form, fullName: e.target.value })}
          />
        </div>
        <div className="form-field">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            required
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
        </div>
        <div className="form-field">
          <label htmlFor="phone">Phone (optional)</label>
          <input id="phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </div>
        <PasswordField
          id="password"
          label="Password (min 8 characters)"
          required
          minLength={8}
          autoComplete="new-password"
          value={form.password}
          onChange={(e) => setForm({ ...form, password: e.target.value })}
        />
        <div className="form-field">
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontWeight: 400 }}>
            <input
              type="checkbox"
              required
              checked={acceptedTerms}
              onChange={(e) => setAcceptedTerms(e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>
              I have read and agree to the{' '}
              <Link to="/terms" target="_blank" rel="noopener">
                Terms &amp; Conditions
              </Link>{' '}
              and{' '}
              <Link to="/privacy" target="_blank" rel="noopener">
                Privacy Policy
              </Link>
              .
            </span>
          </label>
        </div>
        <button className="btn btn-primary" type="submit" disabled={submitting || !acceptedTerms} style={{ width: '100%' }}>
          {submitting ? 'Creating…' : 'Create account'}
        </button>
      </form>
      <p className="muted" style={{ marginTop: 16 }}>
        Already on Genesis? <Link to="/login">Log in</Link>
      </p>
    </div>
  );
}
