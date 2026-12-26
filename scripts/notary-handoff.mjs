#!/usr/bin/env node

/**
 * Authenticate a pending macOS release before the finalizer acts on it.
 *
 * notary-state.json and release-provenance.json sit on a published release, so
 * anyone who can write releases can replace them. They only say where to look.
 * GitHub's own record of the build run, that run's immutable release plan and
 * the artifact its macOS job uploaded decide what may be checked out and signed.
 *
 * authenticate <tag> <directory>   Metadata and small files only; no app download.
 * bind <directory>                 Fetch the signed app into <directory>/submitted
 *                                  once Apple has answered.
 * Both create their directory and fail if it exists; neither clears one.
 *
 * Exit codes: 0 verified, 3 the signed app provably expired, 1 anything else.
 * Only 3 may lead to cleanup. Messages are fixed text because logs are public.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { macAssetNames, sha256 } from "./verify-macos-release.mjs";

const repository = "dztabel-happy/powerai-releases";
const workflowPath = ".github/workflows/build-release.yml";
const jobNames = {
  guard: "Validate immutable release inputs",
  approve: "Approve immutable release",
  macos: "Build and submit macOS arm64",
};
// Matches retention-days of macos-pending in build-release.yml.
const pendingRetentionMs = 14 * 24 * 60 * 60 * 1000;
const tagPattern = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const commitPattern = /^[0-9a-f]{40}$/;
const stateScript = fileURLToPath(new URL("./release-state.mjs", import.meta.url));

class Refusal extends Error {}
class Expired extends Error {}

function check(condition, message) {
  if (!condition) throw new Refusal(message);
}

// stderr is dropped: gh can echo response bodies, and this log is public.
function gh(endpoint, { flags = [], output } = {}) {
  return execFileSync("gh", ["api", endpoint, ...flags], {
    stdio: ["ignore", output ?? "pipe", "ignore"],
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
}

const api = (suffix, flags) => JSON.parse(gh(`repos/${repository}/${suffix}`, { flags }));
const allPages = (suffix) => api(suffix, ["--paginate", "--slurp"]);

function parse(bytes, message) {
  let value;
  try {
    value = JSON.parse(bytes);
  } catch {
    throw new Refusal(message);
  }
  check(value && typeof value === "object" && !Array.isArray(value), message);
  return value;
}

function completeList(pages, key) {
  const list = pages.flatMap((page) => page[key]);
  check(
    pages.length > 0 && pages.every((page) => page.total_count === list.length),
    `The build run's ${key} list is incomplete`,
  );
  return list;
}

/**
 * The latest attempt whose own guard, approval and macOS job all succeeded.
 * Attempts are never mixed: a partial re-run lists the jobs it carried over
 * again, and a full re-run after publication stops in the guard and must not
 * hide the attempt that published.
 */
function approvedAttempt(jobs, run) {
  const attempts = [...new Set(jobs.map((job) => job.run_attempt))].sort((a, b) => b - a);
  for (const attempt of attempts) {
    const [guard, approve, macos] = Object.values(jobNames).map((name) => {
      const named = jobs.filter((job) => job.run_attempt === attempt && job.name === name);
      return named.length === 1 &&
        named[0].run_id === run.id &&
        named[0].head_sha === run.head_sha &&
        named[0].status === "completed" &&
        named[0].conclusion === "success"
        ? named[0]
        : undefined;
    });
    if (guard && approve && macos) return { guard, macos };
  }
  throw new Refusal("No attempt of the build run was approved and built macOS successfully");
}

/**
 * The artifact that one successful job uploaded, or undefined if the run lists
 * none by that name. Same-named artifacts can remain from other attempts, so
 * only creation within the job's own time window counts. Carried-over jobs keep
 * their original times.
 */
function artifactOf(artifacts, name, job, run) {
  const named = artifacts.filter((artifact) => artifact.name === name);
  if (!named.length) return undefined;
  const matches = named.filter(
    ({ created_at }) =>
      Date.parse(created_at) >= Date.parse(job.started_at) &&
      Date.parse(created_at) <= Date.parse(job.completed_at),
  );
  check(matches.length === 1, `No unambiguous ${name} artifact in the build run`);
  const [artifact] = matches;
  const source = artifact.workflow_run;
  check(
    Number.isSafeInteger(artifact.id) &&
      typeof artifact.expired === "boolean" &&
      /^sha256:[0-9a-f]{64}$/.test(artifact.digest ?? "") &&
      source?.id === run.id &&
      source.head_sha === run.head_sha &&
      source.head_branch === "main" &&
      source.repository_id === source.head_repository_id,
    `Unverifiable ${name} artifact`,
  );
  return artifact;
}

/**
 * Decide from GitHub's records which artifacts belong to an approved build.
 * jobs and artifacts are arrays of API response pages.
 */
export function authenticateRun({ runId, run, jobs, artifacts, now = Date.now() }) {
  check(
    String(run.id) === runId &&
      run.repository?.full_name === repository &&
      run.head_repository?.full_name === repository &&
      run.path === workflowPath &&
      run.event === "workflow_dispatch" &&
      run.head_branch === "main" &&
      commitPattern.test(run.head_sha ?? ""),
    "The marker does not name a release build on main",
  );
  // The run itself is normally still in progress: it waits for this finalizer.
  const { guard, macos } = approvedAttempt(completeList(jobs, "jobs"), run);
  const artifactList = completeList(artifacts, "artifacts");
  const plan = artifactOf(artifactList, "release-plan", guard, run);
  const pending = artifactOf(artifactList, "macos-pending", macos, run);
  // A listed artifact states its own expiry. One that is absent only counts as
  // expired once its retention has really passed; before that it is a miss.
  const expired = pending
    ? pending.expired
    : now - Date.parse(macos.completed_at) > pendingRetentionMs;
  check(pending || expired, "The signed app artifact is not listed yet");
  return { plan, pending, expired };
}

/** Everything the mutable release claims must equal what the build froze. */
export function checkIdentity({ tag, state, provenance, plan, run }) {
  const buildUrl = `https://github.com/${repository}/actions/runs/${run.id}`;
  check(
    state.version === tag.slice(1) && state.buildUrl === buildUrl,
    "The marker does not match its release or build run",
  );
  check(
    provenance.schemaVersion === 1 &&
      provenance.version === state.version &&
      provenance.desktopCommit === state.desktopCommit &&
      provenance.agentCommit === state.agentCommit &&
      provenance.workflowRun === buildUrl,
    "The published provenance does not match the marker",
  );
  if (!plan) return;
  check(
    plan.schemaVersion === 1 &&
      plan.version === state.version &&
      plan.desktopRef === state.desktopCommit &&
      plan.agentRef === state.agentCommit &&
      plan.expectedBuild?.repository === repository &&
      plan.expectedBuild.runId === String(run.id) &&
      plan.expectedBuild.buildUrl === buildUrl &&
      plan.expectedBuild.toolingCommit === run.head_sha,
    "The marker does not match the approved release plan",
  );
}

function readState(file) {
  try {
    execFileSync(process.execPath, [stateScript, "verify", file], { stdio: "ignore" });
  } catch {
    throw new Refusal("Malformed notarization state");
  }
  return parse(fs.readFileSync(file), "Malformed notarization state");
}

function downloadArtifact({ id, digest }, file) {
  const output = fs.openSync(file, "w");
  try {
    gh(`repos/${repository}/actions/artifacts/${id}/zip`, { output });
  } finally {
    fs.closeSync(output);
  }
  check(`sha256:${sha256(file)}` === digest, "Downloaded artifact digest mismatch");
}

function authenticate(tag, directory) {
  check(process.env.GITHUB_REPOSITORY === repository, "Unexpected repository");
  check(tagPattern.test(tag), "Unexpected release tag");
  fs.mkdirSync(directory);
  const file = (name) => path.join(directory, name);

  const release = api(`releases/tags/${tag}`);
  check(release.tag_name === tag && release.draft === false, "The release is not published");
  const download = (name) => {
    const matches = release.assets.filter((asset) => asset.name === name);
    check(matches.length === 1, `Expected exactly one ${name} on the release`);
    fs.writeFileSync(
      file(name),
      gh(`repos/${repository}/releases/assets/${matches[0].id}`, {
        flags: ["-H", "Accept: application/octet-stream"],
      }),
    );
    return matches[0].id;
  };
  const markerId = download("notary-state.json");
  download("release-provenance.json");
  const state = readState(file("notary-state.json"));
  const provenance = parse(
    fs.readFileSync(file("release-provenance.json")),
    "Malformed release provenance",
  );

  const runId = String(state.buildUrl).split("/").at(-1);
  const run = api(`actions/runs/${runId}`);
  const handoff = authenticateRun({
    runId,
    run,
    jobs: allPages(`actions/runs/${runId}/jobs?filter=all&per_page=100`),
    artifacts: allPages(`actions/runs/${runId}/artifacts?per_page=100`),
  });
  let plan;
  if (handoff.plan && !handoff.plan.expired) {
    downloadArtifact(handoff.plan, file("release-plan.zip"));
    plan = parse(
      execFileSync("unzip", ["-p", file("release-plan.zip"), "release-plan.json"], {
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      }),
      "Malformed release plan",
    );
  }
  checkIdentity({ tag, state, provenance, plan, run });
  // The caller deletes this exact asset, never whatever carries the name later.
  fs.writeFileSync(file("marker-id"), String(markerId));
  // An earlier run stopped between publishing and cleanup. Rebuilding cannot
  // reproduce the recorded digests, and "expired" would be wrong. The listing
  // proves nothing about the files themselves, so a maintainer has to check.
  check(
    !macAssetNames(state.version).every((name) => provenance.assets?.[name]),
    "Provenance already lists every macOS asset, but the marker remains; verify the published files, then follow 'Interrupted macOS publication' in docs/RELEASE_CONTRACT.md",
  );
  if (handoff.expired) throw new Expired("The signed macOS app has expired");
  check(plan, "The approved release plan is unavailable");
  fs.writeFileSync(
    file("artifact.json"),
    JSON.stringify({ id: handoff.pending.id, digest: handoff.pending.digest }),
  );
}

function bind(directory) {
  const artifact = parse(
    fs.readFileSync(path.join(directory, "artifact.json")),
    "Missing authenticated artifact",
  );
  const output = path.join(directory, "submitted");
  fs.mkdirSync(output);
  const archive = path.join(output, "macos-pending.zip");
  downloadArtifact(artifact, archive);
  execFileSync(
    "unzip",
    ["-q", archive, "notary-state.json", "PowerAI-app-pending.zip", "-d", output],
    { stdio: "ignore" },
  );
  fs.rmSync(archive);
  // The build attached this very file to the release, so the bytes must agree.
  // This is what ties the submission id Apple answered for to the signed app.
  const built = fs.readFileSync(path.join(output, "notary-state.json"));
  const marker = fs.readFileSync(path.join(directory, "notary-state.json"));
  check(built.equals(marker), "The marker does not match the state uploaded with the signed app");
}

// Resolve symlinks: silently skipping this block would exit 0, meaning "verified".
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "authenticate" && args.length === 2) authenticate(...args);
    else if (command === "bind" && args.length === 1) bind(...args);
    else throw new Refusal("Usage: notary-handoff.mjs authenticate <tag> <directory> | bind <directory>");
  } catch (error) {
    const known = error instanceof Refusal || error instanceof Expired;
    console.error(
      known ? error.message : "A GitHub or runner operation failed; nothing was changed",
    );
    process.exitCode = error instanceof Expired ? 3 : 1;
  }
}
