import type { DesktopPreset, DeviceProfile } from './types.js';

export const BUILTIN_MOBILE_PRESETS: DeviceProfile[] = [
  {
    id: 'pixel-9',
    name: 'Pixel 9',
    platform: 'android',
    // 1080×2424 px panel ÷ 2.625 = 411.4×923.4 CSS px (Chrome reports 412×923).
    width: 412,
    height: 923,
    dpr: 2.625,
    userAgent:
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
    hasNotch: true,
    // Status bar height around the punch-hole camera, gesture bar at the bottom.
    safeAreaTop: 52,
    safeAreaBottom: 24,
  },
  {
    id: 'galaxy-s24-ultra',
    name: 'Samsung Galaxy S24 Ultra',
    platform: 'android',
    // Default resolution FHD+ 1080×2340 px ÷ 2.8125 = 384×832 CSS px.
    width: 384,
    height: 832,
    dpr: 2.8125,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
    hasNotch: true,
    safeAreaTop: 40,
    safeAreaBottom: 24,
  },
  {
    id: 'iphone-16-pro',
    name: 'iPhone 16 Pro',
    platform: 'ios',
    // 1206×2622 px ÷ 3 = 402×874 pt; insets 62 (Dynamic Island) / 34 (home indicator).
    width: 402,
    height: 874,
    dpr: 3,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
    hasDynamicIsland: true,
    safeAreaTop: 62,
    safeAreaBottom: 34,
  },
  {
    id: 'iphone-se',
    name: 'iPhone SE (Compact)',
    platform: 'ios',
    width: 375,
    height: 667,
    dpr: 2,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    safeAreaTop: 20,
    safeAreaBottom: 0,
  },
  {
    id: 'foldable-open',
    name: 'Foldable (Unfolded)',
    platform: 'foldable',
    width: 717,
    height: 842,
    dpr: 2.6,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel Fold) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
    safeAreaTop: 24,
    safeAreaBottom: 16,
  },
  {
    id: 'tablet-ipad',
    name: 'Tablet (11" Standard)',
    platform: 'tablet',
    width: 820,
    height: 1180,
    dpr: 2,
    userAgent:
      'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
    safeAreaTop: 24,
    safeAreaBottom: 20,
  },
];

export const BUILTIN_DESKTOP_PRESETS: DesktopPreset[] = [
  { id: 'fit', name: 'Fit Panel', width: 0, height: 0 },
  // 16:9 – most monitors and laptops
  { id: '1280x720', name: 'Laptop HD', width: 1280, height: 720, format: '16:9', group: 'Monitor 16:9' },
  { id: '1366x768', name: 'Laptop', width: 1366, height: 768, format: '16:9', group: 'Monitor 16:9' },
  { id: '1536x864', name: 'Laptop 125 %', width: 1536, height: 864, format: '16:9', group: 'Monitor 16:9' },
  { id: '1920x1080', name: 'Full HD', width: 1920, height: 1080, format: '16:9', group: 'Monitor 16:9' },
  { id: '2560x1440', name: 'QHD', width: 2560, height: 1440, format: '16:9', group: 'Monitor 16:9' },
  // 16:10 – many laptops, MacBooks
  { id: '1280x800', name: 'Laptop', width: 1280, height: 800, format: '16:10', group: 'Laptop 16:10' },
  { id: '1440x900', name: 'Desktop / MacBook Air', width: 1440, height: 900, format: '16:10', group: 'Laptop 16:10' },
  { id: '1680x1050', name: 'Laptop groß', width: 1680, height: 1050, format: '16:10', group: 'Laptop 16:10' },
  { id: '1920x1200', name: 'WUXGA', width: 1920, height: 1200, format: '16:10', group: 'Laptop 16:10' },
  // 21:9 and wider
  { id: '2560x1080', name: 'Ultrawide', width: 2560, height: 1080, format: '21:9', group: 'Ultrawide' },
  { id: '3440x1440', name: 'Ultrawide QHD', width: 3440, height: 1440, format: '21:9', group: 'Ultrawide' },
  { id: '3840x1080', name: 'Super-Ultrawide', width: 3840, height: 1080, format: '32:9', group: 'Ultrawide' },
  // Tablets (CSS viewport sizes)
  { id: 'ipad-landscape', name: 'iPad 11" quer', width: 1180, height: 820, format: 'Tablet', group: 'Tablet' },
  { id: 'ipad-portrait', name: 'iPad 11" hoch', width: 820, height: 1180, format: 'Tablet', group: 'Tablet' },
  { id: 'ipad-pro-landscape', name: 'iPad Pro 13" quer', width: 1376, height: 1032, format: 'Tablet', group: 'Tablet' },
  { id: 'ipad-pro-portrait', name: 'iPad Pro 13" hoch', width: 1032, height: 1376, format: 'Tablet', group: 'Tablet' },
  { id: 'ipad-mini-portrait', name: 'iPad mini hoch', width: 744, height: 1133, format: 'Tablet', group: 'Tablet' },
  // Classic
  { id: '1024x768', name: 'Klein (4:3)', width: 1024, height: 768, format: '4:3', group: 'Sonstige' },
];
