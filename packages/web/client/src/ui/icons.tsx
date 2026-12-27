/** Line icons on a 24 grid, drawn here so that nothing is fetched. */
const PATHS = {
  plus: 'M12 5v14M5 12h14',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM20 20l-4-4',
  menu: 'M4 6h16M4 12h16M4 18h16',
  close: 'M6 6l12 12M18 6 6 18',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  send: 'M12 19V5M5 12l7-7 7 7',
  stop: 'M7 7h10v10H7Z',
  attach: 'M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10 17.5a2 2 0 0 1-3-3l7.5-7.5',
  chat: 'M21 12a8 8 0 0 1-8 8H4l1.6-3.2A8 8 0 1 1 21 12Z',
  runs: 'M4 12h4l3-7 4 14 3-7h2',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2',
  agents: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20a6 6 0 0 1 12 0M16 5a3 3 0 0 1 0 6M18 14.5A6 6 0 0 1 21 20',
  grid: 'M4 4h7v7H4ZM13 4h7v7h-7ZM4 13h7v7H4ZM13 13h7v7h-7Z',
  branch: 'M6 3v12M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 9a9 9 0 0 1-9 9',
  usage: 'M5 20V10M12 20V4M19 20v-7',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0ZM12 17v4',
  health: 'M3 12h4l2-5 4 10 2-5h6',
  book: 'M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3ZM5 17a3 3 0 0 1 3-3h10',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z',
  chevron: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  check: 'M5 12.5l4.5 4.5L19 7',
  copy: 'M9 9h11v11H9ZM5 15H4V4h11v1',
  terminal: 'M4 5h16v14H4ZM7 9l3 3-3 3M12 15h5',
  file: 'M7 3h7l5 5v13H7ZM14 3v5h5',
  edit: 'M4 20h4L19 9l-4-4L4 16ZM13.5 6.5l4 4',
  folder: 'M3 6h6l2 2h10v11H3Z',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  tool: 'M14 6a4 4 0 0 0 5 5l-9 9-4-4 9-9ZM14 6l3-3 4 4-2 4',
  pin: 'M9 4h6l-1 6 3 3H7l3-3ZM12 13v7',
  archive: 'M4 5h16v4H4ZM6 9v10h12V9M10 13h4',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  fork: 'M7 4v5a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3V4M12 12v8',
  retry: 'M4 12a8 8 0 1 0 2.5-5.8M4 4v4h4',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  bell: 'M6 16V10a6 6 0 0 1 12 0v6l2 2H4ZM10 21h4',
  play: 'M8 5l11 7-11 7Z',
  pause: 'M8 5v14M16 5v14',
  alert: 'M12 4 2.5 20h19ZM12 10v4M12 17h.01',
  logout: 'M14 8V5H5v14h9v-3M10 12h10M17 9l3 3-3 3',
  offline: 'M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 4-2.4M15 10.7A10 10 0 0 1 19 13M12 20h.01',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}

const MARK = 'M8 2H24V4H26V30H22V18H10V30H6V4H8Z M10 6V14H22V6Z';

/** The Alran "A". Below 32 px it is flat; above, it has the purple gradient. */
export function Logo({ size = 20, working = false }: { size?: number; working?: boolean }) {
  return (
    <svg className={working ? 'logo logo--working' : 'logo'} width={size} height={size} viewBox="0 0 32 32" shapeRendering="crispEdges" role="img" aria-label={working ? 'Agents are working' : 'Alran'}>
      {size >= 32 && (
        <defs>
          <linearGradient id="alran-mark" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#6c44c4" />
            <stop offset="1" stopColor="#a876ff" />
          </linearGradient>
        </defs>
      )}
      <path fill={size >= 32 ? 'url(#alran-mark)' : '#7c50d5'} fillRule="evenodd" d={MARK} />
    </svg>
  );
}
