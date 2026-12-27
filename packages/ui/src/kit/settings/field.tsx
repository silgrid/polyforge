export const lines = (value: string) => value.split('\n').map(s => s.trim()).filter(Boolean);
export const number = (value: string) => value.trim() ? Number(value) : null;
