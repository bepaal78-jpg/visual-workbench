import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Helpers for "auf das Handy laden": live preview in the phone browser (adb reverse) and
 * installing a built APK. Pure functions, so they are unit-testable without a device.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);

/** Port of a PC-local URL (that the phone can only reach through `adb reverse`), else null. */
export function localPortOf(url: string): number | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!LOCAL_HOSTS.has(u.hostname)) return null;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/** The URL as the phone should open it (0.0.0.0 / ::1 → localhost, which `adb reverse` maps). */
export function deviceUrlFor(url: string): string {
  const u = new URL(url);
  if (u.hostname === '0.0.0.0' || u.hostname === '[::1]' || u.hostname === '::1') u.hostname = 'localhost';
  return u.toString();
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.dart_tool', '.gradle', '.idea', '.venv', 'venv', '__pycache__', 'intermediates', 'tmp']);

export interface ApkCandidate {
  path: string;
  mtimeMs: number;
  size: number;
}

/** Built APKs in a project, newest first (Flutter / Gradle / React Native output folders included). */
export function findApks(root: string, maxDepth = 8, limit = 20): ApkCandidate[] {
  const found: ApkCandidate[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length >= 200) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.apk')) {
        try {
          const st = statSync(full);
          found.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          /* vanished */
        }
      }
    }
  };
  walk(root, 0);
  // Prefer debug/release app builds over test APKs, then newest.
  const rank = (p: string) => (/androidTest|test-/i.test(p) ? 1 : 0);
  return found.sort((a, b) => rank(a.path) - rank(b.path) || b.mtimeMs - a.mtimeMs).slice(0, limit);
}

/** `package: name='com.x.y' versionCode=…` from `aapt dump badging`. */
export function parseBadgingPackage(output: string): string | null {
  return output.match(/^package: name='([^']+)'/m)?.[1] ?? null;
}

/** host:port for `adb connect` / `adb pair` (IPv4, hostname or [IPv6]). */
export function isAdbAddress(address: string): boolean {
  return /^(\[[0-9a-f:]+\]|[\w.-]+):\d{1,5}$/i.test(address.trim());
}

/** Extracts the host/IP part of an `IP:port` or `[IPv6]:port` ADB address. */
export function ipOfAdbAddress(address: string): string | null {
  const m = address.trim().match(/^(\[[0-9a-f:]+\]|[^:\s]+):\d{1,5}$/i);
  return m ? m[1]! : null;
}

/** Android 11+ Wireless Debugging QR payload (`WIFI:T:ADB;S:<service>;P:<password>;;`). */
export function formatAdbQrPayload(service: string, password: string): string {
  const clean = (v: string) => v.replace(/[;\\,:\r\n]/g, '').trim();
  return `WIFI:T:ADB;S:${clean(service)};P:${clean(password)};;`;
}

export interface MdnsService {
  name: string;
  type: string;
  address: string;
}

/** Parses `adb mdns services` output across platform-tools formats. */
export function parseMdnsServices(output: string): MdnsService[] {
  const results: MdnsService[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^list of discovered/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 3 && isAdbAddress(parts[parts.length - 1]!)) {
      const address = parts[parts.length - 1]!;
      const type = parts[parts.length - 2]!;
      const name = parts.slice(0, -2).join(' ');
      results.push({ name, type: type.replace(/\.$/, ''), address });
      continue;
    }
    if (parts.length === 2 && isAdbAddress(parts[1]!)) {
      const left = parts[0]!;
      const dot = left.indexOf('._');
      if (dot > 0) {
        results.push({ name: left.slice(0, dot), type: left.slice(dot + 1).replace(/\.$/, ''), address: parts[1]! });
      }
    }
  }
  return results;
}

/** The pairing service with this name (QR: only the phone that scanned our code); without a name the first one. */
export function pickPairingService(services: MdnsService[], expectedService?: string): MdnsService | null {
  const pairing = services.filter((s) => s.type.includes('_adb-tls-pairing._tcp'));
  if (expectedService) return pairing.find((s) => s.name.includes(expectedService)) ?? null;
  return pairing[0] ?? null;
}

/** Finds an `_adb-tls-connect._tcp` service, preferring the given IP (`strict`: only that IP). */
export function pickConnectService(services: MdnsService[], preferredIp?: string | null, strict = false): MdnsService | null {
  const connects = services.filter((s) => s.type.includes('_adb-tls-connect._tcp'));
  if (!connects.length) return null;
  if (preferredIp) {
    const sameIp = connects.find((s) => ipOfAdbAddress(s.address) === preferredIp);
    if (sameIp) return sameIp;
    if (strict) return null;
  }
  return connects[0]!;
}

/** What `adb install` refused, in plain words (null = not an answer from the phone, e.g. a dropped connection). */
export function installRefusal(message: string): string | null {
  const reasons: [RegExp, string][] = [
    [/UPDATE_INCOMPATIBLE|signatures do not match/i, 'Auf dem Handy ist eine anders signierte Version dieser App installiert – die einmal am Handy deinstallieren, dann nochmal drücken.'],
    [/VERSION_DOWNGRADE/i, 'Auf dem Handy ist schon eine neuere Version dieser App – die einmal am Handy deinstallieren, dann nochmal drücken.'],
    [/INSUFFICIENT_STORAGE/i, 'Auf dem Handy ist nicht genug Speicher frei.'],
    [/NO_MATCHING_ABIS/i, 'Diese APK ist für einen anderen Prozessortyp gebaut – die APK für alle Geräte (oder arm64) bauen.'],
    [/OLDER_SDK/i, 'Das Android auf dem Handy ist zu alt für diese App (minSdk).'],
    [/NO_CERTIFICATES/i, 'Die APK ist nicht signiert – einen Debug-Build oder eine signierte APK verwenden.'],
    [/USER_RESTRICTED|VERIFICATION_FAILURE|ABORTED|blocked/i, 'Das Handy hat die Installation blockiert – die Anfrage am Handy bestätigen. Bei Samsung: Einstellungen → Sicherheit → „Automatischer Blocker“ ausschalten.'],
  ];
  const known = reasons.find(([re]) => re.test(message))?.[1];
  if (known) return known;
  const code = message.match(/INSTALL_[A-Z_]+/)?.[0];
  return code ? `Das Handy hat die App abgelehnt (${code}).` : null;
}

/** Why pairing or connecting over WLAN failed, in plain words (unknown messages stay as they are). */
export function linkRefusal(message: string): string {
  if (/wrong password|unable to start pairing|protocol fault|connection was dropped/i.test(message)) {
    return 'Kopplung abgelehnt – am Handy „Gerät mit Kopplungscode koppeln“ neu öffnen und Adresse und Code von dort eingeben.';
  }
  if (/(cannot|failed to) connect to|timed out|\(100\d\d\)/i.test(message)) {
    return 'Handy nicht erreichbar – gleiches WLAN? „Drahtloses Debugging“ am Handy öffnen und die Adresse von dort nehmen (der Port ändert sich).';
  }
  return message;
}
