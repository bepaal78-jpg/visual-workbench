import { formatHotkeyParts, resolveAllHotkeys, type WorkbenchHotkeyId } from '@visual-workbench/core';
import { useWorkbenchState } from '../state/WorkbenchContext';

/** The current (possibly rebound) shortcut as display text, e.g. "Strg+J". Empty when unbound. */
export function useHotkeyLabel(action: WorkbenchHotkeyId): string {
  const { state } = useWorkbenchState();
  const combo = resolveAllHotkeys(state.config.hotkeys)[action];
  return combo ? formatHotkeyParts(combo).join('+') : '';
}

/** "Label (Strg+J)" or just "Label" when the action has no shortcut. */
export function withHotkey(label: string, keys: string): string {
  return keys ? `${label} (${keys})` : label;
}
