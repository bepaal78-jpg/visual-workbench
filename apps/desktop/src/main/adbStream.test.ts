import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ScrcpyStreamParser, type AdbStreamPacket } from './adbStream.js';

function header(ptsAndFlags: bigint, size: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeBigUInt64BE(ptsAndFlags, 0);
  b.writeUInt32BE(size, 8);
  return b;
}

describe('scrcpy stream parser', () => {
  it('parses dummy byte, codec, size meta, config merge and split packets', () => {
    const sizes: Array<{ width: number; height: number }> = [];
    const packets: AdbStreamPacket[] = [];
    const errors: string[] = [];
    const p = new ScrcpyStreamParser({ onSize: (s) => sizes.push(s), onPacket: (k) => packets.push(k), onError: (e) => errors.push(e) });

    const codec = Buffer.alloc(4);
    codec.writeUInt32BE(0x68323634, 0);
    const meta = Buffer.alloc(12);
    meta.writeUInt32BE(0x80000000, 0);
    meta.writeUInt32BE(1080, 4);
    meta.writeUInt32BE(2424, 8);
    const config = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f]);
    const key = Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3]);
    const delta = Buffer.from([0, 0, 0, 1, 0x41, 9]);
    const all = Buffer.concat([
      Buffer.from([0]),
      codec,
      meta,
      header(1n << 62n, config.length),
      config,
      header((1n << 61n) | 1000n, key.length),
      key,
      header(2000n, delta.length),
      delta,
    ]);
    // feed in awkward chunk sizes
    for (let i = 0; i < all.length; i += 5) p.push(all.subarray(i, i + 5));

    assert.deepEqual(errors, []);
    assert.deepEqual(sizes, [{ width: 1080, height: 2424 }]);
    assert.equal(packets.length, 2);
    assert.equal(packets[0]!.key, true);
    assert.equal(packets[0]!.pts, 1000);
    assert.deepEqual(Buffer.from(packets[0]!.data), Buffer.concat([config, key]));
    assert.equal(packets[1]!.key, false);
    assert.equal(packets[1]!.pts, 2000);
    assert.deepEqual(Buffer.from(packets[1]!.data), delta);
  });

  it('reports encoder failure (codec id 1)', () => {
    const errors: string[] = [];
    const p = new ScrcpyStreamParser({ onSize: () => {}, onPacket: () => {}, onError: (e) => errors.push(e) });
    p.push(Buffer.from([0, 0, 0, 0, 1]));
    assert.equal(errors.length, 1);
  });
});
