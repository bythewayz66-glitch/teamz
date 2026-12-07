  if (agent.status === 'busy') return { tone: 'busy', label: 'Working', detail: 'A dispatch is open for this agent right now.' };
  if (agent.status === 'offline') return { tone: 'off', label: 'Idle', detail: 'No run recorded for this agent in the last 24 hours.' };
  return { tone: 'ok', label: 'Active', detail: 'Ran at least once in the last 24 hours.' };