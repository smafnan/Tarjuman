/**
 * npm run build:desktop: the desktop app's own code, into dist/desktop.
 *
 *   main.js             the app's main process (window, engine, bridge)
 *   server.js           the engine: Tarjuman's server, started in a process of its own
 *   preload.cjs         what the page finds as window.tarjumanDesktop
 *   TarjumanAudio.exe   listens to one program (Windows only)
 *
 * The helper is compiled with the C# compiler that is part of Windows (.NET Framework 4), so
 * building needs nothing but Node. On other systems it is left out: the app then offers no
 * "listen to a program".
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'dist', 'desktop');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const common = {
  absWorkingDir: ROOT,
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  logLevel: 'warning',
};

mkdirSync(OUT, { recursive: true });

await build({
  ...common,
  entryPoints: ['src/desktop/main.ts', 'src/desktop/server.ts'],
  outdir: OUT,
  format: 'esm',
  packages: 'external',
});

// A sandboxed preload script cannot be a module and may load nothing but "electron".
await build({
  ...common,
  entryPoints: ['src/desktop/preload.ts'],
  outfile: path.join(OUT, 'preload.cjs'),
  format: 'cjs',
  external: ['electron'],
});

if (process.platform === 'win32') {
  compileHelper();
} else {
  console.log('TarjumanAudio.exe is built on Windows only; the desktop app works without it.');
}

function compileHelper() {
  const compiler = path.join(
    process.env.WINDIR ?? 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!existsSync(compiler)) {
    console.error(`The C# compiler of the .NET Framework was not found at ${compiler}.`);
    process.exit(1);
  }
  const work = mkdtempSync(path.join(os.tmpdir(), 'tarjuman-helper-'));
  try {
    // A version resource has four numbers and no pre-release suffix.
    const version = `${PKG.version.replace(/-.*$/, '')}.0`;
    const assemblyInfo = path.join(work, 'AssemblyInfo.cs');
    writeFileSync(
      assemblyInfo,
      [
        'using System.Reflection;',
        '[assembly: AssemblyTitle("Tarjuman audio helper")]',
        '[assembly: AssemblyDescription("Tarjuman audio helper")]',
        '[assembly: AssemblyProduct("Tarjuman")]',
        '[assembly: AssemblyCompany("Tarjuman contributors")]',
        '[assembly: AssemblyCopyright("Copyright (c) 2026 Tarjuman contributors")]',
        `[assembly: AssemblyVersion("${version}")]`,
        `[assembly: AssemblyFileVersion("${version}")]`,
        '',
      ].join('\r\n'),
    );
    const result = spawnSync(
      compiler,
      [
        '/nologo',
        '/target:exe',
        '/platform:x64',
        '/optimize+',
        `/out:${path.join(OUT, 'TarjumanAudio.exe')}`,
        path.join(ROOT, 'src', 'desktop', 'audio-helper', 'TarjumanAudio.cs'),
        assemblyInfo,
      ],
      { stdio: 'inherit' },
    );
    if (result.status !== 0) {
      console.error('TarjumanAudio.exe could not be compiled.');
      process.exit(1);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
