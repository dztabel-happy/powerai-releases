import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { authenticateRun } from "../scripts/notary-handoff.mjs";
import { macAssetNames } from "../scripts/verify-macos-release.mjs";

const root = path.resolve(import.meta.dirname, "..");
const repository = "dztabel-happy/powerai-releases";
const workflow = fs.readFileSync(
  path.join(root, ".github/workflows/finalize-notarization.yml"),
  "utf8",
);
const steps = workflow.split(/\n(?=      - name: )/);
const step = (name) => steps.find((value) => value.startsWith(`      - name: ${name}\n`));
const script = (name) =>
  step(name)
    .match(/\n        run: \|\n([\s\S]*)/)[1]
    .split("\n")
    .map((line) => line.replace(/^          /, ""))
    .join("\n");

// Identities and timings from two real builds; dev finished on its third attempt.
const tooling = "8f6e95e058b39b3df7e3fe47c7fdedcca2a76bde";
const dev = {
  version: "0.1.42-dev.1",
  desktop: "b88504308f91e88b312b475275bb7d0acbef10e6",
  agent: "8e31489d416d9030f0fd2a0d614a75184fd31ea3",
  submission: "6fdde768-2206-44e0-b412-ea68378b77a5",
  runId: 51560111877,
  attempt: 3,
  times: {
    guard: "2026-12-24T09:55:13Z",
    approve: "2026-12-24T09:55:34Z",
    macos: "2026-12-24T10:12:07Z",
    plan: "2026-12-24T09:55:11Z",
    pending: "2026-12-24T10:11:59Z",
  },
};
const stable = {
  version: "0.1.41",
  desktop: "f6d0bf58784858a6c934a4d371b2a5114959818a",
  agent: "6380106a803fa1ba80247488db32b133f4566d2c",
  submission: "0f2a9c11-93d4-4b7e-8a52-5d1c7e60b3aa",
  runId: 51485719228,
  attempt: 1,
  times: {
    guard: "2026-12-24T01:48:48Z",
    approve: "2026-12-24T01:49:24Z",
    macos: "2026-12-24T02:17:06Z",
    plan: "2026-12-24T01:48:46Z",
    pending: "2026-12-24T02:16:59Z",
  },
};
const now = Date.parse("2026-12-26T00:00:00Z");

function records(build) {
  const run = {
    id: build.runId,
    // The parent waits for the finalizer, so this is its normal state.
    status: "in_progress",
    conclusion: null,
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: tooling,
    path: ".github/workflows/build-release.yml",
    run_attempt: build.attempt,
    repository: { full_name: repository },
    head_repository: { full_name: repository },
  };
  const job = (id, name, completed_at) => ({
    id,
    name,
    completed_at,
    started_at: new Date(Date.parse(completed_at) - 60_000).toISOString(),
    run_id: run.id,
    head_sha: tooling,
    status: "completed",
    conclusion: "success",
  });
  const jobs = [
    job(1, "Validate immutable release inputs", build.times.guard),
    job(2, "Approve immutable release", build.times.approve),
    job(3, "Build and submit macOS arm64", build.times.macos),
    { ...job(4, "Wait for notarization and complete mirror", build.times.macos), status: "in_progress", conclusion: null },
  ];
  const artifact = (id, name, created_at) => ({
    id,
    name,
    created_at,
    expired: false,
    digest: `sha256:${"0".repeat(64)}`,
    workflow_run: {
      id: run.id,
      head_branch: "main",
      head_sha: tooling,
      repository_id: 1330769678,
      head_repository_id: 1330769678,
    },
  });
  const artifacts = [
    artifact(build.runId * 10 + 1, "release-plan", build.times.plan),
    artifact(build.runId * 10 + 2, "macos-pending", build.times.pending),
  ];
  return { run, jobs, artifacts, later: [] };
}

// filter=all: each partial re-run repeats the carried-over jobs under new ids
// with their original times. "later" holds attempts that differ from those.
const allJobs = ({ run, jobs, later }) => [
  ...Array.from({ length: run.run_attempt }, (_, index) =>
    jobs.map((job) => ({ ...job, id: job.id + 100 * index, run_attempt: index + 1 })),
  ).flat(),
  ...later,
];
const paged = (key, list, size = 5) =>
  Array.from({ length: Math.max(1, Math.ceil(list.length / size)) }, (_, index) => ({
    total_count: list.length,
    [key]: list.slice(index * size, (index + 1) * size),
  }));

// A full re-run after publication: the guard finds the tag and stops there.
const stoppedRerun = ({ run, jobs }) =>
  jobs.slice(0, 3).map((job, index) => ({
    ...job,
    id: job.id + 900,
    run_attempt: run.run_attempt + 1,
    started_at: "2026-12-25T08:00:00Z",
    completed_at: "2026-12-25T08:00:20Z",
    conclusion: index ? "skipped" : "failure",
  }));

const decide = (record, at = now) =>
  authenticateRun({
    runId: String(record.expectedRun ?? record.run.id),
    run: record.run,
    jobs: paged("jobs", allJobs(record)),
    artifacts: paged("artifacts", record.artifacts),
    now: at,
  });

test("real stable and re-run dev builds authenticate while their parent is still waiting", () => {
  for (const build of [stable, dev]) {
    const value = decide(records(build));
    assert.equal(value.expired, false);
    assert.equal(value.pending.id, build.runId * 10 + 2);
    assert.equal(value.plan.id, build.runId * 10 + 1);
  }
});

test("only an approved, successful release build on this repository's main is trusted", () => {
  for (const [label, change, pattern] of [
    ["other run", (r) => (r.expectedRun = 1), /release build on main/],
    ["fork", (r) => (r.run.head_repository.full_name = "someone/powerai-releases"), /release build on main/],
    ["other repository", (r) => (r.run.repository.full_name = "someone/else"), /release build on main/],
    ["other branch", (r) => (r.run.head_branch = "feature"), /release build on main/],
    ["other event", (r) => (r.run.event = "pull_request"), /release build on main/],
    ["other workflow", (r) => (r.run.path = ".github/workflows/test-release-tooling.yml"), /release build on main/],
    ["guard failed", (r) => (r.jobs[0].conclusion = "failure"), /No attempt/],
    ["approval refused", (r) => (r.jobs[1].conclusion = "failure"), /No attempt/],
    ["approval skipped", (r) => (r.jobs[1].conclusion = "skipped"), /No attempt/],
    ["approval absent", (r) => r.jobs.splice(1, 1), /No attempt/],
    ["duplicate approval", (r) => r.jobs.push({ ...r.jobs[1] }), /No attempt/],
    ["macOS build failed", (r) => (r.jobs[2].conclusion = "failure"), /No attempt/],
    ["macOS build unfinished", (r) => (r.jobs[2].status = "in_progress"), /No attempt/],
    ["job from another commit", (r) => (r.jobs[2].head_sha = "f".repeat(40)), /No attempt/],
    ["job from another run", (r) => (r.jobs[1].run_id = 7), /No attempt/],
    ["job without a start", (r) => delete r.jobs[2].started_at, /No unambiguous macos-pending/],
    ["artifact older than its job", (r) => (r.artifacts[1].created_at = "2026-12-24T10:00:00Z"), /No unambiguous macos-pending/],
    ["plan older than its guard", (r) => (r.artifacts[0].created_at = "2026-12-24T09:00:00Z"), /No unambiguous release-plan/],
    ["artifact of another run", (r) => (r.artifacts[1].workflow_run.id = 7), /Unverifiable macos-pending/],
    ["artifact without digest", (r) => delete r.artifacts[1].digest, /Unverifiable macos-pending/],
    ["artifact newer than its job", (r) => (r.artifacts[1].created_at = "2026-12-24T11:00:00Z"), /No unambiguous macos-pending/],
    ["two artifacts from one job", (r) => r.artifacts.push({ ...r.artifacts[1], id: 9 }), /No unambiguous macos-pending/],
  ]) {
    const value = records(dev);
    change(value);
    assert.throws(() => decide(value), pattern, label);
  }
  const value = records(dev);
  assert.throws(
    () => authenticateRun({
      runId: String(dev.runId),
      run: value.run,
      jobs: paged("jobs", allJobs(value)).slice(0, -1),
      artifacts: paged("artifacts", value.artifacts),
      now,
    }),
    /jobs list is incomplete/,
  );
});

test("a full re-run stopped after publication does not hide the attempt that published", () => {
  for (const build of [stable, dev]) {
    const value = records(build);
    value.later = stoppedRerun(value);
    assert.equal(decide(value).pending.id, build.runId * 10 + 2);
  }
});

test("a rebuilt attempt uses its own artifacts, never those of an earlier attempt", () => {
  const value = records(stable);
  const move = (time) => new Date(Date.parse(time) + 6 * 60 * 60 * 1000).toISOString();
  value.later = value.jobs.slice(0, 3).map((job) => ({
    ...job, id: job.id + 900, run_attempt: 2, started_at: move(job.started_at), completed_at: move(job.completed_at),
  }));
  assert.throws(() => decide(value), /No unambiguous/);
  value.artifacts.push(...value.artifacts.map((item) => ({ ...item, id: item.id + 5, created_at: move(item.created_at) })));
  const chosen = decide(value);
  assert.equal(chosen.plan.id, stable.runId * 10 + 6);
  assert.equal(chosen.pending.id, stable.runId * 10 + 7);
});

test("an approval from one attempt cannot vouch for a macOS build from another", () => {
  const value = records(stable);
  value.later = value.jobs.slice(0, 3).map((job) => ({ ...job, id: job.id + 900, run_attempt: 2 }));
  value.jobs[1].conclusion = "failure";
  value.later[2].conclusion = "failure";
  assert.throws(() => decide(value), /No attempt/);
});

test("expiry needs GitHub's word or a fully elapsed retention, never just a missing artifact", () => {
  const listed = records(dev);
  listed.artifacts[1].expired = true;
  assert.equal(decide(listed).expired, true);

  const missing = records(dev);
  missing.artifacts.pop();
  assert.throws(() => decide(missing), /not listed yet/);
  const afterRetention = Date.parse("2027-01-08T00:00:00Z");
  assert.equal(decide(missing, afterRetention).expired, true);

  // Without the plan as well, the only outcome is expiry: there is no app to
  // download and no plan that could authorize a private checkout.
  const both = records(dev);
  both.artifacts = [];
  assert.throws(() => decide(both), /not listed yet/);
  assert.deepEqual(decide(both, afterRetention), { plan: undefined, pending: undefined, expired: true });
});

// --- The workflow's own scripts, against stubs for gh and xcrun only. ---

const ghStub = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const world = JSON.parse(fs.readFileSync(process.env.STUB_WORLD));
fs.appendFileSync(process.env.STUB_LOG, args.join(" ") + "\\n");
if (args[0] === "release") process.exit(0);
if (args.includes("DELETE")) process.exit(0);
if (args.includes("--jq")) { console.log(world.tags.join("\\n")); process.exit(0); }
const file = world.routes[args[1]];
if (!file) { console.error("HTTP 503 upstream-secret-detail"); process.exit(1); }
process.stdout.write(fs.readFileSync(file));
`;
const xcrunStub = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const world = JSON.parse(fs.readFileSync(process.env.STUB_WORLD));
if (!fs.existsSync(process.env.APPLE_API_KEY_PATH)) process.exit(9);
if (args[1] !== "info") process.exit(0);
fs.appendFileSync(process.env.STUB_LOG, "apple " + args[2] + "\\n");
const status = world.apple[args[2]];
if (!status) process.exit(1);
console.log(JSON.stringify({ id: args[2], status }));
`;
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function world(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "powerai-notary-handoff-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const temp = path.join(directory, "runner");
  fs.mkdirSync(bin);
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(bin, "gh"), ghStub, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "xcrun"), xcrunStub, { mode: 0o755 });
  const value = { tags: [], routes: {}, apple: {} };
  const log = path.join(directory, "calls");
  const worldFile = path.join(directory, "world.json");
  let serial = 0;
  const route = (suffix, body) => {
    const file = path.join(directory, `body-${serial++}`);
    fs.writeFileSync(file, Buffer.isBuffer(body) ? body : JSON.stringify(body));
    value.routes[`repos/${repository}/${suffix}`] = file;
  };
  const zip = (entries) => {
    const source = path.join(directory, `zip-${serial++}`);
    fs.mkdirSync(source);
    for (const [name, body] of Object.entries(entries)) fs.writeFileSync(path.join(source, name), body);
    const file = `${source}.zip`;
    execFileSync("python3", ["-m", "zipfile", "-c", file, ...Object.keys(entries).map((name) => path.join(source, name))]);
    return fs.readFileSync(file);
  };

  function publish(build, change = {}) {
    const tag = `v${build.version}`;
    const buildUrl = `https://github.com/${repository}/actions/runs/${build.runId}`;
    const state = {
      schemaVersion: 1,
      version: build.version,
      desktopCommit: build.desktop,
      agentCommit: build.agent,
      submissionId: build.submission,
      buildUrl,
    };
    const stateBytes = (item) => Buffer.from(`${JSON.stringify(item, null, 2)}\n`);
    const plan = {
      schemaVersion: 1,
      version: build.version,
      desktopRef: build.desktop,
      agentRef: build.agent,
      expectedBuild: { repository, runId: String(build.runId), buildUrl, toolingCommit: tooling },
      ...change.plan,
    };
    const provenance = {
      schemaVersion: 1,
      version: build.version,
      desktopCommit: build.desktop,
      agentCommit: build.agent,
      workflowRun: buildUrl,
      assets: {},
      ...change.provenance,
    };
    const record = records(build);
    // Expiry is judged against the real clock here; keep the build recent.
    const shift = Date.now() - Date.parse(build.times.macos) - 60 * 60 * 1000;
    for (const item of [...record.jobs, ...record.artifacts])
      for (const key of ["created_at", "started_at", "completed_at"])
        if (item[key]) item[key] = new Date(Date.parse(item[key]) + shift).toISOString();
    const bodies = [
      zip({ "release-plan.json": JSON.stringify(plan) }),
      zip({ "notary-state.json": stateBytes(state), "PowerAI-app-pending.zip": "signed app" }),
    ];
    record.artifacts.forEach((artifact, index) => {
      artifact.digest = `sha256:${sha(bodies[index])}`;
      route(`actions/artifacts/${artifact.id}/zip`, change.corrupt && index === 1 ? Buffer.from("other") : bodies[index]);
    });
    change.record?.(record);
    const markerId = build.runId * 10 + 3;
    route(`releases/tags/${tag}`, {
      tag_name: tag,
      draft: false,
      assets: [
        { id: markerId, name: "notary-state.json" },
        { id: markerId + 1, name: "release-provenance.json" },
        { id: markerId + 2, name: `PowerAI-${build.version}-win-x64.exe` },
      ],
    });
    route(`releases/assets/${markerId}`, change.marker ?? stateBytes({ ...state, ...change.state }));
    route(`releases/assets/${markerId + 1}`, provenance);
    route(`actions/runs/${build.runId}`, record.run);
    route(`actions/runs/${build.runId}/jobs?filter=all&per_page=100`, paged("jobs", allJobs(record)));
    if (!change.unreachable)
      route(`actions/runs/${build.runId}/artifacts?per_page=100`, paged("artifacts", record.artifacts));
    value.tags.push(tag);
    return { tag, markerId, appId: build.runId * 10 + 2 };
  }

  function runStep(name, env) {
    fs.writeFileSync(worldFile, JSON.stringify(value));
    const output = path.join(directory, `output-${serial++}`);
    fs.writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", script(name)], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        GITHUB_REPOSITORY: repository,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: temp,
        STUB_WORLD: worldFile,
        STUB_LOG: log,
        ...env,
      },
    });
    const outputs = Object.fromEntries(
      fs.readFileSync(output, "utf8").split("\n").filter(Boolean).map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
    );
    return { status: result.status, text: result.stdout + result.stderr, outputs };
  }

  // Mirrors the job: the Apple step is skipped when nothing was verified.
  function poll(requested = "") {
    const candidates = runStep("Authenticate pending releases", { REQUESTED_VERSION: requested });
    const keyPath = path.join(temp, "AuthKey_poll.p8");
    const pending = candidates.outputs.verified
      ? runStep("Find pending release and query Apple", {
          VERIFIED_TAGS: candidates.outputs.verified,
          APPLE_API_KEY_BASE64: Buffer.from("synthetic").toString("base64"),
          APPLE_API_KEY_ID: "SYNTHETIC",
          APPLE_API_KEY_ISSUER: "synthetic-issuer",
          APPLE_API_KEY_PATH: keyPath,
        })
      : undefined;
    assert.equal(fs.existsSync(keyPath), false, "the polling key must not outlive its step");
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    return { candidates, pending, calls };
  }
  return { value, temp, publish, poll };
}

const changed = /DELETE|release (?:edit|upload|delete)/;

test("an accepted release yields only the frozen version and source commit", (t) => {
  for (const [build, requested] of [[dev, ""], [stable, stable.version]]) {
    const w = world(t);
    w.publish(build, { record: (r) => (r.later = stoppedRerun(r)) });
    w.value.apple[build.submission] = "Accepted";
    const { candidates, pending, calls } = w.poll(requested);
    assert.ok(calls.includes(`actions/runs/${build.runId}/jobs?filter=all&per_page=100 --paginate --slurp\n`));
    assert.equal(candidates.status, 0, candidates.text);
    assert.equal(pending.status, 0, pending.text);
    assert.deepEqual(pending.outputs, {
      tag: `v${build.version}`,
      version: build.version,
      desktop_ref: build.desktop,
      found: "true",
    });
    assert.equal(fs.readFileSync(path.join(w.temp, `pending/v${build.version}/submitted/PowerAI-app-pending.zip`), "utf8"), "signed app");
    assert.doesNotMatch(calls, changed);
  }
});

test("a release still in Apple's queue costs no app download and does not hide an accepted one", (t) => {
  const w = world(t);
  const waiting = w.publish(dev);
  w.publish(stable);
  w.value.apple[dev.submission] = "In Progress";
  w.value.apple[stable.submission] = "Accepted";
  const { pending, calls } = w.poll();
  assert.equal(pending.outputs.tag, `v${stable.version}`);
  assert.equal(pending.outputs.incomplete, undefined);
  assert.ok(!calls.includes(`actions/artifacts/${waiting.appId}/zip`));
  assert.doesNotMatch(calls, changed);
});

test("mismatched, malformed or unreachable handoffs never reach Apple, a checkout or any cleanup", (t) => {
  for (const [label, change] of [
    ["marker desktop commit", { state: { desktopCommit: "c".repeat(40) } }],
    ["marker and provenance commit", { state: { desktopCommit: "c".repeat(40) }, provenance: { desktopCommit: "c".repeat(40) } }],
    ["marker agent commit", { state: { agentCommit: "c".repeat(40) } }],
    ["marker version", { state: { version: "9.9.9" } }],
    ["marker run", { state: { buildUrl: `https://github.com/${repository}/actions/runs/1` } }],
    ["marker repository", { state: { buildUrl: `https://github.com/someone/else/actions/runs/${dev.runId}` } }],
    ["malformed marker", { marker: Buffer.from("untrusted marker text") }],
    ["null marker", { marker: Buffer.from("null") }],
    ["provenance run", { provenance: { workflowRun: `https://github.com/${repository}/actions/runs/1` } }],
    ["plan tooling", { plan: { expectedBuild: { repository, runId: String(dev.runId), buildUrl: `https://github.com/${repository}/actions/runs/${dev.runId}`, toolingCommit: "c".repeat(40) } } }],
    ["plan digest", { record: (r) => (r.artifacts[0].digest = `sha256:${"1".repeat(64)}`) }],
    ["refused approval", { record: (r) => (r.jobs[1].conclusion = "failure") }],
    ["artifact not listed yet", { record: (r) => r.artifacts.pop() }],
    ["GitHub unavailable", { unreachable: true }],
  ]) {
    const w = world(t);
    w.publish(dev, change);
    const { candidates, pending, calls } = w.poll();
    assert.equal(candidates.status, 0, label);
    assert.deepEqual(candidates.outputs, { incomplete: "true", verified: "" }, label);
    assert.equal(pending, undefined, label);
    assert.doesNotMatch(calls, changed, label);
    assert.doesNotMatch(candidates.text, /untrusted marker text|upstream-secret-detail/, label);
  }
});

test("a refused candidate is reported but does not starve a valid one", (t) => {
  const w = world(t);
  w.publish(dev, { marker: Buffer.from("{") });
  w.publish(stable);
  w.value.apple[stable.submission] = "Accepted";
  const { candidates, pending } = w.poll();
  assert.deepEqual(candidates.outputs, { incomplete: "true", verified: `v${stable.version}` });
  assert.equal(pending.outputs.found, "true");
});

test("a mismatched bundle stays in its own directory and does not block the next release", (t) => {
  const w = world(t);
  w.publish(dev, { corrupt: true });
  w.publish(stable);
  w.value.apple[dev.submission] = "Accepted";
  w.value.apple[stable.submission] = "Accepted";
  const { pending, calls } = w.poll();
  assert.equal(pending.outputs.incomplete, "true");
  assert.equal(pending.outputs.tag, `v${stable.version}`);
  assert.equal(pending.outputs.desktop_ref, stable.desktop);
  assert.doesNotMatch(calls, changed);
});

test("an existing directory is refused, not cleared", (t) => {
  const w = world(t);
  const { tag } = w.publish(dev);
  const existing = path.join(w.temp, "pending", tag);
  fs.mkdirSync(existing, { recursive: true });
  fs.writeFileSync(path.join(existing, "unrelated"), "kept");
  assert.deepEqual(w.poll().candidates.outputs, { incomplete: "true", verified: "" });
  assert.equal(fs.readFileSync(path.join(existing, "unrelated"), "utf8"), "kept");
});

test("a substituted submission id or app cannot use Apple's answer, accepted or refused", (t) => {
  const other = "11111111-2222-3333-4444-555555555555";
  for (const status of ["Accepted", "Invalid", "Rejected"]) {
    for (const change of [{ state: { submissionId: other } }, { corrupt: true }]) {
      const w = world(t);
      w.publish(dev, change);
      w.value.apple[change.state ? other : dev.submission] = status;
      const { pending, calls } = w.poll();
      assert.equal(pending.status, 0, pending.text);
      assert.deepEqual(pending.outputs, { incomplete: "true", found: "false" });
      assert.doesNotMatch(calls, changed);
    }
  }
});

test("an Apple outage or unknown answer leaves the release pending", (t) => {
  for (const status of [undefined, "Something New"]) {
    const w = world(t);
    w.publish(dev);
    w.value.apple[dev.submission] = status;
    const { pending, calls } = w.poll();
    assert.deepEqual(pending.outputs, { incomplete: "true", found: "false" });
    assert.doesNotMatch(calls, changed);
  }
});

test("a verified rejection and a proven expiry each drop only their own marker", (t) => {
  const outcomes = [];
  for (const status of ["Invalid", "Rejected"]) {
    const rejected = world(t);
    const published = rejected.publish(dev);
    rejected.value.apple[dev.submission] = status;
    const refusal = rejected.poll();
    assert.equal(refusal.pending.status, 1, status);
    assert.equal(refusal.pending.outputs.found, undefined);
    assert.match(refusal.calls, /notarization failed/);
    outcomes.push([refusal.calls, published]);
  }

  const expired = world(t);
  const second = expired.publish(dev, { record: (r) => (r.artifacts[1].expired = true) });
  const expiry = expired.poll();
  assert.equal(expiry.pending, undefined);
  assert.deepEqual(expiry.candidates.outputs, { incomplete: "true", verified: "" });
  assert.match(expiry.calls, /macOS artifact expired/);
  assert.doesNotMatch(expiry.calls, /^apple /m);

  // The success path runs on the real release only, so its deletion is checked as text.
  const deletion = /-X DELETE "[^\n]*\$\(<"\$(?:handoff|RUNNER_TEMP\/pending\/\$TAG)\/marker-id"\)"/;
  const deletions = workflow.split("\n").filter((line) => line.includes("-X DELETE"));
  assert.equal(deletions.length, 3);
  for (const line of deletions) assert.match(line, deletion);

  for (const [calls, { markerId }] of [...outcomes, [expiry.calls, second]])
    assert.deepEqual(
      calls.split("\n").filter((line) => line.includes("DELETE")),
      [`api -X DELETE repos/${repository}/releases/assets/${markerId}`],
    );
});

test("a release whose provenance already lists every macOS asset is left to a maintainer", (t) => {
  const listed = (names) => ({ assets: Object.fromEntries(names.map((name) => [name, "e".repeat(64)])) });
  const names = macAssetNames(dev.version);
  for (const expired of [false, true]) {
    const w = world(t);
    w.publish(dev, { provenance: listed(names), record: (r) => (r.artifacts[1].expired = expired) });
    const { candidates, pending, calls } = w.poll();
    assert.deepEqual(candidates.outputs, { incomplete: "true", verified: "" });
    assert.match(candidates.text, /verify the published files.*Interrupted macOS publication/);
    assert.equal(pending, undefined);
    assert.doesNotMatch(calls, changed);
  }
  // An incomplete listing is not a finished publication; expiry still applies.
  const partial = world(t);
  partial.publish(dev, { provenance: listed(names.slice(1)), record: (r) => (r.artifacts[1].expired = true) });
  assert.match(partial.poll().calls, /macOS artifact expired/);
  assert.match(
    fs.readFileSync(path.join(root, "docs/RELEASE_CONTRACT.md"), "utf8"),
    /^### Interrupted macOS publication$/m,
  );
});

test("the job names and retention the finalizer relies on match the build workflow", () => {
  const build = fs.readFileSync(path.join(root, ".github/workflows/build-release.yml"), "utf8");
  for (const [id, { name }] of Object.entries({ guard: records(dev).jobs[0], approve: records(dev).jobs[1], "macos-arm64": records(dev).jobs[2] })) {
    const job = build.slice(build.indexOf(`\n  ${id}:\n`)).split(/\n(?=  [a-z][a-z0-9-]*:\n)/)[1];
    assert.ok(job.includes(`\n    name: ${name}\n`), id);
  }
  assert.match(build, /name: macos-pending\n\s+if-no-files-found: error\n\s+retention-days: 14\n/);
});

test("private code runs only after authentication and before any Apple credential", () => {
  const order = [
    "Authenticate pending releases",
    "Find pending release and query Apple",
    "Checkout exact desktop source",
    "Install packaging dependencies",
    "Staple app and rebuild macOS update assets",
    "Prepare Apple credentials",
    "Import the signing identity",
    "Sign and notarize the disk image",
    "Publish only after byte-for-byte verification",
    "Report pending releases that need attention",
  ].map((name) => steps.indexOf(step(name)));
  assert.ok(order.every((index) => index > 0));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  const privateSteps = steps.slice(order[2], order[5]).join("\n");
  assert.deepEqual(privateSteps.match(/secrets\.\w+/g), ["secrets.POWERAI_DESKTOP_DEPLOY_KEY"]);
  assert.doesNotMatch(privateSteps, /github\.token|APPLE_API_KEY|SIGNING_/);
  for (const checkout of steps.filter((value) => value.includes("actions/checkout@")))
    assert.match(checkout, /persist-credentials: false/);
  // Everything after the poll depends on its verified result.
  for (const value of steps.slice(order[2], order[9]))
    assert.match(value, /if: steps\.pending\.outputs\.found == 'true'/);
  assert.doesNotMatch(workflow, /environment: release-approval/);
});
