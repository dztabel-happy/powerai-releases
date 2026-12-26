import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const read = (name) => fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
const job = (name, id) => {
  const text = read(name);
  const start = text.indexOf(`\n  ${id}:\n`, text.indexOf('\njobs:\n'));
  assert.ok(start > 0, `${name} must define ${id}`);
  const rest = text.slice(start + 1);
  const end = rest.search(/\n  [\w-]+:\n/);
  return end < 0 ? rest : rest.slice(0, end);
};
const steps = (text) => text.split(/\n(?=      - )/).slice(1);
const step = (text, name) => {
  const found = steps(text).find((value) => value.includes(`- name: ${name}\n`));
  assert.ok(found, `missing step: ${name}`);
  return found;
};
const script = (text) => text.match(/run: \|\n([\s\S]*)/)[1].replace(/^ {10}/gm, '');
const passes = (code, env, cwd) =>
  spawnSync('bash', ['-c', code], { env: { ...process.env, LC_ALL: 'C', ...env }, cwd, encoding: 'utf8' });

// These workflow expressions use only ==, &&, ||, format and JSON round trips,
// which JavaScript evaluates alike for strings (GitHub also ignores case in ==).
const evaluate = (text, key, context) => {
  const expression = text.match(new RegExp(`^\\s+${key}: \\$\\{\\{ (.+) \\}\\}$`, 'm'))[1];
  const format = (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[index]);
  const scope = { format, toJSON: JSON.stringify, fromJSON: JSON.parse, ...context };
  return new Function(...Object.keys(scope), `return ${expression}`)(...Object.values(scope));
};

const desktop = 'a'.repeat(40);
const agent = 'b'.repeat(40);
const repository = 'dztabel-happy/powerai-releases';
const main = 'refs/heads/main';

// workflow, gate job, jobs that receive private-source keys
const gated = [
  ['build-release', 'approve', ['windows-x64', 'macos-arm64']],
  ['acceptance-failure-continuity', 'approve', ['windows-x64']],
  ['test-spreadsheet-preview', 'approve', ['windows-spreadsheet-preview']],
  ['windows-document-candidate', 'approve', ['installed']],
  ['verify-desktop-update', 'authorize', ['windows-update']],
  ['verify-macos-release', 'authorize', ['macos']],
];

test('private-source jobs wait for a gate that holds no secrets', () => {
  for (const [name, gate, consumers] of gated) {
    const approval = job(name, gate);
    assert.match(approval, gate === 'approve' ? /\n    environment: release-approval\n/ : /\n    environment: \$\{\{ .* \|\| 'release-approval' \}\}\n/, name);
    assert.doesNotMatch(approval, /secrets\.|\n    if:|continue-on-error/, name);
    for (const id of consumers) {
      const consumer = job(name, id);
      assert.match(consumer, name === 'build-release' ? /\n    needs: \[guard, approve\]\n/ : new RegExp(`\n    needs: ${gate}\n`), `${name}/${id}`);
      assert.match(consumer, /\n    environment: release\n/, `${name}/${id}`);
      assert.doesNotMatch(consumer, /\n    if: .*always\(\)/, `${name}/${id}`);
    }
    const keyed = consumers.reduce((count, id) => count + job(name, id).split('ssh-key:').length - 1, 0);
    assert.equal(read(name).split('ssh-key:').length - 1, keyed, `${name} must not check out private source elsewhere`);
  }
});

test('run names show the selection an approver decides on', () => {
  for (const [name] of gated) {
    const text = read(name);
    const title = text.match(/^run-name: (.+)$/m)?.[1] ?? '';
    for (const input of ['version', 'to_version', 'desktop_ref', 'agent_ref'])
      if (new RegExp(`^      ${input}:$`, 'm').test(text)) assert.ok(title.includes(`\${{ inputs.${input} }}`), `${name}: ${input}`);
  }
});

test('checkouts never leave credentials for later steps', () => {
  for (const name of [...gated.map(([workflow]) => workflow), 'test-swap-helper']) {
    const checkouts = steps(read(name)).filter((value) => value.includes('uses: actions/checkout@'));
    assert.ok(checkouts.length > 0, name);
    for (const checkout of checkouts) assert.match(checkout, /\n          persist-credentials: false(?:\n|$)/, `${name}: ${checkout}`);
    assert.doesNotMatch(read(name), /ls-remote/, name);
  }
  assert.match(read('test-swap-helper'), /\n          ref: refs\/heads\/main\n/);
});

for (const [name, versionInput, bound, caller, consumer] of [
  ['verify-desktop-update', 'to_version', ['desktop_ref', 'to_version'], 'installed-windows', 'windows-update'],
  ['verify-macos-release', 'version', ['desktop_ref', 'agent_ref', 'version'], 'official-macos', 'macos'],
]) {
  test(`${name} receives only the Desktop key and verifies the harness before using it`, () => {
    // Anchored at the end: the mapping is the job's last key and has one entry.
    assert.match(job('build-release', caller), /\n    secrets:\n      POWERAI_DESKTOP_DEPLOY_KEY: \$\{\{ secrets\.POWERAI_DESKTOP_DEPLOY_KEY \}\}\n$/);
    assert.match(read(name), /\n    secrets:\n      POWERAI_DESKTOP_DEPLOY_KEY:\n(?:        [^\n]+\n)+    outputs:\n/);
    for (const [, secret] of read(name).matchAll(/secrets\.(\w+)/g)) assert.equal(secret, 'POWERAI_DESKTOP_DEPLOY_KEY');
    const text = job(name, consumer);
    const check = step(text, 'Verify harness commit');
    assert.match(check, /test "\$\(git -C powerai-desktop rev-parse HEAD\)" = "\$DESKTOP_REF"/);
    assert.ok(text.indexOf(check) < text.indexOf('bun install'));
  });

  test(`${name} skips the prompt only for the selection approved in the main release run`, () => {
    const approved = { version: '1.2.3', desktop_ref: desktop, agent_ref: agent };
    const called = { desktop_ref: desktop, agent_ref: agent, [versionInput]: '1.2.3' };
    const environment = (file, ref, event, inputs) => evaluate(job(name, 'authorize'), 'environment', {
      github: { repository, workflow_ref: `${repository}/.github/workflows/${file}.yml@${ref}`, event: { inputs: event } },
      inputs,
    });
    assert.equal(environment('build-release', main, approved, called), 'release');
    assert.equal(environment(name, main, called, called), 'release-approval', 'direct run');
    assert.equal(environment(name, main, approved, called), 'release-approval', 'other workflow with matching inputs');
    for (const ref of ['refs/heads/feature', 'refs/tags/main'])
      assert.equal(environment('build-release', ref, approved, called), 'release-approval', ref);
    for (const input of bound)
      assert.equal(environment('build-release', main, approved, { ...called, [input]: 'c'.repeat(40) }), 'release-approval', input);
    assert.match(read(name), /\n  group: [\w-]+-\$\{\{ github\.workflow_ref \}\}-/);
  });
}

test('gates reject anything but main and exact source commits', () => {
  const valid = { GITHUB_REF: main, DESKTOP_REF: desktop, AGENT_REF: agent, WORKERS: '2', VERSION: '1.2.3-dev.4' };
  const badRefs = ['', 'main', 'a'.repeat(39), 'A'.repeat(40), `${desktop}\nmain`];
  for (const [name, gate, title, rejected] of [
    ['acceptance-failure-continuity', 'approve', 'Validate inputs', { DESKTOP_REF: badRefs, AGENT_REF: badRefs, WORKERS: ['3'] }],
    ['windows-document-candidate', 'approve', 'Validate approved source commits', { DESKTOP_REF: badRefs, AGENT_REF: badRefs }],
    ['verify-desktop-update', 'authorize', 'Validate source selection', { DESKTOP_REF: badRefs }],
    ['verify-macos-release', 'authorize', 'Validate source selection', { DESKTOP_REF: badRefs, AGENT_REF: badRefs }],
    ['test-spreadsheet-preview', 'approve', 'Validate inputs', {
      DESKTOP_REF: badRefs.filter((ref) => ref !== 'main').concat('feature'),
      VERSION: ['', 'v1.2.3', "1.2.3'; exit 0; '", '../1.2.3'],
    }],
  ]) {
    // The runner invokes `shell: bash` with -e.
    const code = `set -e\n${script(step(job(name, gate), title))}`;
    assert.equal(passes(code, valid).status, 0, name);
    for (const [key, values] of Object.entries({ ...rejected, GITHUB_REF: ['refs/heads/feature', 'refs/tags/main'] }))
      for (const value of values) assert.notEqual(passes(code, { ...valid, [key]: value }).status, 0, `${name}: ${key}=${value}`);
  }
});

function sources(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'powerai-source-approval-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (repo, ...args) => execFileSync('git', ['-C', path.join(directory, repo), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  const commit = (repo) => git(repo, 'commit', '-q', '--allow-empty', '-m', 'private subject');
  for (const repo of ['powerai-desktop', 'powerai-agent']) {
    fs.mkdirSync(path.join(directory, repo));
    git(repo, 'init', '-q');
    git(repo, 'symbolic-ref', 'HEAD', main);
    fs.writeFileSync(path.join(directory, repo, 'package.json'), '{"version":"0.0.0"}\n');
    git(repo, 'add', '.');
    commit(repo);
  }
  const head = (repo) => git(repo, 'rev-parse', 'HEAD');
  const version = () => JSON.parse(fs.readFileSync(path.join(directory, 'powerai-desktop/package.json'), 'utf8')).version;
  return { directory, env, git, commit, head, version };
}

for (const [id, title] of [['windows-x64', 'Validate immutable source commits'], ['macos-arm64', 'Validate exact main commits']]) {
  test(`${id} builds a release from the main tip and keeps candidates on their exact commit`, (context) => {
    const release = job('build-release', id);
    for (const [name, input] of [['Checkout exact desktop source', 'desktop_ref'], ['Checkout exact agent source', 'agent_ref']]) {
      const checkout = step(release, name);
      if (id === 'macos-arm64') {
        assert.match(checkout, /\n          ref: refs\/heads\/main\n/);
        continue;
      }
      const inputs = { desktop_ref: desktop, agent_ref: agent };
      assert.equal(evaluate(checkout, 'ref', { inputs: { ...inputs, mode: 'release' } }), main);
      assert.equal(evaluate(checkout, 'ref', { inputs: { ...inputs, mode: 'arm64-candidate' } }), inputs[input]);
    }
    // Between the checkouts and this check, nothing may run private code.
    const names = steps(release).map((value) => value.match(/- name: (.+)/)?.[1]);
    const between = names.slice(names.indexOf('Checkout exact agent source') + 1, names.indexOf(title));
    assert.ok(between.every((name) => name.startsWith('Checkout ')), between.join());

    const code = script(step(release, title));
    const value = sources(context);
    const env = { ...value.env, VERSION: '1.2.3', DESKTOP_REF: value.head('powerai-desktop'), AGENT_REF: value.head('powerai-agent') };
    for (const attempt of ['on main', 'already detached']) {
      const result = passes(code, env, value.directory);
      assert.equal(result.status, 0, `${attempt}: ${result.stderr}`);
      assert.equal(result.stdout + result.stderr, '', 'the public log must not show commit subjects');
      for (const repo of ['powerai-desktop', 'powerai-agent']) assert.equal(value.git(repo, 'branch', '--show-current'), '');
    }
    assert.equal(value.head('powerai-agent'), env.AGENT_REF);
    assert.equal(value.version(), '1.2.3');
  });

  for (const moved of ['powerai-desktop', 'powerai-agent']) {
    test(`${id} stops when ${moved} main is no longer the approved commit`, (context) => {
      const value = sources(context);
      const env = { ...value.env, VERSION: '1.2.3', DESKTOP_REF: value.head('powerai-desktop'), AGENT_REF: value.head('powerai-agent') };
      value.commit(moved);
      assert.notEqual(passes(script(step(job('build-release', id), title)), env, value.directory).status, 0);
      assert.equal(value.version(), '0.0.0');
    });
  }
}

test('spreadsheet acceptance defaults to main, verifies an explicit commit and records the actual one', (context) => {
  const workflow = read('test-spreadsheet-preview');
  assert.match(workflow, /desktop_ref:\n(?:[^\n]+\n)*?        default: main\n/);
  const consumer = job('test-spreadsheet-preview', 'windows-spreadsheet-preview');
  const checkout = step(consumer, 'Checkout desktop harness');
  assert.equal(evaluate(checkout, 'ref', { inputs: { desktop_ref: 'main' } }), main);
  assert.equal(evaluate(checkout, 'ref', { inputs: { desktop_ref: desktop } }), desktop);
  const download = step(consumer, 'Download the published Windows build');
  assert.match(download, /VERSION: \$\{\{ inputs\.version \}\}/);
  assert.doesNotMatch(script(download), /\$\{\{/);

  const value = sources(context);
  const code = script(step(consumer, 'Verify and record harness commit'));
  const summary = path.join(value.directory, 'summary.md');
  const run = (ref) => passes(code, { ...value.env, DESKTOP_REF: ref, GITHUB_STEP_SUMMARY: summary }, value.directory).status;
  assert.notEqual(run(desktop), 0);
  assert.ok(!fs.existsSync(summary));
  const actual = value.head('powerai-desktop');
  for (const ref of ['main', actual]) assert.equal(run(ref), 0);
  assert.equal(fs.readFileSync(summary, 'utf8'), `Acceptance harness: ${actual}\n`.repeat(2));
});

test('only normal releases require the packaged license and both notices', () => {
  const flag = 'POWERAI_REQUIRE_AGENT_NOTICE';
  const windows = job('build-release', 'windows-x64');
  const build = step(windows, 'Build unsigned Windows installer');
  assert.equal(evaluate(build, flag, { inputs: { mode: 'release' } }), '1');
  assert.equal(evaluate(build, flag, { inputs: { mode: 'arm64-candidate' } }), '');
  const verify = step(windows, 'Verify Windows artifacts');
  assert.match(verify, /RELEASE_MODE: \$\{\{ inputs\.mode \}\}/);
  assert.match(verify, /if \(\$env:RELEASE_MODE -ne 'arm64-candidate'\) \{\n\s+foreach \(\$notice in 'LICENSE', 'THIRD_PARTY_NOTICES\.txt', 'bundled-powerai-agent\/win32-\$\{\{ matrix\.arch \}\}\/THIRD_PARTY_NOTICES\.txt'\)/);
  assert.match(verify, /out\/\$\{\{ matrix\.unpacked \}\}\/resources\/\$notice[\s\S]*Length -eq 0\) \{ throw /);

  const mac = job('build-release', 'macos-arm64');
  assert.match(mac, /\n    if: inputs\.mode != 'arm64-candidate'\n/);
  assert.match(step(mac, 'Build signed macOS app'), new RegExp(`\n          ${flag}: "1"\n`));
  const submit = script(step(mac, 'Submit app without waiting'));
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'bundled-powerai-agent/darwin-arm64/THIRD_PARTY_NOTICES.txt']) {
    const check = submit.indexOf(`\ntest -s "$app/Contents/Resources/${file}"\n`);
    assert.ok(check > 0 && check < submit.indexOf('notarytool submit'), file);
  }

  for (const file of fs.readdirSync(new URL('../.github/workflows/', import.meta.url)))
    assert.equal(read(file.replace(/\.yml$/, '')).split(flag).length - 1, file === 'build-release.yml' ? 2 : 0, file);
  for (const action of ['build-windows-installer', 'build-bundled-kits'])
    assert.doesNotMatch(fs.readFileSync(new URL(`../.github/actions/${action}/action.yml`, import.meta.url), 'utf8'), new RegExp(flag), action);
});

test('packaged acceptance keeps both suites and optional case subsets', () => {
  const workflow = read('acceptance-failure-continuity');
  assert.match(workflow, /options:\n          - failure-continuity\n          - document-capabilities\n/);
  assert.match(workflow, /"--cases=\$env:CASES"/);
});
