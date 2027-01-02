import type { IncomingMessage, ServerResponse } from "node:http";
import type { LoadedDiff } from "../git.ts";
import type {
  ReviewDecision,
  ReviewSessionSnapshot,
  ReviewSummary,
  RoundDelta,
  SessionEvent,
  SessionListItem,
  SessionPhase,
} from "../protocol.ts";
import type { ProxyManager } from "../proxy.ts";
import type { SessionStore, StoredSessionRecord } from "../store.ts";

export interface ServerOptions {
  port?: number;
  dataDir?: string;
  repoRoot?: string;
  planPath?: string | null;
  baseRef?: string;
  beforePath?: string;
  afterPath?: string;
  appUrl?: string;
  insecureLocalhost?: boolean;
  caCertPath?: string;
  proxyPort?: number;
  liveMode?: "iframe" | "tab" | "snippet";
  summaryPath?: string;
  resolutionsPath?: string;
  sessionId?: string;
  idleMinutes?: number;
  once?: boolean;
  token?: string;
}

export interface RunningReviewServer {
  url: string;
  port: number;
  token: string;
  dataDir: string;
  defaultSessionId: string;
  getSnapshot: (sessionId?: string) => Promise<ReviewSessionSnapshot>;
  waitForDecision: (sessionId?: string) => Promise<ReviewDecision>;
  close: () => Promise<void>;
}

export interface SessionContext {
  record: StoredSessionRecord;
  explicitBaseRef?: string;
  requestedBaseRef: string;
  beforeFile?: string;
  afterFile?: string;
  beforeAssetName?: string;
  afterAssetName?: string;
  beforeHash?: string;
  afterHash?: string;
  beforeRound?: number;
  afterRound?: number;
  beforeLabel?: string;
  afterLabel?: string;
  appUrl?: string;
  insecureLocalhost: boolean;
  caCertPath?: string;
  proxyPort?: number;
  authCookieWarning?: boolean;
  liveMode: "iframe" | "tab" | "snippet";
  proxyUrl?: string;
  proxyError?: string;
  summaryOverride: ReviewSummary | null;
  summaryRound?: number;
  unknownResolutionIds: string[];
  phase: SessionPhase;
  lastDecision: ReviewDecision | null;
  lastSubmittedToAgent?: boolean;
  sseClients: Set<ServerResponse>;
  waiters: Set<(decision: ReviewDecision) => void>;
  idleTimer?: NodeJS.Timeout;
  currentDelta: RoundDelta | null;
  lastDiff: LoadedDiff | null;
}

export interface AuthResult {
  ok: boolean;
  status: number;
  error?: string;
}

export interface SessionHost {
  store: SessionStore;
  proxyManager: ProxyManager;
  token: string;
  once: boolean;
  sessions: Map<string, SessionContext>;
  getActivePort: () => number;
  setLastActiveSessionId: (sessionId: string) => void;
  verifyAuth: (req: IncomingMessage, url: URL, requireToken: boolean) => AuthResult;
  touchIdleTimer: (ctx: SessionContext) => void;
  buildSessionList: () => SessionListItem[];
  broadcast: (ctx: SessionContext, event: SessionEvent) => void;
  broadcastSessionsChanged: () => void;
  closeSession: (sessionId: string) => Promise<boolean>;
}
