import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const electron = createRequire(import.meta.url)('electron');
const { app, BrowserWindow } = electron;

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(rootDir, 'apps', 'desktop', 'build');
const publicDir = path.join(rootDir, 'apps', 'desktop', 'src', 'renderer', 'public');
const svgPath = path.join(buildDir, 'icon.svg');

function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const entries = [];
  let offset = 6 + count * 16;
  for (const { size, buf } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += buf.length;
  }
  return Buffer.concat([header, ...entries, ...pngBuffers.map((p) => p.buf)]);
}

async function main() {
  await app.whenReady();
  const svg = readFileSync(svgPath, 'utf8');
  mkdirSync(publicDir, { recursive: true });
  writeFileSync(path.join(publicDir, 'icon.svg'), svg, 'utf8');

  const win = new BrowserWindow({ width: 512, height: 512, show: false });
  await win.loadURL('about:blank');

  const sizes = [512, 256, 128, 64, 48, 32, 16];
  const svgBase64 = Buffer.from(svg, 'utf8').toString('base64');
  const dataUrls = await win.webContents.executeJavaScript(`
    (async () => {
      const img = new Image();
      img.src = "data:image/svg+xml;base64,${svgBase64}";
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
      const out = {};
      for (const size of ${JSON.stringify(sizes)}) {
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const ctx = c.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, size, size);
        out[size] = c.toDataURL('image/png');
      }
      return out;
    })()
  `);
  win.destroy();

  const rendered = sizes.map((size) => ({
    size,
    buf: Buffer.from(dataUrls[size].replace(/^data:image\/png;base64,/, ''), 'base64'),
  }));

  const png512 = rendered.find((r) => r.size === 512);
  writeFileSync(path.join(buildDir, 'icon.png'), png512.buf);
  const icoSizes = rendered.filter((r) => r.size <= 256);
  writeFileSync(path.join(buildDir, 'icon.ico'), buildIco(icoSizes));
  console.log('Generated icon.png and icon.ico cleanly.');
  app.quit();
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
