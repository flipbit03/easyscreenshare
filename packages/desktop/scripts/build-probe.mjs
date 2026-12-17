// Compiles native/probe/Probe.cs → native/probe/bin/ess-probe.exe with the C#
// compiler that ships with every Windows install (.NET Framework 4.x csc, so
// no SDK and no runtime for users to install). Runs natively on Windows (CI)
// and from WSL through Windows interop (local builds). Fails loudly: a Windows
// build without the probe would silently lose per-app audio.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "native", "probe", "Probe.cs");
const out = path.join(root, "native", "probe", "bin", "ess-probe.exe");
const CSC_REL = "Microsoft.NET/Framework64/v4.0.30319/csc.exe";

const isWsl = () => {
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
};

let csc;
let winPath = (p) => p;
if (process.platform === "win32") {
  csc = path.join(process.env.WINDIR ?? "C:\\Windows", CSC_REL);
} else if (isWsl()) {
  csc = `/mnt/c/Windows/${CSC_REL}`;
  winPath = (p) => execFileSync("wslpath", ["-w", p]).toString().trim();
} else {
  console.error("build-probe: needs Windows or WSL (for the in-box csc.exe)");
  process.exit(1);
}
if (!fs.existsSync(csc)) {
  console.error(`build-probe: C# compiler not found at ${csc}`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
execFileSync(
  csc,
  [
    "/nologo",
    "/target:exe",
    "/platform:anycpu",
    "/optimize+",
    "/warnaserror+",
    `/out:${winPath(out)}`,
    winPath(src),
  ],
  { stdio: "inherit" },
);
if (!fs.existsSync(out)) {
  console.error("build-probe: csc reported success but produced no exe");
  process.exit(1);
}
console.log(`build-probe: ${path.relative(root, out)} (${fs.statSync(out).size} bytes)`);
