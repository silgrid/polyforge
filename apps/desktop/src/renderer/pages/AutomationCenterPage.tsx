import '../lazy-styles.ts?of=@polyforge/ui/automation';
import { lazyView, LoadState } from '../lazy-view.tsx';
import type { useDesktop } from '../useDesktop.tsx';
import { Icon } from './ShellIcon.tsx';

const AutomationsPage = lazyView(
  () => import('@polyforge/ui/automation').then(module => module.AutomationsPage),
  (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what="自动化" failed={failed} />,
);

export function AutomationCenterPage({ state }: { state: ReturnType<typeof useDesktop> }) {
  if (!state.automationsOpen) return null;
  return <div className="shell-center-page">
    <AutomationsPage
      key={state.connection?.key}
      icon={Icon}
      blocked={state.dataBlocked}
      connectionAction={state.dataConnectionAction}
      asked={state.askedAutomation}
      onAsked={state.clearAskedAutomation}
    />
  </div>;
}
