// Small shared UI pieces: inline icons (no icon dependency), an icon-only button that still has an
// accessible name, and the sidebar's tab bar. Icons carry no text; the label is the hover title and
// the accessible name (spec §14: the sidebar stays usable with a screen reader and keyboard).

import type { ButtonHTMLAttributes, KeyboardEvent } from 'react';

// 24×24 stroke paths, so one <path> per icon with no fill dependency.
const PATHS = {
  chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  data: 'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3zM4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  settings: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  history: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 7v5l3.5 2',
  stop: 'M6 6h12v12H6z',
  close: 'M18 6 6 18M6 6l12 12',
  plus: 'M12 5v14M5 12h14',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  left: 'M15 18l-6-6 6-6',
  right: 'M9 18l6-6-6-6',
  'arrow-up': 'M12 19V5M5 12l7-7 7 7',
  attach: 'M21.4 11l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5',
  more: 'M12 5.5h.01M12 12h.01M12 18.5h.01',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={name === 'more' ? 3 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Text-free button: `label` is both the accessible name and the hover tooltip. */
export function IconButton({ icon, label, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) {
  return (
    <button type="button" {...rest} className={className ? `icon ${className}` : 'icon'} aria-label={label} title={label}>
      <Icon name={icon} />
    </button>
  );
}

export interface TabDef<T extends string> {
  id: T;
  label: string;
  icon: IconName;
  badge?: number;
}

/** Tab bar with the keyboard model the ARIA tabs pattern expects: arrows, Home and End move selection. */
export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: TabDef<T>[]; value: T; onChange(id: T): void }) {
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.id === value);
    const next: Record<string, number> = {
      ArrowRight: (i + 1) % tabs.length,
      ArrowLeft: (i - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const at = next[e.key];
    const tab = at === undefined ? undefined : tabs[at];
    if (!tab || at === undefined) return;
    e.preventDefault();
    onChange(tab.id);
    (e.currentTarget.children[at] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className="tabs" role="tablist" aria-label="Sidebar sections" onKeyDown={move}>
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`tab-${t.id}`}
          className="tab"
          aria-selected={t.id === value}
          aria-controls={`panel-${t.id}`}
          tabIndex={t.id === value ? 0 : -1}
          onClick={() => onChange(t.id)}
        >
          <Icon name={t.icon} />
          {t.label}
          {t.badge ? (
            <span className="tab-badge" aria-label={`${t.badge} items`}>
              {t.badge}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
