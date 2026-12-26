#!/usr/bin/env node
// Workflow logs, summaries and artifacts are public; raw acceptance evidence is not.
//   run LOG COMMAND [ARGS...]                       keep driver output on the runner
//   validate SUITE CASES                            check a manual selection before it is used
//   summarize SUITE RAW_DIR OUTPUT OUTCOME [SCOPE] [VALIDATION_OUTCOME]
//                                                   write a new file of known fields
// Every published value is a known identifier, boolean, bounded number, digest or
// validated release identity. Anything else is dropped, never cleaned up and copied.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { requiredAssertions, scenarios } from './verify-build-acceptance.mjs';
import { acceptanceScope, macAssetNames, macPayloadNames } from './verify-macos-release.mjs';

const sizeLimit = 64 * 1024 * 1024;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const integer = value => Number.isSafeInteger(value) ? value : null;
const number = value => Number.isFinite(value) ? value : null;
const oneOf = (value, allowed) => allowed.includes(value) ? value : null;
const matching = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : null;
const commit = value => matching(value, /^[0-9a-f]{40}$/);
const digest = value => matching(value, /^[0-9a-f]{64}$/);
const present = value => value !== undefined && value !== null;

// Only fixed names below the raw directory are read. A link anywhere below it is
// treated as missing, and parser errors are dropped because they quote their input.
function readJson(root, ...parts) {
  try {
    const file = path.join(fs.realpathSync(root), ...parts);
    if (fs.realpathSync(file) !== file) return undefined;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > sizeLimit) return undefined;
    return JSON.parse(fs.readFileSync(file, 'utf8')) ?? undefined;
  } catch {
    return undefined;
  }
}

const lifecycleFields = value => ({
  switch: { beforeReady: value?.switch?.beforeReady === true },
  close: { beforeReady: value?.close?.beforeReady === true, tabRemoved: value?.close?.tabRemoved === true },
  reopen: { route: oneOf(value?.reopen?.route, ['live', 'headless']), value: oneOf(value?.reopen?.value, ['acceptance-edit']) },
  externalReload: { route: oneOf(value?.externalReload?.route, ['live', 'headless']), value: oneOf(value?.externalReload?.value, ['acceptance-reloaded']) },
});

// The harness uses each id as a directory and log name, so only exact known ids
// pass. An empty selection means every case; anything else invalid returns null.
export function selectedCases(selection = '') {
  if (selection === '') return scenarios;
  const ids = selection.split(',');
  return ids.every(id => scenarios.includes(id)) && new Set(ids).size === ids.length ? ids : null;
}

function continuityCase(root, rows, scenario) {
  const matches = rows.filter(row => row?.scenario === scenario);
  if (matches.length !== 1) return { scenario, status: 'missing', phase: 'not-recorded' };
  const [row] = matches;
  const outcome = readJson(root, scenario, 'outcome.json');
  const result = readJson(root, scenario, 'result.json');
  const failedAssertions = requiredAssertions(scenario).filter(key => result?.[key] !== true);
  // The first check that did not hold, in the order the case is driven.
  const phase = row.timedOut !== false ? 'timed-out'
    : row.code !== 0 ? 'driver'
      : row.failurePhase !== null ? 'case'
        : row.injected !== (scenario !== 'healthy-reopen') ? 'injection'
          : outcome?.scenario !== scenario || outcome?.status !== 'passed' ? 'outcome'
            : failedAssertions.length ? 'assertions' : null;
  return { scenario, status: phase ? 'failed' : 'passed', phase, exitCode: integer(row.code),
    failurePhase: oneOf(row.failurePhase, ['before-injection', 'after-injection']),
    injected: row.injected === true, resultRecorded: result !== undefined,
    failedAssertions: result === undefined ? [] : failedAssertions };
}

const macCommands = ['gui-session', 'harness-commit', 'release-catalog', 'unpack', 'CFBundleVersion', 'CFBundleShortVersionString',
  'app-architecture', 'app-codesign', 'app-identity', 'app-stapler', 'app-gatekeeper', 'dmg-codesign', 'dmg-stapler', 'dmg-gatekeeper', 'runtime'];

// Each suite returns whether evidence exists, whether it supports a pass, and its public fields.
const suites = {
  'spreadsheet-preview-budget': root => {
    const value = readJson(root, 'evidence.json');
    return { recorded: value !== undefined, ok: value?.passed === true, fields: {
      rendererErrors: count(value?.rendererErrors?.total), lifecycle: lifecycleFields(value?.lifecycle),
      linked: { errorValues: count(value?.linked?.errorValues), editFound: value?.linked?.editFound === true,
        externalLinkKept: value?.linked?.externalLinkKept === true, imageKept: value?.linked?.imageKept === true },
      ordinaryLoadMs: number(value?.ordinary?.loadMs), largeFallbackMs: number(value?.large?.fallbackMs),
      imageHeavyLoadMs: number(value?.imageHeavy?.loadMs) } };
  },
  'spreadsheet-preview-fidelity': root => {
    const value = readJson(root, 'fidelity.json');
    const runs = Array.isArray(value?.runs) ? value.runs : [];
    // A run without scenarios proves nothing, so every run needs at least one.
    return { recorded: value !== undefined, ok: runs.length > 0 && runs.every(run => Array.isArray(run?.scenarios) &&
      run.scenarios.length > 0 && run.scenarios.every(item => item?.pass === true)), fields: {} };
  },
  'image-model-smoke': root => {
    const value = readJson(root, 'evidence.json');
    const codes = ['K7P9', 'R4W2', 'M8Q6', 'H3N5'];
    return { recorded: value !== undefined, ok: value?.passed === true && value.status === 'passed', fields: {
      expectedCodes: codes.length,
      observedCodes: typeof value?.answer === 'string' ? codes.filter(code => value.answer.includes(code)).length : 0 } };
  },
  titlebar: root => {
    const value = readJson(root, 'result.json');
    return { recorded: value !== undefined, ok: value?.passed === true, fields: {
      host: oneOf(value?.host, ['win32']), renderer: oneOf(value?.renderer, ['packaged']),
      records: Array.isArray(value?.records) ? value.records.length : 0 } };
  },
  // SCOPE is the optional comma-separated case selection of the manual workflow.
  // The recorded cases must be exactly the selected ones.
  'failure-continuity': (root, scope) => {
    const selection = selectedCases(scope);
    const expected = selection ?? [];
    const matrix = readJson(root, 'matrix.json');
    const rows = Array.isArray(matrix) ? matrix : [];
    const cases = expected.map(scenario => continuityCase(root, rows, scenario));
    return { recorded: rows.length > 0,
      ok: cases.length > 0 && rows.length === cases.length && cases.every(item => item.status === 'passed'), fields: {
      selectionValid: selection !== null, recordedCases: rows.length,
      expectedCases: cases.length, passedCases: cases.filter(item => item.status === 'passed').length,
      unrecognizedCases: rows.filter(row => !scenarios.includes(row?.scenario)).length, cases } };
  },
  'document-capabilities': root => {
    const value = readJson(root, 'outcome.json');
    return { recorded: value !== undefined,
      ok: value?.scenario === 'document-capabilities' && value.status === 'passed', fields: {} };
  },
  // SCOPE is the architecture. The workflow's strict validator decides acceptance.
  'installed-update': (root, arch) => {
    if (!['x64', 'arm64'].includes(arch)) throw new Error('Unsupported architecture');
    const value = readJson(root, `update-acceptance-windows-${arch}.json`);
    const failureRecorded = Boolean(value?.error || value?.failedAt || value?.routeDiagnosticError);
    return { recorded: value !== undefined, ok: !failureRecorded, fields: {
      arch, failureRecorded, completed: present(value?.completedAt),
      targetInstalled: present(value?.toVersion) && value.installedVersion === value.toVersion,
      sourceExitCode: integer(value?.sourceExitCode), updateInstallerExited: value?.updateInstallerExited === true,
      route: oneOf(value?.updateRoute?.route, ['staged', 'nsis', 'unknown', 'conflict']),
      userDataRetained: value?.userDataRetained === true, noRestartLoop: value?.noRestartLoop === true,
      pdfConversion: value?.documentEngine?.pdfConversion === true, titlebarRecorded: present(value?.windowsTitlebar) } };
  },
  // Keeps the execution.json fields that release-result.mjs consumes.
  'macos-official': root => {
    const value = readJson(root, 'execution.json');
    const version = matching(value?.version, /^[0-9]+\.[0-9]+\.[0-9]+(?:-dev\.[0-9]+)?$/);
    const payload = hashes => present(hashes)
      ? Object.fromEntries(macPayloadNames.map(name => [name, digest(hashes[name])])) : null;
    const asset = (name, item) => ({ name, sha256: digest(item?.sha256), bytes: count(item?.bytes) });
    const lastCommand = Array.isArray(value?.commands) ? value.commands.at(-1)?.name : null;
    const payloadBefore = payload(value?.payloadBefore);
    const payloadAfter = payload(value?.payloadAfter);
    return { recorded: value !== undefined,
      // An unreadable digest is published as null, so it must not compare equal downstream.
      ok: value?.accepted === true && value.runtimePassed === true && !value.error && !value.cleanupError &&
        macPayloadNames.every(name => payloadBefore?.[name] && payloadBefore[name] === payloadAfter?.[name]),
      fields: { runtimePassed: value?.runtimePassed === true, version,
        desktopCommit: commit(value?.desktopCommit), agentCommit: commit(value?.agentCommit), scope: acceptanceScope,
        lastCommand: typeof lastCommand === 'string' && lastCommand.startsWith('download-') ? 'download' : oneOf(lastCommand, macCommands),
        failureRecorded: Boolean(value?.error), cleanupFailureRecorded: Boolean(value?.cleanupError),
        release: present(value?.release) && version ? {
          provenanceAsset: asset('release-provenance.json', value.release.provenanceAsset),
          assets: macAssetNames(version).map(name => asset(name, Array.isArray(value.release.assets)
            ? value.release.assets.find(item => item?.name === name) : undefined)),
          workflowRun: matching(value.release.workflowRun, /^https:\/\/github\.com\/dztabel-happy\/powerai-releases\/actions\/runs\/[0-9]+$/),
          bothUpdaterManifestsVerified: value.release.bothUpdaterManifestsVerified === true } : null,
        preview: present(value?.preview) ? { evidenceSha256: digest(value.preview.evidenceSha256),
          screenshotSha256: digest(value.preview.screenshotSha256), lifecycle: lifecycleFields(value.preview.lifecycle),
          rendererErrors: { total: count(value.preview.rendererErrors?.total), truncated: value.preview.rendererErrors?.truncated === true } } : null,
        payloadBefore, payloadAfter,
        cleanup: present(value?.cleanup) ? {
          remainingProcesses: Array.isArray(value.cleanup.remaining) ? value.cleanup.remaining.length : null,
          remainingScratchProfiles: Array.isArray(value.cleanup.remainingScratchProfiles) ? value.cleanup.remainingScratchProfiles.length : null,
          workDirectoryRemoved: value.cleanup.workDirectoryRemoved === true } : null } };
  },
};

export function summarize(suite, root, stepOutcome, scope, validationOutcome) {
  if (!Object.hasOwn(suites, suite)) throw new Error('Unknown acceptance suite');
  const { recorded, ok, fields } = suites[suite](root, scope);
  const known = value => oneOf(value, ['success', 'failure', 'cancelled', 'skipped']);
  const outcome = known(stepOutcome);
  const validated = suite === 'installed-update';
  const validation = validated ? known(validationOutcome) : null;
  // After a successful driver, the update validator's own outcome decides.
  const decisive = validated && outcome === 'success' ? validation : outcome;
  // Evidence can turn a successful step into a failure, never the reverse.
  const status = decisive === 'success' ? (!recorded ? 'missing' : ok ? 'passed' : 'failed')
    : decisive === 'failure' ? 'failed' : decisive ?? 'missing';
  return { schemaVersion: 1, suite, status, accepted: status === 'passed', outcome,
    ...(validated ? { validation } : {}), evidenceRecorded: recorded, ...fields };
}

function run([log, command, ...args]) {
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const output = fs.openSync(log, 'w');
  const result = spawnSync(command, args, { stdio: ['ignore', output, output] });
  fs.closeSync(output);
  if (result.error) console.error('The acceptance driver could not be started.');
  else if (result.status !== 0) console.error(`The acceptance driver exited with ${result.status ?? result.signal}.`);
  else console.log('The acceptance driver exited successfully.');
  process.exitCode = result.status ?? 1;
}

function validate([suite, cases]) {
  if (['failure-continuity', 'document-capabilities'].includes(suite) && selectedCases(cases)) {
    console.log('The acceptance selection is valid.');
    return;
  }
  console.error('The acceptance suite or case list is invalid. Use exact known case ids, once each, separated by commas.');
  process.exitCode = 1;
}

function publish([suite, root, output, outcome, scope, validation]) {
  const report = summarize(suite, root, outcome, scope, validation);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.rmSync(output, { force: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  // Uploads require this output, not step success: a report of missing or
  // contradictory evidence fails the step below but is safe to publish.
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'published=true\n');
  const lines = [`${suite}: ${report.status}${report.cases ? ` (${report.passedCases}/${report.expectedCases} cases)` : ''}`,
    ...(report.cases ?? []).filter(item => item.status !== 'passed').map(item =>
      `- ${item.scenario}: ${item.phase}${item.failurePhase ? ` ${item.failurePhase}` : ''}${item.failedAssertions?.length ? ` (${item.failedAssertions.join(', ')})` : ''}`)];
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${lines.join('\n')}\n`);
  // A driver that reported success without supporting evidence has not passed.
  if (outcome === 'success' && !report.accepted) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'run' && args.length >= 2) run(args);
    else if (command === 'validate' && args.length === 2) validate(args);
    else if (command === 'summarize' && args.length >= 4) publish(args);
    else throw new Error('Usage');
  } catch {
    console.error('Public acceptance tooling failed; no raw evidence was published.');
    process.exitCode = 1;
  }
}
