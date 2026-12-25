import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

/** Reads one file out of a ZIP/APK without loading the archive (null = not in there). */
function readZipEntry(file: string, wanted: string): Buffer | null {
  const fd = openSync(file, 'r');
  try {
    const read = (pos: number, len: number): Buffer => {
      const buf = Buffer.alloc(len);
      return buf.subarray(0, readSync(fd, buf, 0, len, pos));
    };
    const { size } = fstatSync(fd);
    const tailLen = Math.min(size, 65_557);
    const tail = read(size - tailLen, tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) return null;
    const dir = read(tail.readUInt32LE(eocd + 16), tail.readUInt32LE(eocd + 12));
    for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50; ) {
      const nameLen = dir.readUInt16LE(p + 28);
      if (dir.toString('utf8', p + 46, p + 46 + nameLen) === wanted) {
        const method = dir.readUInt16LE(p + 10);
        const packed = dir.readUInt32LE(p + 20);
        const local = dir.readUInt32LE(p + 42);
        const head = read(local, 30);
        const data = read(local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), packed);
        return method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: 32 * 1024 * 1024 }) : null;
      }
      p += 46 + nameLen + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** One string of a binary XML string pool (UTF-8 or UTF-16). */
function poolString(xml: Buffer, pool: number, index: number): string | null {
  const count = xml.readUInt32LE(pool + 8);
  if (index >= count) return null;
  const utf8 = (xml.readUInt32LE(pool + 16) & 0x100) !== 0;
  let p = pool + xml.readUInt32LE(pool + 20) + xml.readUInt32LE(pool + xml.readUInt16LE(pool + 2) + index * 4);
  if (utf8) {
    if (xml[p++]! & 0x80) p++; // length in UTF-16 units
    let len = xml[p++]!;
    if (len & 0x80) len = ((len & 0x7f) << 8) | xml[p++]!;
    return xml.toString('utf8', p, p + len);
  }
  let len = xml.readUInt16LE(p);
  p += 2;
  if (len & 0x8000) {
    len = ((len & 0x7fff) << 16) | xml.readUInt16LE(p);
    p += 2;
  }
  return xml.toString('utf16le', p, p + len * 2);
}

/** `package` of a compiled AndroidManifest.xml. */
export function manifestPackage(xml: Buffer): string | null {
  let pool = -1;
  for (let p = xml.readUInt16LE(2); p + 8 <= xml.length; ) {
    const type = xml.readUInt16LE(p);
    const size = xml.readUInt32LE(p + 4);
    if (size < 8) return null;
    if (type === 0x0001) pool = p;
    if (type === 0x0102 && pool >= 0) {
      // The first element is <manifest>.
      const ext = p + xml.readUInt16LE(p + 2);
      const attrs = ext + xml.readUInt16LE(ext + 8);
      const step = xml.readUInt16LE(ext + 10);
      const n = xml.readUInt16LE(ext + 12);
      for (let i = 0; i < n; i++) {
        const a = attrs + i * step;
        const raw = xml.readUInt32LE(a + 8);
        if (poolString(xml, pool, xml.readUInt32LE(a + 4)) === 'package') return poolString(xml, pool, raw === 0xffffffff ? xml.readUInt32LE(a + 16) : raw);
      }
      return null;
    }
    p += size;
  }
  return null;
}

/** Package name of an APK, read straight from the file – no Android SDK needed. */
export function readApkPackage(apkPath: string): string | null {
  try {
    const xml = readZipEntry(apkPath, 'AndroidManifest.xml');
    const pkg = xml ? manifestPackage(xml) : null;
    return pkg && /^[\w.]+$/.test(pkg) ? pkg : null;
  } catch {
    return null;
  }
}
