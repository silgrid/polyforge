import { createContext, useContext } from 'react';

export type SettingsFeedback = {
  /** Mirrors the latest confirmed change in the dialog footer's status line. */
  notify: (message: string) => void;
};

export const SettingsFeedbackContext = createContext<SettingsFeedback>({ notify() {} });

export function useSettingsFeedback() {
  return useContext(SettingsFeedbackContext);
}
