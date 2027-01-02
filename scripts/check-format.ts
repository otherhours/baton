import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const ROOT = process.cwd();
const CHECK_EXTS = new Set([".ts", ".js", ".mjs", ".cjs", ".css", ".json"]);
const IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "coverage"]);
const MAX_LINE = 120;

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const explicitFiles = args.filter((a) => !a.startsWith("--"));

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (CHECK_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out.sort();
}

function isExemptLongLine(line: string, prevLine: string, ext: string): boolean {
  if (ext === ".json" || ext === ".css") return true;
  const trimmed = line.trim();
  if (trimmed.includes("http://") || trimmed.includes("https://")) return true;
  if (trimmed.includes("<svg") || trimmed.includes("<path")) return true;
  if (/^const\s+\w+_RE\s*=/.test(trimmed) || /^\/\^/.test(trimmed)) return true;
  if (/^const\s+\w+_RE\s*=\s*$/.test(prevLine.trim()) && trimmed.startsWith("/")) return true;
  return false;
}

const files =
  explicitFiles.length > 0
    ? explicitFiles
        .map((f) => resolve(ROOT, f))
        .filter((f) => existsSync(f) && CHECK_EXTS.has(extname(f).toLowerCase()))
    : walk(ROOT);

const errors: string[] = [];
const warnings: string[] = [];

for (const file of files) {
  const rel = relative(ROOT, file);
  const ext = extname(file).toLowerCase();
  const raw = readFileSync(file, "utf8");

  if (raw.includes("\r\n")) {
    errors.push(`${rel}: contains CRLF line endings (expected LF)`);
  }
  if (raw.length > 0 && !raw.endsWith("\n")) {
    errors.push(`${rel}: missing trailing newline`);
  }

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/[ \t]+$/.test(line)) {
      errors.push(`${rel}:${lineNo}: trailing whitespace`);
    }
    if (/^\t+/.test(line)) {
      errors.push(`${rel}:${lineNo}: leading tab (expected 2 spaces)`);
    }
    if (line.length > MAX_LINE && !isExemptLongLine(line, lines[i - 1] ?? "", ext)) {
      const msg = `${rel}:${lineNo}: line length ${line.length} > ${MAX_LINE}`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }
  }
}

if (warnings.length > 0) {
  console.warn(`format warnings (${warnings.length} lines > ${MAX_LINE} chars):`);
  for (const w of warnings.slice(0, 40)) {
    console.warn(`  ${w}`);
  }
  if (warnings.length > 40) {
    console.warn(`  ... and ${warnings.length - 40} more`);
  }
}

if (errors.length > 0) {
  console.error(`format errors (${errors.length}):`);
  for (const e of errors.slice(0, 40)) {
    console.error(`  ${e}`);
  }
  if (errors.length > 40) {
    console.error(`  ... and ${errors.length - 40} more`);
  }
  process.exit(1);
}

console.log(
  `format ok: ${files.length} file(s) checked` +
    (warnings.length > 0 ? ` (${warnings.length} length warning(s))` : ""),
);
