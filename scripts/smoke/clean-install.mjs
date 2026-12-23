// Packs the built packages and the native addon, installs the tarballs into an empty project outside the repository and
// renders a small project there, the way a user would. Run after the addon is built into crates/node and the TS
// packages are built (scene, compat, react, core, audio, cli, studio and its UI). Prints which backend drew and which encoder wrote the
// file; exits 1 if the render fails or the frame count is wrong. Whether Skia drew on the GPU or (no GPU it can use)
// on the CPU is reported, not failed. On Linux and Windows one still is also drawn with KINETOGRAPH_SKIA_CPU=1, which must open
// SwiftShader and no other GPU driver.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const win = process.platform === 'win32';
const platform = { 'darwin-arm64': 'darwin-arm64', 'linux-x64': 'linux-x64-gnu', 'win32-x64': 'win32-x64-msvc' }[`${process.platform}-${process.arch}`];
if (!platform) throw new Error(`no platform package for ${process.platform}-${process.arch}`);

const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8', shell: win, stdio: ['ignore', 'pipe', 'inherit'] });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kinetograph-smoke-'));
const tarballs = path.join(tmp, 'tarballs');
fs.mkdirSync(tarballs);

const pack = (dir) => npm(['pack', '--pack-destination', tarballs, '--silent'], dir).trim().split('\n').pop();
const files = [];

// The platform package: crates/node/npm/<platform> plus the built binary.
const nodeFile = `kinetograph.${platform}.node`;
const built = path.join(root, 'crates/node', nodeFile);
if (!fs.existsSync(built)) throw new Error(`${built} is not built`);
const platformDir = path.join(tmp, 'platform');
fs.cpSync(path.join(root, 'crates/node/npm', platform), platformDir, { recursive: true });
fs.copyFileSync(built, path.join(platformDir, nodeFile));
// The published package also lists its `angle/` files (scripts/copy-legal.mjs adds them when it is assembled): ANGLE and SwiftShader.
const manifest = path.join(platformDir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
fs.writeFileSync(manifest, JSON.stringify({ ...pkg, files: [...pkg.files, 'angle/'] }));
files.push(pack(platformDir));
for (const dir of ['crates/node', 'packages/scene', 'packages/compat', 'packages/react', 'packages/core', 'packages/audio', 'packages/video-matting', 'packages/cli', 'packages/studio']) {
  files.push(pack(path.join(root, dir)));
}

const project = path.join(tmp, 'project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'smoke', private: true, type: 'module' }));
npm(['install', '--no-audit', '--no-fund', ...files.map((f) => path.join(tarballs, f)), 'react@19.3.1', 'react-dom@19.3.1'], project);
fs.copyFileSync(path.join(root, 'scripts/smoke/index.tsx'), path.join(project, 'index.tsx'));

const out = path.join(project, 'out.mp4');
const run = spawnSync(process.execPath, [path.join(project, 'node_modules/kinetograph/dist/cli.js'), 'render', 'index.tsx', '--comp', 'box', '-o', out, '--json'], {
  cwd: project,
  encoding: 'utf8',
});
process.stderr.write(run.stderr ?? '');
const tail = (text, lines = 40) => (text ?? '').trimEnd().split('\n').slice(-lines).join('\n');
const backend = /kinetograph: drawing with Skia on the CPU/.test(run.stderr ?? '') ? 'Skia on the CPU' : 'Skia on the GPU';
let result = {};
try {
  result = JSON.parse(run.stdout);
} catch {
  console.error(`render printed no JSON.`);
}
if (run.status !== 0 || run.error || run.signal || result.frames === undefined) {
  console.error(
    [
      `render failed: exit code ${run.status}${run.signal ? `, signal ${run.signal}` : ''}${run.error ? `, spawn error ${run.error.message}` : ''}`,
      `--- stderr (last 40 lines) ---\n${tail(run.stderr)}`,
      `--- stdout (last 40 lines) ---\n${tail(run.stdout)}`,
      '---',
    ].join('\n'),
  );
}
const lines = [
  `backend: ${backend}`,
  `encoder: ${result.encoder ?? 'unknown'}`,
  `frames: ${result.frames ?? 'unknown'} (want 30)`,
  `file: ${fs.existsSync(out) ? fs.statSync(out).size + ' bytes' : 'missing'}`,
];
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Clean install, ${platform}\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
}
let ok = run.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 0 && Number(result.frames) === 30;

// libx264 is not in the addon's LGPL ffmpeg: it comes from the GPL bin/ffmpeg of the platform package, as a child process.
const x264Out = path.join(project, 'out-x264.mp4');
const x264 = spawnSync(
  process.execPath,
  [path.join(project, 'node_modules/kinetograph/dist/cli.js'), 'render', 'index.tsx', '--comp', 'box', '-o', x264Out, '--encoder', 'libx264', '--json'],
  { cwd: project, encoding: 'utf8' },
);
let x264Result = {};
try {
  x264Result = JSON.parse(x264.stdout);
} catch {
  console.error(`libx264 render printed no JSON.\n${tail(x264.stderr)}`);
}
const x264Ok = x264.status === 0 && fs.existsSync(x264Out) && fs.statSync(x264Out).size > 0 && Number(x264Result.frames) === 30 && x264Result.encoder === 'libx264';
console.log(`libx264 (bundled ffmpeg): ${x264Ok ? 'ok' : 'FAILED'}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- libx264 by the bundled ffmpeg: ${x264Ok ? 'ok' : 'FAILED'}\n`);
}
ok = ok && x264Ok;

// KINETOGRAPH_SKIA_CPU=1 opens no GPU driver of the machine: the start-up trace lists every adapter opened, and the picture is the box on its background.
if (!win && process.platform !== 'linux') {
  console.log('KINETOGRAPH_SKIA_CPU=1 on SwiftShader: skipped (Linux and Windows only)');
} else {
  const png = path.join(project, 'cpu.png');
  const { WGPU_BACKEND: _backend, WGPU_ADAPTER_NAME: _adapter, ...env } = process.env;
  const cpu = spawnSync(
    process.execPath,
    [path.join(project, 'node_modules/kinetograph/dist/cli.js'), 'still', 'index.tsx', '0', '--comp', 'box', '-o', png],
    { cwd: project, encoding: 'utf8', env: { ...env, KINETOGRAPH_SKIA_CPU: '1', KINETOGRAPH_TRACE_START: '1' } },
  );
  const adapters = (cpu.stderr ?? '').split(/\r?\n/).filter((l) => /^kinetograph-trace: \d+ note adapter /.test(l));
  const { decodePng } = await import(pathToFileURL(path.join(root, 'packages/cli/dist/png.js')).href);
  const image = fs.existsSync(png) ? decodePng(fs.readFileSync(png)) : undefined;
  const near = (x, y, want) => image?.width === 640 && want.every((v, i) => Math.abs(image.data[(y * 640 + x) * 4 + i] - v) <= 2);
  const drew = near(80, 160, [0xff, 0x5a, 0x36]) && near(500, 300, [0x14, 0x17, 0x1f]);
  const cpuOk = cpu.status === 0 && adapters.length > 0 && adapters.every((l) => l.includes('SwiftShader')) && drew;
  console.log(`KINETOGRAPH_SKIA_CPU=1 on SwiftShader: ${cpuOk ? 'ok' : 'FAILED'}\n${adapters.join('\n')}`);
  if (!cpuOk) console.error(`exit code ${cpu.status}, signal ${cpu.signal}, picture ${drew ? 'right' : 'wrong or missing'}\n--- start-up ---\n${(cpu.stderr ?? '').split(/\r?\n/).filter((l) => / note |create-instance/.test(l)).join('\n')}\n--- stderr (last 40 lines) ---\n${tail(cpu.stderr)}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- KINETOGRAPH_SKIA_CPU=1 on SwiftShader: ${cpuOk ? 'ok' : 'FAILED'}\n`);
  ok = ok && cpuOk;
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
