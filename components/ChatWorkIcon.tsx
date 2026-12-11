const paths = {
  sparkle: "M8 2.5c.55 3.1 2.4 4.95 5.5 5.5-3.1.55-4.95 2.4-5.5 5.5-.55-3.1-2.4-4.95-5.5-5.5C5.6 7.45 7.45 5.6 8 2.5Z",
  thought: "M13 7.5a5 4 0 1 0-9.4 1.9L2.75 12l2.7-1.05A5 4 0 0 0 13 7.5ZM5.75 7.5h.1m2.1 0h.1m2.1 0h.1",
  file: "M4 2.75h5l3 3v7.5H4zM9 2.75v3h3M6 8h4m-4 2.5h3",
  image: "M2.75 3.75h10.5v8.5H2.75zM3 11l3-3 2.25 2.25 1.5-1.5 3.25 3.25M10.25 6.25h.1",
  search: "M10.8 10.8 14 14M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z",
  write: "M8 3H4v10h8V9m0-6v4m-2-2h4M6.25 9.5h3.5",
  edit: "m3 10.5 7.5-7.5 2.5 2.5L5.5 13H3zM9 4.5 11.5 7",
  terminal: "M2.75 4h10.5v8H2.75zM5 6.25 7 8l-2 1.75m3.5 0H11",
  code: "m5 5-3 3 3 3m6-6 3 3-3 3M9.25 4l-2.5 8",
  web: "M13 8a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM3 8h10M8 3a8 8 0 0 1 0 10M8 3a8 8 0 0 0 0 10",
  link: "m6.5 9.5 3-3M7 4.5l1.25-1.25a3.18 3.18 0 0 1 4.5 4.5L11.5 9M9 11.5l-1.25 1.25a3.18 3.18 0 0 1-4.5-4.5L4.5 7",
  agents: "M8 3.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0ZM3 11.5V10a3.25 3.25 0 0 1 6.5 0v1.5m.5-9a1.75 1.75 0 0 1 0 3.5m1 2.25A2.5 2.5 0 0 1 13 10.7v.8",
  list: "M6.5 4.5h6m-6 3.5h6m-6 3.5h6m-9-7h.1m-.1 3.5h.1m-.1 3.5h.1",
  question: "M13 8a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM6.5 6.65a1.5 1.5 0 1 1 2.2 1.35c-.45.25-.7.55-.7 1M8 10.9h.1",
  tool: "M9.6 3.15a3.3 3.3 0 0 0-4.2 4.2l-2.5 2.5a1.8 1.8 0 1 0 2.55 2.55l2.5-2.5a3.3 3.3 0 0 0 4.2-4.2l-2 2-2.55-2.55 2-2Z",
  down: "m4.5 6.75 3.5 3.5 3.5-3.5",
  up: "m4.5 9.25 3.5-3.5 3.5 3.5",
  retry: "M3 7.5a5 5 0 1 1 1.25 4M3 4v3.5h3.5",
};

export function ChatWorkIcon({ glyph, className }: { glyph: keyof typeof paths; className?: string }) {
  return <svg aria-hidden="true" className={className} width="14" height="14" viewBox="0 0 16 16"
    fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[glyph]} />
  </svg>;
}
