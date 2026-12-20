import { useState } from 'react';
import { ArrowRight, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { CHAT_TOOLS, type ChatToolDef, type ChatToolDetection } from '@visual-workbench/core';
import { cn } from '../../lib/format';
import { Button, IconButton, IconTile, TextInput } from '../ui';
import { ToolGlyph } from './ToolGlyph';

/** Full list of chat tools: shown on first start and from "Alle Werkzeuge …". */
export function ChatToolChooser({
  current,
  detection,
  detecting,
  onRefresh,
  customCommand,
  onPick,
  onCancel,
}: {
  current: string | null;
  detection: ChatToolDetection | null;
  detecting: boolean;
  onRefresh: () => void;
  customCommand: string;
  onPick: (id: string, customCommand?: string) => void;
  onCancel: (() => void) | null;
}) {
  const [custom, setCustom] = useState(customCommand);
  const [customOpen, setCustomOpen] = useState(false);
  const status = (t: ChatToolDef): 'ok' | 'missing' | 'unknown' | null => {
    if (t.kind === 'embed' || !t.commands.length) return null;
    if (!detection) return 'unknown';
    return detection.available[t.id] ? 'ok' : 'missing';
  };
  const sorted = [...CHAT_TOOLS].sort((a, b) => rank(status(a)) - rank(status(b)));

  return (
    <div className="mx-auto flex max-w-[720px] flex-col gap-4 px-4 py-6" data-chat-tool-chooser>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] font-semibold tracking-tight text-fg">Womit möchtest du arbeiten?</h2>
          <p className="mt-1 text-[12.5px] leading-relaxed text-muted">
            Wähle den KI-Chat für diese Spalte. Du kannst jederzeit oben links wechseln, laufende Sitzungen bleiben erhalten.
          </p>
        </div>
        {onCancel && (
          <IconButton label="Schließen" size="sm" onClick={onCancel}>
            <X size={15} />
          </IconButton>
        )}
      </div>
      <div className="flex items-center gap-2 text-[11.5px] text-muted">
        {detecting ? <LoaderCircle size={12} className="animate-spin" /> : null}
        <span className="min-w-0 truncate">
          {detection ? (detection.where === 'device' ? 'Gesucht auf diesem Gerät' : `Gesucht auf dem Server ${detection.where}`) : detecting ? 'Suche installierte Werkzeuge …' : ''}
        </span>
        <button type="button" onClick={onRefresh} className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-white/[0.06] hover:text-fg">
          <RefreshCw size={12} /> Erneut suchen
        </button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(210px,100%),1fr))] gap-2">
        {sorted.map((t) => {
          const st = status(t);
          const selected = t.id === current;
          return (
            <button
              key={t.id}
              type="button"
              data-tool={t.id}
              onClick={() => (t.id === 'custom' ? setCustomOpen(true) : onPick(t.id))}
              className={cn(
                'group flex min-h-[74px] items-start gap-3 rounded-[12px] border bg-white/[0.02] p-3 text-left outline-none transition-colors hover:border-line-strong hover:bg-white/[0.045] focus-visible:border-accent',
                selected ? 'border-accent/70 bg-accent/[0.07]' : 'border-line',
                st === 'missing' && 'opacity-60 hover:opacity-100',
              )}
            >
              <IconTile tone={st === 'ok' || t.kind === 'embed' || !t.commands.length ? 'accent' : 'neutral'} size={30}>
                <ToolGlyph id={t.id} size={15} />
              </IconTile>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-[13px] font-semibold text-fg" data-no-i18n={t.id !== 'shell' && t.id !== 'custom' ? true : undefined}>
                    {t.name}
                  </span>
                  {st === 'ok' && <span className="shrink-0 rounded-full bg-ok/12 px-1.5 py-px text-[10.5px] font-medium text-ok">Installiert</span>}
                  {st === 'missing' && <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-px text-[10.5px] text-muted">Nicht gefunden</span>}
                </span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-muted">{t.tagline}</span>
              </span>
            </button>
          );
        })}
      </div>
      {customOpen && (
        <form
          className="flex flex-col gap-2 rounded-[12px] border border-line bg-white/[0.02] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (custom.trim()) onPick('custom', custom.trim());
          }}
        >
          <label className="text-[12.5px] font-medium text-fg" htmlFor="wb-chat-custom">
            Befehl, der im Projektordner gestartet wird
          </label>
          <div className="flex gap-2">
            <TextInput
              id="wb-chat-custom"
              autoFocus
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              placeholder="z. B. qwen, goose session, amp"
              className="min-w-0 flex-1 font-mono"
            />
            <Button variant="primary" type="submit" disabled={!custom.trim()} icon={<ArrowRight size={14} />}>
              Starten
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function rank(st: 'ok' | 'missing' | 'unknown' | null): number {
  return st === 'ok' ? 0 : st === null ? 1 : st === 'unknown' ? 2 : 3;
}
