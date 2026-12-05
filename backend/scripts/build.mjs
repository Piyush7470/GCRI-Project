import { existsSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const heapArg = process.argv.find((arg) => arg.startsWith("--heap="));
const heap = heapArg ? heapArg.split("=")[1] : "";
const tscBin = path.join(backendRoot, "node_modules", "typescript", "bin", "tsc");

if (!existsSync(tscBin)) {
  console.error("[build] TypeScript is not installed. Run npm ci in the backend directory.");
  process.exit(1);
}

const nodeArgs = [];
if (heap) {
  const heapMb = Number(heap);
  if (!Number.isInteger(heapMb) || heapMb < 512 || heapMb > 4096) {
    console.error("[build] --heap must be an integer between 512 and 4096.");
    process.exit(1);
  }
  nodeArgs.push(`--max-old-space-size=${heapMb}`);
}
nodeArgs.push(tscBin, "--pretty", "false");

const compiled = spawnSync(process.execPath, nodeArgs, {
  cwd: backendRoot,
  stdio: "inherit",
});

const entry = path.join(backendRoot, "dist", "index.js");
if (compiled.status !== 0 || !existsSync(entry)) {
  rmSync(path.join(backendRoot, "dist"), { recursive: true, force: true });
  console.error("[build] TypeScript compilation failed. dist/ was removed so a stale build cannot be started.");
  process.exit(compiled.status || 1);
}

console.log("[build] Compiled backend entry point: dist/index.js");
