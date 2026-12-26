const paths = {
  spark: 'M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5Z',
  computer: 'M3 4h18v13H3zm4 17h10m-5-4v4',
  terminal: 'M3 5h18v14H3zm4 4 3 3-3 3m6 0h4',
  shield: 'M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5l-8-3Zm-4 10 3 3 5-6',
  paperclip: 'm8 13 6-6a2 2 0 0 1 3 3l-7 7a4 4 0 1 1-6-6l8-8a6 6 0 0 1 8 8l-8 8',
  image: 'M4 5h16v14H4zm0 11 5-5 4 4 3-3 4 4M15 9v.01',
  down: 'm6 9 6 6 6-6',
  // The streaming reply's output (pi-web's arrow beside its estimated tokens).
  output: 'M12 3v17m-6-6 6 6 6-6',
  send: 'M12 19V5M5 12l7-7 7 7',
  stop: 'M6 6h12v12H6z',
  copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
  check: 'M20 6 9 17l-5-5',
  // The design's user message action 新会话 (从此处编辑's arrow is ui/icons.tsx BackIcon).
  flow: 'M6 4v12m0-6h9a4 4 0 0 0 4-4M3 4a3 3 0 1 0 6 0 3 3 0 1 0-6 0m0 15a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 4a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  refresh: 'M20 7v5h-5m4.5-1A8 8 0 1 0 20 15',
  close: 'm6 6 12 12M18 6 6 18',
  locate: 'M6 12a6 6 0 1 0 12 0 6 6 0 1 0-12 0M12 2v4m0 12v4M2 12h4m12 0h4',
  warning: 'M12 3 2 20h20zm0 7v4m0 3v.01',
  prompt: 'M3 4h18v13H9l-6 4zm4 5h10m-10 4h7',
  // A file: an attachment's outline; `document` with lines (a tool's file edit); `tick` the plan card's lighter check.
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  document: 'M6 3h8l4 4v14H6zm8 0v4h4M9 13h6m-6 4h4',
  tick: 'M4 12.5 9 17.5 20 6.5',
};

export function SessionIcon({ name }: { name: keyof typeof paths }) {
  return <svg className="session-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
