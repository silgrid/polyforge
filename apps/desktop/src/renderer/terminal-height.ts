const desktopMin = 110;
const phoneMin = 200;
const desktopDefaultShare = 0.3;
const phoneDefaultShare = 0.6;

export function terminalMin(phone: boolean): number {
  return phone ? phoneMin : desktopMin;
}

export function terminalMax(room: number, topbar: number): number {
  return Math.max(0, Math.round(room - topbar));
}

export function terminalHeight(room: number, topbar: number, saved: number | undefined, phone: boolean): number {
  const max = terminalMax(room, topbar);
  const min = Math.min(terminalMin(phone), max);
  const share = saved ?? (phone ? phoneDefaultShare : desktopDefaultShare);
  return Math.round(Math.max(min, Math.min(room * share, max)));
}

export function terminalShareOf(height: number, room: number, topbar: number, phone: boolean): number | undefined {
  const max = terminalMax(room, topbar);
  if (room <= 0 || max <= 0) return undefined;
  const min = Math.min(terminalMin(phone), max);
  const clamped = Math.round(Math.max(min, Math.min(height, max)));
  return Math.min(0.9999, Math.max(0.0001, clamped / room));
}
