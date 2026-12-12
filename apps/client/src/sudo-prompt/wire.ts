export const SUDO_PROMPT = { review: 'native-sudo-prompt:review', reply: 'native-sudo-prompt:reply' } as const;

export type SetupReview = Readonly<{
  host: string; port: number; fingerprint: string; user: string; uid: string; home: string;
  version: string; platform?: string; minClient?: string; sha256: string; uninstall?: true;
}>;
