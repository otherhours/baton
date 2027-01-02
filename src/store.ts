import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { extname, join } from "node:path";
import type {
  AnnotationResolution,
  ReviewAnnotation,
  ReviewDecision,
  ReviewDraft,
  ReviewRound,
  ReviewSummary,
  SessionPhase,
} from "./protocol.ts";
import {
  atomicWriteFileSync,
  confinePath,
  ensurePrivateDir,
  sanitizeSessionId,
} from "./security.ts";

export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
export const MAX_PATCH_BYTES = 5 * 1024 * 1024;

export const ALLOWED_IMAGE_MIME: Record<string, string> = {
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface StoredSessionRecord {
  sessionId: string;
  repoRoot: string;
  planPath: string | null;
  baseRef: string;
  explicitBaseRef?: string;
  appUrl?: string;
  beforeAssetName?: string;
  afterAssetName?: string;
  beforeHash?: string;
  afterHash?: string;
  beforeRound?: number;
  afterRound?: number;
  beforeLabel?: string;
  afterLabel?: string;
  liveMode?: "iframe" | "tab" | "snippet";
  insecureLocalhost?: boolean;
  summaryOverride?: ReviewSummary | null;
  summaryRound?: number;
  unknownResolutionIds?: string[];
  phase?: SessionPhase;
  lastDecision?: ReviewDecision | null;
  currentRound: number;
  draft: ReviewDraft;
  annotations: ReviewAnnotation[];
  resolutions: Record<string, AnnotationResolution>;
  updatedAt: string;
}

export interface StoredAsset {
  hash: string;
  ext: string;
  contentType: string;
  fileName: string;
}

export function contentTypeForExt(ext: string): string {
  return ALLOWED_IMAGE_MIME[ext.toLowerCase()] ?? "application/octet-stream";
}

export class SessionStore {
  readonly dataDir: string;
  readonly sessionsDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.sessionsDir = join(dataDir, "sessions");
    ensurePrivateDir(this.sessionsDir);
  }

  sessionDir(sessionId: string): string {
    const safe = sanitizeSessionId(sessionId);
    const dir = confinePath(this.sessionsDir, safe);
    ensurePrivateDir(dir);
    return dir;
  }

  private roundsDir(sessionId: string): string {
    const dir = join(this.sessionDir(sessionId), "rounds");
    ensurePrivateDir(dir);
    return dir;
  }

  private assetsDir(sessionId: string): string {
    const dir = join(this.sessionDir(sessionId), "assets");
    ensurePrivateDir(dir);
    return dir;
  }

  private sessionFile(sessionId: string): string {
    return join(this.sessionDir(sessionId), "session.json");
  }

  hasSession(sessionId: string): boolean {
    const safe = sanitizeSessionId(sessionId);
    const path = join(confinePath(this.sessionsDir, safe), "session.json");
    return existsSync(path);
  }

  loadSession(sessionId: string): StoredSessionRecord | null {
    const safe = sanitizeSessionId(sessionId);
    const path = join(confinePath(this.sessionsDir, safe), "session.json");
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredSessionRecord;
      if (parsed && parsed.sessionId === safe && parsed.draft) {
        if (!Array.isArray(parsed.annotations)) {
          parsed.annotations = parsed.draft.annotations ?? [];
        }
        if (!parsed.resolutions) parsed.resolutions = {};
        if (!parsed.currentRound || parsed.currentRound < 1) parsed.currentRound = 1;
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  saveSession(record: StoredSessionRecord): void {
    const safe = sanitizeSessionId(record.sessionId);
    record.sessionId = safe;
    record.updatedAt = new Date().toISOString();
    atomicWriteFileSync(this.sessionFile(safe), JSON.stringify(record, null, 2));
  }

  listStoredSessionIds(): string[] {
    if (!existsSync(this.sessionsDir)) return [];
    const out: string[] = [];
    for (const entry of readdirSync(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        out.push(sanitizeSessionId(entry.name));
      } catch {
        // ignore unexpected entries
      }
    }
    return out;
  }

  saveRound(
    sessionId: string,
    round: ReviewRound,
    rawPatch?: string,
    planMarkdown?: string,
  ): { patchTruncated: boolean } {
    const dir = this.roundsDir(sessionId);
    let patchTruncated = Boolean(round.patchTruncated);
    if (rawPatch !== undefined) {
      const patchBuf = Buffer.from(rawPatch, "utf8");
      const sliced =
        patchBuf.byteLength > MAX_PATCH_BYTES
          ? ((patchTruncated = true), patchBuf.subarray(0, MAX_PATCH_BYTES))
          : patchBuf;
      const patchPath = confinePath(dir, `round-${round.roundNumber}.patch`);
      atomicWriteFileSync(patchPath, sliced);
    }
    if (planMarkdown !== undefined) {
      const planPath = confinePath(dir, `round-${round.roundNumber}.plan.md`);
      atomicWriteFileSync(planPath, planMarkdown);
    }
    round.patchTruncated = patchTruncated;
    const jsonPath = confinePath(dir, `round-${round.roundNumber}.json`);
    atomicWriteFileSync(jsonPath, JSON.stringify(round, null, 2));
    return { patchTruncated };
  }

  loadRoundPlan(sessionId: string, roundNumber: number): string | null {
    if (!Number.isInteger(roundNumber) || roundNumber < 1) return null;
    const path = confinePath(this.roundsDir(sessionId), `round-${roundNumber}.plan.md`);
    if (!existsSync(path)) return null;
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  }

  loadRound(sessionId: string, roundNumber: number): ReviewRound | null {
    if (!Number.isInteger(roundNumber) || roundNumber < 1) return null;
    const path = confinePath(this.roundsDir(sessionId), `round-${roundNumber}.json`);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as ReviewRound;
    } catch {
      return null;
    }
  }

  loadRoundPatch(sessionId: string, roundNumber: number): string {
    if (!Number.isInteger(roundNumber) || roundNumber < 1) return "";
    const path = confinePath(this.roundsDir(sessionId), `round-${roundNumber}.patch`);
    if (!existsSync(path)) return "";
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  }

  deleteRounds(sessionId: string): void {
    const safe = sanitizeSessionId(sessionId);
    const dir = join(confinePath(this.sessionsDir, safe), "rounds");
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  listRounds(sessionId: string): ReviewRound[] {
    const dir = this.roundsDir(sessionId);
    if (!existsSync(dir)) return [];
    const rounds: ReviewRound[] = [];
    for (const entry of readdirSync(dir)) {
      const m = entry.match(/^round-(\d+)\.json$/);
      if (!m) continue;
      const loaded = this.loadRound(sessionId, Number.parseInt(m[1], 10));
      if (loaded) rounds.push(loaded);
    }
    rounds.sort((a, b) => a.roundNumber - b.roundNumber);
    return rounds;
  }

  ingestAsset(sessionId: string, sourceFilePath: string): StoredAsset {
    if (!existsSync(sourceFilePath)) {
      throw new Error(`Visual asset not found: ${sourceFilePath}`);
    }
    const st = statSync(sourceFilePath);
    if (!st.isFile()) {
      throw new Error(`Visual asset is not a file: ${sourceFilePath}`);
    }
    if (st.size > MAX_ASSET_BYTES) {
      throw new Error(`Visual asset exceeds ${MAX_ASSET_BYTES} bytes: ${sourceFilePath}`);
    }
    const ext = extname(sourceFilePath).toLowerCase();
    const contentType = ALLOWED_IMAGE_MIME[ext];
    if (!contentType) {
      throw new Error(`Unsupported visual asset type (${ext || "none"}): ${sourceFilePath}`);
    }
    const bytes = readFileSync(sourceFilePath);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const fileName = `${hash}${ext}`;
    const dest = confinePath(this.assetsDir(sessionId), fileName);
    if (!existsSync(dest)) {
      atomicWriteFileSync(dest, bytes);
    }
    return { hash, ext, contentType, fileName };
  }

  readAsset(sessionId: string, fileName: string): { contentType: string; bytes: Buffer } | null {
    if (!/^[a-f0-9]{16}\.(svg|png|jpg|jpeg|webp|gif)$/i.test(fileName)) {
      return null;
    }
    const path = confinePath(this.assetsDir(sessionId), fileName);
    if (!existsSync(path)) return null;
    const ext = extname(path).toLowerCase();
    return {
      contentType: contentTypeForExt(ext),
      bytes: readFileSync(path),
    };
  }
}
