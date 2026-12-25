import type { AdbDeviceInfo } from '@visual-workbench/core';
import { ipOfAdbAddress, isAdbAddress, pickConnectService, pickPairingService, type MdnsService } from './adbDeploy.js';

/** The adb calls needed to pair and connect a phone over WLAN. */
export interface AdbLink {
  connect(address: string): Promise<string>;
  disconnect(address: string): Promise<void>;
  pair(address: string, code: string, allowQrPassword?: boolean): Promise<string>;
  mdnsServices(): Promise<MdnsService[]>;
}

export interface SavedPhone {
  address: string;
  serial?: string;
  model?: string;
}

export interface PhoneConnectResult {
  ok: boolean;
  detail: string;
  serial?: string;
  address?: string;
  model?: string;
  /** Nothing found yet – ask again shortly. */
  pending?: boolean;
}

export interface PhoneConnectorDeps {
  adb: AdbLink;
  /** Fresh device list (also updates the UI). */
  refresh(): Promise<AdbDeviceInfo[]>;
  saved(): SavedPhone | null;
  save(phone: SavedPhone): void;
  /** Makes the phone the selected one. */
  select(serial: string): void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How long a fresh connection may take until adb reports the phone as ready. */
const READY_MS = 6_000;
/** How long the user has to tap "Allow" on the phone. */
const CONFIRM_MS = 45_000;
/** Android publishes the connect service a moment after pairing. */
const PAIR_PUBLISH_MS = 12_000;

/** What the user has to do on the phone when it waits for the debugging confirmation. */
export function confirmHint(device: Pick<AdbDeviceInfo, 'model' | 'serial'>): string {
  return `${device.model || device.serial}: am Handy die USB-Debugging-Anfrage „Zulassen“ tippen.`;
}

/** The list entry of exactly this phone: its address, or the mDNS name that belongs to the address. */
export function findPhone(devices: AdbDeviceInfo[], address: string, mdnsName?: string | null): AdbDeviceInfo | undefined {
  return devices.find((d) => d.serial === address) ?? (mdnsName ? devices.find((d) => d.serial.startsWith(`${mdnsName}._adb`)) : undefined);
}

/**
 * Connects phones over WLAN debugging. A connection only counts when adb lists that very phone as ready –
 * "connected to …" alone also appears for phones that still wait for "Allow" or are gone already.
 */
export class PhoneConnector {
  /** The last QR session that was paired: a later attempt only has to connect. */
  private paired: { password: string; ip: string | null } | null = null;

  constructor(private readonly deps: PhoneConnectorDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  /** `confirmMs`: how long to wait for the "Allow" tap on the phone (0 = report it right away). */
  private async link(address: string, prefix: string, mdnsName: string | null = null, confirmMs = CONFIRM_MS): Promise<PhoneConnectResult> {
    const { adb, refresh } = this.deps;
    const list = () => refresh().catch(() => [] as AdbDeviceInfo[]);
    const before = findPhone(await list(), address);
    // adb answers "already connected" for a dead entry and never repairs it: drop it first.
    if (before && before.state !== 'device' && before.state !== 'unauthorized') await adb.disconnect(address).catch(() => undefined);
    try {
      await adb.connect(address);
    } catch (err) {
      // "failed to authenticate" = reachable, but the phone still asks for permission.
      if (!/failed to authenticate/i.test((err as Error).message)) throw err;
    }
    const start = this.now();
    let name = mdnsName;
    let device: AdbDeviceInfo | undefined;
    for (;;) {
      device = findPhone(await list(), address, name);
      if (device?.state === 'device') {
        this.deps.select(device.serial);
        this.deps.save({ address, serial: device.serial, model: device.model });
        return { ok: true, serial: device.serial, address, model: device.model, detail: `${prefix}: ${device.model || device.serial}` };
      }
      const waited = this.now() - start;
      if (waited >= (device?.state === 'unauthorized' ? Math.max(READY_MS, confirmMs) : READY_MS)) break;
      if (!device && !name) name = (await adb.mdnsServices()).find((s) => s.address === address && s.type.includes('_adb-tls-connect'))?.name ?? null;
      await this.sleep(400);
    }
    if (device?.state === 'unauthorized') {
      this.deps.save({ address });
      return { ok: false, address, detail: confirmHint(device) };
    }
    await adb.disconnect(address).catch(() => undefined);
    await list();
    return { ok: false, address, detail: `${address} antwortet nicht – am Handy „Drahtloses Debugging“ aus- und wieder einschalten.` };
  }

  /** Saved phone first, then whatever Android announces in the WLAN (the port changes after sleep). */
  async reconnect(confirmMs = CONFIRM_MS): Promise<PhoneConnectResult> {
    const saved = this.deps.saved();
    if (saved) {
      const res = await this.link(saved.address, 'Erneut verbunden', null, confirmMs).catch(() => null);
      if (res && (res.ok || res.detail.includes('Zulassen'))) return res;
    }
    const svc = pickConnectService(await this.deps.adb.mdnsServices(), saved ? ipOfAdbAddress(saved.address) : null);
    if (svc && svc.address !== saved?.address) return this.link(svc.address, 'Per WLAN gefunden & verbunden', svc.name, confirmMs);
    return {
      ok: false,
      detail: saved
        ? `Gespeichertes Handy (${saved.model || saved.address}) nicht erreichbar – Drahtloses Debugging am Handy aktiv?`
        : 'Kein gespeichertes WLAN-Handy gefunden – bitte per QR-Code koppeln.',
    };
  }

  async scan(): Promise<PhoneConnectResult> {
    const saved = this.deps.saved();
    const svc = pickConnectService(await this.deps.adb.mdnsServices(), saved ? ipOfAdbAddress(saved.address) : null);
    if (!svc) return { ok: false, pending: true, detail: 'Kein WLAN-Handy im Netzwerk gefunden.' };
    return this.link(svc.address, 'Per WLAN verbunden', svc.name);
  }

  /** Waits until the phone with this IP announces its connect service. */
  private async announced(ip: string | null, waitMs = PAIR_PUBLISH_MS): Promise<MdnsService | null> {
    const until = this.now() + waitMs;
    for (;;) {
      const svc = ip ? pickConnectService(await this.deps.adb.mdnsServices(), ip, true) : null;
      if (svc || !ip || this.now() >= until) return svc;
      await this.sleep(700);
    }
  }

  /** One attempt of the QR dialog (called repeatedly until the phone scanned the code). */
  async qrPair(service: string, password: string): Promise<PhoneConnectResult> {
    if (password.length < 4) return { ok: false, detail: 'QR-Passwort fehlt.' };
    if (this.paired?.password !== password) {
      const svc = pickPairingService(await this.deps.adb.mdnsServices(), service || undefined);
      if (!svc) return { ok: false, pending: true, detail: 'Warte auf QR-Scan…' };
      await this.deps.adb.pair(svc.address, password, true);
      this.paired = { password, ip: ipOfAdbAddress(svc.address) };
    }
    const found = await this.announced(this.paired?.ip ?? null);
    if (found) return this.link(found.address, 'Per QR-Code gekoppelt & verbunden', found.name);
    return { ok: false, detail: 'Gekoppelt – warte auf die Verbindung. Am Handy „Drahtloses Debugging“ geöffnet lassen.' };
  }

  /** Typed in by hand. With a code, the connect address may be left out: it is found after pairing. */
  async manual(input: { address?: string; pairAddress?: string; pairCode?: string }): Promise<PhoneConnectResult> {
    const address = (input.address ?? '').trim();
    const pairAddress = (input.pairAddress ?? '').trim();
    const pairCode = (input.pairCode ?? '').trim();
    if (address && !isAdbAddress(address)) return { ok: false, detail: 'Adresse im Format IP:Port eingeben (steht unter „Drahtloses Debugging“).' };
    if (pairAddress && !isAdbAddress(pairAddress)) return { ok: false, detail: 'Kopplungs-Adresse im Format IP:Port eingeben.' };
    if (pairAddress && !pairCode) return { ok: false, detail: 'Kopplungscode fehlt (6 Ziffern, stehen am Handy unter der Kopplungs-Adresse).' };
    const target = pairAddress || address;
    if (!target) return { ok: false, detail: 'Adresse im Format IP:Port eingeben (steht unter „Drahtloses Debugging“).' };
    if (pairCode) {
      await this.deps.adb.pair(target, pairCode);
      const found = await this.announced(ipOfAdbAddress(target), address && address !== target ? 2_000 : PAIR_PUBLISH_MS);
      if (found) return this.link(found.address, 'Per WLAN verbunden', found.name);
      if (!address || address === target) {
        return { ok: false, detail: 'Gekoppelt. Jetzt oben die IP:Port von der Seite „Drahtloses Debugging“ eintragen und verbinden.' };
      }
    }
    try {
      return await this.link(address, 'Per WLAN verbunden');
    } catch (err) {
      // Old port: the same phone may announce a new one.
      const svc = await this.announced(ipOfAdbAddress(address), 0);
      if (svc && svc.address !== address) return this.link(svc.address, 'Per WLAN verbunden', svc.name);
      throw err;
    }
  }
}
