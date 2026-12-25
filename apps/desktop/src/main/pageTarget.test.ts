import assert from 'node:assert/strict';
import test from 'node:test';
import type { DomInspectContext } from '@visual-workbench/core';
import { findPhoneTarget } from './pageTarget.js';

const el = (selector: string, textPreview: string, y: number): DomInspectContext => ({ selector, textPreview, componentName: 'Button', boundingBox: { x: 100, y, width: 200, height: 100 } });
const list = [el('com.app:id/save', 'Alles speichern', 100), el('android.widget.Button[1,2]', 'Speichern', 300)];
const screen = { width: 1000, height: 2000 };

test('phone target: id, exact text before partial text, clear error', () => {
  const byId = findPhoneTarget(list, '#save', screen);
  assert.ok('x' in byId && byId.x === 200 && byId.y === 150);
  const byText = findPhoneTarget(list, 'speichern', screen);
  assert.ok('x' in byText && byText.y === 350);
  assert.ok('rect' in byText && Math.abs(byText.rect.width - 0.2) < 1e-9);
  const partial = findPhoneTarget(list, 'alles', screen);
  assert.ok('x' in partial && partial.y === 150);
  assert.ok('error' in findPhoneTarget(list, 'Löschen', screen));
  assert.ok('error' in findPhoneTarget(list, '  ', screen));
});
