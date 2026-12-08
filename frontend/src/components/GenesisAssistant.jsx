import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api.js';

const WELCOME = {
  role: 'bot',
  text: "Hi, I'm Genesis. Ask me anything — finding or offering a ride, fares, how drivers get paid, safety, or any general question.",
};

const SUGGESTIONS = [
  'Are there rides to Mombasa this week?',
  'How do drivers get paid?',
  'Can I pay with M-Pesa?',
  'How is Genesis different from Uber?',
];

const STORAGE_KEY = 'genesis-assistant-chat';
const HISTORY_TURNS_SENT = 12;

function loadSaved() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
    if (Array.isArray(saved) && saved.length) return saved;
  } catch {
    /* storage unavailable — start fresh */
  }
  return [WELCOME];
}

export default function GenesisAssistant() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState(loadSaved);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-40)));
    } catch {
      /* ignore */
    }
  }, [messages]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending, open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    }
    function handleKeyDown(e) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  async function ask(text) {
    const question = text.trim();
    if (!question || sending) return;

    // Earlier turns go with the question so follow-ups ("and from Nakuru?") make sense.
    const history = messages
      .filter((m) => m !== WELCOME && !m.error)
      .slice(-HISTORY_TURNS_SENT)
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }));

    setMessages((prev) => [...prev, { role: 'user', text: question }]);
    setInput('');
    setSending(true);

    try {
      const res = await api.askAssistant(question, history);
      setMessages((prev) => [...prev, { role: 'bot', text: res.reply, link: res.link }]);
    } catch (err) {
      const text =
        err?.status === 429 || /too many|a lot of questions/i.test(err?.message || '')
          ? 'Genesis is getting a lot of questions right now — please wait a moment and try again.'
          : "Sorry, I couldn't reach Genesis right now — please check your connection and try again.";
      setMessages((prev) => [...prev, { role: 'bot', text, error: true }]);
    } finally {
      setSending(false);
    }
  }

  function send(e) {
    e.preventDefault();
    ask(input);
  }

  function newChat() {
    setMessages([WELCOME]);
    setInput('');
    inputRef.current?.focus();
  }

  const showSuggestions = messages.length === 1 && !sending;

  return (
    <div ref={rootRef}>
      {open && (
        <div className="assistant-panel" role="dialog" aria-label="Genesis assistant">
          <div className="assistant-panel__header">
            <span>Genesis Assistant</span>
            <div className="assistant-panel__header-actions">
              {messages.length > 1 && (
                <button type="button" className="assistant-panel__new" onClick={newChat} aria-label="Start a new chat">
                  New chat
                </button>
              )}
              <button
                type="button"
                className="panel-close-btn"
                onClick={() => setOpen(false)}
                aria-label="Close Genesis assistant"
              >
                ✕
              </button>
            </div>
          </div>
          <div className="assistant-panel__messages" ref={listRef} aria-live="polite">
            {messages.map((m, i) => (
              <div key={i} className={`assistant-msg ${m.role === 'user' ? 'user' : 'bot'}`}>
                {m.text}
                {m.link && (
                  <div style={{ marginTop: 8 }}>
                    <Link
                      to={m.link.href}
                      className="pill pill-primary"
                      style={{ textDecoration: 'none' }}
                      onClick={() => setOpen(false)}
                    >
                      {m.link.label} →
                    </Link>
                  </div>
                )}
              </div>
            ))}
            {showSuggestions && (
              <div className="assistant-suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s} type="button" className="assistant-suggestion" onClick={() => ask(s)}>
                    {s}
                  </button>
                ))}
              </div>
            )}
            {sending && <div className="assistant-msg bot typing">Genesis is thinking…</div>}
          </div>
          <form className="assistant-panel__input" onSubmit={send}>
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask Genesis anything…"
              aria-label="Message Genesis"
              maxLength={2000}
            />
            <button className="btn btn-primary" type="submit" disabled={sending || !input.trim()}>
              Send
            </button>
          </form>
        </div>
      )}
      <button
        className="assistant-toggle"
        onClick={() => setOpen((o) => !o)}
        aria-label={open ? 'Close Genesis assistant' : 'Open Genesis assistant'}
      >
        {open ? '✕' : '✦'}
      </button>
    </div>
  );
}
