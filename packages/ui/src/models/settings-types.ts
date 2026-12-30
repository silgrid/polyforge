import type { AccessPoint, Harness, PermissionChoice, PermissionPreset } from '@polyforge/contract';
import type { SettingsChoice } from '../kit/settings/inline.tsx';
import type { SettingsAction, SettingsViewProps } from '../kit/settings/types.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, ModelProbe, ModelProbeResult, SetModelsInput } from './connection-types.ts';
import type { SettingsHarnessCatalogs, SettingsModel } from './model-label.ts';
import type { HarnessSetup } from './useHarnessSetup.ts';

export type SettingsModelMetadata = Partial<{
  contextTokens: number | null; imageInput: boolean | null; efforts: readonly string[] | null;
  inputPrice: number | null; outputPrice: number | null;
}>;
export type SettingsPiAuthorization = { provider: string; method: 'api-key' | 'oauth' | 'unknown' };

export type SettingsModelConnection = {
  id: string;
  name: string;
  harness: Harness;
  authentication: 'third-party';
  status?: { label: string; tone?: 'blue' | 'green' | 'amber' };
  address?: string;
  lastCheck?: string;
  models?: readonly SettingsModel[];
};

export type SettingsHarnessDefaults = {
  harness: Harness;
  model?: string;
  modelOptions?: readonly SettingsChoice[];
  permission?: { requested: PermissionChoice; presets: readonly PermissionPreset[]; description?: string };
  effort?: string;
  effortOptions?: readonly SettingsChoice[];
  effortDescription?: string;
  context?: string;
};

export type SettingsHarnessChange =
  | { harness: Harness; field: 'model' | 'effort' | 'context'; value: string }
  | { harness: Harness; access: AccessPoint };

export type SettingsTier = { id: string; name: string; candidates?: readonly string[]; builtin?: boolean };
export type SettingsModelProps = {
  connections?: readonly SettingsModelConnection[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  piAuthorizations?: readonly SettingsPiAuthorization[];
  onAddConnection?: SettingsAction<ConnectionDraft>;
  onEditConnection?: SettingsAction<ConnectionEdit>;
  onRemoveConnection?: SettingsAction<ConnectionRef>;
  onTestConnection?: SettingsAction<ConnectionRef>;
  onSetModels?: SettingsAction<SetModelsInput>;
  onProbeModels?: (input: ModelProbe) => Promise<ModelProbeResult>;
  onSetModelMetadata?: SettingsAction<ConnectionRef & { modelId: string } & SettingsModelMetadata>;
  modelConnectionsError?: string;
  onSetModelEnabled?: SettingsAction<ConnectionRef & { modelId: string; enabled: boolean }>;
  onSetProviderKey?: SettingsAction<{ provider: string; apiKey: string }>;
  harnessSetup?: HarnessSetup;
  harnessDefaults?: readonly SettingsHarnessDefaults[];
  sessionDefaultsRead?: { loading: boolean; error?: string };
  onChangeHarnessDefault?: SettingsAction<SettingsHarnessChange>;
  tiers?: readonly SettingsTier[];
  onSaveTier?: SettingsAction<{ id: string; candidates: readonly string[]; expected: readonly string[] | null }>;
};
export type SettingsProps = SettingsViewProps & SettingsModelProps;
