import { paneFoldPaths } from '@polyforge/ui/kit/components';

const icons = {
  station: 'M2 2.8h12v8.1H2zM8 11v2.2m-3 0h6',
  bell: 'M3 11.6 4.2 10V7a3.8 3.8 0 0 1 7.6 0v3l1.2 1.6ZM8 3.2V1.9M6.5 13.4a1.6 1.6 0 0 0 3 0',
  bug: 'M5.5 6.6a2.5 2.5 0 0 1 5 0v3.6a2.5 2.5 0 0 1-5 0ZM5.5 8.4H2.8m10.4 0h-2.7m-5 2.4-2 1.5m7-1.5 2 1.5M5.7 5.4 3.9 4m6.4 1.4L12.1 4M6.6 4.3 5.9 2.6m3.5 1.7.7-1.7',
  jobs: 'M4 5v6m2-2.7c3.2 0 5-1.7 5-3.3M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  document: 'M4 2h5.3L12 4.7V14H4zM9 2v3h3M6 8.5h4M6 11h4',
  folder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8z',
  session: 'M2.4 2.8h11.2v8.1H6l-3.6 2.2V2.8Zm3 3.1h5.2M5.4 8h3.8',
  plus: 'M8 3.4v9.2M3.4 8h9.2',
  close: 'm4.5 4.5 7 7m0-7-7 7',
  chevron: 'm4.5 6.5 3.5 3 3.5-3',
  refresh: 'M13.3 6.4a5.5 5.5 0 1 0-.7 4.4m.7-7.4v3.2H10',
  settings: 'M2 4h12m-12 4h12M2 12h12M6 2.4v3.2m4 .8v3.2M5 10.4v3.2',
  menu: 'M2 4h12M2 8h12M2 12h12',
  message: 'M2.5 2.5h11v8H6l-3.5 3v-11Zm3 3h5m-5 2.5h3',
  terminal: 'M1.5 3h13v10h-13zM4 5.5 6.5 8 4 10.5M8.5 10.5h3',
  grid: 'M3 3h3.5v3.5H3zM9.5 3H13v3.5H9.5zM3 9.5h3.5V13H3zM9.5 9.5H13V13H9.5z',
  moon: 'M13.6 9.4A5.8 5.8 0 0 1 6.6 2.4a5.8 5.8 0 1 0 7 7Z',
  auto: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Zm0 0v11m2-10.6v10.2m2-8.4v6.6',
  mist: 'M8 2.2c2.4 2.9 4 5 4 7a4 4 0 0 1-8 0c0-2 1.6-4.1 4-7Z',
  sun: 'M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13M3 13l1.5-1.5m7-7L13 3',
  arrow: 'M2.5 8h10.8M9.5 4.5 13 8l-3.5 3.5',
  check: 'm3 8 3.5 3.5L13 5',
  search: 'M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3',
  link: 'm6.5 9.5 3-3M6 5.5l1.5-1.5a2.8 2.8 0 1 1 4 4L10 9.5m0 1L8.5 12a2.8 2.8 0 1 1-4-4L6 6.5',
  more: 'M3.6 8h.01M8 8h.01M12.4 8h.01',
  workspace: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8zM5 9h6',
  archive: 'M2 3h12v3H2zM3 6v7h10V6M6.5 8.5h3',
  flow: 'M2 3h3.5v3H2zM10.5 3H14v3h-3.5zM6.2 10h3.6v3H6.2zM5.5 4.5h5M3.8 6v1.8c0 .7.5 1.2 1.2 1.2H8v1M12.2 6v1.8c0 .7-.5 1.2-1.2 1.2H8',
  pin: 'M5.2 2.5h5.6M6.2 2.5v4L4 9.2h8L9.8 6.5v-4M8 9.2v4.3',
  book: 'M8 4.2C6.8 3.2 5 2.8 2.5 2.8v9.4c2.5 0 4.3.4 5.5 1.4 1.2-1 3-1.4 5.5-1.4V2.8c-2.5 0-4.3.4-5.5 1.4Zm0 0v9.4',
  bolt: 'M9 1.8 4.2 8.8h3.6L7 14.2l4.8-7H8.2Z',
  agent: 'M3 5.5h10v7H3zM8 5.5V3M6.8 3h2.4M6.2 8.2v1.4M9.8 8.2v1.4M1.4 8v2.2M14.6 8v2.2',
  preview: 'M9 2.5h4.5V7m0-4.5-6 6M12 9.5v4H2.5V4h4',
  help: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM6.4 6.5a1.6 1.6 0 1 1 2.5 1.3c-.6.4-.9.7-.9 1.3M8 11h.01',
  railFold: paneFoldPaths.foldLeft,
  railUnfold: paneFoldPaths.unfoldLeft,
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}
