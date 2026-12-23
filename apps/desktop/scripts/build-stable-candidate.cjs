// Build a reviewable Windows candidate without installing dependencies, touching
// existing release/dist trees, publishing, or changing an installed profile.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { build, Platform } = require('electron-builder');
const desktop = path.resolve(__dirname, '..');
const backend = path.resolve(desktop, '../api-py');
const output = path.resolve(process.argv[2] || path.join(desktop, 'release-candidates', '0.1.17-stable'));
const inputs = process.argv[3] ? path.resolve(process.argv[3]) : output;
if (process.platform !== 'win32') throw new Error('Windows candidate requires Windows');
if (fs.existsSync(output)) throw new Error('Candidate directory already exists; choose a new output directory');
fs.mkdirSync(output, { recursive: true });

function run(executable, args, cwd) {
  const result = spawnSync(executable, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Candidate build step failed (${result.status})`);
}

async function main() {
  if (inputs === output) {
    run(path.join(backend, '.venv/Scripts/python.exe'), ['-m', 'PyInstaller', '-y',
      '--distpath', path.join(output, 'backend-dist'), '--workpath', path.join(output, 'backend-work'),
      'skillcue-backend.spec'], backend);
    const vite = path.resolve(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
    const tsc = path.resolve(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc');
    run(process.execPath, [vite, 'build', '--outDir', path.join(output, 'frontend')], desktop);
    run(process.execPath, [tsc, '-p', 'tsconfig.electron.json', '--outDir', path.join(output, 'electron')], desktop);
  } else {
    for (const directory of ['backend-dist/skillcue-backend', 'frontend', 'electron']) {
      if (!fs.existsSync(path.join(inputs, directory))) throw new Error(`Missing completed candidate input: ${directory}`);
    }
  }
  process.env.SKILLCUE_CANDIDATE_OUTPUT = output;
  process.env.SKILLCUE_CANDIDATE_INPUTS = inputs;
  await build({
    targets: Platform.WINDOWS.createTarget('nsis'), publish: 'never', projectDir: desktop,
    config: path.join(desktop, 'electron-builder.stable-candidate.cjs'),
  });
  console.log(`Verified stable candidate: ${path.join(output, 'release')}`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
