import { Hono } from 'hono';
import { optionalAuth } from '../lib/auth.js';
import { BadRequest } from '../lib/errors.js';
import { answerAssistantQuestion } from '../lib/assistant.js';
import { isAnthropicConfigured } from '../lib/anthropicClient.js';
import { assistantLimiter } from '../lib/rateLimit.js';

export const ai = new Hono();

ai.get('/status', (c) => {
  const enriched = isAnthropicConfigured(c.env);
  return c.json({ enriched, mode: enriched ? 'anthropic+rules' : 'rules-only' });
});

ai.post('/assistant', assistantLimiter, optionalAuth, async (c) => {
  const authUser = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { message } = body;
  if (!message) throw BadRequest('message is required');

  const context = { commissionPct: await currentCommissionPct(c.env) };
  if (authUser) {
    const profile = await c.env.DB.prepare('SELECT decision_dna_json FROM profiles WHERE user_id = ?').bind(authUser.id).first();
    if (profile) context.decisionDna = JSON.parse(profile.decision_dna_json);
  }

  const answer = await answerAssistantQuestion(c.env, message, context);
  return c.json(answer);
});

// The platform commission the assistant quotes: the admin-set platform
// setting if one is stored, otherwise PLATFORM_COMMISSION_PCT — the same
// precedence payments use — so the assistant never states a stale rate.
async function currentCommissionPct(env) {
  const stored = await env.DB.prepare("SELECT value FROM platform_settings WHERE key = 'commission_rate_pct'")
    .first()
    .catch(() => null);
  const pct = stored && Number.isFinite(Number(stored.value)) ? Number(stored.value) : Number(env.PLATFORM_COMMISSION_PCT ?? 0);
  return Number.isFinite(pct) ? pct : 0;
}
