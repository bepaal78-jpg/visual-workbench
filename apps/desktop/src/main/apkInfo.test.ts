import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readApkPackage } from './apkInfo.js';

/** A real, tiny APK linked with aapt2 (package com.acme.wbtest, one launcher activity, no code). */
const APK =
  'UEsDBAAAAAAIAAAAIQD3ReULlwIAAEQHAAATAAAAQW5kcm9pZE1hbmlmZXN0LnhtbJVUy24TQRCs8drxkviNQxzHICRyQmQNEiDECRJAIAUOPCUOSMZObMt2YtlLSG58AuLEZ3DixEdwRnwDvwA1vbPeydqLYFblnanurunp6bUDF/eygEIDuTRwHtH4aM0LRJ24Qtwh3hDHxCfiK/GTqCigQWwSN4kHxGtiSHwmvhPVFOAR20SH+Eb8IH4RcIDrRI/IYIgW3mKPbyCNA65GXAFZ9DifYgeH6Ajj8vcYY64n8DnvkMvTu8+oZ1wN8JLshDF9+hzQuoKjU0ykFbc8me1bonaLli5XfoJuGW3ORsylz7z3ErzW/8ErzCg6t4Nr8HCVsxRnN6QSr7CNi3hO+5Q5AUv0bnMW7uTO1keEjxOJatHW4V6H5HStqjHG43rMx8Pduej6nK+usi+Z+hIZ7e/hMRUesYZgln+Pa9OuV125xRMyu4x9wdgdPMR9PJW7CfIaMjbwj84ZjweKpspBTrqGHt6zo/xZtS6zk3w+Y9xGk8+Ufj1aR9Jf3lzGgV5TshjwPRGl5lw986fOtoV9uWdf7lfnOpKIPvkwkywVdZYD/nbltmtyTn2mfTnRiDf9TnQ6CZ3yPzFRV7v0mEoeW4TuQ+CDcqXPFJRyiBxR0u+UUhtEgxgTk4xSUwK01sQf+M1R5Puc7lPyXyxej5r0W5UnDob2yxi7y49MGW6JWJb84CwbzrX8LhnujPRF4Ldi7Ot8rxpu1XD1WKyeb1hc0eS7K99XlG/D5Juy8k1bcTXDZS3ugv5aTU3iWuEejsWfXbCHHjlzhlxYz2iPCiyttKVVWKCl5N8r0CoZzrG09Ftrbca01oxWOLTPrZhP3vio2H5ls1/ZqkU8bpFeNUGvYvQqCXrVBH4tgS9YfPwunFg/h32rEvr8D1BLAwQAAAAAAAAAACEAC1A2EygAAAAoAAAADgAAAHJlc291cmNlcy5hcnNjAgAMACgAAAAAAAAAAQAcABwAAAAAAAAAAAAAAAABAAAcAAAAAAAAAFBLAQIAAAAAAAAIAAAAIQD3ReULlwIAAEQHAAATAAAAAAAAAAAAAAAAAAAAAABBbmRyb2lkTWFuaWZlc3QueG1sUEsBAgAAAAAAAAAAAAAhAAtQNhMoAAAAKAAAAA4AAAAAAAAAAAAAAAAAyAIAAHJlc291cmNlcy5hcnNjUEsFBgAAAAACAAIAfQAAABwDAAAAAA==';

test('readApkPackage reads the package name from a real APK, without the Android SDK', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-apk-'));
  try {
    const good = path.join(dir, 'app.apk');
    writeFileSync(good, Buffer.from(APK, 'base64'));
    assert.equal(readApkPackage(good), 'com.acme.wbtest');
    const bad = path.join(dir, 'bad.apk');
    writeFileSync(bad, 'PK not really');
    assert.equal(readApkPackage(bad), null);
    writeFileSync(bad, Buffer.from(APK, 'base64').subarray(0, 500));
    assert.equal(readApkPackage(bad), null);
    assert.equal(readApkPackage(path.join(dir, 'missing.apk')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
