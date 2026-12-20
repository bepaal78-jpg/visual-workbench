import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_DESKTOP_PRESETS, BUILTIN_MOBILE_PRESETS } from './devices.js';

describe('devices presets', () => {
  it('provides built-in Android and iOS device presets', () => {
    assert.ok(BUILTIN_MOBILE_PRESETS.length >= 6);
    assert.ok(BUILTIN_MOBILE_PRESETS.some((p) => p.id === 'pixel-9'));
    assert.ok(BUILTIN_MOBILE_PRESETS.some((p) => p.id === 'iphone-16-pro'));
  });

  it('provides built-in desktop presets', () => {
    assert.ok(BUILTIN_DESKTOP_PRESETS.some((p) => p.id === 'fit'));
    assert.ok(BUILTIN_DESKTOP_PRESETS.some((p) => p.id === '1440x900'));
  });
});
