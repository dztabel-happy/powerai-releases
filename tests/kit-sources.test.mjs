import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (file) => fs.readFileSync(file, 'utf8');
const workflows = ['build-release', 'windows-document-candidate', 'acceptance-failure-continuity'].map((name) => [
  name,
  read(`.github/workflows/${name}.yml`),
]);
const fetchStep = /name: Fetch pinned kit sources\n(?:.*\n)*?\s+if \[ -f scripts\/kit-sources\/checkout\.js \].*\n/;
const keysOf = (text) => [...text.matchAll(/^\s+([A-Z]+_CORE_DEPLOY_KEY): \$\{\{ secrets\.(\w+) \}\}$/gm)];

test('every workflow that packages Desktop passes the same kit deploy keys, only to the fetch step', () => {
  const expected = keysOf(workflows[0][1]).map(([, key]) => key);
  assert.ok(expected.length > 0);
  for (const [name, workflow] of workflows) {
    const step = workflow.match(fetchStep)?.[0];
    assert.ok(step, `${name} must fetch the pinned kit sources`);
    const keys = keysOf(step);
    assert.deepEqual(keys.map(([, key]) => key), expected, `${name} must pass every kit key`);
    for (const [, key, secret] of keys) assert.equal(key, secret);
    assert.equal(workflow.match(/_CORE_DEPLOY_KEY/g).length, expected.length * 2, `${name} must not use the keys elsewhere`);
  }
  for (const file of fs.readdirSync('.github/workflows')) {
    const packages = /build-windows-installer|build-(?:win|mac):/.test(read(`.github/workflows/${file}`));
    assert.equal(packages, workflows.some(([name]) => `${name}.yml` === file), `${file} must be covered by this test`);
  }
});

test('each packaging job fetches the sources, then builds the kits before any signing secret is available', () => {
  const release = workflows[0][1];
  const mac = release.slice(release.indexOf('  macos-arm64:'), release.indexOf('  mark-macos-pending:'));
  const order = ['*fetch-kit-sources', 'actions/build-bundled-kits', 'name: Prepare Apple credentials', 'build-mac:arm64'];
  const positions = order.map((text) => mac.indexOf(text));
  assert.ok(positions.every((position) => position > 0), 'macOS must build the kits in its own step');
  assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
  for (const [name, workflow] of workflows)
    assert.ok(workflow.indexOf('Fetch pinned kit sources') < workflow.indexOf('actions/build-windows-installer'), name);

  const installer = read('.github/actions/build-windows-installer/action.yml');
  assert.ok(installer.indexOf('actions/build-bundled-kits') < installer.indexOf('build-win:'));
  assert.doesNotMatch(read('.github/actions/build-bundled-kits/action.yml'), /secrets\.|DEPLOY_KEY|cache@|upload-artifact/);
});
