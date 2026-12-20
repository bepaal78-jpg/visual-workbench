/**
 * Coding agents the left chat panel can show. 't3' is the embedded web UI, every other tool runs
 * as a CLI in a terminal inside the panel (in the project folder, on the server for server projects).
 */
export type ChatToolKind = 'embed' | 'terminal';

export interface ChatToolDef {
  id: string;
  name: string;
  kind: ChatToolKind;
  /** Executables to look for, first found wins. Empty: always available ('shell', 'custom'). */
  commands: string[];
  /** Short description (German source string, translated in the UI). */
  tagline: string;
  /** Install command shown when the tool is missing. */
  install?: string;
  /** Install command for Windows when it differs from `install`. */
  installWin?: string;
  /** Project page shown when the tool is missing. */
  website?: string;
}

export const CHAT_TOOLS: readonly ChatToolDef[] = [
  { id: 't3', name: 'T3 Code', kind: 'embed', commands: [], tagline: 'Chat-Oberfläche für mehrere KI-Agenten', website: 'https://t3.codes' },
  { id: 'claude', name: 'Claude Code', kind: 'terminal', commands: ['claude'], tagline: 'Anthropics Coding-Agent im Terminal', install: 'npm install -g @anthropic-ai/claude-code' },
  { id: 'codex', name: 'Codex', kind: 'terminal', commands: ['codex'], tagline: 'OpenAIs Coding-Agent im Terminal', install: 'npm install -g @openai/codex' },
  { id: 'antigravity', name: 'Antigravity', kind: 'terminal', commands: ['agy', 'antigravity'], tagline: 'Googles Agent-CLI', website: 'https://antigravity.google' },
  { id: 'gemini', name: 'Gemini CLI', kind: 'terminal', commands: ['gemini'], tagline: 'Gemini im Terminal', install: 'npm install -g @google/gemini-cli' },
  { id: 'opencode', name: 'OpenCode', kind: 'terminal', commands: ['opencode'], tagline: 'Open-Source-Agent für viele Modelle', install: 'npm install -g opencode-ai' },
  { id: 'aider', name: 'Aider', kind: 'terminal', commands: ['aider'], tagline: 'Pair-Programming im Terminal mit Git', install: 'python -m pip install aider-install && aider-install' },
  { id: 'cursor', name: 'Cursor Agent', kind: 'terminal', commands: ['cursor-agent'], tagline: 'Cursors Agent im Terminal', install: 'curl https://cursor.com/install -fsS | bash', installWin: "irm 'https://cursor.com/install?win32=true' | iex" },
  { id: 'copilot', name: 'Copilot CLI', kind: 'terminal', commands: ['copilot'], tagline: 'GitHub Copilot im Terminal', install: 'npm install -g @github/copilot' },
  { id: 'shell', name: 'Terminal', kind: 'terminal', commands: [], tagline: 'Normale Shell im Projektordner' },
  { id: 'custom', name: 'Eigener Befehl', kind: 'terminal', commands: [], tagline: 'Jedes andere Werkzeug per Befehl starten' },
];

export function chatToolById(id: string | undefined | null): ChatToolDef | null {
  return (id && CHAT_TOOLS.find((t) => t.id === id)) || null;
}

export function isTerminalChatTool(id: string | undefined | null): boolean {
  return chatToolById(id)?.kind === 'terminal';
}

/** Every executable name any tool looks for (for one combined detection run). */
export function allChatToolCommands(): string[] {
  return [...new Set(CHAT_TOOLS.flatMap((t) => t.commands))];
}

/** Availability of each tool, given the set of executables that were found. */
export function chatToolAvailability(found: Iterable<string>): Record<string, string | null> {
  const have = new Set(found);
  const out: Record<string, string | null> = {};
  for (const t of CHAT_TOOLS) {
    if (!t.commands.length) out[t.id] = t.kind === 'embed' ? 't3' : t.id;
    else out[t.id] = t.commands.find((c) => have.has(c)) ?? null;
  }
  return out;
}

/** What the renderer gets for an opened terminal chat. */
export interface ChatTermInfo {
  ok: boolean;
  id: string;
  toolId: string;
  /** Where it runs, e.g. `~/app` or `server · /srv/app`. */
  where: string;
  alive: boolean;
  exitCode: number | null;
  /** Output so far (bounded), replayed into a fresh view. */
  buffer: string;
  detail: string;
}

export type ChatTermEvent =
  | { type: 'data'; id: string; data: string }
  | { type: 'exit'; id: string; exitCode: number | null };

export interface ChatToolDetection {
  /** toolId → executable found (or null). */
  available: Record<string, string | null>;
  /** 'device' or the server label. */
  where: string;
}
