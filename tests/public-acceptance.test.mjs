import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { summarize } from '../scripts/public-acceptance.mjs';
import { releaseResult } from '../scripts/release-result.mjs';
import { requiredAssertions, scenarios } from '../scripts/verify-build-acceptance.mjs';
import { macAssetNames, macPayloadNames } from '../scripts/verify-macos-release.mjs';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'scripts/public-acceptance.mjs');
const canary = 'SYNTHETIC_PRIVATE_CANARY';
const version = '0.1.40-dev.6';
const temp = t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'public-acceptance-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (dir, name, value) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

// Run the same command the workflows run and collect everything that becomes public.
function publish(dir, suite, outcome, ...extra) {
  const summary = path.join(dir, 'step-summary.md');
  const output = path.join(dir, 'public', `${suite}.json`);
  const outputs = path.join(dir, 'step-outputs');
  for (const file of [summary, outputs]) fs.rmSync(file, { force: true });
  const result = spawnSync(process.execPath, [cli, 'summarize', suite, path.join(dir, 'raw'), output, outcome, ...extra],
    { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: outputs } });
  // A written report is uploadable even when it fails the step.
  assert.equal(fs.readFileSync(outputs, 'utf8'), 'published=true\n');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'public')), [`${suite}.json`]);
  const text = [fs.readFileSync(output, 'utf8'), fs.readFileSync(summary, 'utf8'), result.stdout, result.stderr].join('\n');
  assert.ok(!text.includes(canary), `${suite} published raw data: ${text}`);
  return { code: result.status, report: JSON.parse(fs.readFileSync(output, 'utf8')), text };
}

const lifecycle = { switch: { beforeReady: true }, close: { beforeReady: true, tabRemoved: true },
  reopen: { route: 'live', value: 'acceptance-edit' }, externalReload: { route: 'live', value: 'acceptance-reloaded' },
  actualUserData: `/private/${canary}` };
const evidence = {
  'spreadsheet-preview-budget': ['evidence.json', { passed: true, error: canary, [canary]: 1, rendererErrors: { total: 0, errors: [canary] },
    lifecycle, linked: { errorValues: 0, editFound: true, externalLinkKept: true, imageKept: true, note: canary }, ordinary: { loadMs: 12.5 } }],
  'spreadsheet-preview-fidelity': ['fidelity.json', { platform: 'win32', executable: canary, runs: [{ workbook: canary, scenarios: [{ name: canary, pass: true }] }] }],
  'image-model-smoke': ['evidence.json', { passed: true, status: 'passed', prompt: canary, answer: `${canary} K7P9 R4W2 M8Q6 H3N5` }],
  titlebar: ['result.json', { passed: true, host: 'win32', renderer: 'packaged', records: [{ text: canary }], path: canary }],
  'document-capabilities': ['outcome.json', { scenario: 'document-capabilities', status: 'passed', answer: canary }],
  'installed-update': ['update-acceptance-windows-x64.json', { toVersion: version, installedVersion: version, sourceExitCode: 0,
    updateInstallerExited: true, updateRoute: { route: 'staged', log: canary }, userDataRetained: true, noRestartLoop: true,
    completedAt: canary, documentEngine: { pdfConversion: true, path: canary }, windowsTitlebar: { text: canary } }],
};

function continuity(dir, names = scenarios) {
  write(dir, 'raw/matrix.json', names.map(scenario => ({ scenario, code: 0, timedOut: false, failurePhase: null,
    injected: scenario !== 'healthy-reopen', stderr: canary })));
  for (const scenario of names) {
    write(dir, `raw/${scenario}/outcome.json`, { scenario, status: 'passed', error: canary });
    write(dir, `raw/${scenario}/result.json`, { ...Object.fromEntries(requiredAssertions(scenario).map(key => [key, true])), transcript: canary });
  }
}

for (const [suite, [file, value]] of Object.entries(evidence)) {
  test(`${suite} publishes known fields only, on every outcome`, t => {
    const dir = temp(t);
    const extra = suite === 'installed-update' ? ['x64', 'success'] : [];
    write(dir, `raw/${file}`, value);
    write(dir, 'raw/profile/session.json', { message: canary });
    write(dir, `raw/${canary}.log`, canary);
    const passed = publish(dir, suite, 'success', ...extra);
    assert.equal(passed.code, 0);
    assert.equal(passed.report.accepted, true);
    for (const [outcome, status] of [['failure', 'failed'], ['cancelled', 'cancelled'], ['skipped', 'skipped'], ['', 'missing'], [canary, 'missing']]) {
      const { report } = publish(dir, suite, outcome, ...extra);
      assert.equal(report.status, status);
      assert.equal(report.accepted, false);
    }
    // Unparseable evidence is quoted by JSON.parse errors, so it must read as missing.
    write(dir, `raw/${file}`, `${canary} not json`);
    for (const remove of [false, true]) {
      if (remove) fs.rmSync(path.join(dir, 'raw', file));
      const missing = publish(dir, suite, 'success', ...extra);
      assert.notEqual(missing.code, 0);
      assert.equal(missing.report.status, 'missing');
    }
  });
}

test('evidence that contradicts a successful step fails, and unknown enum values are dropped', t => {
  const dir = temp(t);
  write(dir, 'raw/evidence.json', { passed: false, lifecycle: { reopen: { route: canary, value: canary } }, rendererErrors: { total: canary }, ordinary: { loadMs: canary } });
  const { code, report } = publish(dir, 'spreadsheet-preview-budget', 'success');
  assert.notEqual(code, 0);
  assert.equal(report.status, 'failed');
  assert.equal(report.lifecycle.reopen.route, null);
  assert.equal(report.rendererErrors, null);
  assert.equal(report.ordinaryLoadMs, null);
  write(dir, 'raw/update-acceptance-windows-x64.json', { error: canary, updateRoute: { route: canary } });
  const recorded = summarize('installed-update', path.join(dir, 'raw'), 'success', 'x64', 'success');
  assert.equal(recorded.status, 'failed');
  assert.equal(recorded.failureRecorded, true);
  assert.equal(recorded.route, null);
  assert.throws(() => summarize('installed-update', path.join(dir, 'raw'), 'success', '../x64'));
});

test('a good driver exit code alone never passes document, fidelity or update acceptance', t => {
  const dir = temp(t);
  const good = { scenarios: [{ pass: true }] };
  for (const [suite, file, values] of [
    ['document-capabilities', 'outcome.json', [{ scenario: 'document-capabilities', status: 'failed' }, { scenario: canary, status: 'passed' }, { status: 'passed' }, {}, []]],
    ['spreadsheet-preview-fidelity', 'fidelity.json', [{ passed: true }, { runs: [] }, { runs: [{ scenarios: [] }] }, { runs: [good, { scenarios: [] }] },
      { runs: [good, { error: canary }] }, { runs: [{ scenarios: [{ pass: true }, { pass: false, error: canary }] }] }, { runs: [{ scenarios: [{ pass: canary }] }] }]],
  ]) for (const value of values) {
    write(dir, `raw/${file}`, value);
    const { code, report } = publish(dir, suite, 'success');
    fs.rmSync(path.join(dir, 'public'), { recursive: true });
    assert.notEqual(code, 0);
    assert.equal(report.status, 'failed', JSON.stringify(value));
    assert.deepEqual(Object.keys(report), ['schemaVersion', 'suite', 'status', 'accepted', 'outcome', 'evidenceRecorded']);
  }
  write(dir, 'raw/update-acceptance-windows-x64.json', evidence['installed-update'][1]);
  for (const [validation, status] of [['failure', 'failed'], ['cancelled', 'cancelled'], ['skipped', 'skipped'], ['', 'missing'], [undefined, 'missing']]) {
    const { code, report } = publish(dir, 'installed-update', 'success', 'x64', ...(validation === undefined ? [] : [validation]));
    assert.notEqual(code, 0);
    assert.equal(report.status, status);
    assert.equal(report.accepted, false);
  }
});

test('all 23 failure continuity cases are reported and a missing or failed case names its phase', t => {
  const dir = temp(t);
  continuity(dir);
  const complete = publish(dir, 'failure-continuity', 'success', '');
  assert.equal(complete.code, 0);
  assert.equal(complete.report.passedCases, 23);

  const matrix = JSON.parse(fs.readFileSync(path.join(dir, 'raw/matrix.json')));
  const change = (scenario, value) => Object.assign(matrix.find(item => item.scenario === scenario), value);
  change('disk-terminal', { code: 7, failurePhase: 'after-injection' });
  change('late-reload', { timedOut: true, code: null });
  change('ack-unknown', { failurePhase: canary });
  matrix.splice(matrix.findIndex(item => item.scenario === 'content-stall'), 1);
  matrix.push({ scenario: `../../${canary}`, code: 0 });
  write(dir, 'raw/matrix.json', matrix);
  write(dir, 'raw/new-provider-empty-text/result.json', { ...Object.fromEntries(requiredAssertions('new-provider-empty-text').map(key => [key, true])), sessionContinuous: canary });
  for (const outcome of ['failure', 'success']) {
    const { code, report, text } = publish(dir, 'failure-continuity', outcome);
    const phase = Object.fromEntries(report.cases.map(item => [item.scenario, item.phase]));
    if (outcome === 'success') assert.notEqual(code, 0);
    assert.equal(report.status, 'failed');
    assert.equal(report.passedCases, 18);
    assert.equal(report.unrecognizedCases, 1);
    assert.deepEqual([phase['disk-terminal'], phase['late-reload'], phase['ack-unknown'], phase['content-stall'], phase['new-provider-empty-text']],
      ['driver', 'timed-out', 'case', 'not-recorded', 'assertions']);
    assert.match(text, /- new-provider-empty-text: assertions \(sessionContinuous\)/);
    assert.match(text, /- disk-terminal: driver after-injection/);
    assert.equal(report.cases.find(item => item.scenario === 'ack-unknown').failurePhase, null);
  }
});

const invalidSelections = [canary, `disk-terminal,${canary}`, 'disk-terminal,disk-terminal', '../disk-terminal', 'disk-terminal/..',
  ',', ' ', 'disk-terminal,', ',disk-terminal', 'disk-terminal, healthy-reopen', 'Disk-Terminal'];

test('a manual case subset requires exactly the selected known cases', t => {
  const dir = temp(t);
  continuity(dir, ['disk-terminal', 'healthy-reopen']);
  const subset = publish(dir, 'failure-continuity', 'success', 'disk-terminal,healthy-reopen');
  assert.equal(subset.code, 0);
  assert.equal(subset.report.accepted, true);
  assert.deepEqual(subset.report.cases.map(item => item.scenario), ['disk-terminal', 'healthy-reopen']);
  // The second case was not requested, one is absent, or the full matrix is expected.
  for (const selection of [...invalidSelections, 'disk-terminal', 'disk-terminal,late-reload', '']) {
    const { code, report } = publish(dir, 'failure-continuity', 'success', selection);
    assert.notEqual(code, 0, selection);
    assert.equal(report.accepted, false, selection);
    assert.equal(report.selectionValid, !invalidSelections.includes(selection));
  }
  write(dir, 'raw/matrix.json', [{ scenario: canary, code: 0, timedOut: false, failurePhase: null, injected: true }]);
  assert.equal(publish(dir, 'failure-continuity', 'success', canary).report.accepted, false);
  write(dir, 'raw/matrix.json', []);
  assert.equal(publish(dir, 'failure-continuity', 'success', 'disk-terminal').report.status, 'missing');
});

test('manual selections are validated before use without echoing rejected input', () => {
  const validate = (suite, cases) => spawnSync(process.execPath, [cli, 'validate', suite, cases], { encoding: 'utf8' });
  for (const cases of ['', ...scenarios, 'healthy-reopen,disk-terminal', scenarios.join(',')])
    assert.equal(validate('failure-continuity', cases).status, 0, cases);
  assert.equal(validate('document-capabilities', '').status, 0);
  for (const [suite, cases] of [...invalidSelections.map(cases => ['failure-continuity', cases]), [canary, ''], ['../failure-continuity', ''], ['titlebar', '']]) {
    const result = validate(suite, cases);
    assert.equal(result.status, 1, cases);
    assert.match(result.stderr, /suite or case list is invalid/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(canary));
  }
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/acceptance-failure-continuity.yml'), 'utf8');
  const check = workflow.indexOf('public-acceptance.mjs validate "$SUITE" "$CASES"');
  assert.ok(check > 0 && check < workflow.indexOf('tests/manual/${SUITE}') && check < workflow.indexOf('--cases='));
});

test('links in raw evidence are not followed and a planted output link is replaced', t => {
  const dir = temp(t);
  continuity(dir);
  write(dir, 'elsewhere/outcome.json', { scenario: 'disk-terminal', status: 'passed' });
  write(dir, 'elsewhere/result.json', Object.fromEntries(requiredAssertions('disk-terminal').map(key => [key, true])));
  fs.rmSync(path.join(dir, 'raw/disk-terminal'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'raw/disk-terminal'), 'junction');
  write(dir, 'unrelated.json', canary);
  fs.mkdirSync(path.join(dir, 'public'));
  fs.symlinkSync(path.join(dir, 'unrelated.json'), path.join(dir, 'public/failure-continuity.json'));
  const { code, report } = publish(dir, 'failure-continuity', 'success');
  assert.notEqual(code, 0);
  assert.equal(report.cases.find(item => item.scenario === 'disk-terminal').phase, 'outcome');
  assert.equal(fs.readFileSync(path.join(dir, 'unrelated.json'), 'utf8'), canary);
  assert.ok(!fs.lstatSync(path.join(dir, 'public/failure-continuity.json')).isSymbolicLink());
});

test('a report that cannot be written is never marked for upload', t => {
  const dir = temp(t);
  const outputs = path.join(dir, 'step-outputs');
  write(dir, 'raw/evidence.json', { passed: true });
  write(dir, 'public/report.json/raw.log', canary);
  for (const outcome of ['success', 'failure']) {
    const result = spawnSync(process.execPath, [cli, 'summarize', 'spreadsheet-preview-budget', path.join(dir, 'raw'), path.join(dir, 'public/report.json'), outcome],
      { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: outputs, GITHUB_STEP_SUMMARY: path.join(dir, 'step-summary.md') } });
    assert.notEqual(result.status, 0);
    assert.ok(!fs.existsSync(outputs));
    assert.ok(!`${result.stdout}${result.stderr}`.includes(canary));
  }
});

test('every projected report uploads only after its own step wrote it', () => {
  const directory = path.join(root, '.github/workflows');
  const steps = file => fs.readFileSync(path.join(directory, file), 'utf8').split(/\n(?=      - )/);
  let checked = 0;
  for (const file of fs.readdirSync(directory)) {
    const projections = steps(file).filter(step => step.includes('public-acceptance.mjs summarize '));
    const uploads = steps(file).filter(step => step.includes('actions/upload-artifact@'));
    for (const projection of projections) {
      const id = projection.match(/\n        id: (\w+)\n/)[1];
      assert.match(projection, /\n        if: always\(\)\n/, `${file} ${id} must run after failures`);
      const name = projection.match(/[\\/]([\w-]+\.json)" "/)?.[1] ?? 'execution.json';
      const upload = uploads.filter(step => step.includes(`/${name}\n`));
      assert.equal(upload.length, 1, `${file} ${name}`);
      const condition = upload[0].match(/\n        if: (.+)\n/)[1];
      assert.ok(condition.startsWith('always() && ') && condition.includes(`steps.${id}.outputs.published == 'true'`), `${file} ${id}`);
      checked += 1;
    }
  }
  assert.equal(checked, 9);
  assert.match(steps('build-release.yml').find(step => step.includes('name: arm64-install-evidence')),
    /if: always\(\) && matrix\.arch == 'arm64' && \(steps\.arm64_install\.outcome == 'success' \|\| steps\.arm64_install\.outputs\.published == 'true'\)/);
  assert.match(steps('verify-macos-release.yml').find(step => step.includes('cat "$PUBLIC_RESULT"')), /if grep -qx 'published=true' "\$GITHUB_OUTPUT"; then/);
});

test('driver output stays in the private log and the exit code is preserved', t => {
  const dir = temp(t);
  const log = path.join(dir, 'private-logs/driver.log');
  const invoke = (...command) => spawnSync(process.execPath, [cli, 'run', log, ...command], { encoding: 'utf8' });
  for (const code of [0, 7]) {
    const result = invoke(process.execPath, '-e', `console.log('${canary} out'); console.error('${canary} err'); process.exitCode = ${code}`);
    assert.equal(result.status, code);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(canary));
    assert.match(fs.readFileSync(log, 'utf8'), /CANARY out[\s\S]*CANARY err/);
  }
  const absent = invoke(path.join(dir, canary));
  assert.notEqual(absent.status, 0);
  assert.ok(!`${absent.stdout}${absent.stderr}`.includes(canary));
});

test('the complete build verification fails without quoting the raw evidence', t => {
  const dir = temp(t);
  write(dir, 'spreadsheet-preview-budget-windows/evidence.json', canary);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/verify-build-acceptance.mjs'), dir, version, 'x64', path.join(dir, 'out.json')], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing, incomplete or failed/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(canary));
  assert.ok(!fs.existsSync(path.join(dir, 'out.json')));
});

test('the public Mac execution record satisfies the release result without raw fields', t => {
  const dir = temp(t);
  const sha = 'e'.repeat(64);
  const payload = Object.fromEntries(macPayloadNames.map(name => [name, sha]));
  const raw = { accepted: true, runtimePassed: true, version, desktopCommit: 'd'.repeat(40), agentCommit: 'a'.repeat(40), scope: canary,
    commands: [{ name: 'runtime', command: canary, args: [canary] }], payloadBefore: payload, payloadAfter: { ...payload },
    release: { provenanceAsset: { name: canary, sha256: sha, bytes: 1 }, assets: macAssetNames(version).map(name => ({ name, sha256: sha, bytes: 2, url: canary })),
      workflowRun: 'https://github.com/dztabel-happy/powerai-releases/actions/runs/6', bothUpdaterManifestsVerified: true },
    preview: { evidenceSha256: sha, screenshotSha256: sha, lifecycle, rendererErrors: { total: 0, truncated: false, errors: [canary] } },
    cleanup: { before: [{ pid: 1, command: canary }], remaining: [], remainingScratchProfiles: [], workDirectoryRemoved: true } };
  write(dir, 'raw/execution.json', raw);
  write(dir, 'raw/runtime.log', canary);
  const { code, report } = publish(dir, 'macos-official', 'success');
  assert.equal(code, 0);
  assert.equal(report.lastCommand, 'runtime');
  assert.equal(report.release.assets.length, 5);
  write(dir, `acceptance/macos-official-acceptance-${version}/execution.json`, report);
  const macCheck = () => releaseResult(path.join(dir, 'acceptance'), { version, desktopRef: raw.desktopCommit, agentRef: raw.agentCommit },
    { 'official-macos': { outputs: { accepted: 'true' } } });
  const accepted = macCheck();
  assert.equal(accepted.checks.find(item => item.name === 'official Mac package').passed, true);
  assert.deepEqual(accepted.macos.payloadBefore, payload);

  for (const change of [
    { accepted: false, runtimePassed: false, error: { message: canary, stack: canary }, commands: [{ name: `download-${canary}` }] },
    { cleanupError: canary },
    { payloadAfter: { ...payload, [macPayloadNames[0]]: 'f'.repeat(64) } },
    { payloadBefore: { [canary]: canary }, payloadAfter: { [canary]: canary } },
  ]) {
    write(dir, 'raw/execution.json', { ...raw, ...change });
    const failed = publish(dir, 'macos-official', 'success');
    assert.notEqual(failed.code, 0);
    assert.equal(failed.report.accepted, false);
    write(dir, `acceptance/macos-official-acceptance-${version}/execution.json`, failed.report);
    assert.equal(macCheck().checks.find(item => item.name === 'official Mac package').passed, false);
  }
});

test('workflows upload named files only and keep driver output private', () => {
  const directory = path.join(root, '.github/workflows');
  const temporary = '${{ runner.temp }}/';
  const uploads = {};
  for (const file of fs.readdirSync(directory)) {
    const steps = fs.readFileSync(path.join(directory, file), 'utf8').split(/\n(?=      - )/);
    for (const step of steps) {
      if (/(?:node|bun|tsx)[^\n]*[ /]tests\/manual\/(?!auto-update\/validate-release)/.test(step))
        assert.match(step, /public-acceptance\.mjs run /, `${file} must keep driver output private`);
      if (!step.includes('actions/upload-artifact@')) continue;
      const block = step.match(/\n +path: (?:\|\n((?: {12}\S[^\n]*\n?)+)|([^\n]+))/);
      (uploads[file] ??= []).push(...(block[1] ?? block[2]).trim().split('\n').map(line => line.trim()).filter(line => line.includes('runner.temp'))
        .map(line => line.startsWith(temporary) ? line.slice(temporary.length) : line.match(/format\('\{0\}\/([^']+)', runner\.temp\)/)[1]));
    }
  }
  assert.deepEqual(uploads, {
    'acceptance-failure-continuity.yml': ['public-acceptance/acceptance.json'],
    'build-release.yml': ['public-acceptance/spreadsheet-preview-budget.json', 'public-acceptance/image-model-smoke.json', 'arm64-install/evidence.json',
      'public-acceptance/titlebar.json', 'public-acceptance/failure-continuity.json', 'build-acceptance.json', 'PowerAI-app-pending.zip', 'notary-state.json'],
    'test-spreadsheet-preview.yml': ['public-acceptance/spreadsheet-preview-budget.json', 'public-acceptance/spreadsheet-preview-fidelity.json'],
    'verify-desktop-update.yml': ['update-acceptance-status.json', 'installed-update-summary.json', 'source-installer-integrity.json', 'download/release-provenance.json'],
    'verify-macos-release.yml': ['public-acceptance/execution.json'],
    'windows-document-candidate.yml': ['native-tools/evidence.json'],
  });
  const read = file => fs.readFileSync(path.join(directory, file), 'utf8');
  // Summaries run after failures and cancellation, before the full verification and upload.
  const build = read('build-release.yml');
  for (const [name, id] of [['spreadsheet preview', 'spreadsheet_budget'], ['real model image', 'image_model'], ['titlebar layout', 'titlebar'], ['failure continuity', 'failure_continuity_matrix']])
    assert.match(build, new RegExp(`- name: Summarize ${name} evidence\\n        id: \\w+\\n        if: always\\(\\)\\n[^]*?steps\\.${id}\\.outcome[^]*?- name: Retain ${name} evidence\\n`));
  assert.ok(build.indexOf('Verify packaged failure continuity') < build.indexOf('scripts/verify-build-acceptance.mjs'));
  assert.match(read('verify-desktop-update.yml'), /DRIVER_OUTCOME: \$\{\{ steps\.exercise\.outcome \}\}\n\s+VALIDATION_OUTCOME: \$\{\{ steps\.acceptance\.outcome \}\}\n[^]*?"\$env:DRIVER_OUTCOME" "\$env:TARGET_ARCH" "\$env:VALIDATION_OUTCOME"/);
  assert.doesNotMatch(build, /Format-List/);
  assert.doesNotMatch(read('verify-macos-release.yml'), /cat "\$EVIDENCE_DIR/);
  assert.doesNotMatch(read('finalize-notarization.yml'), /notarytool log|release upload[^\n]*notary-log|cat "\$RUNNER_TEMP/);
  assert.match(read('finalize-notarization.yml'), /returned Invalid for submission \$submission_id/);
});

test('the installed tool check never records error text or tool output', () => {
  const script = fs.readFileSync(path.join(root, 'scripts/windows-installed-smoke.mjs'), 'utf8');
  assert.doesNotMatch(script, /error\.message|console\.error\(error|result\.stderr|\$\{result\.stdout/);
  assert.match(script, /process\.exitCode = 1/);
});
