// The client's shared desktop components (dialog, confirm, button, empty state, field, toast, theme); styles in ../desktop-surfaces.css.
export { Button } from './Button.tsx';
export type { ButtonKind, ButtonProps, ButtonSize } from './Button.tsx';
export { ConfirmActionDialog, useConfirmAction } from './ConfirmAction.tsx';
export type { ConfirmActionState } from './ConfirmAction.tsx';
export { ConfirmDialog, Dialog, useClosed } from './Dialog.tsx';
export type { ConfirmDialogProps, DialogProps, DialogSize } from './Dialog.tsx';
export { EmptyState } from './EmptyState.tsx';
export { ErrorDetail, failureDetail } from './ErrorDetail.tsx';
export type { ErrorDetailProps } from './ErrorDetail.tsx';
export type { EmptyStateProps } from './EmptyState.tsx';
export { Field } from './Field.tsx';
export type { FieldProps } from './Field.tsx';
export { toast, ToastHost } from './toast.tsx';
export type { ToastOptions, ToastTone } from './toast.tsx';
export { themeChoiceUpdate, themeScheme, themeSwitch, useDocumentTheme, useResolvedTheme } from './theme.ts';
export type { LightTheme, Scheme, Theme, ThemeChoice } from './theme.ts';
export { applyWindowChrome, setAppThemeSource } from './window-chrome.ts';
