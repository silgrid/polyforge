export function latestRead(serial: { current: number }) {
  const seq = ++serial.current;
  return (apply: () => void) => { if (seq === serial.current) apply(); };
}
