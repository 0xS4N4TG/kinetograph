// `kinetograph doctor`: what a project holds that the engine cannot draw.

import { describeIssue, groupRenderErrors, summarize, type DoctorReport } from '@kinetographdev/compat/doctor';
import type { Unsupported } from '@kinetographdev/scene';
import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import type { UnsupportedImport } from '../bundle.js';
import { dawnReport } from '../dawn.js';
import { effectsReport } from '../effects.js';
import { CliError } from '../errors.js';
import { describeCpuMode, describeFailure, hintFor, probeWithRetry, relevantEnv, type ProbeResult, type WebglBackend } from '../doctor-probe.js';
import { native, nativeEntry, nativeIsStub } from '../native.js';
import { formatUpdateReport, updateReport } from '../update-notice.js';
import { frameRange, type Source } from '../source.js';
import { cliVersion } from '../version.js';
import { ENTRY, newRenderer, openFromArgs, type Command, type Context } from './types.js';

/**
 * Runs the JS stage for `first..=last`, in order, and reads each frame's unsupported items. Each frame's scene is also
 * validated as the render validates it, and what it refuses is returned: the render would die on that frame.
 */
async function scan(
  source: Source,
  first: number,
  last: number,
  progress: Context['progress'],
): Promise<{ frames: { frame: number; unsupported: Unsupported[] }[]; errors: { frame: number; message: string }[] }> {
  const frames: { frame: number; unsupported: Unsupported[] }[] = [];
  const errors: { frame: number; message: string }[] = [];
  const total = last - first + 1;
  for (let frame = first; frame <= last; frame++) {
    let out;
    try {
      out = await source.frame(frame);
    } catch (error) {
      // A delayRender() that nothing clears is this composition's finding, not the run's: it is reported with what the
      // frame held when it gave up (an <iframe> whose onLoad never fires). The failure holds for every frame after it
      // (the project is stuck), so the scan ends here.
      if ((error as { code?: unknown } | null)?.code !== 'DELAY_RENDER_TIMEOUT') throw error;
      frames.push({ frame, unsupported: (error as { unsupported?: Unsupported[] }).unsupported ?? [] });
      errors.push({ frame, message: (error as Error).message });
      break;
    }
    frames.push({ frame, unsupported: out.unsupported ?? [] });
    try {
      native().validateScene(out.sceneJson, source.baseDir);
    } catch (error) {
      errors.push({ frame, message: error instanceof Error ? error.message : String(error) });
    }
    const done = frame - first + 1;
    if (done === total || done % Math.max(1, Math.floor(total / 10)) === 0) progress(`checked frame ${done}/${total}`);
  }
  return { frames, errors };
}

/** Frame numbers as `5` or `0..29`, joined with commas. */
function ranges(list: readonly [number, number][]): string {
  return list.map(([first, last]) => (first === last ? `${first}` : `${first}..${last}`)).join(', ');
}

const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

const NOTHING_LEFT_OUT = 'nothing is left out: every frame is drawn in full by the engine';

/** The report as people read it. */
export function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  if (report.frames === 0) return `${report.comp}: no frames checked`;
  if (report.renderErrors) {
    lines.push(`${plural(report.renderErrors.length, 'error')}: the scene is refused, so a render stops there (most frames first):`);
    report.renderErrors.forEach((e, i) => {
      lines.push(`${i + 1}. ${e.message}`, `     frames ${ranges(e.ranges)} (${plural(e.frames, 'frame')})`);
    });
    lines.push('');
  }
  lines.push(
    `${report.comp}: frames ${report.first}..${report.last} (${plural(report.frames, 'frame')})`,
    report.unsupportedFrames === 0
      ? `all ${plural(report.frames, 'frame')} are clean (nothing unsupported)`
      : `${report.unsupportedFrames} of ${plural(report.frames, 'frame')} (${percent(1 - report.cleanShare)}) have unsupported content; ` +
          `${report.cleanFrames} are clean`,
  );
  if (report.issues.length === 0) {
    lines.push(NOTHING_LEFT_OUT);
  } else {
    lines.push('these are drawn without it or approximated (`render --strict` fails on them instead)');
    lines.push('', `${plural(report.issues.length, 'issue')}, most frames first:`);
    report.issues.forEach((issue, i) => {
      lines.push(`${i + 1}. ${describeIssue(issue)}`);
      lines.push(`     frames ${ranges(issue.ranges)} (${plural(issue.frames, 'frame')})`);
      if (issue.values.length > 0) lines.push(`     values ${issue.values.join('; ')}`);
      lines.push(`     at ${issue.paths.join(', ')}`);
    });
  }
  if (report.notes) lines.push('', 'stylesheets:', ...report.notes.map((note) => `  ${note}`));
  return lines.join('\n');
}

/** The imports of packages Kinetograph does not support, one line each, with the file that imports them. */
export function formatImports(imports: readonly UnsupportedImport[]): string {
  const lines = [`${plural(imports.length, 'import')} of packages Kinetograph does not support (they draw nothing here):`];
  for (const { specifier, file } of imports) lines.push(`  ${specifier}  imported by ${file === null ? 'the entry' : relative(process.cwd(), file) || file}`);
  return lines.join('\n');
}

/** The addon and the renderer, in this process (a test's stand-in addon cannot be loaded by another one). */
function probeHere(): ProbeResult {
  let addon: ProbeResult['addon'];
  try {
    addon = { loaded: true, version: native().version() };
  } catch (error) {
    addon = { loaded: false, error: error instanceof CliError ? error.message : String(error) };
  }
  let renderer: string | null = null;
  // Why Skia is on the CPU when the GPU could not be used (the device, the driver and what it lacks), else null.
  let rendererReason: string | null = null;
  if (addon.loaded) {
    try {
      const started = newRenderer();
      renderer = started.backend();
      rendererReason = started.backendReason();
    } catch (error) {
      // No renderer could start (no GPU and no CPU fallback, or the backend asked for is not in this build): the reason is the error's.
      rendererReason = error instanceof Error ? error.message : String(error);
    }
  }
  let webgl: WebglBackend | undefined;
  if (addon.loaded) {
    try {
      webgl = native().webglBackend?.();
    } catch {
      // The report goes without the WebGL line.
    }
  }
  return { addon, renderer, rendererReason, ...(webgl ? { webgl } : {}) };
}

/** The WebGL line of the report: the replay, the ANGLE device and why. */
export function describeWebgl(webgl: WebglBackend): string {
  return webgl.backend === 'angle' ? `webgl: ANGLE on ${webgl.device ?? 'no device'} (${webgl.why})` : `webgl: will not work, ANGLE cannot start (${webgl.why}); a page with a WebGL canvas fails to render`;
}

/**
 * The addon and the renderer, in a child process: a driver that kills the process while the GPU opens leaves an exit
 * code to report instead of a silent death. Each stage is announced before it starts.
 */
async function probeApart(progress: Context['progress']): Promise<ProbeResult> {
  let entry: string;
  try {
    entry = nativeEntry();
  } catch (error) {
    return { addon: { loaded: false, error: `cannot load @kinetographdev/native: ${error instanceof Error ? error.message : String(error)}` }, renderer: null, rendererReason: null };
  }
  return await probeWithRetry(
    entry,
    (stage) => progress(stage === 'addon' ? 'checking: loading the native addon ...' : 'checking: starting the renderer (opens the GPU, can take a few seconds) ...'),
    () => progress('checking: that failed; starting the renderer again with KINETOGRAPH_SKIA_CPU=1 ...'),
  );
}

/** `doctor` with no entry: what this install can do. */
async function installReport(context: Context): Promise<{ data: object; text: string; exitCode?: number }> {
  const { addon, renderer, rendererReason, webgl, failure, cpuMode, adapters, trace } = nativeIsStub() ? probeHere() : await probeApart(context.progress);
  const updates = await updateReport(cliVersion());
  // Dawn opens the GPU in this process: after a driver has crashed the check, it could end this report before it is printed.
  const dawn = cpuMode === undefined ? await dawnReport() : null;
  const env = relevantEnv();
  const data = {
    node: process.version, platform: `${process.platform}-${process.arch}`, addon, renderer, rendererReason, ...(webgl ? { webgl } : {}),
    ...(dawn === null ? {} : { dawn: dawn.data }),
    ...(adapters ? { adapters } : {}), ...(trace ? { trace } : {}),
    ...(failure ? { failure: failure.kind === 'error' ? failure : { ...failure, hint: hintFor(failure) } } : {}), ...(cpuMode ? { cpuMode } : {}), ...(env.length > 0 ? { env } : {}), ...updates,
  };
  const text = [
    `node ${data.node} on ${data.platform}`,
    ...(env.length > 0 ? [`environment: ${env.join(' ')}`] : []),
    addon.loaded ? `addon: loaded, version ${addon.version}` : `addon: NOT loaded: ${addon.error}`,
    addon.loaded ? `renderer: ${renderer ?? 'could not start'}` : 'renderer: unknown (no addon)',
    // A renderer that threw says it once, below, as `why it could not start`.
    ...(rendererReason === null || (failure?.kind === 'error' && failure.message === rendererReason) ? [] : [`why not the GPU: ${rendererReason}`]),
    ...(webgl ? [describeWebgl(webgl)] : []),
    ...(dawn?.lines ?? []),
    ...(adapters && (failure !== undefined || renderer === null) ? ['adapters wgpu found:', ...adapters.map((a) => `  ${a}`)] : []),
    ...(failure === undefined ? [] : describeFailure(failure)),
    ...(cpuMode ? [describeCpuMode(cpuMode), 'webgpu: not checked, because the renderer crashed or hung'] : []),
    ...(trace ? ['start-up trace (last lines):', ...trace.slice(-12).map((l) => `  ${l}`), '  (all of it is in --json)'] : []),
    ...formatUpdateReport(updates),
    'kinetograph doctor <entry> reports what a project holds that the engine cannot draw',
  ].join('\n');
  return { data, text, ...(failure && failure.kind !== 'error' ? { exitCode: 1 } : {}) };
}

export const doctor: Command = {
  name: 'doctor',
  summary: 'What a project holds that the engine cannot draw, and in which frames (compat mode); with no entry, what this install can do',
  project: true,
  positionals: [{ ...ENTRY, optional: true }],
  options: [{ name: 'range', type: 'string', description: 'Frames to check: 10..40 (10 to 39) or 10..=40 (10 to 40); default all' }],
  async run(args, context) {
    if (args.positionals.entry === undefined) {
      for (const name of ['comp', 'props', 'range', 'input']) {
        if (args.options[name] !== undefined) throw new CliError('INVALID_ARG', `--${name} needs an <entry>`);
      }
      return await installReport(context);
    }

    // An import of an unsupported package would fail the bundle: it is listed instead, and the rest is checked.
    const imports: UnsupportedImport[] = [];
    const withImports = <T extends object>(data: T, text: string): { data: T | (T & { unsupportedImports: UnsupportedImport[] }); text: string } =>
      imports.length === 0
        ? { data, text }
        : {
            data: { ...data, unsupportedImports: imports },
            text: `${formatImports(imports)}\n\n${text.replace(NOTHING_LEFT_OUT, `${plural(imports.length, 'unsupported import')} drawn as nothing`)}`,
          };
    const failed = (error: unknown): { data: object; text: string } => {
      const reason = error instanceof Error ? error.message : String(error);
      return withImports({ error: reason }, `the frames could not be checked: ${reason}`);
    };

    let source: Source;
    try {
      source = await openFromArgs(args, { unsupportedImports: imports });
    } catch (error) {
      if (imports.length === 0) throw error;
      return failed(error);
    }
    try {
      const [first, last] = frameRange(args.options.range as string | undefined, source.composition.durationInFrames);
      const scanned = await scan(source, first, last, context.progress);
      const report = summarize(source.composition.id, scanned.frames);
      if (scanned.errors.length > 0) report.renderErrors = groupRenderErrors(scanned.errors);
      const notes = source.notes?.() ?? [];
      if (notes.length > 0) report.notes = notes;
      // The project's own @remotion/effects: its version against the one the parity run used, and the effects it uses that are not fully supported.
      const effects = source.worker === undefined ? null : effectsReport(dirname(source.entry), readFileSync(source.worker.bundleFile, 'utf8'));
      // Which adapter Dawn would give a page: not for a scene file, which runs no page (as the effects report, and as `webgl`, which only the install report has).
      const dawn = source.kind === 'scene' ? null : await dawnReport();
      const shown = withImports(dawn === null ? report : { ...report, dawn: dawn.data }, `${formatReport(report)}${dawn === null ? '' : `\n\n${dawn.lines.join('\n')}`}`);
      const out = effects === null ? shown : { data: { ...shown.data, effects }, text: `${shown.text}\n\n${effects.lines.join('\n')}` };
      return { ...out, ...(report.renderErrors ? { exitCode: 1 } : {}) };
    } catch (error) {
      if (imports.length === 0) throw error;
      return failed(error);
    } finally {
      source.dispose();
    }
  },
};
