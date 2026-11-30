export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';
export const UPDATE_LOCAL_WORKSTATION = 'local-workstation:update';

export function isLocalWorkstationEntry(address: string): boolean {
  // The entry can carry renderer deep links in the query or fragment.
  return address.split(/[?#]/, 1)[0] === `${LOCAL_ORIGIN}/app/`;
}
