/**
 * First sentence of an agent's system prompt ("You are X, the Y who ..."),
 * capped at 200 chars. Lets the UI show what each agent is for without
 * shipping whole prompts over /runner-state.
 */
export function roleLine(systemPrompt) {
  if (typeof systemPrompt !== 'string') return '';
  const flat = systemPrompt.replace(/\s+/g, ' ').trim();
  const m = flat.match(/^.*?[.!?](?=\s|$)/);
  const sentence = (m ? m[0] : flat).trim();
  return sentence.length > 200 ? `${sentence.slice(0, 199).trimEnd()}…` : sentence;
}
