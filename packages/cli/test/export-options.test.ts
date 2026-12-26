// `render`'s HDR flags, as far as the CLI checks them alone: the curve's name, a white level that needs a curve, and
// the range of each curve. The addon checks the rest against the codec and the pixel format (`resolveExport`).

import { describe, expect, it } from 'vitest';
import { parseCommandArgs } from '../src/args.js';
import { findCommand } from '../src/commands/index.js';
import { allOptions } from '../src/commands/types.js';
import { CliError } from '../src/errors.js';
import { parseExportFlags, parseSequenceFlags } from '../src/export-options.js';
import { inputShape, toArgv } from '../src/mcp.js';

const render = findCommand(['render'])!.command;

/** The export flags of a `render` command line. */
function flags(...argv: string[]) {
  const args = parseCommandArgs({ name: render.name, positionals: render.positionals, options: allOptions(render) }, ['p.tsx', ...argv]);
  return parseExportFlags(args.options);
}

function refusal(...argv: string[]): string {
  try {
    flags(...argv);
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe('INVALID_ARG');
    return (error as CliError).message;
  }
  throw new Error(`${argv.join(' ')} was not refused`);
}

describe('render --hdr and --hdr-white', () => {
  it('are left out of the export options unless given', () => {
    const exported = flags('--codec', 'h265').export;
    expect(exported.hdr).toBeUndefined();
    expect(exported.hdrWhite).toBeUndefined();
  });

  it('reach the export options, the curve in lower case and the white level as a number', () => {
    expect(flags('--hdr', 'pq').export).toMatchObject({ hdr: 'pq', hdrWhite: undefined });
    expect(flags('--hdr', 'HLG').export.hdr).toBe('hlg');
    expect(flags('--hdr', 'pq', '--hdr-white', '300').export).toMatchObject({ hdr: 'pq', hdrWhite: 300 });
    expect(flags('--codec', 'prores', '--hdr', 'hlg', '--hdr-white', '203').export).toMatchObject({ codec: 'prores', hdr: 'hlg', hdrWhite: 203 });
  });

  it('take a white level up to the top of the curve: 10000 nits for pq, 1000 for hlg', () => {
    expect(flags('--hdr', 'pq', '--hdr-white', '1').export.hdrWhite).toBe(1);
    expect(flags('--hdr', 'pq', '--hdr-white', '10000').export.hdrWhite).toBe(10000);
    expect(flags('--hdr', 'hlg', '--hdr-white', '1000').export.hdrWhite).toBe(1000);
    expect(refusal('--hdr', 'pq', '--hdr-white', '10001')).toContain('between 1 and 10000 nits');
    expect(refusal('--hdr', 'pq', '--hdr-white', '0.5')).toContain('between 1 and 10000 nits');
    expect(refusal('--hdr', 'hlg', '--hdr-white', '1001')).toContain('between 1 and 1000 nits');
    expect(refusal('--hdr', 'hlg', '--hdr-white', '0')).toContain('--hdr-white for hlg');
  });

  it('refuse a curve that is not pq or hlg, and a white level without a curve', () => {
    expect(refusal('--hdr', 'hdr10')).toContain('--hdr must be pq or hlg, got "hdr10"');
    expect(refusal('--hdr-white', '203')).toContain('--hdr-white only applies with --hdr');
  });

  it('are video flags: an image sequence refuses them', () => {
    for (const [given, name] of [[{ hdr: 'pq' }, '--hdr'], [{ 'hdr-white': 300 }, '--hdr-white']] as const) {
      expect(() => parseSequenceFlags({ sequence: true, ...given })).toThrow(name);
    }
  });

  it('are options of the render tool of the MCP server', () => {
    const shape = inputShape(render);
    expect(shape.hdr?.description).toContain('pq or hlg');
    expect(shape['hdr-white']?.description).toContain('nits');
    expect(toArgv(render, { entry: 'a.tsx', output: 'o.mov', codec: 'prores', hdr: 'hlg', 'hdr-white': 400 })).toEqual([
      'render', 'a.tsx', '--output', 'o.mov', '--codec', 'prores', '--hdr', 'hlg', '--hdr-white', '400', '--json',
    ]);
  });
});
