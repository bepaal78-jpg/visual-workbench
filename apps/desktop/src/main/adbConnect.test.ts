import assert from 'node:assert/strict';
import test from 'node:test';
import type { AdbDeviceInfo } from '@visual-workbench/core';
import { adbInputChunks } from './adbCli.js';
import { PhoneConnector, findPhone, type SavedPhone } from './adbConnect.js';
import { installRefusal, linkRefusal, type MdnsService } from './adbDeploy.js';

type State = AdbDeviceInfo['state'];
const phone = (serial: string, state: State = 'device', model = 'Pixel'): AdbDeviceInfo => ({ serial, state, model }) as AdbDeviceInfo;
const connectSvc = (address: string, name = 'adb-R1-x'): MdnsService => ({ name, type: '_adb-tls-connect._tcp', address });
const pairSvc = (address: string, name: string): MdnsService => ({ name, type: '_adb-tls-pairing._tcp', address });

/** Fake WLAN: `reachable` addresses connect; `later` runs before every device list. */
function world(over: { devices?: AdbDeviceInfo[]; services?: MdnsService[]; reachable?: Record<string, State>; saved?: SavedPhone; authFails?: boolean } = {}) {
  let clock = 0;
  const w = {
    devices: over.devices ?? [],
    services: over.services ?? [],
    reachable: over.reachable ?? {},
    saved: over.saved ?? null,
    selected: null as string | null,
    calls: [] as string[],
    tick: (() => undefined) as () => void,
    clock: () => clock,
  };
  const connector = new PhoneConnector({
    adb: {
      connect: async (address) => {
        w.calls.push(`connect ${address}`);
        const state = w.reachable[address];
        if (!state) throw new Error(`failed to connect to ${address}`);
        if (!w.devices.some((d) => d.serial === address)) w.devices.push(phone(address, state));
        if (over.authFails) throw new Error(`failed to authenticate to ${address}`);
        return `connected to ${address}`;
      },
      disconnect: async (address) => {
        w.calls.push(`disconnect ${address}`);
        w.devices = w.devices.filter((d) => d.serial !== address);
      },
      pair: async (address, code) => {
        w.calls.push(`pair ${address} ${code}`);
        return 'Successfully paired';
      },
      mdnsServices: async () => w.services,
    },
    refresh: async () => {
      w.tick();
      return [...w.devices];
    },
    saved: () => w.saved,
    save: (p) => {
      w.saved = p;
    },
    select: (s) => {
      w.selected = s;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  return { w, connector };
}

test('manual: connects, selects and remembers exactly this phone', async () => {
  const { w, connector } = world({ devices: [phone('10.0.0.9:4000')], reachable: { '10.0.0.5:5555': 'device' } });
  const res = await connector.manual({ address: ' 10.0.0.5:5555 ' });
  assert.equal(res.ok, true);
  assert.equal(w.selected, '10.0.0.5:5555');
  assert.equal(w.saved?.address, '10.0.0.5:5555');
});

test('waits for the "Allow" tap and then counts as connected', async () => {
  const { w, connector } = world({ reachable: { '10.0.0.5:5555': 'unauthorized' }, authFails: true });
  w.tick = () => {
    if (w.clock() > 20_000) w.devices = w.devices.map((d) => ({ ...d, state: 'device' as State }));
  };
  const res = await connector.manual({ address: '10.0.0.5:5555' });
  assert.equal(res.ok, true);
  assert.ok(w.clock() > 20_000);
});

test('never confirmed: says what to tap and stays connected for later', async () => {
  const { w, connector } = world({ reachable: { '10.0.0.5:5555': 'unauthorized' } });
  const res = await connector.manual({ address: '10.0.0.5:5555' });
  assert.equal(res.ok, false);
  assert.match(res.detail, /Zulassen/);
  assert.equal(w.selected, null);
  assert.ok(!w.calls.some((c) => c.startsWith('disconnect')));
});

test('another phone never stands in for the wanted one', async () => {
  const { w, connector } = world({ devices: [phone('10.0.0.9:4000')], reachable: { '10.0.0.5:5555': 'offline' } });
  const res = await connector.manual({ address: '10.0.0.5:5555' });
  assert.equal(res.ok, false);
  assert.equal(w.selected, null);
});

test('a dead (offline) entry is dropped before connecting again', async () => {
  const { w, connector } = world({ devices: [phone('10.0.0.5:5555', 'offline')], reachable: { '10.0.0.5:5555': 'device' }, saved: { address: '10.0.0.5:5555' } });
  const res = await connector.reconnect(0);
  assert.equal(res.ok, true);
  assert.deepEqual(w.calls, ['disconnect 10.0.0.5:5555', 'connect 10.0.0.5:5555']);
});

test('reconnect finds the new port after sleep; without any phone it says so', async () => {
  const { w, connector } = world({ saved: { address: '10.0.0.5:4000' }, services: [connectSvc('10.0.0.5:4777')], reachable: { '10.0.0.5:4777': 'device' } });
  assert.equal((await connector.reconnect(0)).ok, true);
  assert.equal(w.saved?.address, '10.0.0.5:4777');
  const none = world();
  const res = await none.connector.reconnect(0);
  assert.equal(res.ok, false);
  assert.match(res.detail, /QR-Code/);
});

test('QR: waits for the own code, pairs once, connects when the phone announces itself', async () => {
  const { w, connector } = world({ services: [pairSvc('10.0.0.7:4100', 'studio-other'), connectSvc('10.0.0.9:4000', 'adb-R9-y')], reachable: { '10.0.0.5:4777': 'device' } });
  assert.equal((await connector.qrPair('wb-abc', 'secret12')).pending, true);
  assert.equal(w.calls.length, 0);
  w.services.push(pairSvc('10.0.0.5:4200', 'wb-abc'));
  const early = await connector.qrPair('wb-abc', 'secret12');
  assert.equal(early.ok, false);
  assert.match(early.detail, /Gekoppelt/);
  w.services = [connectSvc('10.0.0.5:4777')];
  assert.equal((await connector.qrPair('wb-abc', 'secret12')).ok, true);
  assert.equal(w.calls.filter((c) => c.startsWith('pair')).length, 1);
  assert.equal(w.selected, '10.0.0.5:4777');
});

test('manual with pairing address and code only finds the connect port itself', async () => {
  const { w, connector } = world({ services: [connectSvc('10.0.0.5:4777')], reachable: { '10.0.0.5:4777': 'device' } });
  const res = await connector.manual({ pairAddress: '10.0.0.5:4200', pairCode: '123456' });
  assert.equal(res.ok, true);
  assert.deepEqual(w.calls, ['pair 10.0.0.5:4200 123456', 'connect 10.0.0.5:4777']);
  assert.match((await connector.manual({ pairAddress: '10.0.0.5:4200' })).detail, /Kopplungscode/);
  assert.equal((await connector.manual({})).ok, false);
});

test('manual with an old port uses the one the same phone announces, not another phone', async () => {
  const { connector } = world({ services: [connectSvc('10.0.0.9:1', 'adb-R9-y'), connectSvc('10.0.0.5:4777')], reachable: { '10.0.0.5:4777': 'device', '10.0.0.9:1': 'device' } });
  assert.equal((await connector.manual({ address: '10.0.0.5:4000' })).address, '10.0.0.5:4777');
  const other = world({ services: [connectSvc('10.0.0.9:1', 'adb-R9-y')], reachable: { '10.0.0.9:1': 'device' } });
  await assert.rejects(other.connector.manual({ address: '10.0.0.5:4000' }), /failed to connect/);
});

test('findPhone matches an mDNS entry, also a duplicate name', () => {
  const list = [phone('adb-R1-x (2)._adb-tls-connect._tcp')];
  assert.ok(findPhone(list, '10.0.0.5:1', 'adb-R1-x (2)'));
  assert.equal(findPhone(list, '10.0.0.5:1', 'adb-R1-x'), undefined);
});

test('installRefusal: answers of the phone in plain words, connection errors stay retryable', () => {
  assert.match(installRefusal('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: x]')!, /anders signiert/);
  assert.match(installRefusal('Failure [INSTALL_FAILED_VERSION_DOWNGRADE]')!, /neuere Version/);
  assert.match(installRefusal('Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]')!, /bestätigen/);
  assert.match(installRefusal('Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES]')!, /nicht signiert/);
  assert.match(installRefusal('Failure [INSTALL_FAILED_DEXOPT]')!, /INSTALL_FAILED_DEXOPT/);
  assert.equal(installRefusal("adb: device '10.0.0.5:5555' not found"), null);
});

test('linkRefusal: real adb messages in plain words, others unchanged', () => {
  assert.match(linkRefusal("error: protocol fault (couldn't read status message): No error"), /Kopplung abgelehnt/);
  assert.match(linkRefusal('Failed: Wrong password or connection was dropped.'), /Kopplung abgelehnt/);
  assert.match(linkRefusal('cannot connect to 10.0.0.5:5999: refused (10061)'), /nicht erreichbar/);
  assert.match(linkRefusal('failed to connect to 10.0.0.5:4000'), /nicht erreichbar/);
  assert.equal(linkRefusal('Kopplungscode muss 6 Ziffern haben'), 'Kopplungscode muss 6 Ziffern haben');
});

test('adbInputChunks: umlauts as dead keys, "%s" stays literal, untypable characters are reported', () => {
  assert.deepEqual(adbInputChunks('Käse Öl ß'), ['K\u0308ase%s\u0308Ol%sß']);
  assert.deepEqual(adbInputChunks('100%sicher 5% ok'), ['100\\%', 'sicher%s5\\%%sok']);
  assert.deepEqual(adbInputChunks('„a“ – b…'), ['\\"a\\"%s-%sb...']);
  assert.deepEqual(adbInputChunks(''), []);
  assert.throws(() => adbInputChunks('5 € 😀 €'), /nicht tippen: € 😀$/);
});
