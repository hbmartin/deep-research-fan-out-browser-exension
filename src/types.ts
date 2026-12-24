export const PROVIDERS = ['chatgpt', 'claude', 'gemini', 'grok'] as const;
export type ProviderId = (typeof PROVIDERS)[number];
export type RunId = string;

export type ProviderRunStatus =
  | 'pending'
  | 'opening'
  | 'awaiting_ready'
  | 'setting_mode'
  | 'submitting'
  | 'researching'
  | 'awaiting_user'
  | 'capturing'
  | 'complete'
  | 'manual_required'
  | 'unauthenticated'
  | 'quota_exhausted'
  | 'interrupted'
  | 'abandoned'
  | 'failed';

export type RunStatus = 'active' | 'needs_attention' | 'finalizing' | 'complete';
export type ProviderSubmission = 'pending' | 'attempted' | 'confirmed' | 'fresh_run_required';
export type CaptureMethod = 'copy+dom' | 'copy_only' | 'dom_only';
export type ArtifactSaveDestination = 'directory' | 'downloads';
export type ArtifactSaveFallbackReason = 'permission_required' | 'directory_unavailable' | 'write_failed';

export type DeliveryState = 'queued' | 'saving' | 'saved' | 'failed' | 'uncertain' | 'confirmed' | 'dismissed';

/** Latest attempt displayed in history. Earlier successful receipts stay separate. */
export interface FileDelivery {
  attemptId: string;
  state: DeliveryState;
  destination?: ArtifactSaveDestination;
  path?: string;
}

/** Only unfinished work lives here. Report bytes stay in the capture store. */
export interface SaveJob {
  id: string;
  runId: RunId;
  provider: ProviderId;
  revision: string;
  createdAt: number;
  captureId?: string;
  // Absence of a destination means no external write has been authorized yet.
  destination?: ArtifactSaveDestination;
  requestedRelativePath?: string;
  actualRelativePath?: string;
  folderWrite?: { selectionId: string; phase: 'before-close' | 'closing' };
  /** A queued handoff to Downloads or a legacy job's final folder attempt. */
  route?: 'downloads-only' | 'folder-only';
  // On a queued job, this records a failed folder write. Downloads is next.
  // It is cleared if Downloads fails too, so the next attempt starts with the folder.
  fallbackReason?: ArtifactSaveFallbackReason;
  downloadId?: number;
  downloadUrl?: string;
  /** Failures before a delivery started. */
  attempts?: number;
  attemptedAt?: number;
  /** Spaced misses while verifying a download. */
  lookupAttempts?: number;
  lookupAttemptedAt?: number;
}

export interface ArtifactSaveReceipt {
  destination: ArtifactSaveDestination;
  requestedRelativePath: string;
  actualRelativePath?: string;
  savedAt: number;
  downloadId?: number;
  fallbackReason?: ArtifactSaveFallbackReason;
  /** Exact artifact content generation persisted by this receipt. */
  artifactRevision?: string;
}

export interface ReportDirectoryConfig {
  handle: FileSystemDirectoryHandle;
  displayName: string;
  configuredAt: number;
  /** Present after a folder is selected or its older configuration is read. */
  selectionId?: string;
  needsReconnect: boolean;
  /** A granted directory can still reject writes for reasons reconnecting cannot fix. */
  lastWriteFailureAt?: number;
}

export interface Citation {
  index: number;
  url: string;
  originalUrl?: string;
  title?: string;
  /** `listed` sources came only from a provider's source panel, not the report body. */
  placement: 'inline' | 'unplaced' | 'listed';
  confidence?: number;
}

export interface DomCitation {
  url: string;
  originalUrl?: string;
  title?: string;
  markerText?: string;
  domOrder: number;
  /** Read from a provider's source panel, so no position in the report is expected. */
  sourceList?: true;
  contextBefore: string;
  contextAfter: string;
}

export type ResearchSearchKind = 'web' | 'x';

export interface CapturedSource {
  url: string;
  title: string;
  snippet?: string;
  outboundUrls?: string[];
}

export interface CapturedSearch {
  kind: ResearchSearchKind;
  query: string;
  expectedResultCount: number;
  results: CapturedSource[];
}

export interface CapturedResearchTrail {
  reportedResultCount?: number;
  searches: CapturedSearch[];
  openedPages: CapturedSource[];
  warnings: string[];
}

export interface ResearchSearch {
  index: number;
  kind: ResearchSearchKind;
  query: string;
  expectedResultCount: number;
  capturedResultCount: number;
  sourceIds: string[];
}

export interface ResearchSource {
  id: string;
  url: string;
  title: string;
  snippet?: string;
  outboundUrls: string[];
  searchIndexes: number[];
  opened: boolean;
  cited: boolean;
}

export interface ResearchTrail {
  searches: ResearchSearch[];
  sources: ResearchSource[];
  expectedResultCount: number;
  capturedResultCount: number;
  complete: boolean;
  warnings: string[];
}

export interface Capture {
  /** Changes whenever capture content at the stable capture key is replaced. */
  revision?: string;
  rawMarkdown: string;
  normalizedMarkdown: string;
  citations: Citation[];
  captureMethod: CaptureMethod;
  unplacedCitationCount: number;
  capturedAt: number;
  urlsResolved: number;
  urlsUnresolved: number;
  /** Citation or research-trail metadata could not be normalized. */
  metadataDegraded?: boolean;
  /** The report was read from the provider's own report view, so no copy was attempted. */
  verifiedDom?: boolean;
  /** Ways the saved report or its sources may be incomplete. */
  sourceWarnings?: string[];
  title?: string;
  researchTrail?: ResearchTrail;
}

export interface ProviderRun {
  provider: ProviderId;
  tabId: number;
  status: ProviderRunStatus;
  statusDetail?: string;
  submittedQuery: string;
  appendString: string;
  startedAt?: number;
  submittedAt?: number;
  /** New runs track submission separately from the current tab URL and setup phase. */
  submission?: ProviderSubmission;
  researchTimedOutAt?: number;
  conversationKey?: string;
  chatgptPlanStartAuthorized?: boolean;
  /** The Gemini reply whose full report could not be identified. */
  geminiReportAwaiting?: string;
  completedAt?: number;
  captureId?: string;
  /** Revision of the report or failure artifact that should be saved. */
  artifactRevision?: string;
  attempts: number;
  degraded: boolean;
  adapterVersion: string;
  saveReceipt?: ArtifactSaveReceipt;
  delivery?: FileDelivery;
  copiedAt?: number;
  reconcileFailureCount?: number;
  /** The run-owned tab is temporarily on an auxiliary page for this provider. */
  detachedAt?: number;
  /** Setup phase to restore after a pre-submission provider redirect. */
  detachedSetupStatus?: 'opening' | 'awaiting_ready' | 'setting_mode';
  /** A verified DOM report is retained for an explicit capture-storage retry. */
  captureRecoveryPending?: boolean;
  /** A retained report retry was durably scheduled and is being processed. */
  captureRecoveryInProgress?: boolean;
  /** Durable reason that determines how a successful retained report changes the provider outcome. */
  captureRecoveryReason?: 'storage_failure';
  /** A retained raw report could not be safely associated with this provider and needs review. */
  captureReviewPending?: boolean;
}

export interface Run {
  /** Data-record version, independent of the IndexedDB object-store version. */
  recordVersion: 2;
  id: RunId;
  browserSessionId?: string;
  query: string;
  createdAt: number;
  completedAt?: number;
  tabGroupId?: number;
  windowId: number;
  providerRuns: Partial<Record<ProviderId, ProviderRun>>;
  status: RunStatus;
  slug: string;
  reportFolder: string;
  downloadFolder: string;
}

export interface CaptureJob {
  id: string;
  runId: RunId;
  provider: ProviderId;
  conversationKey?: string;
  tabId: number;
  state: 'queued' | 'leased' | 'paused' | 'orphaned';
  createdAt: number;
  leasedAt?: number;
  /** Unique claim generation used to reject stale asynchronous capture work. */
  leaseToken?: string;
  orphanedAt?: number;
  attempts: number;
  tabUnavailable?: boolean;
  /** A new pause still needs its failure outcome committed. */
  failurePending?: boolean;
  /** Clipboard capture waits until the run-owned conversation is visible again. */
  deferredForNavigation?: boolean;
  /** First navigation deferral, used for the bounded DOM fallback deadline. */
  deferredAt?: number;
  domMarkdown: string;
  domCitations: DomCitation[];
  copyControlObserved?: boolean;
  /** The verified report body is separate from the conversation copy button. */
  domOnly?: boolean;
  sourceWarnings?: string[];
  researchTrail?: CapturedResearchTrail;
  title?: string;
}

export const TERMINAL_PROVIDER_STATUSES: ReadonlySet<ProviderRunStatus> = new Set([
  'complete',
  'unauthenticated',
  'quota_exhausted',
  'interrupted',
  'abandoned',
  'failed',
]);

export const ATTENTION_PROVIDER_STATUSES: ReadonlySet<ProviderRunStatus> = new Set([
  'awaiting_user',
  'manual_required',
]);

export function isTerminalProviderStatus(status: ProviderRunStatus): boolean {
  return TERMINAL_PROVIDER_STATUSES.has(status);
}
