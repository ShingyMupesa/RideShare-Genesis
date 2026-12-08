// Language-model clients for the Genesis assistant, tried in order:
//   1. Anthropic Claude   — when the ANTHROPIC_API_KEY secret is set
//   2. Cloudflare Workers AI — when the [ai] binding exists (see wrangler.toml);
//      needs no API key, runs on the Cloudflare account's own allowance
// Every call is wrapped: a timeout, quota error or outage returns null and
// the caller falls back to the next provider, then to the rule-based answers,
// so a model problem can never break the assistant.

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';
const DEFAULT_WORKERS_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const TIMEOUT_MS = 20000;
const MAX_TOKENS = 900;

export function isAnthropicConfigured(env) {
  return Boolean(env?.ANTHROPIC_API_KEY);
}

export function isWorkersAiConfigured(env) {
  return Boolean(env?.AI && typeof env.AI.run === 'function');
}

export function isAnyModelConfigured(env) {
  return isAnthropicConfigured(env) || isWorkersAiConfigured(env);
}

// messages: [{ role: 'user' | 'assistant', content: string }], last one is 'user'.
export async function askClaude(env, systemPrompt, messages) {
  if (!isAnthropicConfigured(env)) return null;
  const turns = typeof messages === 'string' ? [{ role: 'user', content: messages }] : messages;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL,
        max_tokens: MAX_TOKENS,
        system: systemPrompt,
        messages: turns,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn('Anthropic call failed', response.status, (await response.text().catch(() => '')).slice(0, 300));
      return null;
    }
    const data = await response.json();
    const text = (data?.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    return text || null;
  } catch (err) {
    console.warn('Anthropic call error', String(err));
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function askWorkersAi(env, systemPrompt, messages) {
  if (!isWorkersAiConfigured(env)) return null;
  const turns = typeof messages === 'string' ? [{ role: 'user', content: messages }] : messages;
  try {
    const result = await withTimeout(
      env.AI.run(env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL, {
        messages: [{ role: 'system', content: systemPrompt }, ...turns],
        max_tokens: MAX_TOKENS,
        temperature: 0.3,
      }),
      TIMEOUT_MS,
    );
    const text = typeof result === 'string' ? result : result?.response;
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  } catch (err) {
    console.warn('Workers AI call error', String(err));
    return null;
  }
}

// Returns { text, provider } from the first provider that answers, or null.
export async function askModel(env, systemPrompt, messages) {
  const claude = await askClaude(env, systemPrompt, messages);
  if (claude) return { text: claude, provider: 'anthropic' };
  const workers = await askWorkersAi(env, systemPrompt, messages);
  if (workers) return { text: workers, provider: 'workers-ai' };
  return null;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
