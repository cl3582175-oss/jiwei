import type {
  IndependentMediaReference,
  IndependentMediaReferencePreparation,
  IndependentMediaReferenceReceipt
} from './knowledgeIndependentMediaReference'
import type { z } from 'zod'
import type { IssueResolutionView, IssueResolutionPreview, IssueResolutionResult } from './knowledgeIssueResolution'
import type {
  healthInputs,
  HealthFiltersSchema,
  HealthScopeSchema,
  HealthTabSchema,
  HealthLocationPrefsSchema,
  SelectionSchema,
  WorkRequestSchema,
  PatchSchema,
  EvalCaseSchema,
  DatasetCaseDraftSchema,
  DatasetConfirmationSchema,
  GateRulesSchema
} from './knowledgeHealthSchemas'
import type {
  SourceRef,
  SourceLocation,
  SourceSpanRef,
  Measured,
  SourceIR,
  SemanticUnit,
  RetrievalProjection,
  CoverageInventory,
  EvidenceEnvelope,
  EvidenceRef,
  EvidenceBundle,
  CitationLedger,
  TransportEvidence,
  QueryPlan,
  EvaluationPlan,
  ExpectedCaseMatrix,
  AuthorizationContext,
  FrozenLexicalBinding,
  FrozenVectorBinding,
  VectorUnavailable,
  SourceCapabilities,
  ProcessStatusSchema,
  ModelTarget,
  BudgetSchema
} from './ragCore'
import type { ContextObservation, ObservedModelEvidenceAttempt } from './modelDiagnostics'
import type { RetrievalTraceEvent } from './retrievalDiagnostics'
import type { aggregateExpectedMetrics, ExpectedMetricOutcome } from './ragMetrics'
import type { EvaluationBreakdown, EvaluationCellAttribution, EvaluationCostSummary } from './ragEvaluationAnalysis'
import type { MultimodalVerification, SpeakerReferenceChoices } from './knowledgeMultimodal'
import type { StrategyVersion, StrategyComparison, AuxiliaryMetadataView, StrategyBuildContext } from './knowledgeStrategies'
import type { CoverageMatrixView, ResourceWaterfallView, CoverageSupplement, CoverageWitnessView } from './knowledgeCoverage'
import type {
  ClaimReviewView,
  ClaimReviewPreview,
  ClaimReviewReceipt,
  ClaimModelWork,
  ClaimReviewHistoryPage,
  ClaimModelJobsPage
} from './knowledgeClaims'
import type { QualityTrendsView } from './knowledgeTrends'
import type { CloneExperimentPreview, ExperimentComparison } from './knowledgeExperiments'
import type { GraphQualityView } from './knowledgeGraphQuality'
import type { CollectKnowledgeGapsResult, KnowledgeGapsView } from './knowledgeGaps'
import type { ManualDraftReceipt, ManualDraftsView } from './knowledgeManualDrafts'
import type { TraceRetentionPolicyView, TraceRetentionPolicyResult } from './knowledgeTraceRetention'
import type {
  DuplicateUnitsPage,
  DuplicateUnitText,
  DuplicateGroupsPage,
  DuplicateMembersPage,
  DuplicateHistoryPage,
  DuplicatePreview,
  DuplicateReceipt
} from './knowledgeDuplicates'
import type { LineageEntry, LineagePage, HistoryPage, GovernanceDetail } from './knowledgeGovernance'
import type {
  JudgeStudySummary,
  JudgeStudyReport,
  JudgeHumanReviewTarget,
  JudgeHumanReviewReceipt,
  JudgeHumanReviewHistoryItem
} from './knowledgeJudgeCalibration'
export type { SourceRef, Measured, SourceCapabilities } from './ragCore'
export type { LineageEntry, HistoryEntry, LineagePage, HistoryPage } from './knowledgeGovernance'
export type HealthScope = z.infer<typeof HealthScopeSchema>
export type HealthTab = z.infer<typeof HealthTabSchema>
export type HealthFilters = z.infer<typeof HealthFiltersSchema>
export type HealthLocationPrefs = z.infer<typeof HealthLocationPrefsSchema>
/** Metadata only: these IDs never authorize a body read or revive a temporary grant. */
export type HealthLocationNotice = 'invalid_preferences' | 'wrong_vault' | 'target_missing' | 'target_restricted' | 'target_unavailable'
export type HealthLocationResult = { prefs: HealthLocationPrefs; notice: HealthLocationNotice | null }
export const defaultHealthLocationPrefs = (): HealthLocationPrefs => ({
  tab: 'overview',
  mode: 'simple',
  filters: {},
  columnLayout: { source: 40, structure: 30, chunks: 30 },
  restore: { type: 'list' }
})
export type Selection = z.infer<typeof SelectionSchema>
export type WorkRequest = z.infer<typeof WorkRequestSchema>
export type ReexecutionRequest = Extract<WorkRequest, { type: 'reexecute' }>
export type HealthPatch = z.infer<typeof PatchSchema>
export type EvalCase = z.infer<typeof EvalCaseSchema>
export type DatasetCaseDraft = z.infer<typeof DatasetCaseDraftSchema>
export type DatasetConfirmation = z.infer<typeof DatasetConfirmationSchema>
export type GateRules = z.infer<typeof GateRulesSchema>
export type ProcessStatus = z.infer<typeof ProcessStatusSchema>
export type Budget = z.infer<typeof BudgetSchema>
export const HEALTH_ERROR_CODES = [
  'INVALID_INPUT',
  'NOT_FOUND',
  'RESTRICTED',
  'WRONG_VAULT',
  'READ_ONLY_SCOPE',
  'VAULT_UNAVAILABLE',
  'SCHEMA_INCOMPATIBLE',
  'READ_TIMEOUT',
  'READ_QUEUE_EXPIRED',
  'UNSUPPORTED',
  'STALE_PREVIEW',
  'CONFIRMATION_NOT_APPLIED',
  'DRAFT_CONFLICT',
  'ACTIVE_CHANGED',
  'PERMISSION_CHANGED',
  'GATE_BLOCKED',
  'GATE_UNCONFIGURED',
  'INCOMPARABLE',
  'TASK_NOT_PAUSABLE',
  'DISK_FULL',
  'MODEL_UNAVAILABLE',
  'NO_PAYLOAD',
  'CANCELED',
  'INTERNAL',
  'RESOURCE_MISSING',
  'RESOURCE_LIMIT',
  'PARSER_PROFILE_UNAPPROVED',
  'STALE_INPUT',
  'OVERRIDE_CONFLICT',
  'ANCHOR_AMBIGUOUS',
  'PROVIDER_CONTRACT_INVALID',
  'EMBEDDING_SPACE_MISMATCH',
  'DIMENSION_MISMATCH',
  'INVALID_VECTOR',
  'TOKEN_CAPABILITY_UNKNOWN',
  'BUDGET_UNVERIFIABLE',
  'CONTEXT_CANNOT_FIT',
  'EVIDENCE_NOT_SENT',
  'CITATION_INVALID',
  'SOURCE_INCOMPLETE',
  'AGGREGATION_INCOMPLETE'
] as const
export type HealthErrorCode = (typeof HEALTH_ERROR_CODES)[number]
export type HealthResult<T> = { ok: true; data: T } | { ok: false; error: { code: HealthErrorCode; message: string; retryable: boolean } }
export type PageResult<T> = {
  items: T[]
  nextCursor: string | null
  total: Measured<number>
  filterSnapshotId?: string
  unavailableVaults?: { vaultId: string; reasonCode: HealthErrorCode }[]
}
export type ProcessingStage = 'import' | 'parse' | 'ocr' | 'asr' | 'semantic_units' | 'projection' | 'lexical_index' | 'vector_index'
/** User milestones group execution history; they do not certify current retrieval readiness. */
export const PROCESSING_MILESTONES = [
  { milestone: 'import', stages: ['import'] },
  { milestone: 'structure', stages: ['parse'] },
  { milestone: 'recognition', stages: ['ocr', 'asr'] },
  { milestone: 'segmentation', stages: ['semantic_units', 'projection'] },
  { milestone: 'indexing', stages: ['lexical_index', 'vector_index'] },
  { milestone: 'retrievable', stages: [] }
] as const satisfies readonly { milestone: string; stages: readonly ProcessingStage[] }[]
export const PROCESSING_REASON_CODES = [
  'UPGRADE_PAUSED',
  'UPGRADE_INELIGIBLE',
  'SOURCE_FILE_MISSING',
  'FORMAT_UNSUPPORTED',
  'IMAGE_REQUIRES_RECOGNITION',
  'SOURCE_URL_MISSING',
  'ENGINE_UNAVAILABLE',
  'SOURCE_UNAVAILABLE',
  'NO_SPEECH',
  'LEGACY_PARSE',
  'LEGACY_OCR_NEEDS',
  'LEGACY_ASR_CUES',
  'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED',
  'CODE_SOURCE_COVERAGE_UNVERIFIED',
  'NATIVE_SOURCE_COVERAGE_UNVERIFIED',
  'TABLE_SOURCE_COVERAGE_UNVERIFIED',
  'LEXICAL_ONLY_INGEST',
  'NO_ENABLED_INDEX_UNITS',
  'EXECUTION_YIELDED',
  'EXECUTION_WAITING',
  'STALE_INPUT',
  'PROCESSING_FAILED',
  'EXECUTION_INTERRUPTED',
  'CANCELED',
  'USER_PAUSED'
] as const
export type ProcessingReasonCode = (typeof PROCESSING_REASON_CODES)[number]
export type SourceStatus =
  'not_started' | 'queued' | 'running' | 'ready' | 'partial' | 'failed' | 'paused' | 'skipped' | 'unknown' | 'restricted'
export type ProcessingFact = {
  stage: ProcessingStage
  status: SourceStatus
  jobId: string | null
  attempt: number
  startedAt: number | null
  endedAt: number | null
  count: Measured<number>
  reasonCode: string | null
}
export type HealthIssue = {
  id: string
  ref: SourceRef
  sourceTitle?: string | null
  locationAvailability?: Measured<number>
  location: SourceLocation | null
  category: 'processing' | 'coverage' | 'location' | 'structure' | 'truncation' | 'short_chunk' | 'machine_description'
  severity: 'info' | 'warning' | 'error'
  reasonCode: string
  detectorVersion: string
  basis: 'detector' | 'model' | 'human'
  checkedAt: number
  reviewStatus: 'unreviewed' | 'confirmed' | 'dismissed' | 'deferred'
  resolution: 'open' | 'candidate' | 'resolved'
  version: number
}
export type HealthSourceRow = {
  ref: SourceRef
  title: string | null
  format: string
  sourceKind: string
  privacy: 'ai_allowed' | 'ai_excluded' | 'private_attachment' | 'ephemeral'
  capabilities: SourceCapabilities
  stages: ProcessingFact[]
  status: SourceStatus
  issueCount: Measured<number>
  checkedAt: Measured<number>
}
export type HealthSummary = {
  vaults: {
    vaultId: string
    sourceCounts: { status: SourceStatus; count: Measured<number> }[]
    /** Full authorized filtered membership, before list pagination. */
    formatCounts: { format: string; count: Measured<number> }[]
    issueCount: Measured<number>
    checkedAt: Measured<number>
    tasksAvailability?: Measured<number>
    tasks: JobHandle[]
  }[]
  unavailableVaults: { vaultId: string; reasonCode: HealthErrorCode }[]
}
export type HealthCoverageMeasurement = {
  metric: 'original' | 'parsed' | 'chunk' | 'lexical_index' | 'vector_index'
  unit: CoverageInventory['unit']
  value: Measured<number>
  denominator: Measured<number>
  provenance: {
    revisionId: string | null
    manifestId: string | null
    sourceSnapshotHash: string | null
    currentSource: 'verified' | 'stale' | 'unknown'
    basis: string
  }
}
export type HealthSourceDetail = HealthSourceRow & {
  lexicalReadiness?: 'ready' | 'partial'
  inventory: CoverageInventory[]
  coverageMeasurements: HealthCoverageMeasurement[]
  projectionTokenMeasurements: {
    projectionId: string
    profileId: string
    actualInputHash: string
    serializationVersion: string
    measurement: import('./ragCore').TokenMeasurement
  }[]
  evidenceAvailability?: Measured<number>
  nativeRisks: HealthIssue[]
  actions: { action: 'check' | 'reprocess' | 'correct' | 'open_original'; enabled: boolean; reasonCode: string | null }[]
  activeRevisionId: string | null
  sourceEpoch: number
}
export type ReviewResult = { issueId: string; decision: 'confirmed' | 'dismissed' | 'deferred'; version: number; auditId: string }
export type CapturedLocation = { kind: 'captured_current'; captureId: string; rowId: string }
export type PreviewTextRow = { id: string; kind: string; text: string; location: SourceLocation | null }
/** Read-only facts retained by the original OOXML parser. This is a native
 * structure view, not an Excel layout rendering or a recalculated workbook. */
export type OriginalTableReading = {
  basis: 'original_native_structure'
  format: 'xlsx' | 'csv'
  sourceSnapshotHash: string
  artifactHash: string
  cells: {
    id: string
    location: Extract<SourceLocation, { kind: 'sheet' }>
    boundUnitId: string | null
    text: string | null
    value: NonNullable<SourceIR['nodes'][number]['cell']>
    issues: string[]
  }[]
  unlocatedCells: { key: string; text: string | null; value: NonNullable<SourceIR['nodes'][number]['cell']>; issues: string[] }[]
  csv?: {
    encoding: string
    encodingBasis: string
    encodingAmbiguity: boolean
    delimiter: string | null
    delimiterAmbiguity: boolean | null
    originalText: string
  }
}
export type PreviewReading = {
  title: string
  format: string
  rows: PreviewTextRow[]
  nativeTable?: OriginalTableReading
  original: { state: 'available'; url: string; mime: string; size: number } | { state: 'unavailable'; reasonCode: string }
}
export type RepresentationView = {
  ref: SourceRef
  revisionId: string | null
  identity:
    | { kind: 'immutable_revision'; revisionId: string; snapshotHash: string }
    | { kind: 'captured_current'; captureId: string; snapshotHash: string }
    | { kind: 'unavailable' }
  previewId: string | null
  reading: PreviewReading | null
  view: 'original' | 'machine' | 'corrected' | 'chunks'
  state: 'available' | 'partial' | 'restricted' | 'expired' | 'unavailable'
  capabilities: SourceCapabilities
  precision: SourceLocation['precision']
  units: PageResult<SemanticUnit>
  /** Actual stored logical bodies; absent on older or uncaptured views. */
  unitTexts?: { unitId: string; text: string | null }[]
  projections: RetrievalProjection[]
  sourceIR: SourceIR | null
  coverage: CoverageInventory[]
  reasonCode: string | null
}
/** Target is a controlled identity, never a renderer-provided filesystem path. */
export type SourceTargetResult =
  | {
      status: 'captured_current'
      target: { ref: SourceRef; revisionId: null; location: CapturedLocation }
      actualPrecision: 'unit'
      reasonCode: 'CURRENT_CAPTURE_ONLY'
    }
  | {
      status: 'historical' | 'current_relocated'
      target: { ref: SourceRef; revisionId: string; location: SourceLocation; displayRowId: string | null }
      actualPrecision: SourceLocation['precision']
    }
  | { status: 'invalid' | 'restricted'; target: null; actualPrecision: 'unknown'; reasonCode: string }
export type JobHandle = {
  /** Present only when the actual task owner proves these local actions safe. */
  allowedActions?: ('pause' | 'resume' | 'retry' | 'cancel')[]
  vaultId: string
  jobId: string
  status: 'queued' | 'running' | 'paused' | 'complete' | 'partial' | 'failed' | 'canceled'
  actualTargets: SourceRef[]
  unprocessed: { ref: SourceRef; reasonCode: string }[]
}
export type PreviewBinding = {
  previewToken: string
  expiresAt: number
  vaultId: string
  scopeHash: string
  baseManifestId: string
  permissionHash: string
  configurationHash: string
}
export type WorkPreview = Omit<PreviewBinding, 'baseManifestId'> & {
  baseManifestId: string | null
  work: WorkRequest
  /** Caps cover the named stage or judge-only purpose. Historical generation
   * keeps its own frozen budget; other work retains its separate authority. */
  budgetScope?: 'generation' | 'projection' | 'evaluation_judge'
  actualTargets: SourceRef[]
  requiredCapabilities: {
    kind: 'parser' | 'model' | 'runtime' | 'grammar'
    id: string
    state: 'available' | 'missing' | 'unapproved'
    reasonCode: string | null
  }[]
  unprocessed: { ref: SourceRef; reasonCode: string }[]
  authorizations: AuthorizationContext[]
  cost: Measured<number>
  budget: Budget
  budgetState: 'within' | 'exceeded' | 'unknown'
  evaluation: {
    plan: EvaluationPlanSummary
    planHash: string
    matrixHash: string
    matrix: EvaluationMatrixSummary
    sendsQueriesToCloudEmbedding?: true
    scoring?: {
      mode: 'score_existing'
      generationPipelineHash: string
      scoringPipelineHash: string
      existingExecutionN: number
      pendingScoringN: number
      controlHash: string
    }
  } | null
}
export type ReexecutionContext = {
  state: 'ready' | 'blocked'
  request: ReexecutionRequest | null
  reasonCodes: string[]
  answer: {
    state: 'available' | 'blocked'
    modelTarget: NonNullable<ReexecutionRequest['configuration']['modelTarget']> | null
    reasonCodes: string[]
  }
  externalStateReproduced: false
}
export type ReexecutionJobStatus = {
  jobId: string
  status: JobHandle['status']
  runId: string | null
  parentRunId: string | null
  reasonCodes: string[]
}
export type EvaluationJobStatus = {
  allowedActions: ('pause' | 'resume' | 'retry' | 'cancel')[]
  /** Actual worker liveness at this public observation. A terminal row may
   * still be settling; absence in an older DTO means unknown, never inactive. */
  executionActive?: boolean
  kind: 'evaluate'
  jobId: string
  evalRunId: string | null
  evalPlanId: string | null
  status: JobHandle['status']
  reasonCodes: string[]
}
export type ExpectedEvidenceDiagnosis = {
  state: 'available' | 'expired' | 'restricted' | 'not_collected'
  items: {
    span: SourceSpanRef | null
    state:
      | 'not_in_scope'
      | 'different_revision'
      | 'not_represented'
      | 'not_recalled'
      | 'candidate'
      | 'omitted'
      | 'read'
      | 'sent'
      | 'partial'
      | 'unknown'
      | 'unavailable'
      | 'restricted'
    reasonCodes: string[]
    observations: { stage: RetrievalTraceEvent['stage']; retrievalRunId: string; eventSequence: number }[]
    sendStatus: 'attempted' | 'accepted' | 'rejected' | 'transport_failed' | 'canceled' | 'not_collected'
    answerSupport: 'unknown'
    repairTarget: SourceRef | null
  }[]
  retrievalCalls: 0
  modelCalls: 0
}
export type TaskActionResult = {
  jobId: string
  action: 'pause' | 'resume' | 'retry' | 'cancel'
  status: JobHandle['status']
  checkpointId: string | null
}
export type DraftInfo = {
  draftId: string
  ref: SourceRef
  baseRevisionId: string
  editSequence: number
  constraintIds: string[]
  affectedUnitIds: string[]
  validity: 'valid' | 'conflicted'
  conflicts: OverrideConflict[]
  rebase?: {
    rebaseId: string
    version: number
    currentVersion: number
    state: 'ready' | 'conflicted' | 'canceled' | 'stale'
    reasonCode: string | null
    supersededConstraintIds: string[]
    discardedConstraintIds: string[]
  }
}
export type DraftResult = { draftId: string; state: 'discarded'; editSequence: number }
export type DraftView = DraftInfo & { patches: HealthPatch[]; canUndo: boolean; canRedo: boolean }
/** Discovery metadata only. A revision ID never authorizes reading or adopting it. */
export type ParsingRevision = {
  revisionId: string
  parentRevisionId: string | null
  origin: 'machine' | 'human'
  sourceEpoch: number
  current: boolean
  createdAt: number
  draft: { draftId: string; editSequence: number } | null
  parentDraft: { draftId: string; editSequence: number } | null
}
export type ParsingWorkspace = {
  ref: SourceRef
  activeRevisionId: string | null
  revisions: PageResult<ParsingRevision>
}
export type ChangeImpact = {
  sourceRefs: SourceRef[]
  semanticUnitIds: string[]
  projectionIds: string[]
  indexIds: string[]
  evidenceBundleIds: string[]
  caseIds: string[]
  /** Absent on older frozen plans; an absent case collection cannot establish zero. */
  caseCount?: Measured<number>
  citationCount: Measured<number>
  /** Existing ledger registrations, including retired entries. Neither a total
   * historical denominator nor proof that evidence was sent or finally cited. */
  observedCitationCount?: number
  unencodedSpans: SourceSpanRef[]
  overrideConflicts: OverrideConflict[]
}
export type DraftLogicalChange = {
  unitId: string
  before: SemanticUnit | null
  after: SemanticUnit | null
  beforeTextHash: string | null
  afterTextHash: string | null
  beforeText: string | null
  afterText: string | null
}
export type DraftProjectionChanges =
  | { state: 'ready'; count: Measured<number>; projections: RetrievalProjection[] }
  | { state: 'keyword_only'; count: Measured<number> }
  | { state: 'pending_cloud'; count: Measured<number> }
  | { state: 'unavailable'; count: Measured<number>; reasonCode: string }
export type ChangePreview = Omit<PreviewBinding, 'baseManifestId'> & {
  speakerReferenceChanges?: import('./knowledgeSpeakerReference').SpeakerReferenceChange[]
  mediaTimeChanges?: import('./knowledgeMediaTime').MediaTimeChange[]
  baseManifestId: string | null
  draftId: string
  editSequence: number
  patches: HealthPatch[]
  impact: ChangeImpact
  baseRevisionId: string
  draftValidity: DraftInfo['validity']
  rebase: DraftInfo['rebase'] | null
  overrideChanges: OverrideConflict[]
  logicalChanges: DraftLogicalChange[]
  beforeProjections: RetrievalProjection[]
  plannedProjections: RetrievalProjection[]
  projectionChanges: DraftProjectionChanges
  encodingChanges: {
    span: SourceSpanRef
    text: string | null
    state: 'pending' | 'uncovered' | 'unavailable'
    reasonCode: string
  }[]
}
export type CandidateBuild = {
  candidateManifestId: string
  purpose: 'health_correction'
  state: 'building' | 'candidate_ready' | 'failed' | 'canceled'
  job: JobHandle
  baseManifestId: string | null
}
export type PublicationPreview = PreviewBinding & {
  fromManifestId: string
  toManifestId: string
  expectedActiveSequence: number
  gate: GateDecision
  integrity: ProcessStatus
  impact: ChangeImpact
  action: 'publish' | 'rollback'
  rollbackEligibility?: ({ state: 'eligible'; publicationId: string } | { state: 'blocked'; publicationId: string | null }) & {
    conflictingJobIds: string[]
    reasons: string[]
  }
}
export type PublicationResult = { fromManifestId: string; toManifestId: string; sequence: number; auditId: string }
export type RejectionPreview = PreviewBinding & {
  candidateManifestId: string
  expectedCandidateVersion: number
  jobsToCancel: string[]
  retainedPins: { kind: 'reader' | 'history' | 'evaluation' | 'active'; count: number }[]
  releasablePins: number
  reason: string | null
}
export type RejectionResult = {
  candidateId: string
  state: 'rejecting' | 'rejected'
  auditId: string
  activeManifestId: string
  cleanup: 'waiting_for_safe_cancel' | 'retained_by_pins' | 'delayed_reclaim'
  retainedPinCount: number
}
export type ParserCapabilities = {
  ref: SourceRef
  capabilities: SourceCapabilities
  parserProfileId: string | null
  recipeId: string | null
  components: {
    kind: 'engine' | 'grammar' | 'model' | 'runtime'
    id: string
    version: string | null
    state: 'available' | 'missing' | 'unapproved' | 'unsupported'
    reasonCode: string | null
  }[]
  limitations: string[]
}
export type UnitMap = {
  ref: SourceRef
  revisionId: string
  units: PageResult<SemanticUnit>
  projections: RetrievalProjection[]
  spans: SourceSpanRef[]
  texts: { span: SourceSpanRef; text: string }[]
  relations: SemanticUnit['relations']
}
export type OverrideConflict = {
  /** Present in the authorized plan page; stale draft summaries may omit bodies. */
  originalPatch?: HealthPatch
  sourceAuthor?: string
  originalTexts?: { span: SourceSpanRef; text: string | null }[]
  /** Absent only for a stale working draft which has no prepared reparse. */
  rebaseId?: string
  operationId?: string
  /** Ordered distinct source refs for explicit remapping; not read authority. */
  remapAnchors?: SourceSpanRef[]
  constraintId: string
  version: number
  state: 'mapped' | 'conflicted' | 'orphaned' | 'discarded'
  originalAnchors: SourceSpanRef[]
  candidateAnchors: SourceSpanRef[]
  reasonCode: string
  candidateRevisionId: string
}
export type OverrideResolution = {
  constraintId: string
  version: number
  decision: 'retain' | 'remap' | 'discard'
  draft: DraftInfo
  auditId: string
}
export type RagRunSummary = {
  id: string
  vaultId: string
  messageId: string | null
  parentRunId: string | null
  intent: 'chat' | 'reexecute' | 'evaluation'
  query: string | null
  status: ProcessStatus
  manifestId: string | null
  configHash: string
  scopeHash: string
  createdAt: number
  retentionState: 'available' | 'expired' | 'restricted' | 'not_collected'
}
export type RagCandidate = {
  key: string
  retrievalRunId: string
  eventSequence: number
  queryIndex: number | null
  partition: 'selected' | 'priority' | 'merged'
  revisionId: string | null
  projectionId: string | null
  rootRef: SourceRef | null
  title: string | null
  channel: 'keyword' | 'short' | 'exact' | 'title' | 'vector'
  channelDecision: 'retained' | 'omitted'
  channelReasonCode: string | null
  rawRank: number | null
  rawScore: Measured<number>
  fusedScore: Measured<number>
  weightedScore: Measured<number>
  rerankedScore: Measured<number>
  fusedRank: number | null
  finalRank: number | null
  decision: 'selected' | 'omitted' | 'unknown'
  reasonCode: string | null
}
export type RagRunView = {
  state: 'available' | 'expired' | 'restricted' | 'not_collected'
  run: RagRunSummary | null
  /** Classified from recorded input bindings, never inferred from missing data. */
  inputBasis?: 'index_manifest' | 'native_snapshot' | 'unknown'
  queryPlan: QueryPlan | null
  /** Observed budgets and selection; absent snapshot IDs are never synthesized. */
  contextPlans: ContextObservation[]
  stages: RetrievalTraceEvent[]
  candidates: PageResult<RagCandidate>
  attempts: ObservedModelEvidenceAttempt[]
  lexicalBinding: FrozenLexicalBinding | null
  vectorBinding: FrozenVectorBinding | VectorUnavailable | { state: 'not_collected'; reasonCode: string }
  captureState: 'partial' | 'not_collected' | 'expired' | 'restricted'
  reasonCodes: string[]
  reexecutionContext?: ReexecutionContext
  expectedEvidence?: ExpectedEvidenceDiagnosis
  /** Only a retained actual work answer; absence never reconstructs text. */
  answer?: string | null
  replayKind: 'historical_record' | 'incomplete_record'
  retrievalCalls: 0
  modelCalls: 0
}
export type AnswerEvidenceView = {
  messageId: string
  conversationId: string
  messageStatus: import('./types').ChatMessage['status']
  runId: string | null
  answer: string | null
  state: 'available' | 'partial' | 'expired' | 'restricted' | 'not_collected'
  ledger: CitationLedger | null
  evidence: EvidenceEnvelope[]
  bundles: EvidenceBundle[]
  attempts: TransportEvidence[]
  coverage: {
    ref: SourceRef
    title?: string | null
    state: 'read' | 'unread' | 'not_hit' | 'not_ready' | 'unknown'
    reasonCode: string | null
  }[]
  supportState: 'verified' | 'unverified' | 'failed'
  feedback: AnswerFeedback[]
  citations: AnswerCitationView[]
  readingInspection: AnswerReadingInspection | null
  assessment: import('./answerEvidence').AnswerCoverage | null
  reasonCodes: string[]
}
export type AnswerCitationView = {
  citation: import('./types').Citation
  state: 'available' | 'not_retained' | 'unavailable' | 'legacy'
  reasonCode: string | null
  snapshot: {
    sentText: string
    originalText: string
    contentHash: string
    originalTextHash: string
    selected: import('./types').Citation['evidence'] | null
    sendCertification: 'formal_send_members' | 'message_receipt_only'
  } | null
}
/** Inspection facts have no source body or permission grant. Literal absence
 * applies only to an identified checked range, never an entire source fact. */
export type AnswerReadingInspection = {
  version: 'answer-reading-inspection-v2'
  scope: { requestId: string; scopeHash: string; queryPlanId: string | null }
  inputs: {
    rootRef: SourceRef
    versionId: string | null
    state: 'selected' | 'not_ready' | 'unknown'
    reasonCode: string | null
    /** Read means these exact ranges reached the accepted active transport;
     * source completeness and semantic understanding remain separate. */
    reading: { state: 'read' | 'unread' | 'not_ready' | 'unknown'; basis: 'accepted_transport'; evidenceRefs: EvidenceRef[] }
    lookup: { state: AnswerReadingInspection['lookup']['state']; returnedEvidenceCount: number | null }
  }[]
  lookup: {
    phase: 'initial_retrieval'
    state: 'hit' | 'not_hit' | 'not_ready' | 'not_searched' | 'unknown'
    availability: 'empty_domain' | 'ready' | 'partial' | 'not_ready' | 'skipped' | null
    method: 'none' | 'lexical' | 'hybrid'
    returnedEvidenceCount: number | null
    reasonCodes: string[]
    sourceAbsence: 'unverified'
  }
  checkState: 'checked' | 'partial' | 'not_checked'
  checkReasonCodes: string[]
  checkBudget: { maxRanges: number; maxIdentifiers: number; skippedRanges: number; skippedIdentifiers: number }
  checks: {
    evidenceRef: EvidenceRef
    rootRef: SourceRef
    versionId: string
    unitId: string
    textView: import('./types').SelectedTextView
    textRange: { start: number; end: number }
    originalTextHash: string
    scope: 'checked_text_range'
    method: 'normalized_identifier_match_v1'
    identifiers: { normalized: string; state: 'present' | 'not_contained' }[]
    sourceAbsence: 'unverified'
  }[]
}
export type FeedbackResult = { feedbackId: string; issueId: string | null; runRef: string | null }
export const FEEDBACK_TYPES = [
  'citation_error',
  'retrieval_omission',
  'incomplete_answer',
  'outdated',
  'source_not_allowed',
  'other'
] as const
export type AnswerFeedback = FeedbackResult & {
  type: (typeof FEEDBACK_TYPES)[number]
  /** Only the user's submitted note, never an automatic copy of answer/source text. */
  note: string | null
  evidenceRefs: string[]
  createdAt: number
  state: 'available' | 'restricted' | 'unavailable'
  persistence: 'local' | 'memory_only'
}
export type FeedbackEvaluationDraft = {
  datasetId: string
  versionId: string
  caseId: string
  feedbackId: string
  version: number
  state: 'draft'
  annotationProvenance: 'user_draft'
  confirmation: 'pending'
  question: string
  expectedAnswer: string
  /** Candidate references for human review; never GoldEvidenceAtom identities. */
  evidenceRefs: string[]
  scope: SourceRef[]
  contentHash: string
}
export type FeedbackEvaluationDraftView =
  { state: 'available'; draft: FeedbackEvaluationDraft } | { state: 'none' | 'restricted' | 'unavailable'; draft: null }
export type DatasetSummary = {
  datasetId: string
  versionId: string
  name: string
  version: number
  state: 'draft' | 'frozen'
  caseCount: number
  contentHash: string
  annotationProvenance: 'machine_suggested' | 'user_draft' | 'human_confirmed'
}
export type DatasetCaseView = {
  caseId: string
  availability: 'available' | 'restricted' | 'unavailable'
  reasonCode: string | null
  value: DatasetCaseDraft | null
}
export type DatasetDetail = DatasetSummary & {
  cases: PageResult<DatasetCaseView>
  metricDefinitionVersions: string[]
  frozenAt: number | null
  confirmation: DatasetConfirmation | null
  latestVersion: number
  versions: { versionId: string; version: number; state: 'draft' | 'frozen' }[]
}
export type DraftDataset = DatasetSummary & { state: 'draft'; editSequence: number }
export type FrozenDataset = DatasetSummary & { state: 'frozen'; frozenAt: number; annotationProvenance: 'human_confirmed' }
export type DatasetImportPreview =
  | { state: 'canceled' }
  | {
      state: 'preview'
      importId: string
      name: string
      cases: DatasetCaseDraft[]
      issues: { caseId: string | null; code: string; message: string }[]
      contentHash: string
    }
/** Bounded projections of the Main-owned frozen truth. Full case identities,
 * per-root parser bindings, matrices and outcome arrays stay in Main. */
export type EvaluationPlanSummary = Omit<EvaluationPlan, 'caseIds' | 'configurations' | 'frozenAt'> & {
  caseCount: number
  frozenAt: number | null
  configurations: (Omit<EvaluationPlan['configurations'][number], 'parserBindings'> & { parserBindingN: number })[]
}
export type EvaluationMatrixSummary = {
  planId: string
  matrixHash: string
  caseCount: number
  configurationCount: number
  repetitions: number
  frozenN: number
}
export type EvaluationRunStatus =
  'queued' | 'running' | 'paused' | 'complete' | 'partial' | 'blocked' | 'failed' | 'canceled' | 'invalidated' | 'not_collected'
export type EvaluationReportCell = {
  matrixCellId: string
  cell: ExpectedCaseMatrix['cells'][number]
  /** One-based position in the authorized frozen plan, stable across filters and pages. */
  caseOrdinal: number | null
  scenario: string
  format: string
  mustPass: boolean
  outcome: ExpectedMetricOutcome | null
  attribution: EvaluationCellAttribution
  executionAttempts: {
    executionAttemptId: string
    evalRunId: string
    attempt: number
    status: string
    traceRefs: string[]
    messageId: string | null
  }[]
  scoringAttempts: {
    scoringAttemptId: string
    executionAttemptId: string
    attempt: number
    status: string
    judgeType: string
    metricVersion: string
    rubricHash: string | null
    expiresAt: number | null
    resultIds: string[]
  }[]
}
export type EvaluationReport = {
  evalRunId: string
  evalPlanId: string
  datasetId: string | null
  jobId: string | null
  runStatus: EvaluationRunStatus
  plan: EvaluationPlanSummary | null
  matrix: EvaluationMatrixSummary | null
  metrics: Omit<ReturnType<typeof aggregateExpectedMetrics>, 'groups'> | null
  cells: PageResult<EvaluationReportCell>
  reasonCode: string | null
}
export type EvaluationDetail = EvaluationReport
export type AttributionResult = {
  resultId: string
  category: z.infer<typeof healthInputs.reviewAttribution>['category']
  note: string
  version: number
  author: 'human'
  auditId: string
}
export type GatePolicyVersion = { id: string; vaultId: string; rules: GateRules; createdAt: number; basePolicyVersion: string | null }
/** A registered protocol version is not provider availability, a spending
 * authorization, a calibration result or a passing quality gate. */
export type EvaluationDefinitionConfiguration = {
  configurationId: string
  configurationHash: string
  metricBaseVersion: string
  metricVersion: string
  judgePromptHash: string
  judgeParserHash: string
  resultKind: 'normal_chain_answer'
  evaluationMode: 'answer'
  dimension: 'answer_quality'
  unit: 'ratio'
  judgeTarget: ModelTarget
  generationBudget: Budget
  judgeBudget: Budget
  createdAt: number
  registration: { state: 'registered' | 'unconfigured'; reasonCode: null | 'EVALUATION_PROTOCOL_UNAVAILABLE' }
}
export type GateEvaluationSummary = {
  evalRunId: string
  evalPlanId: string
  datasetVersionId: string
  policyVersion: string | null
  status: EvaluationRunStatus
  resultKind: EvaluationPlanSummary['resultKind'] | null
  evaluationMode: EvaluationPlanSummary['evaluationMode'] | null
  createdAt: number
  reasonCode: string | null
}
/** Read-only pending build freshness, never an evaluation, preview or publication grant. */
export type CandidateCurrentness = { state: 'current' | 'stale' | 'unavailable'; reasonCodes: readonly string[] }
export type GateContext = {
  vaultId: string
  candidate: {
    manifestId: string
    baseManifestId: string | null
    purpose: 'ingest' | 'health_correction'
    state: string
    version: number
    currentness: CandidateCurrentness
  }
  active: { manifestId: string; sequence: number } | null
  evaluations: PageResult<GateEvaluationSummary>
  selectedEvaluation: GateEvaluationSummary | null
  frozenPolicy: GatePolicyVersion | null
  currentPolicyVersion: string | null
  policyReasonCode: string | null
}
export type GateRuleVerdict = {
  caseId: string | null
  metric: string
  value: Measured<number>
  denominator: number
  verdict: 'pass' | 'fail' | 'unscored' | 'invalidated' | 'unconfigured'
  reasonCode: string | null
}
export type GateDecision = {
  decision: 'pass' | 'blocked' | 'unconfigured' | 'incomparable'
  policyVersion: string | null
  rules: GateRuleVerdict[]
  caseVerdicts: { caseId: string; verdict: 'pass' | 'fail' | 'unscored' | 'invalidated'; reasons: string[] }[]
  reasons: string[]
}
export type GovernancePreview = Omit<PreviewBinding, 'baseManifestId'> & {
  baseManifestId: string | null
  action: z.infer<typeof healthInputs.previewGovernance>
  impact: ChangeImpact
  /** A revision restore uses the exact publication owner's complete rollback
   * gate and eligibility; callers must show this together with all-source impact. */
  publication?: Pick<
    PublicationPreview,
    'fromManifestId' | 'toManifestId' | 'expectedActiveSequence' | 'gate' | 'integrity' | 'rollbackEligibility'
  >
}
export type GovernanceResult = { auditId: string; changedIds: string[]; sequence: number }
export type GovernanceItem =
  | {
      type: 'duplicates'
      id: string
      version: number
      refs: SourceRef[]
      similarity: Measured<number>
      decision: 'unreviewed' | 'duplicate' | 'similar' | 'distinct'
    }
  | { type: 'conflicts'; id: string; version: number; refs: SourceRef[]; machineSuggestion: string | null; humanConclusion: string | null }
  | {
      type: 'gaps'
      id: string
      version: number
      topic: string
      queryRefs: string[]
      coverage: Measured<number>
      status: 'unreviewed' | 'confirmed' | 'dismissed' | 'resolved' | 'deferred'
    }
  | { type: 'graph_layers'; id: string; refs: SourceRef[]; edges: LineageEntry[] }
export type GovernanceView = {
  items: PageResult<GovernanceItem>
  state: 'complete' | 'partial' | 'unknown'
  synchronization: 'current' | 'stale' | 'unknown'
  reasonCode: string | null
}
export type ExportResult =
  | { state: 'canceled' }
  | {
      state: 'preview'
      preview: PreviewBinding
      mode: 'safe_summary' | 'full_authorized_evidence'
      evidenceCount: number
      excludedCount: Measured<number>
    }
  | { state: 'exported'; mode: 'safe_summary' | 'full_authorized_evidence'; fileName: string; auditId: string }
export type HealthChanged = {
  kind:
    | 'source'
    | 'issue'
    | 'draft'
    | 'candidate'
    | 'gate'
    | 'publication'
    | 'ingest_publication'
    | 'run'
    | 'trend'
    | 'evaluation'
    | 'governance'
    | 'permission'
    | 'source_deleted'
    | 'conversation_revoked'
  vaultId: string
  ids: string[]
  sequence: number
}

export function preservesSavedRevision(change?: HealthChanged['kind']): boolean {
  return change === 'ingest_publication' || change === 'trend'
}

export interface HealthOutputs {
  prepareIndependentMediaReference: IndependentMediaReferencePreparation
  saveIndependentMediaReference: IndependentMediaReferenceReceipt
  readIndependentMediaReference: IndependentMediaReference
  readIssueResolution: IssueResolutionView
  previewIssueResolution: IssueResolutionPreview
  confirmIssueResolution: IssueResolutionResult
  summary: HealthSummary
  listSources: PageResult<HealthSourceRow>
  sourceDetail: HealthSourceDetail
  listIssues: PageResult<HealthIssue>
  reviewIssue: ReviewResult
  getLocationPrefs: HealthLocationResult
  saveLocationPrefs: HealthLocationResult
  loadRepresentation: RepresentationView
  resolveLocation: SourceTargetResult
  releaseSourcePreview: { released: true }
  verifySourcePreview: { valid: true }
  startCheck: JobHandle
  previewWork: WorkPreview
  confirmWork: JobHandle
  workStatus: ReexecutionJobStatus | EvaluationJobStatus
  taskAction: TaskActionResult
  saveDraft: DraftInfo
  loadDraft: DraftView | null
  editDraft: DraftInfo
  discardDraft: DraftResult
  previewChange: ChangePreview
  confirmChange: CandidateBuild
  previewPublication: PublicationPreview
  confirmPublication: PublicationResult
  previewRejection: RejectionPreview
  confirmRejection: RejectionResult
  parserCapabilities: ParserCapabilities
  unitMap: UnitMap
  readMultimodalVerification: MultimodalVerification
  listSpeakerReferenceChoices: SpeakerReferenceChoices
  strategyVersions: PageResult<StrategyVersion>
  strategyComparison: StrategyComparison
  auxiliaryMetadata: AuxiliaryMetadataView
  strategyBuildContext: StrategyBuildContext
  readCoverageMatrix: CoverageMatrixView
  readResourceWaterfall: ResourceWaterfallView
  readCoverageSupplement: CoverageSupplement
  readCoverageWitness: CoverageWitnessView
  readClaimReview: ClaimReviewView
  readClaimReviewHistory: ClaimReviewHistoryPage
  readClaimModelJobs: ClaimModelJobsPage
  previewClaimReview: ClaimReviewPreview
  confirmClaimReview: ClaimReviewReceipt
  prepareClaimModelWork: ClaimModelWork
  readTrends: QualityTrendsView
  previewCloneExperiment: CloneExperimentPreview
  readExperimentComparison: ExperimentComparison
  readGraphQuality: GraphQualityView
  readDuplicateUnits: DuplicateUnitsPage
  readDuplicateUnitText: DuplicateUnitText
  readDuplicateGroups: DuplicateGroupsPage
  readDuplicateGroupMembers: DuplicateMembersPage
  readDuplicateReviewHistory: DuplicateHistoryPage
  previewDuplicateReview: DuplicatePreview
  confirmDuplicateReview: DuplicateReceipt
  collectKnowledgeGaps: CollectKnowledgeGapsResult
  readKnowledgeGaps: KnowledgeGapsView
  readManualDrafts: ManualDraftsView
  saveManualDrafts: ManualDraftReceipt
  readTraceRetentionPolicy: TraceRetentionPolicyView
  setTraceRetentionPolicy: TraceRetentionPolicyResult
  loadParsingWorkspace: ParsingWorkspace
  prepareOverrideRebase: DraftInfo
  cancelOverrideRebase: {
    rebaseId: string
    candidateRevisionId: string
    version: number
    state: 'canceled' | 'mapped' | 'conflicted'
    constraintCount: number
  }
  overrideConflicts: PageResult<OverrideConflict>
  resolveOverrideConflict: OverrideResolution
  listRuns: PageResult<RagRunSummary>
  runDetail: RagRunView
  answerEvidence: AnswerEvidenceView
  submitFeedback: FeedbackResult
  feedbackEvaluationDraft: FeedbackEvaluationDraftView
  saveFeedbackEvaluationDraft: FeedbackEvaluationDraftView
  listDatasets: PageResult<DatasetSummary>
  datasetDetail: DatasetDetail
  saveDataset: DraftDataset
  importDataset: DatasetImportPreview
  freezeDataset: FrozenDataset
  confirmDataset: DraftDataset
  cloneDataset: DraftDataset
  evaluationDetail: EvaluationDetail
  readEvaluationBreakdown: PageResult<EvaluationBreakdown>
  readEvaluationCost: EvaluationCostSummary
  listEvaluationDefinitions: PageResult<EvaluationDefinitionConfiguration>
  configureEvaluationDefinition: EvaluationDefinitionConfiguration
  previewConfiguredEvaluation: WorkPreview
  previewRetrievalEvaluation: WorkPreview
  createJudgeStudy: JudgeStudySummary
  listJudgeStudies: PageResult<JudgeStudySummary & { availability: 'available' | 'unavailable' }>
  readJudgeStudy: JudgeStudyReport
  prepareJudgeHumanReview: JudgeHumanReviewTarget
  submitJudgeHumanReview: JudgeHumanReviewReceipt
  listJudgeHumanReviews: PageResult<JudgeHumanReviewHistoryItem>
  reviewAttribution: AttributionResult
  saveGatePolicy: GatePolicyVersion
  gate: GateDecision
  gateContext: GateContext
  lineage: LineagePage
  history: HistoryPage
  governanceDetail: GovernanceDetail
  previewGovernance: GovernancePreview
  confirmGovernance: GovernanceResult
  governanceView: GovernanceView
  export: ExportResult
}
