import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { DomAnchor } from "./protocol.ts";

const SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface RuntimeInfo {
  app: "baton";
  pid: number;
  port: number;
  token: string;
  startedAt: string;
}

export function resolveDataDir(): string {
  const explicit = process.env.BATON_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);
  const xdg = process.env.XDG_STATE_HOME?.trim();
  if (xdg) return resolve(xdg, "baton");
  return resolve(homedir(), ".local", "state", "baton");
}

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

export function atomicWriteFileSync(
  targetPath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, content, { mode });
  renameSync(tmpPath, targetPath);
}

export function sanitizeSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid session id: "${raw}". Use 1-64 chars matching [a-zA-Z0-9._-].`);
  }
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(`Invalid session id: "${raw}". Use 1-64 chars matching [a-zA-Z0-9._-].`);
  }
  return trimmed;
}

export function defaultSessionIdForRepo(repoRoot: string): string {
  let canonical = resolve(repoRoot);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Directory may not exist yet in edge-case tests; fall back to resolved path.
  }
  const base = basename(canonical)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "repo";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${base}-${hash}`;
}

export function confinePath(rootDir: string, candidate: string): string {
  const rootResolved = resolve(rootDir);
  const full = resolve(rootResolved, candidate);
  if (full !== rootResolved && !full.startsWith(rootResolved + sep)) {
    throw new Error(`Path escapes allowed directory: ${candidate}`);
  }
  return full;
}

export function confineRealPath(rootDir: string, candidate: string): string {
  const rootResolved = resolve(rootDir);
  const full = confinePath(rootResolved, candidate);
  if (!existsSync(full)) return full;
  const realRoot = existsSync(rootResolved) ? realpathSync(rootResolved) : rootResolved;
  const realFull = realpathSync(full);
  if (realFull !== realRoot && !realFull.startsWith(realRoot + sep)) {
    throw new Error(`Path escapes allowed directory via symlink: ${candidate}`);
  }
  return realFull;
}

export function isAllowedHostHeader(hostHeader: string | undefined, expectedPort?: number): boolean {
  if (!hostHeader) return true;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return true;
  let hostname = raw;
  let port = "";
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx === -1) return false;
    hostname = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (rest) {
      if (!rest.startsWith(":")) return false;
      port = rest.slice(1);
    }
  } else {
    const colonIdx = raw.lastIndexOf(":");
    if (colonIdx !== -1) {
      hostname = raw.slice(0, colonIdx);
      port = raw.slice(colonIdx + 1);
    }
  }
  if (!isLoopbackHostname(hostname)) return false;
  if (port && expectedPort !== undefined && Number(port) !== expectedPort) return false;
  return true;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

export function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isLoopbackHttpUrl(raw?: string): boolean {
  if (!isSafeHttpUrl(raw)) return false;
  try {
    const parsed = new URL(raw!);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  origin: string | undefined,
  allowedOrigins: Set<string>,
): boolean {
  // Non-browser local CLI callers omit Origin.
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  return false;
}

export function generateToken(): string {
  return randomBytes(24).toString("base64url");
}

export function timingSafeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function extractRequestToken(req: IncomingMessage, url: URL): string | undefined {
  const header = req.headers["x-baton-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const query = url.searchParams.get("token");
  if (query && query.trim()) return query.trim();
  return undefined;
}

export function runtimeFilePath(dataDir: string, port?: number): string {
  if (port !== undefined && port !== 4310) {
    return join(dataDir, `runtime-${port}.json`);
  }
  return join(dataDir, "runtime.json");
}

export function writeRuntimeFile(dataDir: string, info: RuntimeInfo): string {
  ensurePrivateDir(dataDir);
  const path = runtimeFilePath(dataDir, info.port);
  atomicWriteFileSync(path, JSON.stringify(info, null, 2), 0o600);
  return path;
}

export function readRuntimeFile(dataDir: string, port?: number): RuntimeInfo | null {
  const candidates =
    port !== undefined && port !== 4310
      ? [runtimeFilePath(dataDir, port), runtimeFilePath(dataDir)]
      : [runtimeFilePath(dataDir)];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as RuntimeInfo;
      if (parsed && parsed.app === "baton" && typeof parsed.token === "string" && typeof parsed.port === "number") {
        if (port === undefined || parsed.port === port) return parsed;
      }
    } catch {
      // ignore corrupted runtime metadata
    }
  }
  return null;
}

export function removeRuntimeFileIfOwned(dataDir: string, port: number, pid: number): void {
  const path = runtimeFilePath(dataDir, port);
  if (!existsSync(path)) return;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RuntimeInfo>;
    if (parsed.pid === pid && parsed.port === port) {
      unlinkSync(path);
    }
  } catch {
    // ignore cleanup races
  }
}

const SCRIPT_BLOCK_RE = /<script\b[\s\S]*?<\/script\s*>/gi;
const OPEN_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)(\/?>)/g;
const TAG_ATTR_RE =
  /([\s/]+)([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const SENSITIVE_NAMED_ATTR_NAME_RE =
  /^(?:data-(?:secret|token|api-?key|auth|credential)|secret|token|api-?key)$/i;
const INLINE_HANDLER_NAME_RE = /^on[a-z]+$/i;
const SENSITIVE_INPUT_TYPES = new Set(["password", "hidden"]);

function sanitizeOpenTag(_match: string, tagName: string, attrs: string, close: string): string {
  const isInput = tagName.toLowerCase() === "input";
  let isSensitiveInput = false;

  if (isInput) {
    TAG_ATTR_RE.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = TAG_ATTR_RE.exec(attrs)) !== null) {
      if (attrMatch[2].toLowerCase() === "type") {
        const typeVal = (attrMatch[3] ?? attrMatch[4] ?? attrMatch[5] ?? "").trim().toLowerCase();
        if (SENSITIVE_INPUT_TYPES.has(typeVal)) {
          isSensitiveInput = true;
          break;
        }
      }
    }
  }

  const cleanAttrs = attrs.replace(
    TAG_ATTR_RE,
    (full, sep: string, name: string, dq?: string, sq?: string, uq?: string) => {
      const hasValue = dq !== undefined || sq !== undefined || uq !== undefined;
      if (!hasValue) return full;
      if (INLINE_HANDLER_NAME_RE.test(name)) return "";
      if (SENSITIVE_NAMED_ATTR_NAME_RE.test(name)) return `${sep}${name}="[redacted]"`;
      if (isSensitiveInput && name.toLowerCase() === "value") return `${sep}${name}="[redacted]"`;
      return full;
    },
  );

  return `<${tagName}${cleanAttrs}${close}`;
}

export function sanitizeElementHtml(raw: string): string {
  const clean = raw
    .replace(SCRIPT_BLOCK_RE, "")
    .replace(OPEN_TAG_RE, sanitizeOpenTag);
  return clean.slice(0, 400);
}

export function sanitizeDomAnchor(input: unknown): DomAnchor | undefined {
  if (!input || typeof input !== "object") return undefined;
  const raw = input as Record<string, unknown>;
  if (typeof raw.selector !== "string" || typeof raw.route !== "string" || typeof raw.tagName !== "string") {
    return undefined;
  }

  const vp = (raw.viewport ?? {}) as Record<string, unknown>;
  const scroll = (raw.scrollOffset ?? {}) as Record<string, unknown>;
  const box = (raw.boundingBox ?? {}) as Record<string, unknown>;
  const stylesRaw = (raw.computedStyles ?? {}) as Record<string, unknown>;

  const computedStyles: Record<string, string> = {};
  for (const [k, v] of Object.entries(stylesRaw).slice(0, 16)) {
    if (typeof v === "string") computedStyles[k.slice(0, 40)] = v.slice(0, 120);
  }

  const fallbackSelectors = Array.isArray(raw.fallbackSelectors)
    ? raw.fallbackSelectors.filter((s): s is string => typeof s === "string").slice(0, 5)
    : [];

  const cropDataUrl =
    typeof raw.cropDataUrl === "string" && raw.cropDataUrl.startsWith("data:image/png;base64,") && raw.cropDataUrl.length < 2_000_000
      ? raw.cropDataUrl
      : undefined;

  return {
    url: typeof raw.url === "string" ? raw.url.slice(0, 1024) : raw.route.slice(0, 1024),
    route: raw.route.slice(0, 1024),
    viewport: {
      width: Number(vp.width) || 0,
      height: Number(vp.height) || 0,
      devicePixelRatio: Number(vp.devicePixelRatio) || 1,
    },
    scrollOffset: {
      x: Number(scroll.x) || 0,
      y: Number(scroll.y) || 0,
    },
    selector: raw.selector.slice(0, 1024),
    fallbackSelectors,
    tagName: raw.tagName.slice(0, 40).toLowerCase(),
    role: typeof raw.role === "string" ? raw.role.slice(0, 40) : undefined,
    accessibleName: typeof raw.accessibleName === "string" ? raw.accessibleName.slice(0, 120) : undefined,
    ariaAttributes:
      raw.ariaAttributes && typeof raw.ariaAttributes === "object"
        ? Object.fromEntries(
            Object.entries(raw.ariaAttributes as Record<string, unknown>)
              .slice(0, 12)
              .filter(([, v]) => typeof v === "string")
              .map(([k, v]) => [k.slice(0, 40), String(v).slice(0, 80)]),
          )
        : undefined,
    tabIndex: typeof raw.tabIndex === "number" && Number.isFinite(raw.tabIndex) ? raw.tabIndex : undefined,
    textSnippet: typeof raw.textSnippet === "string" ? raw.textSnippet.slice(0, 120) : undefined,
    testId: typeof raw.testId === "string" ? raw.testId.slice(0, 120) : undefined,
    componentHint: typeof raw.componentHint === "string" ? raw.componentHint.slice(0, 200) : undefined,
    boundingBox: {
      x: Number(box.x) || 0,
      y: Number(box.y) || 0,
      width: Number(box.width) || 0,
      height: Number(box.height) || 0,
    },
    computedStyles,
    elementHtml: typeof raw.elementHtml === "string" ? sanitizeElementHtml(raw.elementHtml) : "",
    cropDataUrl,
  };
}
