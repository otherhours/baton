import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./src/baton.ts";

export { runCli } from "./src/baton.ts";

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
