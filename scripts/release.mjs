// Publishes a new Workbench version to your own server(s); every installed Workbench (PC, laptop)
// downloads it in the background and runs it after its next restart.
//
//   npm run release                 patch +1 (0.1.0 → 0.1.1)
//   npm run release -- --minor      minor +1
//   npm run release -- --skip-tests
//   npm run release -- --no-bump    ship the version already in package.json
//   npm run release -- --github     also attach the update package to the GitHub release v<version>
//                                   (needs gh; the release must exist) – public installs update from there
//   npm run release -- --out <dir>  keep a copy of the update package + latest.json in <dir>
//   npm run release -- --no-servers skip the SSH servers
//
// Builds on THIS device (never on the server), packs only the app code (~1 MB), uploads it via the
// SSH connections of T3 desktop to ~/.t3-workbench/releases/ and updates latest.json there.
// dist-app is not touched, so a running Workbench may stay open.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const pkgPath = path.join(root, 'package.json');

const run = (cmd, a) => {
  const r = spawnSync(cmd, a, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' && cmd === 'npm' });
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')} fehlgeschlagen (${r.status})`);
};

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const previous = pkg.version;
const [maj, min, pat] = previous.split('.').map(Number);
const next = args.includes('--no-bump') ? previous : args.includes('--minor') ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
const outIdx = args.indexOf('--out');
const outDir = outIdx >= 0 ? path.resolve(args[outIdx + 1] ?? '') : null;
const toGithub = args.includes('--github');
const toServers = !args.includes('--no-servers');
console.log(`Workbench ${previous} → ${next}`);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-release-'));
try {
  pkg.version = next;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  run('npm', ['run', 'build']);
  if (!args.includes('--skip-tests')) {
    run('npm', ['run', 'typecheck']);
    run('npm', ['test']);
  }
  const appDir = path.join(tmp, 'app');
  run(process.execPath, [path.join(root, 'scripts', 'build-win-app.mjs'), '--app-only', appDir]);

  const file = `workbench-${next}.tar.gz`;
  const archive = path.join(tmp, file);
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  run(tar, ['-czf', archive, '-C', appDir, '.']);
  const data = readFileSync(archive);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const manifest = { version: next, file, sha256, size: statSync(archive).size, publishedAt: new Date().toISOString(), from: os.hostname() };
  console.log(`Paket ${file}: ${manifest.size} Bytes, sha256 ${sha256}`);
  // Public copy: no host name in the manifest.
  const publicManifest = { ...manifest };
  delete publicManifest.from;
  const manifestFile = path.join(tmp, 'latest.json');
  writeFileSync(manifestFile, `${JSON.stringify(publicManifest, null, 2)}\n`);
  let published = 0;
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    copyFileSync(archive, path.join(outDir, file));
    copyFileSync(manifestFile, path.join(outDir, 'latest.json'));
    console.log(`✓ Kopie in ${outDir}`);
  }
  if (toGithub) {
    run('gh', ['release', 'upload', `v${next}`, archive, manifestFile, '--clobber']);
    console.log(`✓ an GitHub-Release v${next} angehängt`);
    published++;
  }

  const mainDir = pathToFileURL(path.join(root, 'apps', 'desktop', 'dist-electron', 'main') + path.sep).href;
  const { readDesktopCatalog, sshEnvironmentsFrom } = await import(mainDir + 't3Environments.js');
  const { runRemotePython, sshBaseArgs, sshExecutable } = await import(mainDir + 'remoteMirror.js');
  const catalog = toServers ? await readDesktopCatalog().catch(() => null) : null;
  const envs = catalog ? sshEnvironmentsFrom(catalog) : [];
  if (!envs.length && !published) throw new Error('Keine SSH-Server in T3 Code gefunden – nichts veröffentlicht (oder --github nutzen).');

  const upload = (env) =>
    new Promise((resolve, reject) => {
      const child = spawn(sshExecutable(), [...sshBaseArgs(env), `mkdir -p ~/.t3-workbench/releases && cat > ~/.t3-workbench/releases/${file}.part`], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `ssh ${code}`))));
      child.stdin.end(data);
    });

  const FINALIZE_PY = String.raw`
import hashlib, json, os, sys
m = json.loads(sys.argv[1])
d = os.path.expanduser('~/.t3-workbench/releases')
part = os.path.join(d, m['file'] + '.part')
with open(part, 'rb') as f:
    data = f.read()
if len(data) != m['size'] or hashlib.sha256(data).hexdigest() != m['sha256']:
    os.remove(part)
    print('checksum-mismatch'); sys.exit(1)
os.replace(part, os.path.join(d, m['file']))
with open(os.path.join(d, 'latest.json.tmp'), 'w') as f:
    json.dump(m, f, indent=2)
os.replace(os.path.join(d, 'latest.json.tmp'), os.path.join(d, 'latest.json'))
olds = sorted((p for p in os.listdir(d) if p.startswith('workbench-') and p.endswith('.tar.gz')), key=lambda p: os.path.getmtime(os.path.join(d, p)))
for p in olds[:-3]:
    os.remove(os.path.join(d, p))
print('ok')
`;

  for (const env of envs) {
    try {
      await upload(env);
      const out = (await runRemotePython(env, FINALIZE_PY, [JSON.stringify(manifest)], 60_000)).trim();
      if (!out.endsWith('ok')) throw new Error(out);
      console.log(`✓ veröffentlicht auf ${env.label}`);
      published++;
    } catch (err) {
      console.error(`✗ ${env.label}: ${err.message}`);
    }
  }
  if (!published) throw new Error('Nirgends veröffentlicht.');
  console.log(`\nVersion ${next} ist raus. Alle Workbenches laden sie in den nächsten 30 Minuten (oder beim Start) und nutzen sie nach dem nächsten Neustart.`);
  console.log('Hinweis: dist-app wurde nicht neu gebaut – die laufende Workbench aktualisiert sich selbst wie jedes andere Gerät.');
} catch (err) {
  if (next !== previous) {
    pkg.version = previous;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  }
  console.error(`\nRelease abgebrochen: ${err.message} (Version bleibt ${previous})`);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
