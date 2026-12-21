// Builds the Claude Desktop extension bundle.
//
//   node scripts/pack.mjs [output]     default output: ../public/downloads/heliosgen.mcpb
//
// Stages manifest + server + package.json in a temp folder and installs only the
// runtime dependencies there with npm (a flat node_modules, no pnpm symlinks,
// which don't survive zipping on Windows). Then validates and packs with mcpb.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT   = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = resolve(process.argv[2] ?? join(ROOT, "..", "public", "downloads", "heliosgen.mcpb"));
const MCPB   = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "mcpb.cmd" : "mcpb");
const NPM    = process.platform === "win32" ? "npm.cmd" : "npm";

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });

const stage = mkdtempSync(join(tmpdir(), "heliosgen-mcpb-"));
try {
  for (const entry of ["manifest.json", "package.json", "server"]) {
    cpSync(join(ROOT, entry), join(stage, entry), { recursive: true });
  }
  run(NPM, ["install", "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund"], stage);
  run(MCPB, ["validate", "manifest.json"], stage);
  mkdirSync(dirname(OUTPUT), { recursive: true });
  run(MCPB, ["pack", stage, OUTPUT], stage);
  console.log(`\nExtension written to ${OUTPUT}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
