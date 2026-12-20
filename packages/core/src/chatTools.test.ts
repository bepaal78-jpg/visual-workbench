import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHAT_TOOLS, allChatToolCommands, chatToolById, isTerminalChatTool } from './chatTools.js';
import { translateText } from './i18n.js';

describe('chat tools catalog', () => {
  it('has unique ids and the tools the chooser promises', () => {
    const ids = CHAT_TOOLS.map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ['t3', 'claude', 'codex', 'antigravity', 'gemini', 'opencode', 'aider', 'cursor', 'copilot', 'shell', 'custom']) assert.ok(chatToolById(id), id);
  });

  it('only t3 is embedded; everything else runs in a terminal', () => {
    assert.equal(isTerminalChatTool('t3'), false);
    assert.equal(isTerminalChatTool(undefined), false);
    assert.equal(isTerminalChatTool('nope'), false);
    for (const t of CHAT_TOOLS.filter((x) => x.id !== 't3')) assert.equal(isTerminalChatTool(t.id), true, t.id);
  });

  it('lists every executable once', () => {
    const cmds = allChatToolCommands();
    assert.equal(new Set(cmds).size, cmds.length);
    assert.ok(cmds.includes('agy') && cmds.includes('claude') && cmds.includes('cursor-agent'));
  });

  it('has English texts for every tagline and German name', () => {
    for (const t of CHAT_TOOLS) assert.notEqual(translateText(t.tagline, 'en'), t.tagline, t.tagline);
    assert.equal(translateText('Eigener Befehl', 'en'), 'Custom command');
  });
});
