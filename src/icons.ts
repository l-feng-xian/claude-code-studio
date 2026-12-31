// Lightweight inline SVG icon set. No icon font, no external requests.
// Both cloud strokes start on the left, so the outline draws in one direction.
const cloudTop = "M1.2 14C1.2 12 2.3 10.2 4.1 9.2C5 5.5 7.5 3.4 11.1 3.4C14.4 3.4 16.7 5 18 7.6C21 8.3 22.8 10.8 22.8 14";
const cloudBottom = "M1.2 14C1.2 18 3.7 20.6 7.1 20.6H16.6C20.2 20.6 22.8 18 22.8 14";
const P: Record<string, string> = {
  // Each paired path has two equal strokes, normalized to 100 units each.
  claude: `<g class="claude-rays" fill="none" stroke="currentColor" stroke-width="2.35" stroke-linecap="round">
      <path pathLength="200" d="M12 12 1.9 9.3M12 12 1.9 14.7"/>
      <path pathLength="200" d="M12 12 4.6 4.6M12 12 4.6 19.4"/>
      <path pathLength="200" d="M12 12 9.3 1.9M12 12 9.3 22.1"/>
      <path pathLength="200" d="M12 12 14.7 1.9M12 12 14.7 22.1"/>
      <path pathLength="200" d="M12 12 19.4 4.6M12 12 19.4 19.4"/>
      <path pathLength="200" d="M12 12 22.1 9.3M12 12 22.1 14.7"/>
    </g>`,
  codex: `<path class="codex-cloud" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-opacity=".48" d="${cloudTop} ${cloudBottom}"/>
    <g class="codex-lines" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round">
      <path pathLength="100" d="${cloudTop}"/>
      <path pathLength="100" d="${cloudBottom}"/>
    </g>
    <g class="codex-prompt" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path class="codex-chevron" pathLength="100" d="m6.5 9.5 3.5 3.1-3.5 3.1"/>
      <path class="codex-cursor" pathLength="100" d="M13 15.7h4.5"/>
    </g>`,
  activityLines: `<g class="activity-lines" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round">
      <path pathLength="200" d="M5 12V6M5 12v6"/>
      <path pathLength="200" d="M12 12V3M12 12v9"/>
      <path pathLength="200" d="M19 12V6M19 12v6"/>
    </g>`,
  spark: `<path d="M12 2.6v18.8M2.6 12h18.8M5.35 5.35l13.3 13.3M18.65 5.35L5.35 18.65" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`,
  plus: `<path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  close: `<path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  chevronRight: `<path d="M9 5.5l6.5 6.5L9 18.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  chevronDown: `<path d="M5.5 9L12 15.5 18.5 9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  folder: `<path d="M3.5 7.2c0-1 .8-1.7 1.7-1.7h4.2l2 2.1h7.4c1 0 1.7.8 1.7 1.7v7.9c0 1-.8 1.7-1.7 1.7H5.2c-1 0-1.7-.8-1.7-1.7V7.2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>`,
  folderOpen: `<path d="M3.5 7.2c0-1 .8-1.7 1.7-1.7h4.2l2 2.1h7.4c1 0 1.7.8 1.7 1.7v1H3.5V7.2zM3.5 10.3h17.4l-1.6 8.1c-.15.8-.85 1.4-1.67 1.4H5.1c-1 0-1.75-.85-1.6-1.84l0-7.66z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/>`,
  folderPlus: `<path d="M3.5 7.2c0-1 .8-1.7 1.7-1.7h4.2l2 2.1h7.4c1 0 1.7.8 1.7 1.7v7.9c0 1-.8 1.7-1.7 1.7H5.2c-1 0-1.7-.8-1.7-1.7V7.2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 10.8v5.2M9.4 13.4h5.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  panelLeft: `<rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M9.2 4.5v15" stroke="currentColor" stroke-width="1.6"/>`,
  refresh: `<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4.2h-4.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  history: `<path d="M3.8 12a8.2 8.2 0 1 0 2.5-5.9L3.6 8.6M3.6 4.6v4.2h4.2" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 7.6V12l3 1.8" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  bookmark: `<path d="M6.5 4.5h11c.6 0 1 .45 1 1v14.2L12 16.2l-6.5 3.5V5.5c0-.55.45-1 1-1z" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>`,
  bookmarkFilled: `<path d="M6.5 4.5h11c.6 0 1 .45 1 1v14.2L12 16.2l-6.5 3.5V5.5c0-.55.45-1 1-1z" fill="currentColor"/>`,
  newChat: `<circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 8v8M8 12h8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  send: `<path d="M12 19V5.5M6.2 11.2L12 5.4l5.8 5.8" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>`,
  stop: `<rect x="6.6" y="6.6" width="10.8" height="10.8" rx="2" fill="currentColor"/>`,
  attach: `<path d="M12 5.5v13M5.5 12h13" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  bolt: `<path d="M13.2 2.8L5 13.4h5.6L9.8 21.2 18.8 10h-5.8l.2-7.2z" fill="currentColor"/>`,
  boltLine: `<path d="M13.2 2.8L5 13.4h5.6L9.8 21.2 18.8 10h-5.8l.2-7.2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>`,
  shield: `<path d="M12 3.2l7.2 2.7v5.3c0 4.5-2.9 7.9-7.2 9.6-4.3-1.7-7.2-5.1-7.2-9.6V5.9L12 3.2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>`,
  shieldCheck: `<path d="M12 3.2l7.2 2.7v5.3c0 4.5-2.9 7.9-7.2 9.6-4.3-1.7-7.2-5.1-7.2-9.6V5.9L12 3.2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8.6 12l2.4 2.4 4.4-4.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  ban: `<circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M6.1 6.1l11.8 11.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  bell: `<path d="M6.3 16.6V11a5.7 5.7 0 0 1 11.4 0v5.6l1.6 2.1H4.7l1.6-2.1z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 20.3a2.15 2.15 0 0 0 4 0" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
  pin: `<path d="M9.2 3.8h5.6l-.9 5 3.1 3.3H7l3.1-3.3-.9-5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 12.1v8.1" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  edit: `<path d="M4.5 19.5l1-4.3L16.2 4.5c.6-.6 1.55-.6 2.15 0l1.15 1.15c.6.6.6 1.55 0 2.15L8.8 18.5l-4.3 1z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M14.2 6.6l3.2 3.2" stroke="currentColor" stroke-width="1.6"/>`,
  terminal: `<rect x="3" y="4.5" width="18" height="15" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7.2 9.5l3.2 2.7-3.2 2.7M12.8 15.2h4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  search: `<circle cx="11" cy="11" r="6.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M16 16l4.4 4.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  globe: `<circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.6 12h16.8M12 3.4c2.4 2.4 3.6 5.3 3.6 8.6s-1.2 6.2-3.6 8.6c-2.4-2.4-3.6-5.3-3.6-8.6s1.2-6.2 3.6-8.6z" fill="none" stroke="currentColor" stroke-width="1.45"/>`,
  file: `<path d="M6.2 3.2h7.2l4.4 4.4v12.2c0 .55-.45 1-1 1H6.2c-.55 0-1-.45-1-1V4.2c0-.55.45-1 1-1z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M13.2 3.4v4.4h4.4" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/>`,
  fileText: `<path d="M6.2 3.2h7.2l4.4 4.4v12.2c0 .55-.45 1-1 1H6.2c-.55 0-1-.45-1-1V4.2c0-.55.45-1 1-1z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M8.2 11.5h7.4M8.2 14.8h7.4M8.2 18h4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>`,
  fileCode: `<path d="M6.2 3.2h7.2l4.4 4.4v12.2c0 .55-.45 1-1 1H6.2c-.55 0-1-.45-1-1V4.2c0-.55.45-1 1-1z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M10.2 11.2L8 13.6l2.2 2.4M13.8 11.2l2.2 2.4-2.2 2.4" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>`,
  fileImage: `<path d="M6.2 3.2h7.2l4.4 4.4v12.2c0 .55-.45 1-1 1H6.2c-.55 0-1-.45-1-1V4.2c0-.55.45-1 1-1z" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><circle cx="9.4" cy="12.6" r="1.3" fill="currentColor"/><path d="M7.4 18l2.9-2.9 1.9 1.7 1.8-1.9 2.8 3.1" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>`,
  copy: `<rect x="8.4" y="8.4" width="11.2" height="11.2" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M15.6 8.2V6.4c0-1-.8-1.8-1.8-1.8H6.4c-1 0-1.8.8-1.8 1.8v7.4c0 1 .8 1.8 1.8 1.8h1.8" fill="none" stroke="currentColor" stroke-width="1.6"/>`,
  external: `<path d="M13.5 4.5H19.5V10.5M19.2 4.8l-8.4 8.4M18.2 13.8v4.4c0 .8-.65 1.4-1.4 1.4H5.4c-.8 0-1.4-.65-1.4-1.4V6.8c0-.8.65-1.4 1.4-1.4h4.4" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  zoomIn: `<circle cx="11" cy="11" r="6.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M16 16l4.4 4.4M11 8.2v5.6M8.2 11h5.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  zoomOut: `<circle cx="11" cy="11" r="6.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M16 16l4.4 4.4M8.2 11h5.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  fit: `<path d="M9 4.5H4.5V9M15 4.5h4.5V9M9 19.5H4.5V15M15 19.5h4.5V15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  check: `<path d="M5 12.6l4.6 4.6L19 6.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
  alert: `<path d="M12 3.6L21.2 19.6H2.8L12 3.6z" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M12 9.4v4.6M12 16.8v.2" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"/>`,
  clock: `<circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 7v5.2l3.4 2" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  arrowUp: `<path d="M12 19.5v-15M6 10.6l6-6.1 6 6.1" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>`,
  arrowDown: `<path d="M12 4.5v15M6 13.4l6 6.1 6-6.1" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>`,
  more: `<circle cx="5.2" cy="12" r="1.55" fill="currentColor"/><circle cx="12" cy="12" r="1.55" fill="currentColor"/><circle cx="18.8" cy="12" r="1.55" fill="currentColor"/>`,
  lock: `<rect x="5" y="10.4" width="14" height="10" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.65"/><path d="M8 10.2V7.8a4 4 0 0 1 8 0v2.4" fill="none" stroke="currentColor" stroke-width="1.65"/>`,
  trash: `<path d="M4.5 6.8h15M9.4 6.6V4.8h5.2v1.8M6.6 6.9l.9 12.2c.06.9.8 1.6 1.7 1.6h5.6c.9 0 1.64-.7 1.7-1.6l.9-12.2M10 10.8v6M14 10.8v6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  branch: `<circle cx="6.5" cy="5.2" r="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6.5" cy="18.8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="17.5" cy="7.8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.5 7.4v9.2M17.5 10V11c0 2.2-1.8 3.4-4 3.4H8.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
  sun: `<circle cx="12" cy="12" r="4.1" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M18.5 5.5l-1.7 1.7M7.2 16.8l-1.7 1.7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  moon: `<path d="M19.6 14.6A8.4 8.4 0 0 1 9.4 4.4a8.6 8.6 0 1 0 10.2 10.2z" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>`,
  question: `<circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M9.4 9.4a2.7 2.7 0 1 1 4.2 2.3c-.9.55-1.5 1-1.5 2.2M12 16.9v.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  thought: `<path d="M9.2 17.5a5.7 5.7 0 1 1 5.4-.2M9.5 20.2h4.8M10.4 17.5h3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  wrap: `<path d="M4 6.5h16M4 12h12.5a3 3 0 1 1 0 6H12m0 0l2.2-2.2M12 18l2.2 2.2M4 17.5h4" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  list: `<path d="M8.5 6.5H20M8.5 12H20M8.5 17.5H20" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="4.8" cy="6.5" r="1.2" fill="currentColor"/><circle cx="4.8" cy="12" r="1.2" fill="currentColor"/><circle cx="4.8" cy="17.5" r="1.2" fill="currentColor"/>`,
  eye: `<path d="M2.6 12S6 5.8 12 5.8 21.4 12 21.4 12 18 18.2 12 18.2 2.6 12 2.6 12z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.9" fill="none" stroke="currentColor" stroke-width="1.6"/>`,
  code: `<path d="M9 6.5L3.5 12 9 17.5M15 6.5l5.5 5.5L15 17.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  filter: `<path d="M3.5 5.2h17l-6.6 7.6v5.4l-3.8 1.9v-7.3L3.5 5.2z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>`,
  archive: `<rect x="3.3" y="4.2" width="17.4" height="4.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 8.4v9.9c0 .8.65 1.4 1.45 1.4h11.1c.8 0 1.45-.6 1.45-1.4V8.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 10.8v5.4M9.8 13l2.2 2.2L14.2 13" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  unarchive: `<rect x="3.3" y="4.2" width="17.4" height="4.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 8.4v9.9c0 .8.65 1.4 1.45 1.4h11.1c.8 0 1.45-.6 1.45-1.4V8.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 16.2v-5.4M9.8 13l2.2-2.2 2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  upload: `<path d="M12 20.2V8.8M7.6 13l4.4-4.4 4.4 4.4M4.2 6.8V5.2c0-.8.65-1.4 1.4-1.4h12.8c.75 0 1.4.6 1.4 1.4v1.6" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`,
  download: `<path d="M12 3.8v11.4M7.6 11l4.4 4.4L16.4 11M4.2 17.2v1.6c0 .8.65 1.4 1.4 1.4h12.8c.75 0 1.4-.6 1.4-1.4v-1.6" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`,
  refs: `<path d="M10.6 13.4a4 4 0 0 0 5.65 0l2.55-2.55a4 4 0 0 0-5.65-5.65l-1.2 1.2M13.4 10.6a4 4 0 0 0-5.65 0L5.2 13.15a4 4 0 0 0 5.65 5.65l1.2-1.2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`,
  gear: `<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.7"/>`,
  scan: `<path d="M4 8.4V5.8C4 4.8 4.8 4 5.8 4h2.6M15.6 4h2.6c1 0 1.8.8 1.8 1.8v2.6M20 15.6v2.6c0 1-.8 1.8-1.8 1.8h-2.6M8.4 20H5.8C4.8 20 4 19.2 4 18.2v-2.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.8 12h14.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="0.1 3.2"/>`,
  cursor: `<path d="M5.2 3.6l12.6 7.2-5.4 1.6-2.3 5.2-4.9-14z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>`,
  minus: `<path d="M5 12h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  sync: `<path d="M4.2 10.5A8 8 0 0 1 18 6.6l1.8 1.9M19.8 13.5A8 8 0 0 1 6 17.4l-1.8-1.9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M19.8 4.2v4.3h-4.3M4.2 19.8v-4.3h4.3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  undo: `<path d="M8.5 5.2L4 9.7l4.5 4.5M4.4 9.7h9.3a6 6 0 0 1 0 12H9.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  info: `<circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 11v5.2M12 7.9v.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  link: `<path d="M10.2 13.8a4.2 4.2 0 0 0 6 0l2.6-2.6a4.2 4.2 0 0 0-6-6l-1.1 1.1M13.8 10.2a4.2 4.2 0 0 0-6 0l-2.6 2.6a4.2 4.2 0 0 0 6 6l1.1-1.1" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`,
  pr: `<circle cx="6.4" cy="5.4" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6.4" cy="18.6" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="17.6" cy="8.2" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.4 7.4v9.2M17.6 10.2v.8c0 2.6-1.8 3.8-4.4 3.8H8.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M10.6 12.8l-2 2 2 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  cloud: `<path d="M7.2 18.6h10.2a4 4 0 0 0 .9-7.9A6 6 0 0 0 6.6 9.5a4.6 4.6 0 0 0 .6 9.1z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 11.2v5.2M9.8 14.2L12 16.4l2.2-2.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  commit: `<circle cx="12" cy="12" r="3.4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 3.4v5.2M12 15.4v5.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  cut: `<circle cx="6" cy="6" r="2.6" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6" cy="18" r="2.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8.1 8.1L20 20M20 4L8.1 15.9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
  paste: `<rect x="8" y="3" width="8" height="4" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M16 5h2.2c.9 0 1.6.7 1.6 1.6v12.8c0 .9-.7 1.6-1.6 1.6H5.8c-.9 0-1.6-.7-1.6-1.6V6.6c0-.9.7-1.6 1.6-1.6H8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>`,
  fontSize: `<path d="M21 14h-5M16 16v-3.5a2.5 2.5 0 0 1 5 0V16M4.5 13h6M3 16l4.5-12 4.5 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  sliders: `<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  activity: `<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  cornerDown: `<path d="M20 4v7a4 4 0 0 1-4 4H4M9 10l-5 5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  quote: `<path d="M9.5 7.6C6.4 8.8 4.6 11 4.6 14.2v2.6h4.9v-4.9H7.2c.1-1.3.9-2.3 2.6-3l-.3-1.3zM19 7.6c-3.1 1.2-4.9 3.4-4.9 6.6v2.6h4.9v-4.9h-2.3c.1-1.3.9-2.3 2.6-3L19 7.6z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>`,
  fork: `<circle cx="6.2" cy="5.2" r="2.1" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="17.8" cy="5.2" r="2.1" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="18.8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.2 7.4v1.2c0 2 1.6 3.4 3.6 3.4h4.4c2 0 3.6-1.4 3.6-3.4V7.4M12 12v4.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
  bookmarkLines: `<path d="M6.5 4.5h11c.6 0 1 .45 1 1v14.2L12 16.2l-6.5 3.5V5.5c0-.55.45-1 1-1z" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M9.2 8.6h5.6M9.2 11.8h3.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`,
  tasks: `<rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7.3 9l1.3 1.3 2.3-2.4M7.3 14.8l1.3 1.3 2.3-2.4M14 9.3h3.2M14 15.1h3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
};

export const WIN_ICONS = {
  min: `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M0.5 5h9" stroke="currentColor" stroke-width="1"/></svg>`,
  max: `<svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1"/></svg>`,
  restore: `<svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="2.5" width="7" height="7" rx="0.8" fill="none" stroke="currentColor" stroke-width="1"/><path d="M2.5 2.5V1.3c0-.4.3-.8.8-.8h5.4c.4 0 .8.3.8.8v5.4c0 .4-.3.8-.8.8H7.5" fill="none" stroke="currentColor" stroke-width="1"/></svg>`,
  close: `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M0.6 0.6l8.8 8.8M9.4 0.6L0.6 9.4" stroke="currentColor" stroke-width="1"/></svg>`,
};

export function ico(name: string, cls = ""): string {
  const body = P[name] ?? P.file;
  return `<svg class="ico ${cls}" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">${body}</svg>`;
}

const EXT_COLORS: Record<string, string> = {
  ts: "#4f9cf0", tsx: "#4f9cf0", mts: "#4f9cf0", cts: "#4f9cf0",
  js: "#e6c34a", jsx: "#e6c34a", mjs: "#e6c34a", cjs: "#e6c34a",
  json: "#e0a34a", jsonc: "#e0a34a", json5: "#e0a34a",
  md: "#6aa9f0", mdx: "#6aa9f0", markdown: "#6aa9f0",
  css: "#c678dd", scss: "#c678dd", sass: "#c678dd", less: "#c678dd",
  html: "#e06c5a", htm: "#e06c5a", vue: "#54c08a", svelte: "#e06c5a",
  png: "#b48ef0", jpg: "#b48ef0", jpeg: "#b48ef0", gif: "#b48ef0", webp: "#b48ef0", svg: "#e0a34a", ico: "#b48ef0", bmp: "#b48ef0",
  rs: "#e08a5a", py: "#68b88a", go: "#5cc2d6", java: "#e06c5a", rb: "#e06c5a", php: "#9b8cf0",
  yml: "#c678dd", yaml: "#c678dd", toml: "#c678dd", ini: "#c678dd", conf: "#c678dd", env: "#e6c34a",
  sh: "#68b88a", bash: "#68b88a", zsh: "#68b88a", ps1: "#6aa9f0", bat: "#6aa9f0", cmd: "#6aa9f0",
  sql: "#e0a34a", pdf: "#e06c5a", txt: "#a8a49d", log: "#a8a49d", lock: "#8d8a84",
  mp3: "#b48ef0", wav: "#b48ef0", mp4: "#b48ef0", webm: "#b48ef0", mov: "#b48ef0",
};

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"]);
const IMAGE_VIEW_EXTS = new Set([...IMAGE_EXTS, "pdf", "mp3", "wav", "ogg", "m4a", "flac", "aac", "mp4", "webm", "mov", "m4v", "ogv"]);

export function extOf(path: string): string {
  const base = path.replace(/\\/g, "/").split("/").pop() || "";
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : "";
}

export function fileIcon(path: string, size = 15): string {
  const ext = extOf(path);
  const color = EXT_COLORS[ext] || "#8f9aa8";
  const name = IMAGE_EXTS.has(ext) ? "fileImage" : ext === "md" || ext === "mdx" || ext === "txt" ? "fileText" : ["ts", "tsx", "js", "jsx", "json", "rs", "py", "go", "html", "css", "vue", "yml", "yaml", "toml"].includes(ext) ? "fileCode" : "file";
  const body = P[name];
  return `<svg class="ico file-ico" viewBox="0 0 24 24" width="${size}" height="${size}" style="color:${color}" aria-hidden="true">${body}</svg>`;
}

export function isPreviewableMedia(ext: string): boolean {
  return IMAGE_VIEW_EXTS.has(ext);
}
