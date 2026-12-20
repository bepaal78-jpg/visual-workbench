import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FrameworkKind, KnownProjectEntry } from '@visual-workbench/core';
import { detectProject } from '@visual-workbench/adapters';

const T3_PROJECTS_FILE = 't3-projects.json';
const PROJECT_MARKERS = ['package.json', 'pubspec.yaml', 'index.html', 'src-tauri', '.git'];

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function looksLikeProject(dir: string): boolean {
  for (const m of PROJECT_MARKERS) {
    if (existsSync(path.join(dir, m))) return true;
  }
  try {
    return readdirSync(dir).some((n) => /\.(cs|vb|fs)proj$/i.test(n) || n === 'main.py' || n === 'app.py');
  } catch {
    return false;
  }
}

export interface CreateProjectInput {
  name: string;
  parentDir?: string;
  template?: 'web-html' | 'vite-react' | 'empty';
}

/**
 * Discovers T3 Code projects, recent workbench projects, and local folders under
 * `~/Documents/Projekte` and `~/Documents/GitHub`, and supports creating new projects.
 */
export class ProjectCatalog {
  private readonly t3SeedPath: string;

  constructor(private readonly userDataDir: string) {
    this.t3SeedPath = path.join(userDataDir, T3_PROJECTS_FILE);
    this.ensureDefaultT3ProjectsFile();
  }

  private ensureDefaultT3ProjectsFile(): void {
    if (existsSync(this.t3SeedPath)) return;
    try {
      mkdirSync(this.userDataDir, { recursive: true });
      writeFileSync(this.t3SeedPath, JSON.stringify([], null, 2));
    } catch {
      /* non-fatal */
    }
  }

  private readT3Seed(): KnownProjectEntry[] {
    try {
      const raw = JSON.parse(readFileSync(this.t3SeedPath, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter((x): x is KnownProjectEntry => Boolean(x && typeof x.path === 'string' && isDirectory(x.path)));
    } catch {
      return [];
    }
  }

  registerT3Project(entry: Omit<KnownProjectEntry, 'source'>): void {
    const existing = this.readT3Seed();
    const norm = path.resolve(entry.path).toLowerCase();
    const filtered = existing.filter((e) => path.resolve(e.path).toLowerCase() !== norm);
    filtered.unshift({ ...entry, source: 't3-code' });
    try {
      mkdirSync(this.userDataDir, { recursive: true });
      writeFileSync(this.t3SeedPath, JSON.stringify(filtered, null, 2));
    } catch {
      /* non-fatal */
    }
  }

  async listAll(recentProjects: string[]): Promise<KnownProjectEntry[]> {
    const byPath = new Map<string, KnownProjectEntry>();
    const add = (entry: KnownProjectEntry): void => {
      const resolved = path.resolve(entry.path);
      if (!isDirectory(resolved)) return;
      const key = resolved.toLowerCase();
      if (!byPath.has(key)) byPath.set(key, { ...entry, path: resolved });
    };

    // 1) T3 Code projects
    for (const item of this.readT3Seed()) {
      add({ ...item, source: 't3-code' });
    }

    // 2) Recent workbench projects
    for (const p of recentProjects) {
      add({
        id: `recent:${p.toLowerCase()}`,
        title: path.basename(p) || p,
        path: p,
        source: 'recent',
      });
    }

    // 3) Auto-discovered workspaces (Documents/Projekte & Documents/GitHub)
    const docs = path.join(os.homedir(), 'Documents');
    for (const root of [path.join(docs, 'Projekte'), path.join(docs, 'GitHub')]) {
      if (!isDirectory(root)) continue;
      let names: string[] = [];
      try {
        names = readdirSync(root);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.startsWith('.')) continue;
        const full = path.join(root, name);
        if (isDirectory(full) && looksLikeProject(full)) {
          add({
            id: `disc:${full.toLowerCase()}`,
            title: name,
            path: full,
            source: 'discovered',
          });
        }
      }
    }

    // Quick framework detection for the first 24 entries so UI badges are informative; the rest stay listed.
    const entries = [...byPath.values()];
    await Promise.all(
      entries.slice(0, 24).map(async (e) => {
        if (e.framework) return;
        try {
          const det = await detectProject(e.path);
          const fw: FrameworkKind = det.framework;
          e.framework = fw;
        } catch {
          e.framework = 'unknown';
        }
      }),
    );

    return entries;
  }

  async createProject(input: CreateProjectInput): Promise<string> {
    const cleanName = String(input.name ?? '')
      .trim()
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
      .replace(/[. ]+$/, '');
    if (!cleanName || /^\.+$/.test(cleanName)) throw new Error('Projektname darf nicht leer sein');
    // Windows device names cannot be used as folder names (CON, NUL, COM1 …, also with an extension).
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleanName)) throw new Error(`„${cleanName}“ ist unter Windows als Ordnername reserviert.`);
    const baseDir = path.resolve(input.parentDir?.trim() || path.join(os.homedir(), 'Documents', 'Projekte'));
    const targetDir = path.join(baseDir, cleanName);
    const inside = path.relative(baseDir, targetDir);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error('Ungültiger Projektname.');
    const html = escapeHtml(cleanName);
    if (existsSync(targetDir)) throw new Error(`Ordner existiert bereits: ${targetDir}`);

    mkdirSync(targetDir, { recursive: true });
    const template = input.template ?? 'web-html';

    if (template === 'web-html') {
      writeFileSync(
        path.join(targetDir, 'index.html'),
        `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${html}</title>
    <style>
      body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: grid; place-items: center; min-height: 100vh; }
      .card { max-width: 440px; padding: 24px; border-radius: 16px; background: #1e293b; border: 1px solid #334155; }
      button { margin-top: 12px; padding: 10px 16px; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; cursor: pointer; }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>${html}</h1>
      <p>Ready for live editing in Visual Workbench.</p>
      <button type="button" onclick="this.textContent='Clicked!'">Test button</button>
    </main>
  </body>
</html>
`,
      );
    } else if (template === 'vite-react') {
      writeFileSync(
        path.join(targetDir, 'package.json'),
        JSON.stringify(
          {
            name: cleanName.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
            private: true,
            version: '0.1.0',
            type: 'module',
            scripts: { dev: 'vite', build: 'vite build' },
            dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
            devDependencies: { vite: '^6.0.0', '@vitejs/plugin-react': '^4.3.0' },
          },
          null,
          2,
        ),
      );
      // Minimal runnable app: `npm install` then `npm run dev` (the Workbench runs both on first start).
      mkdirSync(path.join(targetDir, 'src'), { recursive: true });
      writeFileSync(
        path.join(targetDir, 'index.html'),
        `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${html}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.jsx"></script>\n  </body>\n</html>\n`,
      );
      writeFileSync(
        path.join(targetDir, 'vite.config.js'),
        `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({ plugins: [react()] });\n`,
      );
      writeFileSync(
        path.join(targetDir, 'src', 'main.jsx'),
        `import { StrictMode } from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\n\ncreateRoot(document.getElementById('root')).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n);\n`,
      );
      writeFileSync(
        path.join(targetDir, 'src', 'App.jsx'),
        `import { useState } from 'react';\n\nexport default function App() {\n  const [count, setCount] = useState(0);\n  return (\n    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 32 }}>\n      <h1>${html.replace(/[{}`$\\]/g, '')}</h1>\n      <button onClick={() => setCount((c) => c + 1)}>Clicked {count} times</button>\n    </main>\n  );\n}\n`,
      );
      writeFileSync(path.join(targetDir, '.gitignore'), 'node_modules\ndist\n');
    }

    await new Promise<void>((resolve) => {
      execFile('git', ['init'], { cwd: targetDir, windowsHide: true, timeout: 5000 }, () => resolve());
    });

    this.registerT3Project({
      id: `t3:${targetDir.toLowerCase()}`,
      title: cleanName,
      path: targetDir,
    });
    return targetDir;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
