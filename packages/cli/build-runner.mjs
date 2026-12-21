import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const all = process.argv.includes("--all");
const platforms = { win32: "windows", linux: "linux", darwin: "darwin" };
const architectures = { x64: "amd64", arm64: "arm64" };
const cwd = fileURLToPath(new URL("./runner/", import.meta.url));
mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });

// Release builds (--all) must produce identical bytes on any machine. The Go
// toolchain is pinned once, by the toolchain directive in runner/go.mod, and the
// go command downloads that exact version if it isn't the local one. GOENV=off
// ignores the user's `go env -w` file, so GOFLAGS, GOAMD64 and similar settings
// fall back to Go's defaults.
const toolchain = readFileSync(new URL("./runner/go.mod", import.meta.url), "utf8").match(/^toolchain\s+(go\S+)\s*$/m)?.[1];
if (all && !toolchain) throw new Error("runner/go.mod needs a toolchain directive for release builds");
const release = all
  ? { GOTOOLCHAIN: toolchain, GOENV: "off", GOWORK: "off", GOFLAGS: "", GOEXPERIMENT: "", GOAMD64: "", GOARM64: "", GOFIPS140: "", GODEBUG: "" }
  : {};
if (all) {
  const used = execFileSync("go", ["env", "GOVERSION"], { cwd, env: { ...process.env, ...release } }).toString().trim();
  if (used !== toolchain) throw new Error(`Expected ${toolchain} for release builds, got ${used}`);
}

for (const os of all ? Object.keys(platforms) : [process.platform]) {
  for (const arch of all ? Object.keys(architectures) : [process.arch]) {
    const GOOS = platforms[os];
    const GOARCH = architectures[arch];
    if (!GOOS || !GOARCH) throw new Error(`Unsupported runner target: ${os}/${arch}`);
    const file = `../dist/sync-${os}-${arch}${os === "win32" ? ".exe" : ""}`;
    const flags = GOOS === "windows" ? "-s -w -H=windowsgui" : "-s -w";
    // -trimpath drops local paths. -buildvcs=false keeps git state out of the
    // binary, so a clean checkout, a dirty one and a source archive all match.
    execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=" + flags + " -X main.releaseVersion=" + version, "-o", file, "."], {
      cwd, stdio: "inherit", env: { ...process.env, ...release, GOOS, GOARCH, CGO_ENABLED: "0" },
    });
  }
}
