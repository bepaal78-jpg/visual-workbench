import type { AdbDeviceInfo, DomInspectContext } from '@visual-workbench/core';

/** Parse the output of `adb devices -l`. Tolerates daemon banner lines and CRLF. */
export function parseAdbDevicesOutput(output: string): AdbDeviceInfo[] {
  const devices: AdbDeviceInfo[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || line.startsWith('List of devices') || line.startsWith('adb server')) {
      continue;
    }
    // A phone announced twice in the WLAN has a space in its name: `adb-R5C-abc (2)._adb-tls-connect._tcp`.
    const [, serial, rest = ''] = /^(adb-.*?\._adb[\w-]*\._tcp\.?|\S+)(?:\s+(.*))?$/.exec(line) ?? [];
    if (!serial) continue;
    const stateTokens: string[] = [];
    const props: Record<string, string> = {};
    for (const token of rest.split(/\s+/).filter(Boolean)) {
      const m = /^([A-Za-z_]+):(\S+)$/.exec(token);
      if (m) {
        props[m[1]!] = m[2]!;
      } else if (Object.keys(props).length === 0) {
        stateTokens.push(token);
      }
    }
    const state = stateTokens.join(' ');
    if (!state) continue;
    const rawModel = props['model'] ?? props['device'] ?? props['product'] ?? '';
    devices.push({
      serial,
      model: rawModel ? rawModel.replace(/_/g, ' ') : serial,
      state: state.startsWith('no permissions') ? 'no permissions' : state,
    });
  }
  return devices;
}

/** Parse `adb shell wm size`. An "Override size" wins over the physical size. */
export function parseWmSizeOutput(output: string): { width: number; height: number } | null {
  let physical: { width: number; height: number } | null = null;
  let override: { width: number; height: number } | null = null;
  for (const line of output.split(/\r?\n/)) {
    const m = /(Physical|Override) size:\s*(\d+)\s*x\s*(\d+)/i.exec(line);
    if (!m) continue;
    const size = { width: Number(m[2]), height: Number(m[3]) };
    if (m[1]!.toLowerCase() === 'override') override = size;
    else physical = size;
  }
  return override ?? physical;
}

/** Out-of-range code points (a broken or hostile dump) stay as written instead of throwing. */
function codePoint(cp: number, raw: string): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
}

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex: string) => codePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec: string) => codePoint(parseInt(dec, 10), m))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export interface ParseUiAutomatorOptions {
  /** Drop structural nodes without text, description, resource-id or click ability. */
  onlyUseful?: boolean;
}

/** Parse `[x1,y1][x2,y2]` bounds. Returns null for malformed input. */
export function parseBounds(bounds: string): { x: number; y: number; width: number; height: number } | null {
  const m = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(bounds);
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  // Linear scan, no backtracking regex over long tags. Android writes name='value' when the value contains a ".
  const nameChar = (c: string): boolean => /[\w:.-]/.test(c);
  let from = 0;
  for (;;) {
    const eq = tag.indexOf('=', from);
    if (eq < 0) break;
    const quote = tag[eq + 1];
    if (quote !== '"' && quote !== "'") {
      from = eq + 1;
      continue;
    }
    const close = tag.indexOf(quote, eq + 2);
    if (close < 0) break;
    let start = eq;
    while (start > 0 && nameChar(tag[start - 1]!)) start--;
    if (start < eq) attrs[tag.slice(start, eq)] = decodeXmlEntities(tag.slice(eq + 2, close));
    from = close + 1;
  }
  return attrs;
}

/** Parse a `uiautomator dump` XML document into inspect contexts (one per `<node>`). */
export function parseUiAutomatorXml(xml: string, options: ParseUiAutomatorOptions = {}): DomInspectContext[] {
  const result: DomInspectContext[] = [];
  const nodeRe = /<node\b[^>]*?\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = nodeRe.exec(xml)) !== null) {
    const attrs = parseAttributes(match[0]);
    const box = parseBounds(attrs['bounds'] ?? '');
    if (!box) continue;
    const className = attrs['class'] ?? 'node';
    const resourceId = attrs['resource-id'] ?? '';
    const text = attrs['text'] ?? '';
    const desc = attrs['content-desc'] ?? '';
    const clickable = attrs['clickable'] === 'true';
    if (options.onlyUseful && !text && !desc && !resourceId && !clickable) continue;
    const shortClass = className.split('.').pop() || className;
    const computedStyles: Record<string, string> = {};
    for (const key of ['clickable', 'enabled', 'focusable', 'scrollable', 'checked', 'selected', 'package']) {
      if (attrs[key] !== undefined) computedStyles[key] = attrs[key]!;
    }
    if (desc) computedStyles['content-desc'] = desc;
    if (resourceId) computedStyles['resource-id'] = resourceId;
    const ctx: DomInspectContext = {
      selector: resourceId ? resourceId : `${className}[${box.x},${box.y}]`,
      tagName: className,
      componentName: shortClass,
      computedStyles,
      boundingBox: box,
    };
    const preview = text || desc;
    if (preview) ctx.textPreview = preview;
    result.push(ctx);
  }
  return result;
}

/** Translate a key name/number to something `adb shell input keyevent` accepts, or null if invalid. */
export function normalizeKeyCode(keyCode: string | number): string | null {
  if (typeof keyCode === 'number') {
    return Number.isInteger(keyCode) && keyCode >= 0 ? String(keyCode) : null;
  }
  const raw = keyCode.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return raw;
  const aliases: Record<string, string> = {
    back: 'KEYCODE_BACK',
    home: 'KEYCODE_HOME',
    recents: 'KEYCODE_APP_SWITCH',
    app_switch: 'KEYCODE_APP_SWITCH',
    enter: 'KEYCODE_ENTER',
    menu: 'KEYCODE_MENU',
    power: 'KEYCODE_POWER',
    delete: 'KEYCODE_DEL',
    backspace: 'KEYCODE_DEL',
    tab: 'KEYCODE_TAB',
    volume_up: 'KEYCODE_VOLUME_UP',
    volume_down: 'KEYCODE_VOLUME_DOWN',
  };
  const lower = raw.toLowerCase();
  if (aliases[lower]) return aliases[lower]!;
  if (!/^[A-Za-z0-9_]+$/.test(raw)) return null;
  const upper = raw.toUpperCase();
  return upper.startsWith('KEYCODE_') ? upper : `KEYCODE_${upper}`;
}

/** Escape text for `adb shell input text` (spaces -> %s, single-quote the whole argument). */
export function escapeInputText(text: string): string {
  return `'${text.replace(/ /g, '%s').replace(/'/g, `'\\''`)}'`;
}
