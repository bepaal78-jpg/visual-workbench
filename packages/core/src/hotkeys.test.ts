import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKBENCH_HOTKEYS,
  findHotkeyConflicts,
  formatHotkeyParts,
  forwardedHotkey,
  hasHotkeyModifier,
  hotkeyToEventInit,
  keyboardEventToHotkey,
  matchesHotkey,
  normalizeHotkeyString,
  PREVIEW_FORWARDED_HOTKEYS,
  resolveAllHotkeys,
  resolveHotkey,
} from './hotkeys.js';

describe('hotkeys', () => {
  it('normalizes hotkey strings consistently', () => {
    assert.equal(normalizeHotkeyString('m'), 'M');
    assert.equal(normalizeHotkeyString('ctrl+shift+r'), 'Ctrl+Shift+R');
    assert.equal(normalizeHotkeyString('Strg+Enter'), 'Ctrl+Enter');
    assert.equal(normalizeHotkeyString('cmd+,'), 'Ctrl+,');
    assert.equal(normalizeHotkeyString('esc'), 'Escape');
  });

  it('converts keyboard events to canonical combos', () => {
    assert.equal(keyboardEventToHotkey({ key: 'Control', ctrlKey: true }), null);
    assert.equal(keyboardEventToHotkey({ key: 'm' }), 'M');
    assert.equal(keyboardEventToHotkey({ key: 'm', ctrlKey: true }), 'Ctrl+M');
    assert.equal(keyboardEventToHotkey({ key: '?', shiftKey: true }), '?');
    assert.equal(keyboardEventToHotkey({ key: ',', ctrlKey: true }), 'Ctrl+,');
  });

  it('matches keyboard events against configured combos', () => {
    assert.equal(matchesHotkey({ key: 'm' }, 'M'), true);
    assert.equal(matchesHotkey({ key: 'M', shiftKey: true }, 'M'), false);
    assert.equal(matchesHotkey({ key: 'Enter', ctrlKey: true }, 'Ctrl+Enter'), true);
    assert.equal(matchesHotkey({ key: '?', shiftKey: true }, '?'), true);
    assert.equal(matchesHotkey({ key: ',', ctrlKey: true }, 'Ctrl+,'), true);
    assert.equal(matchesHotkey({ key: 'Escape' }, 'Escape'), true);
  });

  it('formats labels for display and keeps empty overrides disabled', () => {
    assert.deepEqual(formatHotkeyParts('Ctrl+Shift+R'), ['Strg', 'Umschalt', 'R']);
    assert.deepEqual(formatHotkeyParts('Ctrl+,', true), ['Cmd', ',']);
    assert.equal(hasHotkeyModifier('Ctrl+M'), true);
    assert.equal(hasHotkeyModifier('F2'), true);
    assert.equal(hasHotkeyModifier('M'), false);

    assert.equal(resolveHotkey({ toggleAnnotate: '' }, 'toggleAnnotate'), '');
    assert.equal(resolveHotkey({ toggleAnnotate: 'ctrl+m' }, 'toggleAnnotate'), 'Ctrl+M');
    assert.equal(resolveHotkey(undefined, 'toggleAnnotate'), DEFAULT_WORKBENCH_HOTKEYS.toggleAnnotate);
  });

  it('detects colliding hotkeys across actions', () => {
    const resolved = resolveAllHotkeys({ toggleAnnotate: 'Ctrl+K' });
    const conflicts = findHotkeyConflicts(resolved);
    assert.deepEqual(conflicts['Ctrl+K'], ['toggleAnnotate', 'commandPalette']);
  });

  it('forwards shortcuts from embedded pages, also rebound ones, but never bare keys', () => {
    const press = { key: 'j', ctrlKey: true };
    assert.deepEqual(forwardedHotkey(press, undefined, ['toggleBottomPanel']), { id: 'toggleBottomPanel', combo: 'Ctrl+J' });
    assert.equal(forwardedHotkey(press, { toggleBottomPanel: 'Ctrl+B' }, ['toggleBottomPanel']), null);
    assert.equal(forwardedHotkey({ key: 'b', ctrlKey: true }, { toggleBottomPanel: 'Ctrl+B' }, ['toggleBottomPanel'])?.combo, 'Ctrl+B');
    assert.equal(forwardedHotkey({ key: 'm' }, undefined, PREVIEW_FORWARDED_HOTKEYS), null);
    assert.equal(forwardedHotkey({ key: 'k', ctrlKey: true }, undefined, PREVIEW_FORWARDED_HOTKEYS), null);
    assert.equal(forwardedHotkey({ key: 'Enter', ctrlKey: true }, undefined, PREVIEW_FORWARDED_HOTKEYS), null);
  });

  it('turns every combo back into an event that matches it', () => {
    for (const combo of [...Object.values(DEFAULT_WORKBENCH_HOTKEYS), 'Alt+Space', 'Ctrl++', 'F2', 'Ctrl+Shift+ArrowUp']) {
      const init = hotkeyToEventInit(combo);
      assert.ok(init && matchesHotkey(init, combo), combo);
    }
  });
});
