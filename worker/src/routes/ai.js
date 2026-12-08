import { Hono } from 'hono';
import { optionalAuth } from '../lib/auth.js';
import { BadRequest } from '../lib/errors.js';
import { answerAssistantQuestion, loadLiveSnapshot } from '../lib/assistant.js';
import { isAnthropicConfigured, isWorkersAiConfigured } from '../lib/anthropicClient.js';
import { assistantLimiter } from '../lib/rateLimit.js';

export const ai = new Hono();

ai.get('/status', (c) => {
  const anthropic = isAnthropicConfigured(c.env);
  const workersAi = isWorkersAiConfigured(c.env);
  const mode = anthropic ? 'anthropic+rules' : workersAi ? 'workers-ai+rules' : 'rules-only';
  return c.json({ enriched: anthropic || workersAi, mode, providers: { anthropic, workersAi } });
});

ai.post('/assistant', assistantLimiter, optionalAuth, async (c) => {
  const authUser = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { message, history } = body;
  if (!message || typeof message !== 'string') throw BadRequest('message is required');
  if (message.length > 2000) throw BadRequest('Please keep your question under 2,000 characters.');

  const context = { history: Array.isArray(history) ? history : [], loggedIn: Boolean(authUser) };

  const [profile, snapshot] = await Promise.all([
    authUser
      ? c.env.DB.prepare('SELECT decision_dna_json FROM profiles WHERE user_id = ?').bind(authUser.id).first().catch(() => null)
      : null,
    loadLiveSnapshot(c.env.DB),
  ]);
  if (profile?.decision_dna_json) {
    try {
      context.decisionDna = JSON.parse(profile.decision_dna_json);
    } catch {
      /* ignore malformed profile JSON */
    }
  }
  context.snapshot = snapshot;

  const answer = await answerAssistantQuestion(c.env, message, context);
  return c.json(answer);
});
