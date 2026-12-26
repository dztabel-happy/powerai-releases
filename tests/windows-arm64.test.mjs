import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const script = path.resolve('scripts/windows-release.mjs');
const run = (...args) => execFileSync(process.execPath, [script, ...args], { stdio: 'pipe' });

for (const target of ['x64', 'arm64', 'all']) {
  test(`${target} release retains independent installer metadata and staged payloads`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-arches-'));
    try {
      const artifacts = path.join(root, 'artifacts');
      const output = path.join(root, 'output');
      const arches = target === 'all' ? ['x64', 'arm64'] : [target];
      for (const arch of arches) {
        const dir = path.join(artifacts, `windows-${arch}`);
        fs.mkdirSync(dir, { recursive: true });
        const exe = `PowerAI-1.2.3-win-${arch}.exe`;
        fs.writeFileSync(path.join(dir, exe), arch);
        fs.writeFileSync(path.join(dir, `${exe}.blockmap`), 'blockmap');
        fs.writeFileSync(path.join(dir, `PowerAI-1.2.3-win-${arch}.zip`), `zip-${arch}`);
        fs.writeFileSync(path.join(dir, 'latest.yml'), `version: 1.2.3\nfiles:\n  - url: ${exe}\n    sha512: ${crypto.createHash('sha512').update(arch).digest('base64')}\n    size: ${arch.length}\npath: ${exe}\n`);
      }
      run('prepare', artifacts, output, '1.2.3', target);
      run('provenance', output, '1.2.3', 'a'.repeat(40), 'b'.repeat(40), 'https://github.com/owner/repo/actions/runs/1', target);
      run('verify', output, '1.2.3', target);
      for (const arch of arches) {
        const yaml = arch === 'x64' ? 'latest.yml' : 'latest-win-arm64.yml';
        assert.equal(fs.readFileSync(path.join(output, yaml), 'utf8'), fs.readFileSync(path.join(artifacts, `windows-${arch}`, 'latest.yml'), 'utf8'));
      }
      if (target === 'all') {
        fs.copyFileSync(path.join(output, 'latest.yml'), path.join(output, 'latest-win-arm64.yml'));
        assert.throws(() => run('verify', output, '1.2.3', target), /does not reference/);
      } else {
        assert.throws(() => run('verify', output, '1.2.3', target === 'x64' ? 'arm64' : 'x64'), /missing or unexpected/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('candidate mode cannot publish and ARM64 remains opt-in for releases', () => {
  const workflow = fs.readFileSync('.github/workflows/build-release.yml', 'utf8');
  assert.match(workflow, /windows_arm64:[\s\S]*?default: false/);
  for (const job of ['macos-arm64', 'publish-windows']) {
    assert.ok(workflow.includes(`  ${job}:\n    if: inputs.mode != 'arm64-candidate'`));
  }
  assert.match(workflow, /ref: \$\{\{ inputs\.mode == 'arm64-candidate' && inputs\.desktop_ref \|\| 'refs\/heads\/main' \}\}/);
  assert.match(workflow, /test "\$\(git -C powerai-desktop rev-parse HEAD\)" = "\$DESKTOP_REF"/);
});

test('a release checks the installed kits on each Windows architecture before keeping its installer', () => {
  const release = fs.readFileSync('.github/workflows/build-release.yml', 'utf8');
  const retained = release.indexOf('- name: Retain Windows artifacts');
  for (const [arch, tools, args] of [['x64', 'release-tools', ' x64 documents'], ['arm64', 'arm64-release-tools', '']]) {
    const check = release.indexOf(`        if: matrix.arch == '${arch}'
        shell: pwsh
        run: |
          node ${tools}/scripts/windows-installed-smoke.mjs "powerai-desktop/out/PowerAI-\${{ needs.guard.outputs.version }}-win-${arch}.exe" "$env:RUNNER_TEMP/${arch}-install"${args}
          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`);
    assert.ok(check > 0 && check < retained, arch);
  }
  assert.match(release, /\n  publish-windows:\n.*\n.*\n\s+needs: \[guard, windows-x64\]/);
});

test('every installed check builds a chart once, before the suites separate', () => {
  const smoke = fs.readFileSync('scripts/windows-installed-smoke.mjs', 'utf8');
  const builds = [...smoke.matchAll(/\brun\(\s*chart,\s*\[\s*'build'/g)];
  assert.equal(builds.length, 1);
  assert.ok(builds[0].index < smoke.search(/\bif \(suite === 'documents'\)/));
});

test('both Windows candidates exercise installed tools using the release build action', () => {
  const workflow = fs.readFileSync('.github/workflows/windows-document-candidate.yml', 'utf8');
  const release = fs.readFileSync('.github/workflows/build-release.yml', 'utf8');
  for (const source of [workflow, release]) assert.match(source, /uses: \.\/release-tools\/\.github\/actions\/build-windows-installer/);
  for (const runner of ['windows-2025', 'windows-11-arm']) assert.ok(workflow.includes(runner));
  assert.match(workflow, /windows-installed-smoke\.mjs .*matrix\.arch.* documents/);
  assert.match(workflow, /contents: read/);
  assert.doesNotMatch(workflow, /contents: write|gh release|POWERAI_SMOKE_API_KEY/);
  assert.match(workflow, /if: failure\(\) && steps\.installed_tools\.outputs\.published == 'true'\s+uses: actions\/upload-artifact/);
});
