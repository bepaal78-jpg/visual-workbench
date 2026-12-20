/**
 * Builds the message the Workbench puts into the open T3 chat when the user sends markings
 * („Alle an die KI senden"). The text tells the agent where it is (Workbench, preview, mirror),
 * what every marking means (kind) and which attached image belongs to which marking.
 */
import { ANNOTATION_KIND_META, tr, type AnnotationKind, type RemoteProjectInfo, type UIAnnotation } from '@visual-workbench/core';

export interface HandoffImage {
  name: string;
  mime: string;
  base64: string;
  /** What the image shows, e.g. "Ausschnitt von [D1]". */
  caption: string;
}

export interface HandoffContext {
  projectPath: string;
  framework: string;
  devStatus: string;
  devCommand: string;
  desktopUrl: string | null;
  mobileUrl: string | null;
  mobileDevice: string;
  remote: RemoteProjectInfo | null;
  /** MCP tools reachable for this chat (local agents only). */
  mcpPort: number | null;
}

const pct = (v: number): string => `${Math.round(v * 100)}%`;

export function annotationKind(a: Pick<UIAnnotation, 'kind'>): AnnotationKind {
  return a.kind && a.kind in ANNOTATION_KIND_META ? a.kind : 'change';
}

/** Lines describing where the agent's work shows up. */
export function workbenchPreamble(ctx: HandoffContext): string[] {
  const lines = [tr('[Visual Workbench] Der Nutzer arbeitet in der Visual Workbench und sieht die App dort live (Desktop- und Handy-Vorschau).')];
  if (ctx.remote) {
    lines.push(
      tr('Projekt: {0} auf {1} – live gespiegelt auf den PC des Nutzers ({2}).', ctx.remote.remotePath, ctx.remote.label, ctx.remote.localPath),
      tr('Jede Datei, die du hier speicherst, ist in ~1 s auf dem PC und die Vorschau lädt automatisch neu. Dev-Server und Builds für die Vorschau laufen ausschließlich auf dem PC des Nutzers – starte dafür KEINE Dev-Server, Watcher oder schweren Builds auf diesem Server.'),
      tr('Wie die Vorschau startet, steht optional in `.workbench.json` im Projekt: {"dev": "<Befehl>", "url": "http://localhost:<port>/"} (`wb-serve --watch <ordner> --build "<befehl mit {out}>"` = eingebauter Live-Server).'),
    );
  } else {
    lines.push(tr('Projekt: {0}', ctx.projectPath));
    if (ctx.mcpPort) {
      lines.push(
        tr('Workbench-MCP aktiv (Port {0}): workbench_get_state, workbench_capture_desktop/mobile, workbench_inspect_*, workbench_interact_*, workbench_get_annotations, workbench_update_annotation_status, workbench_wait_for_reload.', ctx.mcpPort),
        tr('Nach Änderungen: workbench_wait_for_reload, dann per Screenshot prüfen und erledigte Markierungen auf "resolved" setzen.'),
      );
    }
  }
  const dev = ctx.devStatus === 'running' ? tr('läuft ({0})', ctx.devCommand || '–') : ctx.devStatus;
  lines.push(`${tr('Vorschau: Dev-Server {0}', dev)}${ctx.desktopUrl ? ` · Desktop ${ctx.desktopUrl}` : ''} · ${tr('Handy')} ${ctx.mobileDevice}${ctx.mobileUrl && ctx.mobileUrl !== ctx.desktopUrl ? ` (${ctx.mobileUrl})` : ''}`);
  return lines;
}

/** One line per marking (plus element details). `imageIndex` maps annotation id → 1-based image number. */
export function describeAnnotations(annotations: UIAnnotation[], imageIndex: Map<string, number>): string[] {
  const lines: string[] = [];
  for (const a of annotations) {
    const kind = annotationKind(a);
    const meta = ANNOTATION_KIND_META[kind];
    const r = a.rect;
    const where = `${a.surface === 'desktop' ? 'Desktop' : tr('Handy')} (${a.deviceLabel}) · ${a.routeOrActivity || '–'} · ${tr('Bereich')} x=${pct(r.x)} y=${pct(r.y)} ${pct(r.width)}×${pct(r.height)}`;
    const img = imageIndex.get(a.id);
    lines.push(`[${a.id}] ${tr(meta.label).toUpperCase()} – ${tr(meta.meaning)}`);
    const comment = a.comment.trim();
    if (comment) lines.push(tr('    Kommentar: „{0}“', comment.replace(/\s*\n\s*/g, ' / ')));
    lines.push(`${tr('    Wo: {0}', where)}${img ? ` · ${tr('Bild {0}', img)}` : ''}`);
    const d = a.domContext;
    if (d) {
      const bits = [d.selector, d.componentName ? tr('Komponente {0}', d.componentName) : '', d.sourceFileHint ? tr('Quelle {0}', d.sourceFileHint) : '', d.textPreview ? tr('Text „{0}“', d.textPreview.slice(0, 80)) : ''].filter(Boolean);
      lines.push(`    Element: ${bits.join(' · ')}`);
    }
  }
  return lines;
}

export function buildHandoffText(input: {
  ctx: HandoffContext;
  annotations: UIAnnotation[];
  images: HandoffImage[];
  imageIndex: Map<string, number>;
  extraText?: string;
  /** Terminal tools: the images saved as files (same order as `images`), referenced by path. */
  imagePaths?: string[];
}): string {
  const { ctx, annotations, images, imageIndex } = input;
  const counts = new Map<AnnotationKind, number>();
  for (const a of annotations) counts.set(annotationKind(a), (counts.get(annotationKind(a)) ?? 0) + 1);
  const summary = [...counts.entries()].map(([k, n]) => `${n}× ${tr(ANNOTATION_KIND_META[k].label)}`).join(', ');
  const lines: string[] = [];
  const extra = input.extraText?.trim();
  if (extra) lines.push(extra, '');
  if (annotations.length) {
    lines.push(annotations.length === 1 ? tr('Bitte bearbeite diese Markierung aus der Vorschau ({0}):', summary) : tr('Bitte bearbeite diese {0} Markierungen aus der Vorschau ({1}):', annotations.length, summary), '');
    lines.push(...describeAnnotations(annotations, imageIndex));
    const keep = annotations.filter((a) => annotationKind(a) === 'like').length;
    const questions = annotations.filter((a) => annotationKind(a) === 'question').length;
    lines.push('');
    if (keep) lines.push(tr('„Gut so“-Stellen bitte unverändert lassen.'));
    if (questions) lines.push(tr('Bei „Frage“-Markierungen erst antworten, nicht einfach ändern.'));
  }
  const paths = input.imagePaths;
  if (images.length && paths?.length) {
    lines.push('', tr('Bilder (bitte ansehen):'));
    images.forEach((img, i) => {
      if (paths[i]) lines.push(`${i + 1} = ${img.caption}: ${paths[i]}`);
    });
  } else if (images.length && !paths) {
    lines.push('', `${tr('Angehängte Bilder:')} ${images.map((img, i) => `${i + 1} = ${img.caption}`).join(' · ')}`);
  }
  lines.push('', '---', ...workbenchPreamble(ctx));
  return lines.join('\n').trim();
}

/** Parses a `data:image/...;base64,` URL. */
export function dataUrlImage(dataUrl: string | undefined): { mime: string; base64: string; ext: string } | null {
  const m = dataUrl?.match(/^data:(image\/(png|jpeg|webp));base64,(.+)$/);
  if (!m) return null;
  return { mime: m[1]!, base64: m[3]!, ext: m[2] === 'jpeg' ? 'jpg' : m[2]! };
}
