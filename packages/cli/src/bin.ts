import { runCli } from "./commands.ts";

runCli(process.argv.slice(2)).catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`quotanerf error: ${message}\n`);
  process.exitCode = 1;
});
