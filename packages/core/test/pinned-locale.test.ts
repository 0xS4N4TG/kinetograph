import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { installDeterminism, resetVirtualClock, setVirtualFrame, uninstallDeterminism } from '../src/determinism.js';
import { machineEnv } from '../src/pinned-locale.js';

afterEach(() => uninstallDeterminism());

/** What a page reads of the time zone and the locale, at the virtual epoch (2026-01-01T00:00Z, still 2025 west of Greenwich). */
const PROBE = `({
  year: new Date(Date.UTC(2026, 0, 1)).getFullYear(),
  time: new Date(Date.UTC(2026, 0, 1)).toLocaleTimeString(),
  date: new Date(Date.UTC(2026, 0, 1)).toLocaleDateString(),
  text: new Date(Date.UTC(2026, 0, 1)).toString(),
  zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  number: (1234567.5).toLocaleString(),
  list: [1234.5, 2].toLocaleString(),
  format: new Intl.NumberFormat().format(1234.5),
  called: Intl.NumberFormat().format(1234.5),
  empty: new Intl.NumberFormat([]).format(1234.5),
  emptyCall: (1234.5).toLocaleString([]),
  lower: 'I'.toLocaleLowerCase(),
  named: (1234.5).toLocaleString('de-DE'),
  zoned: new Date(Date.UTC(2026, 0, 1)).toLocaleTimeString('en-US', { timeZone: 'America/New_York' }),
})`;
const EXPECTED = {
  year: 2026,
  time: '12:00:00 AM',
  date: '1/1/2026',
  text: 'Thu Jan 01 2026 00:00:00 GMT+0000 (Coordinated Universal Time)',
  zone: 'UTC',
  number: '1,234,567.5',
  list: '1,234.5,2',
  format: '1,234.5',
  called: '1,234.5',
  empty: '1,234.5',
  emptyCall: '1,234.5',
  lower: 'i',
  // A locale or a zone the page names is still honoured.
  named: '1.234,5',
  zoned: '7:00:00 PM',
};

describe('the time zone and locale of page code', () => {
  it('are UTC and en-US once determinism is installed, whatever the machine has', () => {
    // Vitest runs a test file in a process of its own, so this is the machine's zone as far as the page can tell.
    process.env.TZ = 'America/New_York';
    installDeterminism();
    resetVirtualClock();
    setVirtualFrame(0, 30);
    expect(new Date().getFullYear()).toBe(2026);
    expect(new Date().getHours()).toBe(0);
    expect(eval(PROBE)).toEqual(EXPECTED);
    expect(new Intl.NumberFormat() instanceof Intl.NumberFormat).toBe(true);
  });

  it('give the machine its own TZ back on uninstall, and children the machine\'s TZ meanwhile', () => {
    process.env.TZ = 'America/New_York';
    installDeterminism();
    expect(process.env.TZ).toBe('UTC');
    expect(machineEnv().TZ).toBe('America/New_York');
    uninstallDeterminism();
    expect(process.env.TZ).toBe('America/New_York');
    delete process.env.TZ;
    installDeterminism();
    expect(process.env.TZ).toBe('UTC');
    expect('TZ' in machineEnv()).toBe(false);
    uninstallDeterminism();
    expect('TZ' in process.env).toBe(false);
  });

  it('are the same on the main thread, in a worker thread and in a page worker of a Turkish machine in New York', () => {
    const pinned = transformSync(readFileSync(new URL('../src/pinned-locale.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'esm' }).code;
    const script = `
      import { createContext, runInContext } from 'node:vm';
      import { Worker, isMainThread, parentPort } from 'node:worker_threads';
      ${pinned}
      const probe = () => { installPinnedLocale(); return ${PROBE}; };
      // A page's Web Worker runs in a vm context, with its own Intl and Date.
      const page = () => { const context = createContext({}); pinLocaleIn(runInContext('globalThis', context)); return runInContext(${JSON.stringify(PROBE)}, context); };
      if (isMainThread) {
        pinTimeZone();
        const worker = new Worker(new URL(import.meta.url));
        worker.on('message', (fromWorker) => { console.log(JSON.stringify({ main: probe(), worker: fromWorker, page: page() })); void worker.terminate(); });
      } else parentPort.postMessage(probe());
    `;
    const url = `data:text/javascript;base64,${Buffer.from(script).toString('base64')}`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], {
      env: { ...process.env, TZ: 'America/New_York', LC_ALL: 'tr_TR.UTF-8', LANG: 'tr_TR.UTF-8' },
      encoding: 'utf8',
    });
    expect(JSON.parse(out)).toEqual({ main: EXPECTED, worker: EXPECTED, page: EXPECTED });
  });
});
