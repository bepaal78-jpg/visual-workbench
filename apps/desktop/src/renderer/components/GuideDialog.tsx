import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen,
  Bot,
  Crosshair,
  ExternalLink,
  FolderOpen,
  GitCompare,
  Keyboard,
  LayoutPanelLeft,
  MessageSquare,
  Monitor,
  PanelBottom,
  PenTool,
  Server,
  Settings,
  Smartphone,
  X,
} from 'lucide-react';
import { cn } from '../lib/format';
import { Button, IconButton, Kbd, ModalShell, Z_INDEX } from './ui';
import { useWorkbench } from '../state/WorkbenchContext';

export const GUIDE_URL = 'https://github.com/bepaal78-jpg/visual-workbench/blob/master/docs/GUIDE.md';
/** localStorage key: set once the guide was shown on first start. */
const SEEN_KEY = 't3wb:guideSeen:v1';

export function guideWasSeen(): boolean {
  try {
    return window.localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return true;
  }
}

function markGuideSeen(): void {
  try {
    window.localStorage.setItem(SEEN_KEY, '1');
  } catch {
    /* private mode: the guide just shows again next time */
  }
}

type Lang = 'en' | 'de';
type Text = Record<Lang, string>;

interface GuideTopic {
  id: string;
  icon: ReactNode;
  title: Text;
  intro: Text;
  points: Text[];
  keys?: { keys: string[]; label: Text }[];
}

/** Same content as docs/GUIDE.md, shorter. Bilingual here because the DOM translator only knows short UI strings. */
const TOPICS: GuideTopic[] = [
  {
    id: 'layout',
    icon: <LayoutPanelLeft size={15} />,
    title: { en: 'Welcome', de: 'Willkommen' },
    intro: {
      en: 'Visual Workbench puts your coding agent, a live desktop preview and a live phone preview side by side. Point at what looks wrong, and the agent fixes it.',
      de: 'Visual Workbench zeigt deinen Coding-Agent, eine Live-Desktop-Vorschau und eine Live-Handy-Vorschau nebeneinander. Du zeigst auf das, was nicht passt, und der Agent behebt es.',
    },
    points: [
      { en: 'Top bar: project switcher, dev server, Workbench / Whiteboard tabs, this guide (?) and settings.', de: 'Kopfleiste: Projektwahl, Dev-Server, Tabs Workbench / Whiteboard, diese Anleitung (?) und Einstellungen.' },
      { en: 'Left: the chat column with your agent.', de: 'Links: die Chat-Spalte mit deinem Agent.' },
      { en: 'Center and right: desktop and phone preview.', de: 'Mitte und rechts: Desktop- und Handy-Vorschau.' },
      { en: 'Bottom bar: comments & queue, dev-server log, AI steps (Ctrl+J).', de: 'Untere Leiste: Kommentare & Queue, Dev-Server-Log, KI-Schritte (Strg+J).' },
      { en: 'Every panel can be hidden (eye button) or moved into its own window (Detach window).', de: 'Jeder Bereich lässt sich ausblenden (Augen-Knopf) oder in ein eigenes Fenster lösen (Fenster lösen).' },
    ],
  },
  {
    id: 'project',
    icon: <FolderOpen size={15} />,
    title: { en: 'Open a project', de: 'Projekt öffnen' },
    intro: {
      en: 'Click the project name in the top bar to open the project switcher.',
      de: 'Klick in der Kopfleiste auf den Projektnamen, um die Projektwahl zu öffnen.',
    },
    points: [
      { en: 'Add project: any folder on this computer.', de: 'Projekt hinzufügen: ein beliebiger Ordner auf diesem Computer.' },
      { en: 'Create new project: static HTML, Vite + React or empty.', de: 'Neues Projekt erstellen: statisches HTML, Vite + React oder leer.' },
      { en: 'Project on a server: a folder on an SSH server, mirrored live.', de: 'Projekt auf einem Server: ein Ordner auf einem SSH-Server, live gespiegelt.' },
      { en: 'The framework is detected automatically. Press the play button to start the dev server; the previews load on their own.', de: 'Das Framework wird automatisch erkannt. Mit dem Play-Knopf startest du den Dev-Server, die Vorschauen laden von selbst.' },
      { en: 'Own dev command or URLs: Settings → Project & dev server, or a .workbench.json in the project.', de: 'Eigener Startbefehl oder eigene URLs: Einstellungen → Projekt & Dev-Server oder eine .workbench.json im Projekt.' },
    ],
  },
  {
    id: 'chat',
    icon: <MessageSquare size={15} />,
    title: { en: 'Chat column', de: 'Chat-Spalte' },
    intro: {
      en: 'Choose what runs on the left: a chat app, a CLI agent, a plain shell or your own command.',
      de: 'Du wählst, was links läuft: eine Chat-App, einen CLI-Agent, eine einfache Shell oder einen eigenen Befehl.',
    },
    points: [
      { en: 'T3 Code as a chat app, or terminal agents such as Claude Code, Codex, Antigravity, Gemini CLI, OpenCode, Aider, Cursor Agent and Copilot CLI.', de: 'T3 Code als Chat-App oder Terminal-Agents wie Claude Code, Codex, Antigravity, Gemini CLI, OpenCode, Aider, Cursor Agent und Copilot CLI.' },
      { en: 'The chooser shows which ones are installed; missing ones show their install command.', de: 'Die Auswahl zeigt, was installiert ist; fehlende Tools zeigen ihren Installationsbefehl.' },
      { en: 'Switch any time with the tool chip at the top of the column. Sessions keep running in the background.', de: 'Wechseln jederzeit über den Chip oben in der Spalte. Sitzungen laufen im Hintergrund weiter.' },
      { en: 'Server projects: the location chip runs the tool locally or on the server.', de: 'Server-Projekte: Über den Ort-Chip läuft das Tool lokal oder auf dem Server.' },
    ],
  },
  {
    id: 'desktop',
    icon: <Monitor size={15} />,
    title: { en: 'Desktop preview', de: 'Desktop-Vorschau' },
    intro: { en: 'Your running app at full size.', de: 'Deine laufende App in voller Größe.' },
    points: [
      { en: 'Back, reload, zoom (Fit, 50 %, 75 %, 100 %) and 16:9 or 21:9 screen format.', de: 'Zurück, Neu laden, Zoom (Fit, 50 %, 75 %, 100 %) und Bildformat 16:9 oder 21:9.' },
      { en: 'Electron and Tauri: Native embeds the real app window, Web shows only the renderer.', de: 'Electron und Tauri: „Nativ“ bettet das echte App-Fenster ein, „Web“ zeigt nur die Oberfläche.' },
      { en: 'Several pages or ports: switch between them with the picker.', de: 'Mehrere Seiten oder Ports: Über die Auswahl wechselst du zwischen ihnen.' },
    ],
    keys: [
      { keys: ['Ctrl', 'Shift', 'R'], label: { en: 'Reload previews', de: 'Vorschauen neu laden' } },
      { keys: ['Ctrl', 'Shift', 'D'], label: { en: 'Dark / light preview', de: 'Dark-/Light-Vorschau' } },
    ],
  },
  {
    id: 'phone',
    icon: <Smartphone size={15} />,
    title: { en: 'Phone preview', de: 'Handy-Vorschau' },
    intro: { en: 'The same app in a device frame.', de: 'Dieselbe App in einem Geräterahmen.' },
    points: [
      { en: 'Device presets for phones, tablets and foldables, plus your own.', de: 'Geräte-Presets für Handys, Tablets und Foldables, dazu eigene.' },
      { en: 'View menu: dark mode, safe area & notch, virtual keyboard, link route with desktop.', de: 'Menü „Ansicht“: Dark Mode, Safe Area & Notch, virtuelle Tastatur, Route mit Desktop koppeln.' },
      { en: 'Real Android phone over USB (ADB): pick it in the device list. No Android Studio needed.', de: 'Echtes Android-Handy per USB (ADB): in der Geräteliste auswählen. Android Studio ist nicht nötig.' },
      { en: 'Load onto real phone (Android): pair by QR code over Wi-Fi, open a live preview in the phone browser, or install the APK.', de: 'Aufs echte Handy laden (Android): per QR-Code über WLAN koppeln, Live-Vorschau im Handy-Browser öffnen oder die APK installieren.' },
      { en: 'iPhone: use the iPhone presets. A real iPhone cannot be connected from Windows or Linux.', de: 'iPhone: die iPhone-Presets nutzen. Ein echtes iPhone lässt sich unter Windows oder Linux nicht anschließen.' },
    ],
  },
  {
    id: 'markers',
    icon: <Crosshair size={15} />,
    title: { en: 'Markers', de: 'Markierungen' },
    intro: {
      en: 'Point at what to fix. The agent gets a crop of every box plus full screenshots of both previews.',
      de: 'Zeig auf das, was behoben werden soll. Der Agent bekommt jeden Ausschnitt plus komplette Screenshots beider Vorschauen.',
    },
    points: [
      { en: 'Press M, drag a box on either preview and type a short comment.', de: 'M drücken, auf einer Vorschau einen Rahmen ziehen und kurz kommentieren.' },
      { en: 'Desktop markers are [D1], [D2] …, phone markers [M1], [M2] …, markers from the AI [AI-1] ….', de: 'Desktop-Markierungen heißen [D1], [D2] …, Handy-Markierungen [M1], [M2] …, die der KI [AI-1] ….' },
      { en: 'Ctrl+Enter sends all open markers to the chat. The agent fixes them, checks both previews and marks them done.', de: 'Strg+Enter schickt alle offenen Markierungen an den Chat. Der Agent behebt sie, prüft beide Vorschauen und hakt sie ab.' },
      { en: 'Open and done markers are listed under Comments & queue in the bottom bar.', de: 'Offene und erledigte Markierungen stehen unten unter „Kommentare & Queue“.' },
    ],
    keys: [
      { keys: ['M'], label: { en: 'Marking on / off', de: 'Markieren an / aus' } },
      { keys: ['Esc'], label: { en: 'Stop marking', de: 'Markieren beenden' } },
      { keys: ['Ctrl', 'Enter'], label: { en: 'Send markers to the chat', de: 'Markierungen an Chat senden' } },
    ],
  },
  {
    id: 'bottom',
    icon: <PanelBottom size={15} />,
    title: { en: 'Bottom bar', de: 'Untere Leiste' },
    intro: { en: 'Everything around the previews, one tab each.', de: 'Alles rund um die Vorschauen, je ein Tab.' },
    points: [
      { en: 'Comments & queue: every marker with comment and crop, open and done.', de: 'Kommentare & Queue: jede Markierung mit Kommentar und Ausschnitt, offen und erledigt.' },
      { en: 'Dev server & hot reload: live log, real port, crash hints and whether the framework hot-reloads.', de: 'Dev-Server & Hot Reload: Live-Log, echter Port, Absturz-Hinweise und ob das Framework Hot Reload kann.' },
      { en: 'AI steps: what the agent did in the previews, step by step.', de: 'KI-Schritte: was der Agent in den Vorschauen gemacht hat, Schritt für Schritt.' },
    ],
    keys: [{ keys: ['Ctrl', 'J'], label: { en: 'Open / close the bottom bar', de: 'Untere Leiste ein-/ausklappen' } }],
  },
  {
    id: 'versions',
    icon: <GitCompare size={15} />,
    title: { en: 'Versions', de: 'Versionen' },
    intro: {
      en: 'Other versions of the project (sibling folders, build output, other HTML pages) open without stopping the live dev server.',
      de: 'Andere Versionen des Projekts (Nachbarordner, Build-Ausgabe, andere HTML-Seiten) öffnen, ohne den Live-Dev-Server zu stoppen.',
    },
    points: [
      { en: 'Show a version in the preview or compare it side by side with the live one.', de: 'Eine Version in der Vorschau zeigen oder direkt neben der Live-Version vergleichen.' },
      { en: 'Rename it, or Set as live to make it the current project.', de: 'Umbenennen oder „Als Live festlegen“, um sie zum aktuellen Projekt zu machen.' },
    ],
  },
  {
    id: 'whiteboard',
    icon: <PenTool size={15} />,
    title: { en: 'Whiteboard', de: 'Whiteboard' },
    intro: { en: 'Each project has its own board: the Whiteboard tab in the top bar.', de: 'Jedes Projekt hat sein eigenes Board: Tab „Whiteboard“ in der Kopfleiste.' },
    points: [
      { en: 'Markdown notes, shapes, frames, arrows, Mermaid flowcharts, tables, images, videos, link cards and pen drawing.', de: 'Markdown-Notizen, Formen, Rahmen, Pfeile, Mermaid-Flussdiagramme, Tabellen, Bilder, Videos, Link-Karten und Stift.' },
      { en: 'The agent draws here too. A dot on the tab means it added something new.', de: 'Der Agent zeichnet hier auch. Ein Punkt am Tab heißt: Es gibt etwas Neues von ihm.' },
    ],
  },
  {
    id: 'servers',
    icon: <Server size={15} />,
    title: { en: 'Projects on a server', de: 'Projekte auf einem Server' },
    intro: {
      en: 'Code on an SSH server, previews on your computer.',
      de: 'Code auf einem SSH-Server, Vorschau auf deinem Computer.',
    },
    points: [
      { en: 'Add the server under Settings → Servers and press Test.', de: 'Server unter Einstellungen → Server anlegen und „Testen“ drücken.' },
      { en: 'Project switcher → Project on a server, then pick the folder.', de: 'Projektwahl → Projekt auf einem Server, dann den Ordner wählen.' },
      { en: 'A live mirror keeps the files in sync: changes on the server show up in the previews right away.', de: 'Ein Live-Spiegel hält die Dateien synchron: Änderungen auf dem Server erscheinen sofort in der Vorschau.' },
    ],
  },
  {
    id: 'agent',
    icon: <Bot size={15} />,
    title: { en: 'Your agent (MCP)', de: 'Dein Agent (MCP)' },
    intro: {
      en: 'A built-in MCP server with 22 tools lets the agent look at the previews, click through them and draw on the whiteboard.',
      de: 'Ein eingebauter MCP-Server mit 22 Tools lässt den Agent die Vorschauen ansehen, durchklicken und aufs Whiteboard zeichnen.',
    },
    points: [
      { en: 'It is registered in the built-in chat automatically. Other MCP clients: see the full guide.', de: 'Im eingebauten Chat ist er automatisch eingetragen. Andere MCP-Clients: siehe ausführliche Anleitung.' },
      { en: 'Try: "look at the phone preview and fix whatever overflows" or "work through my markers".', de: 'Probier: „Schau dir die Handy-Vorschau an und behebe, was überläuft“ oder „Arbeite meine Markierungen ab“.' },
    ],
  },
  {
    id: 'keys',
    icon: <Keyboard size={15} />,
    title: { en: 'Shortcuts & settings', de: 'Kürzel & Einstellungen' },
    intro: {
      en: 'Every shortcut can be changed under Settings → Keyboard shortcuts.',
      de: 'Jedes Kürzel lässt sich unter Einstellungen → Tastenkürzel ändern.',
    },
    points: [
      { en: 'Settings: language, layout, devices, project, servers, chat and updates. Search with /.', de: 'Einstellungen: Sprache, Layout, Geräte, Projekt, Server, Chat und Updates. Suchen mit /.' },
      { en: 'The Workbench runs locally and sends no telemetry.', de: 'Die Workbench läuft lokal und sendet keine Telemetrie.' },
    ],
    keys: [
      { keys: ['Ctrl', 'K'], label: { en: 'Command palette', de: 'Befehlspalette' } },
      { keys: ['Ctrl', ','], label: { en: 'Settings', de: 'Einstellungen' } },
      { keys: ['Ctrl', '1/2/3'], label: { en: 'Focus chat / desktop / phone', de: 'Chat / Desktop / Handy fokussieren' } },
      { keys: ['?'], label: { en: 'Keyboard shortcuts', de: 'Tastenkürzel' } },
    ],
  },
];

const UI: Record<string, Text> = {
  title: { en: 'Guide', de: 'Anleitung' },
  full: { en: 'Full guide', de: 'Ausführliche Anleitung' },
  shortcuts: { en: 'All shortcuts', de: 'Alle Tastenkürzel' },
  next: { en: 'Next', de: 'Weiter' },
  back: { en: 'Back', de: 'Zurück' },
  start: { en: "Let's go", de: 'Los geht’s' },
  close: { en: 'Close', de: 'Schließen' },
  reopen: { en: 'You can open this guide any time with the ? button in the top bar.', de: 'Diese Anleitung öffnest du jederzeit über den ?-Knopf in der Kopfleiste.' },
};

export function GuideDialog({
  open,
  onClose,
  onShowShortcuts,
  onOpenSettings,
}: {
  open: boolean;
  onClose: () => void;
  onShowShortcuts: () => void;
  onOpenSettings: () => void;
}) {
  const { state } = useWorkbench();
  const lang: Lang = state?.config.language === 'de' ? 'de' : 'en';
  const [index, setIndex] = useState(0);
  if (!open) return null;
  const topic = TOPICS[index] ?? TOPICS[0]!;
  const last = index === TOPICS.length - 1;
  const close = (): void => {
    markGuideSeen();
    onClose();
  };
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
  const keyLabel = (k: string): string => (isMac && k === 'Ctrl' ? '⌘' : lang === 'de' && k === 'Ctrl' ? 'Strg' : k);

  return createPortal(
    <ModalShell onClose={close} ariaLabel={UI.title![lang]} zIndexClass={Z_INDEX.settings} className="flex h-[min(86vh,600px)] w-full max-w-[860px]">
      <div className="flex h-full w-full min-w-0" data-no-i18n>
        <aside className="flex w-52 shrink-0 flex-col border-r border-white/[0.08] bg-[#060608]">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-white/[0.06] px-3.5">
            <BookOpen size={15} className="text-muted" />
            <span className="text-[13.5px] font-semibold tracking-tight text-fg">{UI.title![lang]}</span>
          </div>
          <nav className="flex-1 space-y-0.5 overflow-y-auto px-2 py-2" aria-label={UI.title![lang]}>
            {TOPICS.map((t, i) => (
              <button
                key={t.id}
                type="button"
                aria-current={i === index ? 'page' : undefined}
                onClick={() => setIndex(i)}
                className={cn(
                  'flex h-8 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] transition-colors',
                  i === index ? 'bg-white/[0.12] font-medium text-fg' : 'text-fg/85 hover:bg-white/[0.06] hover:text-fg',
                )}
              >
                <span className={cn('shrink-0', i === index ? 'text-accent-ink' : 'text-muted')}>{t.icon}</span>
                <span className="truncate">{t.title[lang]}</span>
              </button>
            ))}
          </nav>
          <div className="space-y-1 border-t border-white/[0.06] p-2">
            <a
              href={GUIDE_URL}
              target="_blank"
              rel="noreferrer"
              className="flex h-8 items-center gap-2 rounded-[10px] px-2.5 text-[12.5px] text-muted hover:bg-white/[0.06] hover:text-fg"
            >
              <ExternalLink size={13} />
              {UI.full![lang]}
            </a>
            <button
              type="button"
              onClick={() => {
                close();
                onShowShortcuts();
              }}
              className="flex h-8 w-full items-center gap-2 rounded-[10px] px-2.5 text-left text-[12.5px] text-muted hover:bg-white/[0.06] hover:text-fg"
            >
              <Keyboard size={13} />
              {UI.shortcuts![lang]}
            </button>
            <button
              type="button"
              onClick={() => {
                close();
                onOpenSettings();
              }}
              className="flex h-8 w-full items-center gap-2 rounded-[10px] px-2.5 text-left text-[12.5px] text-muted hover:bg-white/[0.06] hover:text-fg"
            >
              <Settings size={13} />
              {state?.config.language === 'de' ? 'Einstellungen' : 'Settings'}
            </button>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] ps-6 pe-3">
            <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
              <span className="text-muted">{topic.icon}</span>
              <span className="truncate font-medium text-fg">{topic.title[lang]}</span>
              <span className="text-[11px] text-muted/70 tabular-nums">
                {index + 1} / {TOPICS.length}
              </span>
            </div>
            <IconButton size="md" label={UI.close![lang]} onClick={close}>
              <X size={15} />
            </IconButton>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <p className="max-w-[60ch] text-[14px] leading-relaxed text-fg">{topic.intro[lang]}</p>
            <ul className="mt-4 max-w-[62ch] space-y-2.5">
              {topic.points.map((p, i) => (
                <li key={i} className="flex gap-2.5 text-[13px] leading-relaxed text-fg/85">
                  <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-accent" />
                  <span>{p[lang]}</span>
                </li>
              ))}
            </ul>
            {topic.keys && (
              <div className="mt-5 max-w-[62ch] divide-y divide-white/[0.06] rounded-[12px] border border-white/[0.07] bg-white/[0.03]">
                {topic.keys.map((k) => (
                  <div key={k.label.en} className="flex items-center justify-between gap-3 px-3.5 py-2 text-[12.5px]">
                    <span className="text-fg/85">{k.label[lang]}</span>
                    <span className="flex items-center gap-1">
                      {k.keys.map((key) => (
                        <Kbd key={key}>{keyLabel(key)}</Kbd>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {index === 0 && <p className="mt-6 max-w-[62ch] text-[12px] text-muted">{UI.reopen![lang]}</p>}
          </div>

          <footer className="flex h-14 shrink-0 items-center justify-between gap-3 border-t border-white/[0.08] px-6">
            <Button variant="ghost" onClick={() => setIndex((i) => Math.max(0, i - 1))} disabled={index === 0}>
              {UI.back![lang]}
            </Button>
            <Button variant="primary" onClick={() => (last ? close() : setIndex((i) => i + 1))}>
              {last ? UI.start![lang] : UI.next![lang]}
            </Button>
          </footer>
        </div>
      </div>
    </ModalShell>,
    document.body,
  );
}
