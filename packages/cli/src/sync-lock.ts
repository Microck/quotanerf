import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CliPaths } from "./paths.ts";
import { resolveSchedulerInvocation } from "./scheduler.ts";

export interface SyncLock {
  readonly source: string;
  readonly held: () => Promise<boolean>;
}

type Work = (lock: SyncLock | undefined) => Promise<void>;

function unavailable(error: Error) {
  return "code" in error && ["ENOENT", "EACCES", "ENOEXEC"].includes(String(error.code));
}

// A missing executable allows local-only work. A busy or stalled lock allows no work.
export async function withSyncLock(paths: CliPaths, work: Work): Promise<boolean> {
  const bundle = resolveSchedulerInvocation(paths).bundle;
  if (!bundle) {
    await work(undefined);
    return true;
  }
  if (!import.meta.url.endsWith(".ts")) return acquire(bundle.source, paths, work);

  // Spawn the actual lock owner, not a go run parent that can outlive its child.
  const dir = await mkdtemp(path.join(tmpdir(), "quotanerf-runner-"));
  try {
    const source = path.join(dir, path.basename(bundle.source));
    try {
      await promisify(execFile)("go", ["build", "-o", source, "."], { cwd: new URL("../runner/", import.meta.url) });
    } catch (error) {
      if (!(error instanceof Error) || !unavailable(error)) throw error;
      await work(undefined);
      return true;
    }
    return await acquire(source, paths, work);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function acquire(source: string, paths: CliPaths, work: Work): Promise<boolean> {
  const child = spawn(source, ["--sync-lock", paths.dataDir], { windowsHide: true });
  // Checks are sequential. Retire the helper on failure so a late reply can
  // never satisfy the next check. A write racing process death can emit EPIPE.
  let lost = false;
  let pending: ((ok: boolean) => void) | undefined;
  function loseLock() {
    lost = true;
    pending?.(false);
  }
  child.stdin.on("error", loseLock);
  child.stdout.once("end", loseLock);
  const held = () => new Promise<boolean>(resolve => {
    if (lost) return resolve(false);
    const reply = (data: Buffer) => finish(data.toString() === "1");
    const timeout = setTimeout(() => finish(false), 2000);
    function finish(ok: boolean) {
      clearTimeout(timeout);
      child.stdout.off("data", reply);
      pending = undefined;
      if (!ok) {
        lost = true;
        child.kill("SIGKILL");
      }
      resolve(ok);
    }
    pending = finish;
    child.stdout.once("data", reply);
    child.stdin.write("ping\n");
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.stderr.pipe(process.stderr, { end: false });
  let timer: NodeJS.Timeout | undefined;
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve("0");
      }, 10000);
      child.once("error", error => {
        if (unavailable(error)) resolve("missing");
        else reject(error);
      });
      child.stdout.once("data", data => resolve(String(data)));
      child.once("close", () => reject(new Error("Could not acquire sync lock")));
    });
    clearTimeout(timer);
    if (reply === "0") return false;
    if (reply !== "1" && reply !== "missing") throw new Error("Invalid sync lock response");
    await work(reply === "1" ? { source, held } : undefined);
    return true;
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (child.killed) {
      // A blocked filesystem syscall may delay process exit even after SIGKILL.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    } else await closed;
  }
}
