import { Maximize2 } from 'lucide-react';
import { cn } from '../../lib/format';
import { usePersistentState } from '../../hooks/usePersistentState';
import { Button } from '../ui';
import {
  KeybindingsSection,
  LayoutAndBehaviorSection,
  PreviewAndDevicesSection,
  ProjectConfigSection,
  SETTINGS_NAV,
  SETTINGS_PAGE_LABELS,
  T3AndSyncSection,
  type SettingsPageId,
} from '../settings/SettingsSections';

export function SettingsTab() {
  const [page, setPage] = usePersistentState<SettingsPageId>('settingsPage', 'layout');
  const current: SettingsPageId = SETTINGS_PAGE_LABELS[page] ? page : 'layout';

  const openModal = (target: SettingsPageId) => {
    window.dispatchEvent(new CustomEvent<SettingsPageId>('wb-open-settings', { detail: target }));
  };

  return (
    <div className="flex h-full min-h-0 bg-canvas">
      <nav className="flex w-52 shrink-0 flex-col gap-4 overflow-y-auto border-r border-line px-2.5 py-3" aria-label="Einstellungen">
        {SETTINGS_NAV.map((g) => (
          <div key={g.group} className="flex flex-col gap-px">
            <div className="wb-eyebrow px-2.5 pb-1.5">{g.group}</div>
            {g.items.map((it) => {
              const Icon = it.icon;
              const active = it.id === current;
              return (
                <button
                  key={it.id}
                  type="button"
                  data-active={active}
                  onClick={() => setPage(it.id)}
                  className={cn(
                    'flex h-9 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] transition-colors',
                    active
                      ? 'bg-white/[0.12] font-medium text-fg'
                      : 'text-fg/85 hover:bg-white/[0.05] hover:text-fg',
                  )}
                >
                  <Icon className={cn('size-4 shrink-0', active ? 'text-accent-ink' : 'text-muted')} />
                  <span className="truncate">{it.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 px-4 py-4">
          <div className="flex items-center justify-between gap-2 px-1 text-sm">
            <div className="flex items-center gap-1.5">
              <span className="text-muted">Einstellungen</span>
              <span className="text-muted/50">/</span>
              <span className="font-medium text-fg">{SETTINGS_PAGE_LABELS[current]}</span>
            </div>
            <Button size="xs" variant="ghost" icon={<Maximize2 size={12} />} onClick={() => openModal(current)}>
              Groß öffnen
            </Button>
          </div>
          {current === 'layout' && <LayoutAndBehaviorSection />}
          {current === 'preview' && <PreviewAndDevicesSection />}
          {current === 'keybindings' && <KeybindingsSection />}
          {current === 'project' && <ProjectConfigSection />}
          {current === 't3' && <T3AndSyncSection />}
        </div>
      </div>
    </div>
  );
}
