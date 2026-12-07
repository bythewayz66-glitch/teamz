import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent, Conversation } from '../types';
import { AgentAvatar, AvatarStack, StatusDot } from './Avatar';
import { ChatIcon, CloseIcon, HashIcon, PlusIcon, SearchIcon, SettingsIcon, SparkIcon } from './Icons';
import { HomeIcon } from './HomeIcon';
import { formatRelative } from '../lib/format';
import { buildSections } from '../lib/sections';

interface SidebarProps {
  /** True while the sidebar is an open overlay drawer (small screens). */
  open: boolean;
  /** Close the drawer — wired to the in-drawer close button. */
  onClose: () => void;
  agents: Agent[];
  conversations: Conversation[];
  agentsById: Map<string, Agent>;
  activeConversationId: string | null;
  lastMessageAt: Record<string, number>;
  typing: Record<string, string[]>;
  onSelectConversation: (id: string) => void;
  onNewAgent: () => void;
  onNewChannel: () => void;
  onOpenAgentSettings: (agentId: string) => void;
  onOpenAgentChat: (agentId: string) => void;
  onOpenAgentHome: (agentId: string) => void;
  onNewSession: (agentId: string) => void;
  onOpenSession: (conversationId: string) => void;
  onOpenWorkspaceInfo: () => void;
}

export function Sidebar({
  open,
  onClose,
  agents,
  conversations,
  agentsById,
  activeConversationId,
  lastMessageAt,
  typing,
  onSelectConversation,
  onNewAgent,
  onNewChannel,
  onOpenAgentSettings,
  onOpenAgentChat,
  onOpenAgentHome,
  onNewSession,
  onOpenSession,
  onOpenWorkspaceInfo,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** Each agent's own sessions, newest first, for the expandable list under its row. */
  const sessionsByAgent = useMemo(() => {
    const map = new Map<string, Conversation[]>();
    for (const c of conversations) {
      const owner = c.session?.agentId;
      if (!owner || c.session?.status === 'archived') continue;
      const list = map.get(owner) ?? [];
      list.push(c);
      map.set(owner, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => (lastMessageAt[b.id] ?? b.createdAt) - (lastMessageAt[a.id] ?? a.createdAt));
    }
    return map;
  }, [conversations, lastMessageAt]);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  // When the drawer opens on a small screen, put focus inside it so keyboard
  // and screen-reader users land in the navigation, not behind the scrim.
  // (Desktop: the sidebar is always visible, so this never fires there.)
  // The drawer slides in over 0.22s and the close button is not focusable
  // until the slide — and its visibility transition — finishes, so the
  // focus waits the transition out instead of firing into the void.
  useEffect(() => {
    if (!open || !window.matchMedia('(max-width: 860px)').matches) return;
    const t = window.setTimeout(() => closeBtnRef.current?.focus(), 250);
    return () => window.clearTimeout(t);
  }, [open ]);

  const q = query.trim().toLowerCase();
  const visibleAgents = q
    ? agents.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          a.model.toLowerCase().includes(q) ||
          (a.origin?.role.toLowerCase().includes(q) ?? false) ||
          a.skills.some((s) => s.label.toLowerCase().includes(q)),
      )
    : agents;

  const [grouped, setGrouped] = useState(() => {
    try {
      return localStorage.getItem('teamz:sidebar-grouped') === '1';
    } catch {
      return false;
    }
  });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleGrouped = () => {
    const next = !grouped;
    setGrouped(next);
    try {
      localStorage.setItem('teamz:sidebar-grouped', next ? '1' : '0');
    } catch {
      /* ignore */
    }
  };
  const toggleSection = (id: string, isOpen: boolean) =>
    setCollapsed((prev) => {
      if (isOpen === !prev.has(id)) return prev;
      const n = new Set(prev);
      if (isOpen) n.delete(id);
      else n.add(id);
      return n;
    });
  const sections = buildSections(visibleAgents);

  const channels = conversations.filter((c) => c.kind === 'channel');
  const directs = conversations.filter((c) => c.kind === 'direct');

  /**
   * Real activity, not a constant. `agent.status` is derived from the runner's
   * own run records (see `lib/liveStats`): busy = a dispatch is open, online =
   * ran in the last 24h, offline = neither. The old build hardcoded every
   * agent to `online`, so this line always read "16 agents · 16 live".
   */
  const workingCount = agents.filter((a) => a.status === 'busy').length;
  const activeCount = agents.filter((a) => a.status !== 'offline').length;

  const renderAgent = (agent: Agent) => {
    const direct = directs.find((c) => c.agentIds[0] === agent.id);
    const isActive = direct && direct.id === activeConversationId;
    const isTyping = Object.values(typing).some((ids) => ids.includes(agent.id));

    return (
      <li key={agent.id}>
        <div className={`agent-row${isActive ? ' is-active' : ''}`}>
          <button
            className="agent-row-main"
            onClick={() => onOpenAgentChat(agent.id)}
            title={`Open chat with ${agent.name}`}
          >
            <AgentAvatar agent={agent} size={34} showStatus={agent.status} />
            <span className="agent-row-text">
              <span className="agent-name">
                {agent.name}
                {isTyping && <span className="typing-chip">typing…</span>}
              </span>
              <span className="agent-meta">
                <StatusDot status={agent.status} size={6} />
                {agent.status === 'busy' ? 'Working' : agent.status === 'online' ? 'Active 24h' : 'Idle'}
                <span className="dot-sep">·</span>
                <span className="agent-model">
                  {agent.origin?.role ?? agent.model}
                </span>
              </span>
              {agent.skills.length > 0 && (
                <span className="agent-skills">
                  {agent.skills.slice(0, 3).map((s) => (
                    <span key={s.key} className="agent-skill">
                      {s.label}
                    </span>
                  ))}
                  {agent.skills.length > 3 && (
                    <span className="agent-skill is-more">
                      +{agent.skills.length - 3}
                    </span>
                  )}
                </span>
              )}
            </span>
          </button>
          <button
            className="agent-row-action"
            onClick={() => onOpenAgentHome(agent.id)}
            title={`${agent.name} home`}
            aria-label={`${agent.name} home`}
          >
            <HomeIcon size={14} />
          </button>
          <button
            className="agent-row-action"
            onClick={() => onNewSession(agent.id)}
            title={`New session with ${agent.name}`}
            aria-label={`New session with ${agent.name}`}
          >
            <PlusIcon size={14} />
          </button>
          <button
            className="agent-row-action"
            onClick={() => onOpenAgentChat(agent.id)}
            title={`Message ${agent.name}`}
            aria-label={`Message ${agent.name}`}
          >
            <ChatIcon size={14} />
          </button>
          <button
            className="agent-row-action"
            onClick={() => onOpenAgentSettings(agent.id)}
            title={`${agent.name} settings`}
            aria-label={`${agent.name} settings`}
          >
            <SettingsIcon size={14} />
          </button>
        </div>
          {(sessionsByAgent.get(agent.id)?.length ?? 0) > 0 && (
            <>
              <button
                className="agent-sessions-toggle"
                onClick={() => toggleExpanded(agent.id)}
                aria-expanded={expanded.has(agent.id)}
              >
                {expanded.has(agent.id) ? '▾' : '▸'} {sessionsByAgent.get(agent.id)!.length} session
                {sessionsByAgent.get(agent.id)!.length === 1 ? '' : 's'}
              </button>
              {expanded.has(agent.id) && (
                <ul className="agent-sessions">
                  {sessionsByAgent
                    .get(agent.id)!
                    .slice(0, 6)
                    .map((c) => (
                      <li key={c.id}>
                        <button
                          className={`agent-session${c.id === activeConversationId ? ' is-active' : ''}`}
                          onClick={() => onOpenSession(c.id)}
                          title={c.name}
                        >
                          <span>{c.session?.starred ? '★ ' : ''}{c.name}</span>
                          <small>{formatRelative(lastMessageAt[c.id] ?? c.createdAt)}</small>
                        </button>
                      </li>
                    ))}
                  {sessionsByAgent.get(agent.id)!.length > 6 && (
                    <li>
                      <button className="agent-session more" onClick={() => onOpenAgentHome(agent.id)}>
                        All {sessionsByAgent.get(agent.id)!.length} on {agent.name}’s home
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </>
          )}
      </li>
    );
  };

  return (
    <aside className="sidebar" id="teamz-sidebar" aria-label="Agents and conversations">
      <header className="sidebar-brand">
        <div className="brand-mark" aria-hidden="true">
          <SparkIcon size={17} />
        </div>
        <div className="brand-copy">
          <strong>teamz</strong>
          <span>
            {agents.length} agents · {workingCount} working · {activeCount} active 24h
          </span>
        </div>
        <button
          ref={closeBtnRef}
          className="icon-btn ghost sidebar-close"
          onClick={onClose}
          aria-label="Close navigation menu"
        >
          <CloseIcon size={16} />
        </button>
        <button className="icon-btn ghost" onClick={onOpenWorkspaceInfo} title="Workspace & API settings">
          <SettingsIcon size={16} />
        </button>
      </header>

      <div className="sidebar-search">
        <SearchIcon size={14} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search agents…"
          aria-label="Search agents"
        />
      </div>

      <div className="sidebar-scroll">
        <section className="rail-section">
          <div className="rail-heading">
            <span>Agents</span>
            <button className="mini-btn" onClick={toggleGrouped} aria-pressed={grouped} title="Group agents by programme">
              {grouped ? 'By programme' : 'Flat list'}
            </button>
            <button className="mini-btn" onClick={onNewAgent} title="Create a new agent">
              <PlusIcon size={13} />
              New Agent
            </button>
          </div>

          <ul className="agent-list">
            {grouped
              ? sections.map((sec) => (
                  <li key={sec.id} className="prog-section">
                    <details open={q ? true : !collapsed.has(sec.id)} onToggle={(e) => toggleSection(sec.id, (e.currentTarget as HTMLDetailsElement).open)}>
                      <summary className="prog-head">
                        <span>{sec.label}</span>
                        <span className="count">{sec.agents.length}</span>
                      </summary>
                      <ul className="agent-list prog-list">{sec.agents.map(renderAgent)}</ul>
                    </details>
                  </li>
                ))
              : visibleAgents.map(renderAgent)}
            {visibleAgents.length === 0 && (
              <li className="rail-empty">No agents match “{query}”.</li>
            )}
          </ul>
        </section>

        <section className="rail-section">
          <div className="rail-heading">
            <span>Channels</span>
            <button className="mini-btn" onClick={onNewChannel} title="Create a multi-agent channel">
              <PlusIcon size={13} />
              New
            </button>
          </div>

          <ul className="conv-list">
            {channels.map((conv) => {
              const members = conv.agentIds
                .map((id) => agentsById.get(id))
                .filter((a): a is Agent => Boolean(a));
              const isActive = conv.id === activeConversationId;
              const isTyping = (typing[conv.id] ?? []).length > 0;
              const last = lastMessageAt[conv.id];

              return (
                <li key={conv.id}>
                  <button
                    className={`conv-row${isActive ? ' is-active' : ''}`}
                    onClick={() => onSelectConversation(conv.id)}
                  >
                    <span className="conv-icon">
                      <HashIcon size={14} />
                    </span>
                    <span className="conv-text">
                      <span className="conv-name">{conv.name}</span>
                      <span className="conv-meta">
                        {isTyping ? (
                          <em className="typing-text">responding…</em>
                        ) : (
                          <>
                            <AvatarStack agents={members} size={16} max={3} />
                            <span>{members.length} agents</span>
                          </>
                        )}
                      </span>
                    </span>
                    {last && <span className="conv-time">{formatRelative(last)}</span>}
                  </button>
                </li>
              );
            })}
            {channels.length === 0 && <li className="rail-empty">No channels yet.</li>}
          </ul>
        </section>

        <section className="rail-section">
          <div className="rail-heading">
            <span>Direct</span>
          </div>
          <ul className="conv-list">
            {directs.map((conv) => {
              const agent = agentsById.get(conv.agentIds[0]);
              if (!agent) return null;
              const isActive = conv.id === activeConversationId;
              const last = lastMessageAt[conv.id];
              return (
                <li key={conv.id}>
                  <button
                    className={`conv-row${isActive ? ' is-active' : ''}`}
                    onClick={() => onSelectConversation(conv.id)}
                  >
                    <AgentAvatar agent={agent} size={24} showStatus={agent.status} />
                    <span className="conv-text">
                      <span className="conv-name single">{agent.name}</span>
                    </span>
                    {last && <span className="conv-time">{formatRelative(last)}</span>}
                  </button>
                </li>
              );
            })}
            {directs.length === 0 && <li className="rail-empty">No direct chats.</li>}
          </ul>
        </section>
      </div>

      <footer className="sidebar-foot">
        <button className="foot-btn" onClick={onNewAgent}>
          <span className="foot-avatar">
            <PlusIcon size={14} />
          </span>
          <span>
            <strong>Add an agent</strong>
            <small>Point it at your server</small>
          </span>
        </button>
      </footer>
    </aside>
  );
}
