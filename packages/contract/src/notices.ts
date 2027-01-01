export type NoticePlace =
  | { profile: string; project: string; wi: string; slug?: string }
  | { session: string; letter: string }
  | { automation: string };
export type NoticeLetter = { from?: string; to?: string; reader?: string; at: string; text?: string };
export type SystemNotice = { id: string; at: string; read: boolean; title: string; reason: string; place?: NoticePlace; why?: string; letter?: NoticeLetter };
export type SystemNotices = { notices: SystemNotice[] };
