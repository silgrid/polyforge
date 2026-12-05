// @polyforge/pf-engine/driver/prompt — Go: internal/polyforge/driver/{spawn,contractblock,subagentrec}.go and the
// leaves of handoff.go, relay.go and supervision.go the adapter shares with the loop and the interaction lanes
// (polyforge#286 dev.29 D2b): the production StepSpawner (prompt assembly, process derivation, hand-off
// collection), the contract block, and the pi subagent recorder. Import from this entry only.

export {
  dirStepDefs,
  defaultEnvelopePollMs,
  teardownBoundMs,
  type StepSpawnAdapterConfig,
  StepSpawnAdapter,
  newStepSpawnAdapter,
  AdapterStepRun,
  type PromptParts,
  dispatchHeading,
  definitionHeading,
  continuationHeading,
  skillHeading,
  paramsChangedHeading,
  subagentsRulesVar,
  piNoSubagents,
  languageInstructionEN,
  languageInstructionZhCN,
  toolNameCorrection,
  stepHeaderFiles,
  renderedDefinitionsDir,
  materializeMarkerRel,
  assembleStepPrompt,
  dispatchPart,
  continuationPart,
  paramsChangedSection,
  changedParams,
  ewrResumeReminder,
  renderSkill,
  piCapabilityFact,
  subagentsFact,
  languageInstruction,
  dispatchLanguage,
  stepHeader,
  readStepDefinition,
  stepUsesSubagentsRules,
  capsuleReclaimed,
  usableTranscript,
  tailLine,
  spawnToken,
} from './spawn.ts';

export { stepAccessRecord, sameAccessRecord, accessFact, accessRestatement } from './access.ts';

export { type ExitedErrorInit, ExitedError, type FinalLookRun } from './supervision.ts';

export { ledgerHandoff, renderStepOrderLines } from './handoff.ts';

export {
  confirmedLifecycle,
  confirmedUser,
  ownerMessageText,
  renderOwnerMessages,
  DeliveryWatch,
  newDeliveryWatch,
  markerKeys,
  type RelayRun,
} from './relay.ts';

export {
  BlockerKindContract,
  contractReasonPrefix,
  ContractRequiredAction,
  contractBlocked,
  snapshotContractMismatch,
  blockOnContract,
} from './contractblock.ts';

export { PiSubagentRecorder, newPiSubagentRecorder, piMessageRecord, subagentFileStem } from './subagentrec.ts';
