export type AgentMode = "build" | "plan";
export type AgentPermissionMode = "ask" | "auto" | "full_access";
export type AgentStatus =
  | "idle"
  | "running"
  | "waiting_permission"
  | "waiting_question"
  | "error";

export interface AgentEngineStatus {
  available: boolean;
  version?: string | null;
  running: boolean;
  projectPath?: string | null;
}
export interface AgentNativeActivity {
  engine?: string;
  inProcess?: boolean;
  features?: { workflows?: boolean; automation?: boolean; remote?: boolean };
}

export interface AgentModel {
  /** Opaque engine model identity. Do not split it into route segments. */
  id: string;
  providerId: string;
  modelId: string;
  name: string;
  channelName: string;
  /** Set by the backend for models in the LoliCode public channel. */
  isFree?: boolean;
  contextLimit?: number | null;
  /** Window sizes explicitly advertised by this channel. */
  contextLimits?: number[] | null;
  /** Gateway request-body limit in bytes, independent of the context budget. */
  maxRequestBytes?: number | null;
  outputLimit?: number | null;
  reasoningEfforts?: string[] | null;
  defaultReasoningEffort?: string | null;
  reasoningEffortSource?: string | null;
  reasoningEffortTransport?: "declared" | "unconfirmed" | "mixed" | null;
}

export interface AgentCatalog {
  revision: number;
  models: AgentModel[];
  defaultModel?: string | null;
  excludedSources: string[];
}

export interface AgentWorkspace {
  path: string;
  name: string;
  /** App-managed task space with no user project attached. */
  standalone?: boolean;
  remote?: { connectionName: string; root: string; kind: "ssh" | "wsl" };
}

export interface AgentProject extends AgentWorkspace {
  pinned: boolean;
  lastOpenedAt: number;
}

export interface AgentSession {
  id: string;
  title: string;
  projectPath: string;
  model?: { providerId: string; modelId: string } | null;
  mode?: AgentMode | string;
  permissionMode?: AgentPermissionMode | "custom" | string;
  reasoningEffort?: string | null;
  /** Per-session override; absent inherits the channel model default. */
  contextLimit?: number | null;
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Lightweight list metadata; subsequent snapshots remain authoritative. */
  activity?: { status: AgentStatus; titlePending: boolean };
  coordination?: {
    role: "secretary" | "worker";
    parentSessionId?: string;
    taskId?: string;
    permissionLocked?: boolean;
  };
}

export type AgentSecretaryTaskStatus =
  | "queued"
  | "running"
  | "waiting_permission"
  | "waiting_question"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type AgentSecretaryExecutionMode = "shared" | "worktree";
export type AgentSecretaryReportState =
  | "progress"
  | "waiting"
  | "ready"
  | "blocked"
  | "failed"
  | "dropped";

export interface AgentSecretaryTask {
  id: string;
  parentSessionId: string;
  /** Immediate worker parent when present in the same secretary catalog. */
  directParentSessionId?: string;
  sessionId: string;
  title: string;
  instructions: string;
  status: AgentSecretaryTaskStatus;
  createdAt: number;
  updatedAt: number;
  summary?: string | null;
  report?: { state: AgentSecretaryReportState; summary: string };
  error?: string | null;
  projectPath: string;
  requestId: string;
  executionMode?: AgentSecretaryExecutionMode;
  worktree?: { path: string; branch: string; baseRevision: string } | null;
  sourceUrl?: string;
  automatic?: boolean;
}

export interface AgentSecretaryState {
  sessionId: string;
  tasks: AgentSecretaryTask[];
}

export interface AgentSecretaryGithubItem {
  id: string;
  kind: "issue" | "pull_request" | "comment" | "ci";
  number: number;
  title: string;
  url: string;
  state: string;
  actor: string | null;
  updatedAt: number;
  body: string | null;
  taskId: string | null;
  headSha?: string;
  pullRequestNumbers?: number[];
}

export interface AgentSecretaryGithubState {
  repository: string | null;
  login: string | null;
  lastSyncedAt: number | null;
  monitoring: boolean;
  error: string | null;
  items: AgentSecretaryGithubItem[];
  policy?: AgentSecretaryGithubPolicy;
}

export type AgentSecretaryGithubRuleKind = Exclude<
  AgentSecretaryGithubItem["kind"],
  "ci"
>;

export interface AgentSecretaryGithubRule {
  id: string;
  name: string;
  enabled: boolean;
  actors: string[];
  kinds: AgentSecretaryGithubRuleKind[];
  keyword: string;
  instructions: string;
}

export interface AgentSecretaryGithubPolicy {
  enabled: boolean;
  revision: number;
  rules: AgentSecretaryGithubRule[];
  decisions: AgentSecretaryGithubDecision[];
}

export interface AgentSecretaryGithubDecision {
  itemId: string;
  title: string;
  url: string;
  ruleId: string;
  ruleName: string;
  status: "queued" | "dispatched" | "failed";
  decidedAt: number;
  taskId?: string;
  error?: string;
}

export interface AgentSecretaryDraftPrReceipt {
  status: "pending" | "published";
  title: string;
  body: string;
  url?: string | null;
  number?: number | null;
  lifecycle?: "draft" | "open" | "merged" | "closed";
  error?: string | null;
}

export interface AgentSecretaryDraftPr {
  repository: string;
  login: string;
  baseBranch: string;
  headBranch: string;
  headRevision: string;
  baseRevision: string;
  treeRevision: string;
  changes: { status: string; path: string }[];
  changedFileCount: number;
  patch: string;
  patchTruncated: boolean;
  title: string;
  body: string;
  receipt?: AgentSecretaryDraftPrReceipt | null;
}

export interface AgentSecretaryGithubReplyReceipt {
  status: "pending" | "sent";
  body: string;
  url?: string | null;
  error?: string | null;
}

/** Read-only global projection for the companion; no task prompts or results. */
export interface AgentSecretaryActivity {
  sessionId: string;
  global?: boolean;
  projectPath: string;
  title: string;
  status: AgentStatus;
  tasks: Array<{
    id: string;
    sessionId: string;
    projectPath?: string;
    title: string;
    status: AgentSecretaryTaskStatus;
    updatedAt: number;
  }>;
}

export type AgentPart =
  | { type: "text" | "reasoning"; id?: string; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      state: "pending" | "running" | "completed" | "error";
      input: unknown;
      output?: string | null;
      error?: string | null;
    };

export interface AgentMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: number;
  completedAt?: number | null;
  parts: AgentPart[];
}

export interface AgentImageAttachment {
  id: string;
  fileName: string;
  mime: string;
  bytes: number;
  dataUrl: string;
}

export interface AgentDocumentAttachment {
  id: string;
  fileName: string;
  mime: string;
  bytes: number;
  dataBase64?: string;
  localPath?: string;
}

export interface AgentPermission {
  id: string;
  sessionId: string;
  action: string;
  resources: string[];
  description?: string | null;
  toolName?: string | null;
  toolInput?: unknown | null;
  approvalMode?: "user-once";
  editPreview?: string;
}

export type AgentAnswerValue = string | number | boolean | string[];
export type AgentQuestionAnswer = Record<string, AgentAnswerValue>;
export interface AgentQuestionField {
  key: string;
  type:
    | "string"
    | "number"
    | "integer"
    | "boolean"
    | "multiselect"
    | "external";
  title?: string | null;
  description?: string | null;
  required?: boolean;
  options?: { value: string; label: string; description?: string | null }[];
  custom?: boolean;
  default?: unknown;
  hidden?: boolean;
  when?: unknown[];
  format?: string | null;
  placeholder?: string | null;
  minLength?: number | null;
  maxLength?: number | null;
  pattern?: string | null;
  minItems?: number | null;
  maxItems?: number | null;
  minimum?: number | null;
  maximum?: number | null;
  url?: string | null;
}

export interface AgentQuestion {
  id: string;
  sessionId: string;
  title: string;
  fields: AgentQuestionField[];
  planReview?: { approve: string; revise: string };
}

export interface AgentDiff {
  path: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

export interface AgentTokenUsage {
  totalTokens?: number;
  tokenReportedRequests?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitRate?: number;
  modelRequests: number;
  reportedRequests: number;
}

export interface AgentUsage {
  task?: AgentTokenUsage & {
    startedAt: number;
    completedAt?: number;
    elapsedMs: number;
    generationMs?: number;
  };
  session?: AgentTokenUsage & { since: number; complete: boolean };
}

export interface AgentQueuedMessage {
  delivery?: "steer";
  id: string;
  text: string;
  createdAt?: number;
  attachments?: { fileName: string; mime: string; bytes: number }[];
}

export interface AgentQueuedInput {
  requestId: string;
  text: string;
  attachments: {
    ref?: string;
    dataBase64?: string;
    localPath?: string;
    fileName: string;
    mime: string;
    bytes: number;
  }[];
}

export type AgentPreviewHint = {
  id: string;
  sessionId: string;
  createdAt: number;
} & (
  | { kind: "file"; path: string; locator?: string }
  | {
      kind: "browser";
      browserId: string;
      url: string;
      deliveryId?: string;
      native?: boolean;
    }
);

export interface AgentSnapshot {
  session: AgentSession;
  status: AgentStatus;
  messages: AgentMessage[];
  permissions: AgentPermission[];
  questions: AgentQuestion[];
  diffs: AgentDiff[];
  backgroundJobs?: number;
  goal?: {
    objective: string;
    phase: "active" | "paused" | "blocked" | "complete";
    activation: "armed" | "disarmed";
    roundsStarted: number;
    maxGoalRounds: number;
    revision: number;
    blockedReason?: { code: string; message: string } | null;
  };
  plan?: {
    active: boolean;
    /** Selected mode awaiting the next accepted step (false means exit), not an approval. */
    pending?: boolean;
  };
  /** Host-verified reveal from this conversation or one of its workers. */
  preview?: AgentPreviewHint | null;
  error?: string | null;
  streamConnected?: boolean;
  streamGap?: boolean;
  /** A background title job is queued/running; it does not block another prompt. */
  titlePending?: boolean;
  /** True only while the engine is building an automatic context checkpoint. */
  compacting?: boolean;
  modelPhase?: "waiting" | "streaming" | "finishing";
  /** Actual upstream usage; missing counters remain unknown. */
  usage?: AgentUsage;
  queuedMessages?: AgentQueuedMessage[];
  queuePaused?: boolean;
}

export interface AgentProjectResult {
  workspace: AgentWorkspace;
  catalog: AgentCatalog;
  sessions: AgentSession[];
  warnings?: string[];
}

export type AgentPermissionDecision = "once" | "always" | "reject";

export interface AgentSkill {
  id: string;
  name: string;
  description: string | null;
  source: "bundled" | "local" | "marketplace";
  installed: boolean;
  enabled: boolean;
  license?: string | null;
  sourceUrl?: string | null;
  requirements: string[];
  loaded?: boolean | null;
  runtimeStatus?: string;
  runtimeId?: string | null;
  error?: string | null;
}

export interface AgentPlugin {
  id: string;
  name: string;
  entry: string;
  enabled: boolean;
  source: "local";
  loaded?: boolean | null;
  runtimeStatus?: string;
  runtimeId?: string | null;
  error?: string | null;
}

export interface AgentExtensions {
  mcpRuntime?: boolean;
  mcpRuntimeError?: string | null;
  revision: number;
  skills: AgentSkill[];
  plugins: AgentPlugin[];
  mcpServers: {
    id: string;
    type: "local" | "remote";
    enabled: boolean;
    loaded?: boolean | null;
    runtimeStatus?: string;
    runtimeId?: string | null;
    error?: string | null;
    toolCount?: number;
  }[];
  runtimeRevision?: number | null;
  runtimeRunning?: boolean;
  pendingReload?: boolean;
  loadedSkills?: {
    id: string;
    name: string;
    description?: string | null;
    autoinvoke?: boolean | null;
  }[];
  loadedPlugins?: {
    id?: string | null;
    sourceType: string;
    target?: string | null;
    version?: string | null;
    server: boolean;
    tui: boolean;
    rpc: boolean;
    status: string;
    error?: string | null;
  }[];
  loadedMcpServers?: { name: string; status: string; error?: string | null }[];
}

export interface AgentPluginStoreListing {
  displayName?: string;
  displayNameI18n?: Record<string, string>;
  descriptionI18n?: Record<string, string>;
  icon?: string;
  category?: string;
  author?: string;
  authorUrl?: string;
  homepage?: string;
  privacyPolicy?: string;
  termsOfService?: string;
  heroImage?: string;
  examplePrompts?: string[];
  requiresPaidPlan?: boolean;
}

export interface AgentPluginMarketplace {
  id: string;
  name: string;
  description?: string;
  lastUpdated?: string;
  pluginCount: number;
  isOfficial?: boolean;
  featured?: string[];
  source?: Record<string, unknown>;
}

export interface AgentAvailablePlugin {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  version?: string;
  installed: boolean;
  componentTypes?: string[];
  listing?: AgentPluginStoreListing;
}

export interface AgentInstalledPlugin {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  version?: string;
  enabled: boolean;
  scope?: "user" | "workspace";
  installedAt?: string;
  componentTypes?: string[];
  updateStatus?: "none" | "update-available" | "version-changed";
  latestVersion?: string;
  listing?: AgentPluginStoreListing;
}

export interface AgentPluginStore {
  marketplaces: AgentPluginMarketplace[];
  availablePlugins: AgentAvailablePlugin[];
  installedPlugins: AgentInstalledPlugin[];
  restorableBuiltins: AgentAvailablePlugin[];
  diagnostics: { severity?: string; message?: string; pluginId?: string }[];
  capability: {
    supported: boolean;
    reason?: string;
    customSources?: boolean;
    localPluginRuntime?: boolean;
    mcpRuntime?: boolean;
  };
}

export interface AgentHarnessPluginCatalog {
  bundles: {
    id: string;
    name: string;
    description: string;
    version: string;
    enabled: boolean;
    mcpConfig?: {
      mcpServers: Record<
        string,
        { command: string; args: string[]; env: Record<string, string> }
      >;
    };
  }[];
  pendingReload: boolean;
}

export type DshLocalizedText = string | Record<string, string>;

export interface DshMarketSourceSummary {
  url: string;
  title?: DshLocalizedText | null;
  description?: DshLocalizedText | null;
  pluginCount?: number | null;
  fetchedAt?: number | null;
  fromCache: boolean;
  error?: string | null;
  presetLabel?: string | null;
}

export interface DshMarketSourcePreset {
  url: string;
  label: string;
  description: string;
  added: boolean;
}

export interface DshMarketInstalledPlugin {
  name: string;
  version: string;
  enabled: boolean;
  installedAt: string;
  sourceType: string;
  sourceSpec: string;
  registry?: string | null;
  marketplaceUrl?: string | null;
  title?: DshLocalizedText | null;
  description?: DshLocalizedText | null;
  icon?: string | null;
  author?: string | null;
  homepage?: string | null;
  repository?: { url: string; directory?: string } | null;
  category?: string | null;
  hasBundle: boolean;
  hasClient: boolean;
  patchFiles: string[];
}

export interface DshOfficialOnDemandItem {
  name: string;
  title: string;
  titleEn: string;
  description: string;
  descriptionEn: string;
  targetVersion: string;
  installed: boolean;
  installedVersion?: string | null;
  enabled: boolean;
}

export interface DshMarketOverview {
  runtimeVersion: string;
  sources: DshMarketSourceSummary[];
  presets: DshMarketSourcePreset[];
  selectedSource?: string | null;
  installed: DshMarketInstalledPlugin[];
  onDemandOfficial: DshOfficialOnDemandItem[];
  harnessBundles: AgentHarnessPluginCatalog["bundles"];
  pendingReload: boolean;
  enabledCount: number;
  revision: number;
}

export interface DshMarketQuery {
  sourceUrl?: string;
  text?: string;
  category?: string | null;
  compatibleOnly?: boolean;
  installedOnly?: boolean;
  sort?: "index" | "relevance" | "published" | "name";
  offset?: number;
  limit?: number;
  refresh?: boolean;
}

export interface DshMarketCategoryItem {
  id: string;
  title: DshLocalizedText;
  count: number;
}

export interface DshMarketPluginItem {
  name: string;
  title?: DshLocalizedText | null;
  description?: DshLocalizedText | null;
  icon?: string | null;
  author?: string | null;
  homepage?: string | null;
  repository?: { url: string; directory?: string } | null;
  category?: string | null;
  categoryTitle?: DshLocalizedText | null;
  keywords: string[];
  latestVersion?: string | null;
  defaultVersion?: string | null;
  publishedAt?: number | null;
  enginesDsh?: string | null;
  compatible: boolean;
  exempted: boolean;
  installed: boolean;
  installedVersion?: string | null;
  enabled: boolean;
  updateAvailable: boolean;
  sourceType: string;
  registry?: string | null;
  versionsCount: number;
}

export interface DshMarketPage {
  sourceUrl: string;
  feedTitle?: DshLocalizedText | null;
  feedDescription?: DshLocalizedText | null;
  total: number;
  totalInFeed: number;
  fetchedAt?: number | null;
  fromCache: boolean;
  categories: DshMarketCategoryItem[];
  items: DshMarketPluginItem[];
  nextOffset?: number | null;
  error?: string | null;
}

export interface DshMarketVersionEntry {
  version: string;
  publishTimestamp: number;
  sourceType: string;
  registry?: string | null;
  gitUrl?: string | null;
  gitCommit?: string | null;
  gitPath?: string | null;
  enginesDsh?: string | null;
  compatible: boolean;
  exempted: boolean;
}

export interface DshMarketDetail {
  name: string;
  runtimeVersion: string;
  title?: DshLocalizedText | null;
  description?: DshLocalizedText | null;
  icon?: string | null;
  author?: string | null;
  homepage?: string | null;
  repository?: { url: string; directory?: string } | null;
  category?: string | null;
  categoryTitle?: DshLocalizedText | null;
  keywords: string[];
  versions: DshMarketVersionEntry[];
  defaultVersion?: string | null;
  latestVersion?: string | null;
  compatible: boolean;
  exempted: boolean;
  compatibilityIssue?: string | null;
  installed: boolean;
  enabled: boolean;
  installedVersion?: string | null;
  hasBundle?: boolean | null;
  hasClient?: boolean | null;
  readme?: string | null;
  readmeOrigin?: string | null;
  readmeError?: string | null;
}

export interface DshMarketInstallRequest {
  nameOrSpec: string;
  version?: string;
  registry?: string;
  sourceUrl?: string;
  acceptIncompatible?: boolean;
}

export interface AgentExtensionConfig {
  revision: number;
  mcp: Record<string, unknown>;
  pluginOptions: Record<string, unknown>;
}
