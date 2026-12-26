#!/usr/bin/env node
// Runs against an installed package on a disposable native Windows runner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const [installer, root, arch = 'arm64', suite = 'full'] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(['arm64', 'x64'].includes(arch));
assert.ok(suite === 'documents' || (suite === 'full' && arch === 'arm64'));
assert.equal(process.arch, arch, 'Acceptance must run in the target architecture');
const nativeMachine = arch === 'arm64' ? 0xaa64 : 0x8664;
assert.ok(installer && root);
fs.mkdirSync(root, { recursive: true });
const cwd = path.join(root, 'workspace');
fs.mkdirSync(cwd, { recursive: true });
const env = { ...process.env, OFFICECLI_SKIP_UPDATE: '1' };
const evidence = { passed: false, platform: process.platform, arch: process.arch, phase: 'install', commands: [] };
// The evidence file and this log are public. Errors quote tool output and paths,
// so a failure records only the fixed phase and the last command's exit code.
process.once('uncaughtException', () => {
  fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'published=true\n');
  const last = evidence.commands.at(-1);
  console.error(`Installed ${arch} check failed in phase ${evidence.phase}; last command: ${last ? `${last.executable} ${last.command} exited ${last.exitCode}` : 'none'}.`);
  process.exitCode = 1;
});
function run(file, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 180_000, windowsHide: true, ...options });
  evidence.commands.push({ executable: path.basename(file), command: args[0], exitCode: result.status, elapsedMs: Date.now() - started });
  assert.equal(result.status, 0, `${path.basename(file)} failed`);
  return result.stdout;
}
function machine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(64);
    fs.readSync(fd, header, 0, 64, 0);
    assert.equal(header.toString('ascii', 0, 2), 'MZ');
    const pe = Buffer.alloc(6);
    fs.readSync(fd, pe, 0, 6, header.readUInt32LE(60));
    assert.equal(pe.toString('ascii', 0, 4), 'PE\0\0');
    return pe.readUInt16LE(4);
  } finally { fs.closeSync(fd); }
}
const installed = path.join(root, 'installed');
run(path.resolve(installer), ['/S', `/D=${installed}`]);
evidence.phase = 'architecture';
const app = path.join(installed, 'PowerAI.exe');
assert.equal(machine(app), nativeMachine, 'Electron must match the target architecture');
const resources = path.join(installed, 'resources');
const binary = (kit, name) => path.join(resources, `bundled-${kit}`, `win32-${arch}`, `${name}.exe`);
assert.equal(machine(binary('powerai-agent', 'powerai-agent')), nativeMachine, 'Agent must match the target architecture');
const docx = binary('docxkit', 'docx-kit');
assert.equal(machine(docx), nativeMachine, 'DocxKit launcher must match the target architecture');
assert.equal(machine(path.join(path.dirname(docx), 'engine', 'docx-kit.exe')), 0x8664, 'Expected the pinned x64 DocxKit engine');
// Every kit pinned by the checked-out Desktop must start and report its pinned version.
// A kit built from source must also come from the pinned commit.
evidence.phase = 'kit-versions';
const { KITS } = createRequire(import.meta.url)(path.resolve('powerai-desktop/scripts/prepareBundledKits.js'));
for (const { id, binary: name, version, source, platformPackages } of KITS) {
  if (!(source?.targets ?? platformPackages)[`win32-${arch}`]) continue;
  const file = binary(id, name);
  assert.equal(run(file, ['--version']).match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0], version, `${id} must be the pinned version`);
  if (source) {
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'manifest.json'), 'utf8'));
    assert.deepEqual([manifest.version, manifest.commit], [version, source.commit], `${id} must be the pinned build`);
  }
  console.log(`Installed ${id} ${version} ${source ? `was built from ${source.commit}` : 'starts'}.`);
}
evidence.phase = 'word';
const marker = 'PowerAI installed Word check';
fs.writeFileSync(path.join(cwd, 'content.md'), `# Document tool check\n\n${marker}\n`);
run(docx, ['build', 'content.md', '--out', 'word', '--filename', 'generated.docx']);
const wordXml = run('tar.exe', ['-xOf', path.join(cwd, 'word', 'generated.docx'), 'word/document.xml']);
const wordText = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
  "(([xml][Console]::In.ReadToEnd()).GetElementsByTagName('t','http://schemas.openxmlformats.org/wordprocessingml/2006/main') | ForEach-Object InnerText) -join ''",
], { input: wordXml });
assert.ok(wordText.includes(marker), 'Generated Word document must contain the source text');
evidence.wordCreated = true;

evidence.phase = 'skills';
// Inspect the installed skill catalog so this gate also supports older candidates.
const skillDir = path.join(resources, 'app.asar', 'skills');
const nodeEnv = { env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
const installedSkills = JSON.parse(run(app, ['-e',
  "const fs = require('node:fs'); const dir = process.argv[1]; process.stdout.write(JSON.stringify(fs.existsSync(dir) ? fs.readdirSync(dir) : []));",
  skillDir,
], nodeEnv));
const includesKit = (id, skill) => installedSkills.includes(skill) || fs.existsSync(path.join(resources, `bundled-${id}`));
if (includesKit('wwtpfin', 'wwtpfin-consulting-core')) {
  evidence.phase = 'finance';
  const finance = binary('wwtpfin', 'wwtp-fin');
  assert.equal(machine(finance), 0x8664, 'WWTP-Fin ships the upstream Windows x64 program');
  const example = path.join(skillDir, 'wwtpfin-consulting-core', 'examples', 'minimal_complete');
  for (const file of ['project.yaml', 'evidence.json']) {
    const contents = run(app, ['-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))", path.join(example, file)], nodeEnv);
    fs.writeFileSync(path.join(cwd, file), contents);
  }
  run(finance, ['build', '-p', 'project.yaml', '--evidence', 'evidence.json', '-o', 'finance-results']);
  run(finance, ['verify-deliverable', 'finance-results']);
  run(finance, ['init-report-plan', 'finance-results', 'report-plan.json', '--source-run', 'installed-example', '--purpose', 'baseline']);
  assert.ok(JSON.parse(fs.readFileSync(path.join(cwd, 'report-plan.json'), 'utf8')).schema);
  evidence.financeVerified = true;
  console.log('Installed WWTP-Fin built and verified its bundled project example.');
}
if (KITS.find(({ id }) => id === 'diagramkit')?.source || includesKit('diagramkit', 'diagramkit')) {
  evidence.phase = 'diagram';
  assert.ok(installedSkills.includes('diagramkit'),'DiagramKit must be present in the installed skill catalog');
  const diagram = binary('diagramkit', 'diagramkit');
  assert.equal(machine(diagram), nativeMachine, 'DiagramKit must match the target architecture');
  const spec = path.join(path.dirname(diagram), 'resources', 'skills', 'diagramkit', 'examples', 'performance-payment.json');
  run(diagram, ['build', spec, '--out', 'diagram-output', '--format', 'all']);
  const verified = JSON.parse(run(diagram, ['verify', 'diagram-output', '--source', spec]));
  assert.ok(verified.ok && verified.buildPassed && verified.source.status === 'current');
  for (const ext of ['svg', 'png', 'pdf']) assert.ok(fs.statSync(path.join(cwd, 'diagram-output', `diagram.${ext}`)).size);
  evidence.diagramVerified = true;
  console.log('Installed DiagramKit rendered SVG, PNG and PDF and verified the source.');
}
evidence.phase = 'excel';
const excel = binary('excelkit', 'excel-kit');
fs.writeFileSync(path.join(cwd, 'workbook.json'), JSON.stringify({
  create: { sheets: ['Check'] }, output: 'workbook.xlsx',
  operations: [{ op: 'write', sheet: 'Check', range: 'A1', values: [[19, 23, { formula: '=SUM(A1:B1)' }]] }],
}));
assert.ok(JSON.parse(run(excel, ['run', 'workbook.json'])).output.saved);
const cells = JSON.parse(run(excel, ['read', 'workbook.xlsx', '--sheet', 'Check', '--range', 'A1:C1', '--form', 'compact', '--calculation', 'none']));
assert.deepEqual(cells.ranges[0].rows, [[19, 23, { f: '=SUM(A1:B1)', v: 42, s: 'cache' }]]);
console.log('Installed ExcelKit created a workbook and read its formula result back.');

const chart = binary('chartkit', 'chart-kit');
assert.equal(machine(chart), 0x8664, 'ChartKit ships the pinned Windows x64 program');
fs.writeFileSync(path.join(cwd, 'input.csv'), 'Workload,A,B\nLight,12,20\nMedium,18,30\nHeavy,9,15\n');
fs.writeFileSync(path.join(cwd, 'figure.json'), JSON.stringify({
  version: '0.1', type: 'bar', profile: 'report_a4.full_width',
  contract: { conclusion: 'A is 40% lower than B in this synthetic fixture.', role: 'comparison', archetype: 'quantitative_grid', evidence_hierarchy: { hero: 'latency comparison' }, statistics: [{ n_definition: 'workloads', center: 'mean', interval: 'none' }], source_data: [{ path: 'input.csv' }] },
  data: { series: [{ label: 'A', role: 'ours', values: [12, 18, 9] }, { label: 'B', role: 'baseline', values: [20, 30, 15] }], categories: ['Light', 'Medium', 'Heavy'] }
}));
run(chart, ['build', 'figure.json', '--out', 'chart', '--theme', 'business-cn', '--format', 'all']);
const figures = fs.readdirSync(path.join(cwd, 'chart'), { recursive: true }).filter((name) => String(name).endsWith('.png'));
assert.ok(figures.some((name) => fs.statSync(path.join(cwd, 'chart', name)).size > 0), 'ChartKit must render a nonempty PNG');
evidence.chartRendered = true;
console.log('Installed ChartKit rendered a PNG chart.');

if (suite === 'documents') {
  evidence.phase = 'pdf';
  const pdfTool = path.join(path.dirname(docx), 'figure-settling', 'pdftotext.exe');
  assert.equal(machine(pdfTool), nativeMachine, 'pdftotext must match the target architecture');
  const fixture = fileURLToPath(new URL('../tests/fixtures/document-tools.pdf', import.meta.url));
  assert.equal(run(pdfTool, ['-enc', 'UTF-8', fixture, '-']).trim(), 'PowerAI PDF extraction check');
  console.log('Installed Word generation and PDF text extraction passed.');
} else {
  evidence.phase = 'office-tools';
  const office = binary('officecli', 'officecli');
  assert.equal(machine(office), 0xaa64, 'OfficeCLI must be ARM64');
  run(office, ['create', 'office.docx']);
  run(office, ['create', 'office.xlsx']);
  run(office, ['set', 'office.xlsx', '/Sheet1/A1', '--prop', 'value=ARM64']);
  assert.match(run(office, ['get', 'office.xlsx', '/Sheet1/A1']), /ARM64/);
  run(office, ['validate', 'office.docx']);
  run(office, ['close', 'office.docx']);
  run(office, ['close', 'office.xlsx']);

  fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify({ ...evidence, passed: true, installed: true, agent: 'arm64', officecli: 'arm64', docxkit: 'x64-emulation', docxkitLauncher: 'arm64', chartkit: 'x64-emulation', wordCreated: true, spreadsheetReadback: true, chartRendered: true }, null, 2));
  console.log('Installed ARM64 app and native/compatibility document tools passed.');
}
