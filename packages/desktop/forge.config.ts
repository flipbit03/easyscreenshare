import fs from "node:fs";
import path from "node:path";
import type { ForgeConfig } from "@electron-forge/shared-types";
import { VitePlugin } from "@electron-forge/plugin-vite";
import { MakerZIP } from "@electron-forge/maker-zip";

const config: ForgeConfig = {
  packagerConfig: {
    // Unsigned by design for v0 (docs/research/03): macOS gets the automatic
    // ad-hoc signature from packager; Windows ships unsigned + checksums.
    extraResource: ["assets"],
  },
  makers: [new MakerZIP({})],
  hooks: {
    // Windows builds ship ess-probe.exe (native/probe: the mixer's process
    // probe, cross-compiled from Linux by `pnpm build:probe` / make:win) in
    // resources/. Missing probe = loud failure: the build would silently
    // lose per-app audio.
    packageAfterCopy: async (_config, buildPath, _electronVersion, platform) => {
      if (platform !== "win32") return;
      const probe = path.join(__dirname, "native", "probe", "target", "x86_64-pc-windows-gnu", "release", "ess-probe.exe");
      if (!fs.existsSync(probe)) {
        throw new Error(`${probe} missing — run \`pnpm build:probe\` first`);
      }
      fs.copyFileSync(probe, path.join(buildPath, "..", "ess-probe.exe"));
    },
  },
  plugins: [
    new VitePlugin({
      build: [
        { entry: "src/main.ts", config: "vite.main.config.ts", target: "main" },
        {
          entry: "src/preload.ts",
          config: "vite.preload.config.ts",
          target: "preload",
        },
      ],
      renderer: [{ name: "picker", config: "vite.renderer.config.ts" }],
    }),
  ],
};

export default config;
