export type WorkbenchHotkeyId =
  | 'toggleAnnotate'
  | 'cancelAnnotate'
  | 'sendAnnotations'
  | 'commandPalette'
  | 'openSettings'
  | 'toggleBottomPanel'
  | 'reloadPreviews'
  | 'focusChat'
  | 'focusDesktop'
  | 'focusMobile'
  | 'toggleDarkPreview'
  | 'showShortcuts';

export type WorkbenchHotkeysConfig = Partial<Record<WorkbenchHotkeyId, string>>;

export type HotkeyGroup = 'markieren' | 'navigation' | 'ansicht' | 'allgemein';

export interface WorkbenchHotkeyMeta {
  id: WorkbenchHotkeyId;
  label: string;
  description: string;
  group: HotkeyGroup;
  defaultCombo: string;
}

export const WORKBENCH_HOTKEY_META: readonly WorkbenchHotkeyMeta[] = [
  {
    id: 'toggleAnnotate',
    label: 'Markieren an / aus',
    description: 'Schaltet zwischen Markierungs-Modus und direkter App-Interaktion um.',
    group: 'markieren',
    defaultCombo: 'M',
  },
  {
    id: 'cancelAnnotate',
    label: 'Markieren beenden',
    description: 'Verlässt den Markierungs-Modus sofort zurück zum Interaktions-Modus.',
    group: 'markieren',
    defaultCombo: 'Escape',
  },
  {
    id: 'sendAnnotations',
    label: 'Markierungen an Chat senden',
    description: 'Sendet alle ausgewählten Markierungen direkt an den offenen Chat.',
    group: 'markieren',
    defaultCombo: 'Ctrl+Enter',
  },
  {
    id: 'focusChat',
    label: 'Chat fokussieren',
    description: 'Setzt den Fokus auf das Chat-Eingabefeld.',
    group: 'navigation',
    defaultCombo: 'Ctrl+1',
  },
  {
    id: 'focusDesktop',
    label: 'Desktop-Vorschau fokussieren',
    description: 'Wechselt in die Desktop-Vorschau (im 16:9-Layout inkl. Tab-Wechsel).',
    group: 'navigation',
    defaultCombo: 'Ctrl+2',
  },
  {
    id: 'focusMobile',
    label: 'Handy-Vorschau fokussieren',
    description: 'Wechselt in die Handy-Vorschau (im 16:9-Layout inkl. Tab-Wechsel).',
    group: 'navigation',
    defaultCombo: 'Ctrl+3',
  },
  {
    id: 'toggleBottomPanel',
    label: 'Untere Leiste ein-/ausklappen',
    description: 'Öffnet oder schließt Queue, Dev-Server-Logs und Leisten-Ansicht.',
    group: 'ansicht',
    defaultCombo: 'Ctrl+J',
  },
  {
    id: 'reloadPreviews',
    label: 'Vorschauen neu laden',
    description: 'Lädt Desktop- und Handy-Vorschau gleichzeitig neu.',
    group: 'ansicht',
    defaultCombo: 'Ctrl+Shift+R',
  },
  {
    id: 'toggleDarkPreview',
    label: 'Dark-/Light-Mode Vorschau',
    description: 'Schaltet den emulierten Dark Mode in der Handy-Vorschau um.',
    group: 'ansicht',
    defaultCombo: 'Ctrl+Shift+D',
  },
  {
    id: 'commandPalette',
    label: 'Befehlspalette öffnen',
    description: 'Schneller Projektwechsel und Aktionen per Tastatur.',
    group: 'allgemein',
    defaultCombo: 'Ctrl+K',
  },
  {
    id: 'openSettings',
    label: 'Einstellungen öffnen',
    description: 'Öffnet das Workbench-Einstellungsfenster.',
    group: 'allgemein',
    defaultCombo: 'Ctrl+,',
  },
  {
    id: 'showShortcuts',
    label: 'Tastenkürzel anzeigen',
    description: 'Öffnet die Einstellungen direkt im Bereich Tastenkürzel.',
    group: 'allgemein',
    defaultCombo: '?',
  },
] as const;

export const DEFAULT_WORKBENCH_HOTKEYS: Record<WorkbenchHotkeyId, string> = WORKBENCH_HOTKEY_META.reduce(
  (acc, item) => {
    acc[item.id] = item.defaultCombo;
    return acc;
  },
  {} as Record<WorkbenchHotkeyId, string>,
);

export interface HotkeyEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS']);

const SPECIAL_KEY_ALIASES: Record<string, string> = {
  esc: 'Escape',
  escape: 'Escape',
  return: 'Enter',
  enter: 'Enter',
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  del: 'Delete',
  delete: 'Delete',
  ins: 'Insert',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  plus: '+',
  comma: ',',
};

const PUNCTUATION_SHIFT_EXEMPT = new Set(['?', '!', '@', '#', '$', '%', '^', '&', '*', '(', ')', '_', '+', '{', '}', '|', ':', '"', '<', '>', '~', '§', '°']);

function canonicalKeyName(raw: string): string {
  if (raw === ' ') return 'Space';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower in SPECIAL_KEY_ALIASES) return SPECIAL_KEY_ALIASES[lower]!;
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1 && /^[a-z]$/i.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

interface ParsedHotkey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export function parseHotkeyString(combo: string): ParsedHotkey | null {
  const raw = combo.trim();
  if (!raw) return null;

  // Handle single '+' key vs separator '+' carefully (trailing '+')
  const tokens: string[] = [];
  let buf = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '+' && buf.length > 0) {
      tokens.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) tokens.push(buf.trim());
  if (tokens.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const low = tok.toLowerCase();
    const isLast = i === tokens.length - 1;
    if (!isLast && (low === 'ctrl' || low === 'strg' || low === 'control' || low === 'cmd' || low === 'meta' || low === 'mod')) {
      ctrl = true;
    } else if (!isLast && (low === 'alt' || low === 'option')) {
      alt = true;
    } else if (!isLast && low === 'shift') {
      shift = true;
    } else {
      key = canonicalKeyName(tok);
    }
  }

  if (!key) return null;
  return { ctrl, alt, shift, key };
}

export function formatParsedHotkey(parsed: ParsedHotkey): string {
  const parts: string[] = [];
  if (parsed.ctrl) parts.push('Ctrl');
  if (parsed.alt) parts.push('Alt');
  if (parsed.shift) parts.push('Shift');
  parts.push(parsed.key);
  return parts.join('+');
}

export function normalizeHotkeyString(input: string): string {
  const parsed = parseHotkeyString(input);
  return parsed ? formatParsedHotkey(parsed) : '';
}

export function keyboardEventToHotkey(e: HotkeyEventLike): string | null {
  if (!e.key || MODIFIER_ONLY_KEYS.has(e.key)) return null;
  const ctrl = Boolean(e.ctrlKey || e.metaKey);
  const alt = Boolean(e.altKey);
  let shift = Boolean(e.shiftKey);

  let key = canonicalKeyName(e.key);
  if (!key && e.code?.startsWith('Key') && e.code.length === 4) {
    key = e.code.slice(3).toUpperCase();
  }
  if (!key) return null;

  // Layout punctuation such as '?' requires Shift on DE/US keyboards: keep bare '?' clean.
  if (!ctrl && !alt && PUNCTUATION_SHIFT_EXEMPT.has(key)) {
    shift = false;
  }

  return formatParsedHotkey({ ctrl, alt, shift, key });
}

export function matchesHotkey(e: HotkeyEventLike, combo: string): boolean {
  const parsed = parseHotkeyString(combo);
  if (!parsed || !e.key) return false;
  const ctrl = Boolean(e.ctrlKey || e.metaKey);
  const alt = Boolean(e.altKey);
  const shift = Boolean(e.shiftKey);

  if (ctrl !== parsed.ctrl || alt !== parsed.alt) return false;

  const eventKey = canonicalKeyName(e.key);
  if (eventKey !== parsed.key) return false;

  if (!parsed.ctrl && !parsed.alt && !parsed.shift && PUNCTUATION_SHIFT_EXEMPT.has(parsed.key)) {
    return true;
  }
  return shift === parsed.shift;
}

export function hasHotkeyModifier(combo: string): boolean {
  const parsed = parseHotkeyString(combo);
  if (!parsed) return false;
  return parsed.ctrl || parsed.alt || /^F([1-9]|1[0-9]|2[0-4])$/.test(parsed.key);
}

const DISPLAY_KEY_LABELS: Record<string, string> = {
  Ctrl: 'Strg',
  Alt: 'Alt',
  Shift: 'Umschalt',
  Escape: 'Esc',
  Enter: 'Enter',
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: '⌫',
  Delete: 'Entf',
};

export function formatHotkeyParts(combo: string, isMac = false): string[] {
  const parsed = parseHotkeyString(combo);
  if (!parsed) return [];
  const parts: string[] = [];
  if (parsed.ctrl) parts.push(isMac ? 'Cmd' : DISPLAY_KEY_LABELS.Ctrl!);
  if (parsed.alt) parts.push(isMac ? 'Opt' : DISPLAY_KEY_LABELS.Alt!);
  if (parsed.shift) parts.push(DISPLAY_KEY_LABELS.Shift!);
  parts.push(DISPLAY_KEY_LABELS[parsed.key] ?? parsed.key);
  return parts;
}

export function resolveHotkey(hotkeys: WorkbenchHotkeysConfig | undefined, id: WorkbenchHotkeyId): string {
  const custom = hotkeys?.[id];
  if (custom === '') return '';
  if (typeof custom === 'string') {
    const normalized = normalizeHotkeyString(custom);
    if (normalized) return normalized;
  }
  return DEFAULT_WORKBENCH_HOTKEYS[id];
}

export function resolveAllHotkeys(hotkeys: WorkbenchHotkeysConfig | undefined): Record<WorkbenchHotkeyId, string> {
  const resolved = {} as Record<WorkbenchHotkeyId, string>;
  for (const meta of WORKBENCH_HOTKEY_META) {
    resolved[meta.id] = resolveHotkey(hotkeys, meta.id);
  }
  return resolved;
}

export function findHotkeyConflicts(hotkeys: Record<WorkbenchHotkeyId, string>): Record<string, WorkbenchHotkeyId[]> {
  const byCombo = new Map<string, WorkbenchHotkeyId[]>();
  for (const meta of WORKBENCH_HOTKEY_META) {
    const norm = normalizeHotkeyString(hotkeys[meta.id] ?? '');
    if (!norm) continue;
    const list = byCombo.get(norm) ?? [];
    list.push(meta.id);
    byCombo.set(norm, list);
  }
  const conflicts: Record<string, WorkbenchHotkeyId[]> = {};
  for (const [combo, ids] of byCombo) {
    if (ids.length > 1) conflicts[combo] = ids;
  }
  return conflicts;
}

/**
 * Shortcuts that also work while an embedded page (preview) has keyboard focus. Left out on purpose:
 * Ctrl+K and Ctrl+Enter, which the shown app may use itself.
 */
export const PREVIEW_FORWARDED_HOTKEYS: readonly WorkbenchHotkeyId[] = [
  'toggleAnnotate',
  'openSettings',
  'toggleBottomPanel',
  'reloadPreviews',
  'focusChat',
  'focusDesktop',
  'focusMobile',
  'toggleDarkPreview',
];

/** The Workbench shortcut behind a key press in an embedded page. Bare keys (M, ?) stay with the page. */
export function forwardedHotkey(
  e: HotkeyEventLike,
  hotkeys: WorkbenchHotkeysConfig | undefined,
  ids: readonly WorkbenchHotkeyId[],
): { id: WorkbenchHotkeyId; combo: string } | null {
  for (const id of ids) {
    const combo = resolveHotkey(hotkeys, id);
    if (combo && hasHotkeyModifier(combo) && matchesHotkey(e, combo)) return { id, combo };
  }
  return null;
}

/** Keyboard event fields for a combo, so a forwarded shortcut runs through the normal key handlers. */
export function hotkeyToEventInit(combo: string): Required<Omit<HotkeyEventLike, 'code' | 'metaKey'>> | null {
  const parsed = parseHotkeyString(combo);
  if (!parsed) return null;
  return { key: parsed.key === 'Space' ? ' ' : parsed.key, ctrlKey: parsed.ctrl, altKey: parsed.alt, shiftKey: parsed.shift };
}
