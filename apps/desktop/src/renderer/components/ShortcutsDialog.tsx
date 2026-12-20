import { formatHotkeyParts, WORKBENCH_HOTKEY_META } from '@visual-workbench/core';
import { SettingsModal } from './SettingsModal';

export const SHORTCUTS: { keys: string[]; label: string }[] = WORKBENCH_HOTKEY_META.map((item) => ({
  keys: formatHotkeyParts(item.defaultCombo),
  label: item.label,
}));

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <SettingsModal open={open} initialPage="keybindings" onClose={onClose} />;
}
