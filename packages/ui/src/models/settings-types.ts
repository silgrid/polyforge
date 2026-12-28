import type { AccessPoint, Harness, PermissionChoice, PermissionPreset } from '@polyforge/contract';
import type { SettingsChoice } from '../kit/settings/inline.tsx';
import type { SettingsAction, SettingsViewProps } from '../kit/settings/types.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, ModelProbe, ModelProbeResult, SetModelsInput } from './connection-types.ts';
import type { SettingsHarnessCatalogs, SettingsModel } from './model-label.ts';
import type { HarnessSetup } from './useHarnessSetup.ts';

/** Pi's models.json fields. null restores Pi's default; an empty efforts list means no reasoning. */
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
  /** The new-session point: the host's preset table, worded for the harness, as a session's chip has it. */
  permission?: { requested: PermissionChoice; presets: readonly PermissionPreset[]; description?: string };
  effort?: string;
  effortOptions?: readonly SettingsChoice[];
  effortDescription?: string;
};

/** `access` is a point the host gave, posted back. */
export type SettingsHarnessChange =
  | { harness: Harness; field: 'model' | 'effort'; value: string }
  | { harness: Harness; access: AccessPoint };

/**
 * The default chain shows an empty placeholder when host.default_models is unset.
 */
export type SettingsTier = { id: string; name: string; candidates?: readonly string[]; builtin?: boolean };
export type SettingsModelProps = {
  connections?: readonly SettingsModelConnection[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  piAuthorizations?: readonly SettingsPiAuthorization[];
  onAddConnection?: SettingsAction<ConnectionDraft>;
  onEditConnection?: SettingsAction<ConnectionEdit>;
  /** The host refuses while a model of it is in use. */
  onRemoveConnection?: SettingsAction<ConnectionRef>;
  onTestConnection?: SettingsAction<ConnectionRef>;
  /** One write. */
  onSetModels?: SettingsAction<SetModelsInput>;
  /** Nothing is saved. Rejects with the host's reason. */
  onProbeModels?: (input: ModelProbe) => Promise<ModelProbeResult>;
  onSetModelMetadata?: SettingsAction<ConnectionRef & { modelId: string } & SettingsModelMetadata>;
  modelConnectionsError?: string;
  onSetModelEnabled?: SettingsAction<ConnectionRef & { modelId: string; enabled: boolean }>;
  /** Into Pi's native auth.json. */
  onSetProviderKey?: SettingsAction<{ provider: string; apiKey: string }>;
  harnessSetup?: HarnessSetup;
  harnessDefaults?: readonly SettingsHarnessDefaults[];
  sessionDefaultsRead?: { loading: boolean; error?: string };
  onChangeHarnessDefault?: SettingsAction<SettingsHarnessChange>;
  tiers?: readonly SettingsTier[];
  /** `id` 'default', written against the list read (`expected`, null for no row); an empty list removes the row. */
  onSaveTier?: SettingsAction<{ id: string; candidates: readonly string[]; expected: readonly string[] | null }>;
};
export type SettingsProps = SettingsViewProps & SettingsModelProps;
