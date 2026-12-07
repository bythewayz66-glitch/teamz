import { describe, expect, it } from 'vitest';
import {
  buildBriefPrompt,
  buildDebriefPrompt,
  buildMeetingChatRequest,
  DREAMZ_DECISION_RULE,
  meetingLink,
  qualifiesForAttendance,
  summarizeMeeting,
  type CalendarMeeting,
} from './meetingAttendance';

const NOW = Date.parse('2026-12-02T18:00:00-07:00');

const MEETING: CalendarMeeting = {
  id: 'evt-1',
  summary: 'La Jara town board meeting',
  description: 'Monthly board meeting. Water rates on the agenda.',
  location: 'Town Hall, 221 Broadway',
  start: { dateTime: '2026-12-10T18:00:00-07:00' },
  end: { dateTime: '2026-12-10T20:00:00-07:00' },
  attendees: [
    { email: 'jesse@example.com', displayName: 'Jesse', responseStatus: 'accepted' },
    { email: 'paula@example.com', displayName: 'Paula Medina', responseStatus: 'needsAction' },
  ],
  hangoutLink: 'https://meet.google.com/abc-defg-hij',
};

describe('qualifiesForAttendance', () => {
  it('qualifies a future timed meeting with attendees and a Meet link', () => {
    expect(qualifiesForAttendance(MEETING, NOW)).toBe(true);
  });

  it('qualifies a future meeting with attendees but no Meet link', () => {
    expect(qualifiesForAttendance({ ...MEETING, hangoutLink: undefined }, NOW)).toBe(true);
  });

  it('qualifies a future meeting with only a Meet link and no attendees', () => {
    expect(qualifiesForAttendance({ ...MEETING, attendees: [] }, NOW)).toBe(true);
  });

  it('rejects a past meeting', () => {
    expect(
      qualifiesForAttendance(
        { ...MEETING, start: { dateTime: '2026-12-01T18:00:00-07:00' } },
        NOW,
      ),
    ).toBe(false);
  });

  it('rejects an all-day event (no timed start, no live meeting)', () => {
    expect(
      qualifiesForAttendance({ ...MEETING, start: { date: '2026-12-10' } }, NOW),
    ).toBe(false);
  });

  it('rejects an event with no title, no attendees, and no link', () => {
    expect(
      qualifiesForAttendance(
        { id: 'x', start: { dateTime: '2026-12-10T18:00:00-07:00' } },
        NOW,
      ),
    ).toBe(false);
  });
});

describe('meetingLink', () => {
  it('prefers hangoutLink, falls back to conferenceData video entry', () => {
    expect(meetingLink(MEETING)).toBe('https://meet.google.com/abc-defg-hij');
    expect(
      meetingLink({
        ...MEETING,
        hangoutLink: undefined,
        conferenceData: {
          entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/xyz' }],
        },
      }),
    ).toBe('https://meet.google.com/xyz');
    expect(meetingLink({ ...MEETING, hangoutLink: undefined })).toBe(null);
  });
});

describe('buildBriefPrompt — honest async wording', () => {
  it('says up front the agent is not in the live call', () => {
    const prompt = buildBriefPrompt(MEETING);
    expect(prompt).toContain('ASYNC ATTENDANCE, NOT A LIVE JOIN');
    expect(prompt).toContain('You are NOT in this meeting');
    expect(prompt).toContain('Do not claim you attended it live');
    expect(prompt).toContain('La Jara town board meeting');
    expect(prompt).toContain('https://meet.google.com/abc-defg-hij');
    expect(prompt).toContain('Paula Medina');
    expect(prompt).toContain('Water rates on the agenda');
  });

  it('carries the dreamz rule: no dreamz decisions to Jesse, in any form', () => {
    const prompt = buildBriefPrompt(MEETING);
    expect(prompt).toContain(DREAMZ_DECISION_RULE);
    expect(prompt).toContain('Jesse makes no more decisions about the dreamz system');
    expect(prompt).toContain('route it to the Reviewer');
    expect(prompt).toContain('not a decision channel for dreamz');
  });
});

describe('buildDebriefPrompt — decisions first, from the record', () => {
  it('demands decisions, owned actions, and open questions from the record', () => {
    const prompt = buildDebriefPrompt(MEETING, 'Paula: the rate stays. Jesse: noted.');
    expect(prompt).toContain('DECISIONS');
    expect(prompt).toContain('ACTIONS');
    expect(prompt).toContain('OPEN QUESTIONS');
    expect(prompt).toContain('Paula: the rate stays.');
    expect(prompt).toContain('from the real record below, not from the invite');
  });

  it('carries the dreamz rule into the debrief too', () => {
    const prompt = buildDebriefPrompt(MEETING, 'Paula: the rate stays. Jesse: noted.');
    expect(prompt).toContain(DREAMZ_DECISION_RULE);
    expect(prompt).toContain('never in this meeting');
  });
});

describe('buildMeetingChatRequest — the runner wire format', () => {
  it('builds the same request shape the runner sends to /chat', () => {
    const agent = {
      id: 'agent-senior-project-manager',
      name: 'Senior Project Manager',
      endpointUrl: 'http://127.0.0.1:8897/chat',
      model: 'deepseek-ai/DeepSeek-V4-Flash-0731',
      systemPrompt: 'You are Senior Project Manager.',
      skills: [],
      permissions: ['shell', 'stage_patch'],
      memoryMethod: 'self-model',
    };
    const req = buildMeetingChatRequest(agent, 'hello') as {
      agent: { id: string; systemPrompt: string };
      messages: { role: string; content: string }[];
      channel: { id: string };
      directed: boolean;
    };
    expect(req.agent.id).toBe('agent-senior-project-manager');
    expect(req.agent.systemPrompt).toBe('You are Senior Project Manager.');
    expect(req.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(req.channel.id).toBe('conv-build-room');
    expect(req.directed).toBe(true);
  });
});

describe('summarizeMeeting', () => {
  it('renders one log line with title, start, attendees, link', () => {
    const line = summarizeMeeting(MEETING);
    expect(line).toContain('La Jara town board meeting');
    expect(line).toContain('Paula Medina');
    expect(line).toContain('https://meet.google.com/abc-defg-hij');
  });
});
