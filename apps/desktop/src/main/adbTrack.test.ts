import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdbCli } from './adbCli.js';

describe('adb device tracking', () => {
  it('reports device changes from track-devices and restarts after adb exits', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-adb-'));
    const fake = path.join(dir, 'fake-adb.js');
    writeFileSync(fake, "process.stdout.write('0016emulator-5554\\tdevice\\n'); setTimeout(() => process.exit(0), 50);");
    const adb = new AdbCli(process.execPath, [fake]);
    let calls = 0;
    const stop = adb.trackDevices(() => calls++);
    // First run: change event; it exits within 5 s, so the restart waits 2 s, then a second event.
    const deadline = Date.now() + 10_000;
    while (calls < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    stop();
    assert.ok(calls >= 2, `expected change + restart events, got ${calls}`);
  });

  it('asks device details once per serial', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-adb-'));
    const fake = path.join(dir, 'fake-adb.js');
    const counter = path.join(dir, 'n');
    writeFileSync(
      fake,
      `const fs=require('fs');const a=process.argv.slice(2);
       if(a[0]==='devices'){process.stdout.write('List of devices attached\\nabc123 device product:x model:Pixel_8 device:y\\n');}
       else{fs.appendFileSync(${JSON.stringify(counter)},'x');process.stdout.write('14\\nPhysical size: 1080x2400\\n');}`,
    );
    const adb = new AdbCli(process.execPath, [fake]);
    const [d] = await adb.listDevices();
    await adb.listDevices();
    assert.equal(d?.androidVersion, '14');
    assert.equal(d?.screenWidth, 1080);
    assert.equal((await import('node:fs')).readFileSync(counter, 'utf8').length, 1);
  });
});
