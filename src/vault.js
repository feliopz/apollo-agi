import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import config from "./config.js";

const exec = promisify(execCb);

function vaultPath() {
  return config.vault.path;
}

function gitEnabled() {
  return config.vault.gitEnabled && !!process.env.GITHUB_TOKEN;
}

function authUrl() {
  const token = process.env.GITHUB_TOKEN;
  const branch = config.vault.gitBranch;
  if (!token) throw new Error("Git sync not configured. Set GITHUB_TOKEN and VAULT_GIT_ENABLED=true.");
  return { token, branch };
}

async function git(cmd, { cwd, timeout = 30_000 } = {}) {
  const { stdout, stderr } = await exec(`git ${cmd}`, { cwd: cwd || vaultPath(), timeout });
  return { out: stdout.trim(), err: stderr.trim() };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export async function vaultStatus() {
  const VAULT = vaultPath();

  // Local git state (works without a token)
  const { out: lastCommit } = await git('log -1 --format="%h %s — %cr"').catch(() => ({ out: "no commits" }));
  const { out: dirty } = await git("status --porcelain").catch(() => ({ out: "" }));
  const dirtyFiles = dirty ? dirty.split("\n").filter(Boolean) : [];

  const base = {
    vault: VAULT,
    lastCommit,
    localChanges: dirtyFiles.length,
    localFiles: dirtyFiles.slice(0, 10),
    gitSyncEnabled: gitEnabled(),
  };

  if (!gitEnabled()) {
    return { ...base, note: "Git sync disabled. Set VAULT_GIT_ENABLED=true and GITHUB_TOKEN to enable." };
  }

  const { token, branch } = authUrl();
  const repoPath = (await git("remote get-url origin")).out
    .replace(/^https?:\/\/.*github\.com\//, "")
    .replace(/\.git$/, "");
  const authRemote = `https://x-access-token:${token}@github.com/${repoPath}.git`;

  await git(`fetch ${authRemote} ${branch}`, { timeout: 15_000 }).catch(() => {});
  const { out: aheadBehind } = await git(`rev-list --count --left-right HEAD...FETCH_HEAD`).catch(() => ({ out: "?" }));
  const [ahead = "?", behind = "?"] = aheadBehind.split("\t");

  let lastSync = "unknown";
  try {
    const log = fs.readFileSync(config.vault.syncLog, "utf8");
    const lines = log.split("\n").filter(Boolean);
    const lastLine = lines.at(-1) || "";
    const m = lastLine.match(/\[(.+?)\]/);
    if (m) lastSync = m[1];
  } catch { /* ignore */ }

  return {
    ...base,
    repo: `github.com/${repoPath}`,
    branch,
    ahead: Number(ahead) || 0,
    behind: Number(behind) || 0,
    lastSync,
    inSync: ahead === "0" && behind === "0" && dirtyFiles.length === 0,
  };
}

export async function vaultPull() {
  if (!gitEnabled()) {
    throw new Error("Git sync not configured. Set VAULT_GIT_ENABLED=true and GITHUB_TOKEN.");
  }
  const { token, branch } = authUrl();
  const { out: originUrl } = await git("remote get-url origin");
  const repoPath = originUrl.replace(/^https?:\/\/.*github\.com\//, "").replace(/\.git$/, "");
  const authRemote = `https://x-access-token:${token}@github.com/${repoPath}.git`;

  const steps = [];

  const { out: dirty } = await git("status --porcelain");
  if (dirty) {
    await git("add -A");
    const now = new Date().toISOString().replace("T", " ").slice(0, 19);
    const { out: commitOut } = await git(`commit -m "bridge: auto-sync ${now}"`);
    steps.push(`commit: ${commitOut.split("\n")[0]}`);
  } else {
    steps.push("commit: nothing to commit");
  }

  const { out: pullOut } = await git(`pull ${authRemote} ${branch} --rebase`, { timeout: 30_000 });
  steps.push(`pull: ${pullOut.split("\n").at(-1) || "ok"}`);

  const { out: pushOut } = await git(`push ${authRemote} HEAD:${branch}`, { timeout: 30_000 });
  steps.push(`push: ${pushOut || "ok"}`);

  return { steps, ok: true };
}

export async function vaultDiff() {
  if (!gitEnabled()) {
    throw new Error("Git sync not configured. Set VAULT_GIT_ENABLED=true and GITHUB_TOKEN.");
  }
  const { token, branch } = authUrl();
  const repoPath = (await git("remote get-url origin")).out
    .replace(/^https?:\/\/.*github\.com\//, "")
    .replace(/\.git$/, "");
  const authRemote = `https://x-access-token:${token}@github.com/${repoPath}.git`;

  await git(`fetch ${authRemote} ${branch}`, { timeout: 15_000 }).catch(() => {});

  const { out: remoteDiff } = await git("diff --name-status HEAD FETCH_HEAD").catch(() => ({ out: "" }));
  const { out: localDirty } = await git("status --porcelain");

  const remoteFiles = remoteDiff
    ? remoteDiff.split("\n").filter(Boolean).map((l) => {
        const [status, ...rest] = l.split("\t");
        return { status: status.trim(), file: rest.join("\t").trim() };
      })
    : [];

  const localFiles = localDirty
    ? localDirty.split("\n").filter(Boolean).map((l) => ({
        status: l.slice(0, 2).trim(),
        file: l.slice(3).trim(),
      }))
    : [];

  return {
    remoteDiff: remoteFiles,
    localDirty: localFiles,
    summary: `${remoteFiles.length} file(s) different from GitHub, ${localFiles.length} modified locally`,
  };
}

export default { vaultStatus, vaultPull, vaultDiff };
