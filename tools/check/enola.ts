import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import manifest from "./enola.json" with { type: "json" };

type Asset = { readonly file: string; readonly binary: string; readonly sha256: string };

export type EnolaBinary = { readonly path: string } | { readonly problem: string };

function assetFor(platform: string): Asset | undefined {
  const assets: Readonly<Record<string, Asset>> = manifest.assets;
  return assets[platform];
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The pinned enola binary, downloaded into .tools/ on first use. The archive's
 * sha256 is checked against the manifest on every run, not only on download,
 * so a replaced archive fails the check.
 */
export function pinnedEnola(root: string): EnolaBinary {
  const platform = `${process.platform}-${process.arch}`;
  const asset = assetFor(platform);
  if (asset === undefined) return { problem: `no enola ${manifest.version} build is pinned for ${platform}` };

  const directory = join(root, ".tools", "enola", manifest.version);
  const archive = join(directory, asset.file);
  if (!existsSync(archive)) {
    mkdirSync(directory, { recursive: true });
    const url = `https://github.com/enola-labs/enola/releases/download/v${manifest.version}/${asset.file}`;
    // Downloaded under another name and renamed when complete, so an interrupted
    // download is never mistaken for a changed release on the next run.
    const partial = `${archive}.partial`;
    // curl, not fetch: Node 22's fetch ignores the HTTPS proxy a cloud session sets.
    const download = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", partial, url], { stdio: "inherit" });
    if (download.status !== 0) {
      rmSync(partial, { force: true });
      return { problem: `could not download ${url}` };
    }
    renameSync(partial, archive);
  }

  const actual = sha256(archive);
  if (actual !== asset.sha256) {
    return {
      problem: `${asset.file} has sha256 ${actual}, but tools/check/enola.json pins ${asset.sha256}. Delete .tools/enola and rerun; if it still differs, the release changed and must not be trusted.`,
    };
  }

  // Extracted afresh from the verified archive on every run, so the binary that
  // runs is always the one the pin vouches for, never a stale or damaged copy.
  const binary = join(directory, asset.binary);
  rmSync(binary, { force: true });
  const extract = spawnSync("tar", ["xzf", archive, "-C", directory, asset.binary], { stdio: "inherit" });
  if (extract.status !== 0) return { problem: `could not extract ${asset.binary} from ${asset.file}` };
  return { path: binary };
}
