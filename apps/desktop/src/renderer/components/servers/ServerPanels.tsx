import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, CircleAlert, CircleCheck, Folder, FolderOpen, Loader2, Pencil, Plus, Server, Trash2, X } from 'lucide-react';
import type { ServerTestResult, WorkbenchServer, WorkbenchServerInput } from '@visual-workbench/core';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import { cn } from '../../lib/format';
import { Badge, Button, IconButton, ModalShell, TextInput } from '../ui';

/*
 * Servers (SSH) the Workbench opens projects on – independent of T3 Code. Shared by
 * Settings → Servers and the "Open a project on a server" dialog (project switcher, empty chat).
 */

export const OPEN_SERVER_EVENT = 'wb:open-server';

/** Opens the "project on a server" dialog from anywhere. */
export function openServerDialog(serverId?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_SERVER_EVENT, { detail: serverId ?? null }));
}

function useServers() {
  const { api } = useWorkbenchState();
  const [servers, setServers] = useState<WorkbenchServer[] | null>(null);
  const reload = useCallback(async () => {
    if (!api.listServers) {
      setServers([]);
      return;
    }
    try {
      setServers(await api.listServers());
    } catch {
      setServers([]);
    }
  }, [api]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { servers, reload };
}

const address = (s: Pick<WorkbenchServer, 'user' | 'host' | 'port'>): string =>
  `${s.user}@${s.host}${s.port && s.port !== 22 ? `:${s.port}` : ''}`;

function TestLine({ result, busy }: { result: ServerTestResult | null; busy: boolean }) {
  if (busy) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted" data-server-test="busy">
        <Loader2 size={13} className="animate-spin" />
        <span>Verbindung wird geprüft …</span>
      </div>
    );
  }
  if (!result) return null;
  return (
    <div
      data-server-test={result.ok ? 'ok' : 'error'}
      className={cn('flex items-start gap-1.5 text-xs leading-snug', result.ok ? 'text-ok' : 'text-danger')}
    >
      {result.ok ? <CircleCheck size={13} className="mt-px shrink-0" /> : <CircleAlert size={13} className="mt-px shrink-0" />}
      <span>{result.detail}</span>
    </div>
  );
}

function FormField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[11px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="text-[11px] text-muted/80">{hint}</span>}
    </label>
  );
}

/** Add or edit a server. Saving tests the connection first; a failed test can still be saved. */
export function ServerForm({
  initial,
  onSaved,
  onCancel,
}: {
  initial?: WorkbenchServer | null;
  onSaved: (server: WorkbenchServer) => void;
  onCancel?: () => void;
}) {
  const { api } = useWorkbenchState();
  const [form, setForm] = useState<WorkbenchServerInput>(() => ({
    id: initial?.id,
    label: initial?.label ?? '',
    host: initial?.host ?? '',
    user: initial?.user ?? '',
    port: initial?.port,
    identityFile: initial?.identityFile ?? '',
  }));
  // Raw text, so "0", "-5" or "abc" reach the check and show an error instead of silently becoming 22.
  const [portText, setPortText] = useState(initial?.port ? String(initial.port) : '');
  const [test, setTest] = useState<ServerTestResult | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<WorkbenchServerInput>) => {
    setForm((f) => ({ ...f, ...patch }));
    setTest(null);
    setError(null);
  };

  const runTest = async (): Promise<ServerTestResult | null> => {
    if (!api.testServer) return null;
    setBusy('test');
    try {
      const res = await api.testServer(form);
      setTest(res);
      return res;
    } catch (err) {
      const res = { ok: false, detail: (err as Error).message };
      setTest(res);
      return res;
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!api.saveServer) return;
    setBusy('save');
    setError(null);
    try {
      const saved = await api.saveServer(form);
      onSaved(saved);
    } catch (err) {
      setError((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-3" data-server-form>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <FormField label="Adresse">
          <TextInput
            autoFocus
            value={form.host}
            onChange={(e) => set({ host: e.target.value })}
            placeholder="z. B. 203.0.113.5 oder dev@server.example.com"
            data-server-field="host"
          />
        </FormField>
        <FormField label="Name (optional)">
          <TextInput value={form.label ?? ''} onChange={(e) => set({ label: e.target.value })} placeholder="z. B. Dev-Server" data-server-field="label" />
        </FormField>
        <FormField label="Benutzer">
          <TextInput value={form.user ?? ''} onChange={(e) => set({ user: e.target.value })} placeholder="root" data-server-field="user" />
        </FormField>
        <FormField label="Port">
          <TextInput
            inputMode="numeric"
            value={portText}
            onChange={(e) => {
              setPortText(e.target.value);
              set({ port: e.target.value.trim() === '' ? undefined : Number(e.target.value.trim()) });
            }}
            placeholder="22"
            data-server-field="port"
          />
        </FormField>
      </div>
      <FormField label="SSH-Schlüssel (optional)" hint="Leer lassen = Standard-Schlüssel dieses Computers (~/.ssh) bzw. SSH-Agent.">
        <TextInput
          value={form.identityFile ?? ''}
          onChange={(e) => set({ identityFile: e.target.value })}
          placeholder="~/.ssh/id_ed25519"
          data-server-field="identityFile"
        />
      </FormField>
      <p className="text-[11px] leading-snug text-muted">
        Die Anmeldung läuft per SSH-Schlüssel – genau wie „ssh benutzer@server“ im Terminal. Passwörter werden nicht gespeichert. Auf dem Server wird python3 gebraucht.
      </p>
      <TestLine result={test} busy={busy === 'test'} />
      {error && (
        <div className="flex items-start gap-1.5 text-xs text-danger" data-server-error>
          <CircleAlert size={13} className="mt-px shrink-0" />
          <span>{error}</span>
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-1.5">
        {onCancel && (
          <Button size="xs" variant="ghost" onClick={onCancel}>
            Abbrechen
          </Button>
        )}
        <Button size="xs" variant="default" disabled={!form.host.trim() || busy !== null} onClick={() => void runTest()} data-server-action="test">
          Verbindung testen
        </Button>
        <Button size="xs" variant="primary" disabled={!form.host.trim() || busy !== null} onClick={() => void save()} data-server-action="save">
          Speichern
        </Button>
      </div>
    </div>
  );
}

/** Settings → Servers. */
export function ServersSettingsBody() {
  const { api, notify } = useWorkbenchState();
  const { servers, reload } = useServers();
  const [editing, setEditing] = useState<WorkbenchServer | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, ServerTestResult | 'busy'>>({});

  // Two-step remove inside the row (translated, styled) instead of a native window.confirm.
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const testOne = async (s: WorkbenchServer) => {
    if (!api.testServer || tests[s.id] === 'busy') return;
    setTests((t) => ({ ...t, [s.id]: 'busy' }));
    const res = await api.testServer(s.id).catch((err: Error) => ({ ok: false, detail: err.message }));
    setTests((t) => ({ ...t, [s.id]: res }));
  };
  const remove = async (s: WorkbenchServer) => {
    if (!api.removeServer) return;
    setConfirmId(null);
    await api.removeServer(s.id);
    notify('ok', `Server „${s.label}“ entfernt`);
    void reload();
  };

  if (!api.listServers) {
    return <p className="px-1 text-xs text-muted">Diese Version unterstützt noch keine Server.</p>;
  }

  return (
    <div className="flex flex-col gap-2.5" data-servers-settings>
      {servers === null ? (
        <div className="flex items-center gap-2 px-1 py-3 text-xs text-muted">
          <Loader2 size={13} className="animate-spin" />
          <span>Server werden geladen …</span>
        </div>
      ) : servers.length === 0 && editing === null ? (
        <div className="rounded-[14px] border border-dashed border-white/[0.1] px-4 py-5 text-center text-xs text-muted" data-servers-empty>
          Noch kein Server hinterlegt. Ohne Server arbeitest du einfach mit Ordnern auf diesem Computer.
        </div>
      ) : (
        <div className="rounded-[14px] border border-white/[0.08] bg-white/[0.02] [&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-white/[0.06]">
          {servers.map((s) =>
            editing !== 'new' && editing?.id === s.id ? (
              <div key={s.id} className="px-4 py-3.5">
                <ServerForm
                  initial={s}
                  onCancel={() => setEditing(null)}
                  onSaved={(saved) => {
                    notify('ok', `Server „${saved.label}“ gespeichert`);
                    setEditing(null);
                    void reload();
                  }}
                />
              </div>
            ) : (
              <div key={s.id} className="flex flex-col gap-2 px-4 py-3" data-server-row={s.source}>
                <div className="flex items-center gap-3">
                  <Server size={15} className="shrink-0 text-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm font-medium text-fg">
                      <span className="truncate" data-no-i18n>{s.label}</span>
                      {s.source === 't3' && <Badge tone="neutral">aus T3 Code</Badge>}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted">{address(s)}</div>
                  </div>
                  <Button size="xs" variant="ghost" disabled={tests[s.id] === 'busy'} onClick={() => void testOne(s)}>
                    Testen
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => openServerDialog(s.id)}>
                    Projekt öffnen
                  </Button>
                  {s.source === 'workbench' && (
                    <>
                      <IconButton size="xs" label="Bearbeiten" onClick={() => setEditing(s)}>
                        <Pencil size={13} />
                      </IconButton>
                      {confirmId === s.id ? (
                        <>
                          <Button size="xs" variant="danger" onClick={() => void remove(s)} data-server-action="confirm-remove">
                            Entfernen
                          </Button>
                          <Button size="xs" variant="ghost" onClick={() => setConfirmId(null)}>
                            Abbrechen
                          </Button>
                        </>
                      ) : (
                        <IconButton size="xs" label="Entfernen (Projekte auf dem Server bleiben unberührt)" onClick={() => setConfirmId(s.id)}>
                          <Trash2 size={13} />
                        </IconButton>
                      )}
                    </>
                  )}
                </div>
                {tests[s.id] && <TestLine busy={tests[s.id] === 'busy'} result={tests[s.id] === 'busy' ? null : (tests[s.id] as ServerTestResult)} />}
              </div>
            ),
          )}
        </div>
      )}
      {editing === 'new' ? (
        <div className="rounded-[14px] border border-white/[0.08] bg-white/[0.02] px-4 py-3.5">
          <ServerForm
            onCancel={() => setEditing(null)}
            onSaved={(saved) => {
              notify('ok', `Server „${saved.label}“ gespeichert`);
              setEditing(null);
              void reload();
            }}
          />
        </div>
      ) : (
        <div>
          <Button size="xs" variant="default" onClick={() => setEditing('new')} data-server-action="add">
            <Plus size={13} />
            Server hinzufügen
          </Button>
        </div>
      )}
    </div>
  );
}

/** Dialog: pick (or add) a server, browse to a folder, open it as the project. */
export function ServerOpenDialog() {
  const { api, notify } = useWorkbenchState();
  const [open, setOpen] = useState(false);
  const { servers, reload } = useServers();
  const [serverId, setServerId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [dir, setDir] = useState('');
  const [listing, setListing] = useState<{ path: string; dirs: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Folder to start in for the next chosen server (set by a "pick inside this workspace" request).
  const startPath = useRef<string | null>(null);
  // Every request gets a ticket: answers for an older server choice (or a closed dialog) are dropped.
  const reqRef = useRef(0);

  const show = useCallback(
    (id: string | null, start: string | null, why: string | null) => {
      reqRef.current++;
      startPath.current = start;
      setOpen(true);
      setServerId(id);
      setAdding(false);
      setListing(null);
      setDir('');
      setError(null);
      setNote(why);
      void reload();
    },
    [reload],
  );

  useEffect(() => {
    const onOpen = (ev: Event) => show((ev as CustomEvent<string | null>).detail ?? null, null, null);
    window.addEventListener(OPEN_SERVER_EVENT, onOpen);
    const off = api.onServerPickFolder?.((req) => show(req.serverId, req.path, req.note ?? null));
    return () => {
      window.removeEventListener(OPEN_SERVER_EVENT, onOpen);
      off?.();
    };
  }, [api, show]);

  const server = servers?.find((s) => s.id === serverId) ?? null;

  const browse = useCallback(
    async (id: string, target: string) => {
      if (!api.listServerDirs) return;
      const ticket = ++reqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.listServerDirs(id, target);
        if (ticket !== reqRef.current) return;
        if (res.ok) {
          setListing({ path: res.path, dirs: res.dirs });
          setDir(res.path);
        } else {
          setError(res.detail ?? 'Ordner konnte nicht gelesen werden.');
        }
      } catch (err) {
        if (ticket === reqRef.current) setError((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      } finally {
        if (ticket === reqRef.current) setLoading(false);
      }
    },
    [api],
  );

  // Choosing a server: start in its last folder, else the home folder.
  useEffect(() => {
    if (!open || !server) return;
    setListing(null);
    setDir('');
    setError(null);
    if (startPath.current === null) setNote(null);
    const start = startPath.current;
    startPath.current = null;
    void browse(server.id, start ?? server.folders?.[0] ?? '~');
  }, [open, server?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) return null;
  const close = () => {
    reqRef.current++;
    setLoading(false);
    setOpening(false);
    setOpen(false);
  };

  const openHere = async (target: string) => {
    if (!server || !api.openServerFolder) return;
    const ticket = ++reqRef.current;
    setOpening(true);
    setError(null);
    const res = await api
      .openServerFolder(server.id, target)
      .catch((err: Error) => ({ ok: false, detail: err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') }));
    if (ticket !== reqRef.current) return;
    setOpening(false);
    if (res.ok) {
      notify('ok', `${target} auf ${server.label} geöffnet`);
      close();
    } else {
      setError(res.detail ?? 'Öffnen fehlgeschlagen.');
    }
  };

  const parent = listing && listing.path !== '/' ? listing.path.replace(/\/[^/]+\/?$/, '') || '/' : null;

  return (
    <ModalShell onClose={close} ariaLabel="Projekt auf einem Server öffnen" className="flex max-h-[min(40rem,90vh)] w-[min(34rem,96vw)] flex-col">
      <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3" data-server-dialog>
        <Server size={15} className="text-muted" />
        <h2 className="flex-1 text-sm font-semibold">Projekt auf einem Server öffnen</h2>
        <IconButton size="xs" label="Schließen" onClick={close}>
          <X size={14} />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3.5">
        {servers === null ? (
          <div className="flex items-center gap-2 text-xs text-muted">
            <Loader2 size={13} className="animate-spin" />
            <span>Server werden geladen …</span>
          </div>
        ) : adding || servers.length === 0 ? (
          <>
            <p className="text-xs leading-snug text-muted">
              {servers.length === 0
                ? 'Noch kein Server hinterlegt. Trag deinen Server ein – die Workbench verbindet sich per SSH und spiegelt das Projekt auf diesen Computer.'
                : 'Neuen Server hinzufügen.'}
            </p>
            <ServerForm
              onCancel={servers.length > 0 ? () => setAdding(false) : close}
              onSaved={(saved) => {
                setAdding(false);
                void reload().then(() => setServerId(saved.id));
              }}
            />
          </>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Server">
              {servers.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  role="radio"
                  aria-checked={s.id === serverId}
                  data-server-pick={s.id}
                  onClick={() => setServerId(s.id)}
                  className={cn(
                    'flex min-w-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors',
                    s.id === serverId ? 'border-accent/60 bg-accent/10 text-fg' : 'border-white/[0.08] text-muted hover:bg-white/[0.04] hover:text-fg',
                  )}
                >
                  <Server size={13} className="shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium" data-no-i18n>{s.label}</span>
                    <span className="block truncate font-mono text-[10px] opacity-75">{address(s)}</span>
                  </span>
                </button>
              ))}
              <button
                type="button"
                onClick={() => setAdding(true)}
                data-server-action="add"
                className="flex items-center gap-1.5 rounded-lg border border-dashed border-white/[0.12] px-2.5 py-1.5 text-xs text-muted hover:bg-white/[0.04] hover:text-fg"
              >
                <Plus size={13} />
                Server hinzufügen
              </button>
            </div>

            {note && server && (
              <div className="flex items-start gap-1.5 rounded-lg border border-warn/30 bg-warn/[0.06] px-2.5 py-2 text-xs leading-snug text-fg/90" data-server-note>
                <CircleAlert size={13} className="mt-px shrink-0 text-warn" />
                <span>
                  {note}
                </span>
              </div>
            )}
            {!server ? (
              <p className="text-xs text-muted">Wähle einen Server.</p>
            ) : (
              <>
                {(server.folders?.length ?? 0) > 0 && (
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted">Zuletzt geöffnet</span>
                    <div className="flex flex-wrap gap-1">
                      {server.folders!.slice(0, 6).map((f) => (
                        <button
                          key={f}
                          type="button"
                          title={f}
                          onClick={() => void openHere(f)}
                          className="flex max-w-full items-center gap-1 rounded-md bg-white/[0.04] px-2 py-1 font-mono text-[11px] text-fg/85 hover:bg-white/[0.08]"
                        >
                          <FolderOpen size={12} className="shrink-0 text-muted" />
                          <span className="truncate">{f}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <IconButton size="xs" label="Übergeordneter Ordner" disabled={!parent || loading} onClick={() => parent && void browse(server.id, parent)}>
                    <ArrowUp size={13} />
                  </IconButton>
                  <TextInput
                    className="flex-1 font-mono text-xs"
                    value={dir}
                    onChange={(e) => setDir(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void browse(server.id, dir);
                    }}
                    placeholder="/home/dev/projekt"
                    aria-label="Ordner auf dem Server"
                    data-server-path
                  />
                  {loading && <Loader2 size={14} className="animate-spin text-muted" />}
                </div>
                <div className="min-h-[9rem] flex-1 overflow-y-auto rounded-lg border border-white/[0.06] bg-black/20 p-1" data-server-dirs>
                  {listing && listing.dirs.length === 0 && !loading && (
                    <div className="px-2 py-4 text-center text-xs text-muted">Keine Unterordner</div>
                  )}
                  {listing?.dirs.map((d) => {
                    const full = `${listing.path === '/' ? '' : listing.path}/${d}`;
                    return (
                      <button
                        key={d}
                        type="button"
                        onClick={() => void browse(server.id, full)}
                        onDoubleClick={() => void openHere(full)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-fg/90 hover:bg-white/[0.06]"
                      >
                        <Folder size={13} className="shrink-0 text-muted" />
                        <span className="truncate">{d}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </>
        )}
        {error && (
          <div className="flex items-start gap-1.5 text-xs text-danger" data-server-error>
            <CircleAlert size={13} className="mt-px shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
      {server && !adding && (servers?.length ?? 0) > 0 && (
        <div className="flex items-center gap-2 border-t border-white/[0.06] px-4 py-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted" title={listing?.path}>
            {listing?.path ?? ''}
          </span>
          <Button size="xs" variant="ghost" onClick={close}>
            Abbrechen
          </Button>
          <Button size="xs" variant="primary" disabled={!listing || opening || loading} onClick={() => listing && void openHere(listing.path)} data-server-action="open">
            {opening ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
            Diesen Ordner öffnen
          </Button>
        </div>
      )}
    </ModalShell>
  );
}
