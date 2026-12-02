import { askClaude, isAnthropicConfigured } from './anthropicClient.js';
import { matchIntent } from './assistantKnowledge.js';

const SYSTEM_PROMPT = `You are Genesis, the in-app assistant for RideShare Genesis, a
human-centred ridesharing platform. Be concise (under 120 words), warm, and
transparent. When explaining matches, always reference the Decision DNA
factors (proximity, timing, price fit, preferences, reliability, environmental fit) so the user
understands WHY a suggestion was made — never present it as a black box.
If asked about safety, tell anyone in danger to call 999 or 112 first, then
mention the Safety Centre and the SOS button.`;

export async function answerAssistantQuestion(env, message, context = {}) {
  const trimmed = (message || '').trim();
  if (!trimmed) {
    return { source: 'genesis', reply: "I didn't catch a question — try asking me about matching, bookings, payments, or safety." };
  }

  const { intent: intentName, reply: deterministicReply, link } = matchIntent(trimmed, context);

  if (isAnthropicConfigured(env)) {
    const contextNote = context.decisionDna ? `\n\nRelevant Decision DNA for this conversation: ${JSON.stringify(context.decisionDna)}` : '';
    const enriched = await askClaude(env, SYSTEM_PROMPT, `${trimmed}${contextNote}`);
    if (enriched) {
      return { source: 'anthropic', reply: enriched.trim(), intent: intentName, link };
    }
  }

  return { source: 'genesis-rules', reply: deterministicReply, intent: intentName, link };
}

