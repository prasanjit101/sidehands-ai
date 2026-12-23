// Small shared UI pieces: inline icons (no icon dependency) and an icon-only button that still has an
// accessible name. Icons carry no text; the label is the hover title and the accessible name (spec §14:
// the sidebar stays usable with a screen reader and keyboard).

import type { ButtonHTMLAttributes } from 'react';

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
  down: 'M6 9l6 6 6-6',
  more: 'M12 5.5h.01M12 12h.01M12 18.5h.01',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  record: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM12 12h.01',
  image: 'M4 5h16v14H4zM9 11a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM20 16l-4.5-4.5L6 21',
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

/** What a file card needs to know: the same shape for a pending attachment and for one in the conversation. */
export interface CardFile {
  name: string;
  kind: 'image' | 'text';
  mimeType: string;
  /** A small preview of an image; absent for text files and when one could not be drawn. */
  thumb?: string;
}

/**
 * Attached files as small cards (spec §7.7): an image shows itself, anything else shows its kind and its name in one
 * line. They are what the message carried, so they read as objects, not as a run-on list of names.
 */
export function FileCards({ label, files, onRemove }: { label: string; files: readonly CardFile[]; onRemove?(at: number): void }) {
  // A conversation stored by an earlier build names its files and nothing else: the card still reads its name, and
  // anything without one is not a file card at all. The caller's index is kept, so removing a card removes that file.
  const cards = files.map((f, at) => ({ f, at })).filter(({ f }): boolean => typeof f?.name === 'string');
  if (!cards.length) return null;
  return (
    <ul className="file-cards" aria-label={label}>
      {cards.map(({ f, at }) => (
        <li key={`${f.name} ${at}`} className={`file-card ${f.thumb ? 'image' : 'file'}`}>
          {f.thumb ? (
            <div className="file-thumb">
              <img src={f.thumb} alt="" />
            </div>
          ) : (
            <span className="file-kind">
              <Icon name={f.kind === 'image' ? 'image' : 'file'} size={14} />
            </span>
          )}
          <div className="file-name" title={f.name}>
            {f.name}
          </div>
          {onRemove && <IconButton icon="close" className="file-remove" label={`Remove ${f.name}`} onClick={() => onRemove(at)} />}
        </li>
      ))}
    </ul>
  );
}
