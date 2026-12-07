/**
 * npm run package: the Windows installer, release/Tarjuman-Setup-<version>.exe.
 *
 * One file that installs everything Tarjuman needs: the built app, its production packages,
 * the Node runtime (this Node, copied) and Tarjuman.exe, the launcher behind the shortcuts.
 * The files are staged in the temporary folder, outside the repository, so that the app
 * cannot quietly load a package from the repository's node_modules: what runs there is what
 * the installer ships. Needs Windows, the x64 Node this runs on, Inno Setup 6 (ISCC) and the
 * Playwright browser of the browser tests (for the icon).
 *
 *   --skip-build     use the current dist/ as it is
 *   --stage-only     stop after staging and checking; prints the folder
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const WORK = path.join(os.tmpdir(), 'tarjuman-package');
const STAGE = path.join(WORK, 'Tarjuman');
const APP = path.join(STAGE, 'app');
const OUT = path.join(ROOT, 'release');
const options = new Set(process.argv.slice(2));

function step(text) {
  console.log(`\n> ${text}`);
}

function fail(text) {
  console.error(`\n${text}\n`);
  process.exit(1);
}

function run(command, args, { cwd = ROOT, shell = false } = {}) {
  const result = spawnSync(command, args, { cwd, shell, stdio: 'inherit' });
  if (result.status !== 0) fail(`Failed: ${command} ${args.join(' ')}`);
}

/** npm itself: through `npm run`, its script is known; otherwise npm.cmd needs the shell. */
function npm(args, cwd) {
  const cli = process.env.npm_execpath;
  if (cli && cli.endsWith('.js')) run(process.execPath, [cli, ...args], { cwd });
  else run('npm', args, { cwd, shell: true });
}

function checkPlatform() {
  if (process.platform !== 'win32') fail('The installer is for Windows and is built on Windows.');
  // The runtime in the installer is this very node.exe.
  if (process.arch !== 'x64')
    fail(`The installer ships the Node that runs this script, which must be x64 (this is ${process.arch}).`);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    fail(
      `The installer ships the Node that runs this script; Tarjuman needs 22.13 or newer (this is ${process.version}).`,
    );
  }
}

function findIscc() {
  const candidates = [
    process.env.ISCC,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe'),
    process.env['ProgramFiles(x86)'] &&
      path.join(process.env['ProgramFiles(x86)'], 'Inno Setup 6', 'ISCC.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Inno Setup 6', 'ISCC.exe'),
  ];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) {
    fail(
      'Inno Setup 6 was not found. Install it once with\n' +
        '  winget install --id JRSoftware.InnoSetup -e --scope user\n' +
        'or set ISCC to the path of ISCC.exe, then run "npm run package" again.',
    );
  }
  return found;
}

function stageApp() {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(APP, { recursive: true });
  // The web app's source maps are for development; the server's stay for readable errors.
  cpSync(path.join(ROOT, 'dist'), path.join(APP, 'dist'), {
    recursive: true,
    filter: (source) => !(source.endsWith('.map') && source.includes(`${path.sep}web${path.sep}`)),
  });
  for (const file of ['package.json', 'package-lock.json', '.env.example']) {
    cpSync(path.join(ROOT, file), path.join(APP, file));
  }
  // Exactly the locked production packages; their install scripts are not needed and not run.
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], APP);
  writeFileSync(
    path.join(APP, '.env'),
    [
      '# Settings of this Tarjuman installation (.env.example next to this file lists all of them).',
      '# API keys are not kept here: add them in the app under Settings. They are saved in',
      '# %APPDATA%\\Tarjuman and stay there when Tarjuman is updated or uninstalled.',
      '#',
      '# The app opens at http://localhost:<PORT>. The browser keeps the settings of the app per',
      '# address, so another port starts with fresh settings.',
      'PORT=8797',
      '',
    ].join('\r\n'),
  );
}

async function stageRuntime() {
  const runtime = path.join(STAGE, 'runtime');
  mkdirSync(runtime, { recursive: true });
  cpSync(process.execPath, path.join(runtime, 'node.exe'));
  writeFileSync(path.join(runtime, 'LICENSE.txt'), await nodeLicense());
}

/**
 * Node's own license (with those of the libraries built into it), for exactly this version.
 * Two addresses of the same file: some company networks block the second one.
 */
async function nodeLicense() {
  const sources = [
    {
      url: `https://api.github.com/repos/nodejs/node/contents/LICENSE?ref=${process.version}`,
      headers: { accept: 'application/vnd.github.raw+json', 'user-agent': 'tarjuman-package' },
    },
    { url: `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`, headers: {} },
  ];
  const failures = [];
  for (const { url, headers } of sources) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
      const text = await response.text();
      if (response.ok && text.startsWith('Node.js is licensed')) return text;
      failures.push(`${url}: HTTP ${response.status}`);
    } catch (error) {
      failures.push(`${url}: ${error.cause?.code ?? error.message}`);
    }
  }
  return fail(`Could not fetch Node's license:\n  ${failures.join('\n  ')}`);
}

/** One icon image as a Windows bitmap: BGRA rows from the bottom up, then an empty mask. */
function bitmapEntry(size, rgba) {
  const header = Buffer.alloc(40);
  const maskRow = Math.ceil(size / 32) * 4;
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // the colour image and the mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      const to = ((size - 1 - y) * size + x) * 4;
      pixels[to] = rgba[from + 2];
      pixels[to + 1] = rgba[from + 1];
      pixels[to + 2] = rgba[from];
      pixels[to + 3] = rgba[from + 3];
    }
  }
  return Buffer.concat([header, pixels, Buffer.alloc(maskRow * size)]);
}

/** The app's favicon as a Windows icon: bitmaps for the small sizes, PNG for 256 px. */
async function stageIcon() {
  const { chromium } = await import('@playwright/test');
  const svg = readFileSync(path.join(ROOT, 'src', 'web', 'public', 'favicon.svg')).toString('base64');
  const source = `data:image/svg+xml;base64,${svg}`;
  const browser = await chromium
    .launch()
    .catch((error) =>
      fail(
        `The icon is drawn by the Playwright browser: run "npx playwright install chromium" once.\n${error.message}`,
      ),
    );
  const images = [];
  try {
    const page = await browser.newPage();
    for (const size of [16, 20, 24, 32, 40, 48, 64, 256]) {
      const drawn = await page.evaluate(
        async ({ source, size }) => {
          // Runs in the browser page.
          const { document, Image } = globalThis;
          const image = new Image();
          image.src = source;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = size;
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0, size, size);
          return size === 256
            ? { png: canvas.toDataURL('image/png').split(',')[1] }
            : { rgba: Array.from(context.getImageData(0, 0, size, size).data) };
        },
        { source, size },
      );
      images.push({
        size,
        data: drawn.png ? Buffer.from(drawn.png, 'base64') : bitmapEntry(size, drawn.rgba),
      });
    }
  } finally {
    await browser.close();
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size, data }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    return entry;
  });
  const icon = path.join(STAGE, 'tarjuman.ico');
  writeFileSync(icon, Buffer.concat([header, ...entries, ...images.map((image) => image.data)]));
  return icon;
}

/** Tarjuman.exe, compiled with the C# compiler that is part of Windows (.NET Framework 4). */
function stageLauncher(icon) {
  const csc = path.join(
    process.env.WINDIR ?? 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!existsSync(csc)) fail(`The C# compiler of the .NET Framework was not found at ${csc}.`);
  const version = `${PKG.version}.0`;
  const assemblyInfo = path.join(WORK, 'AssemblyInfo.cs');
  writeFileSync(
    assemblyInfo,
    [
      'using System.Reflection;',
      '[assembly: AssemblyTitle("Tarjuman")]',
      '[assembly: AssemblyProduct("Tarjuman")]',
      `[assembly: AssemblyVersion("${version}")]`,
      `[assembly: AssemblyFileVersion("${version}")]`,
      '',
    ].join('\r\n'),
  );
  run(csc, [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    `/out:${path.join(STAGE, 'Tarjuman.exe')}`,
    `/win32icon:${icon}`,
    '/reference:System.Windows.Forms.dll',
    path.join(ROOT, 'packaging', 'Tarjuman.cs'),
    assemblyInfo,
  ]);
}

function* filesUnder(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* filesUnder(full);
    else yield full;
  }
}

/** The values of every key this computer knows of: none of them may be in the installer. */
function knownSecrets() {
  const values = new Set();
  const collect = (value) => {
    if (typeof value === 'string' && value.length >= 16) values.add(value);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  const keysFile = path.join(ROOT, 'data', 'keys.json');
  if (existsSync(keysFile)) collect(JSON.parse(readFileSync(keysFile, 'utf8')));
  for (const [name, value] of Object.entries(process.env)) {
    if (/(_API_KEY|_KEY|_TOKEN|PASSWORD|SECRET)$/i.test(name)) collect(value);
  }
  return [...values].map((value) => Buffer.from(value));
}

/** Refuse to build an installer that carries keys, settings or anything personal. */
function checkStage() {
  const secrets = knownSecrets();
  const keyShapes =
    /AIza[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{40,}|ghp_[0-9A-Za-z]{30,}|glpat-[0-9A-Za-z_-]{20,}/;
  const problems = [];
  let files = 0;
  let bytes = 0;
  for (const file of filesUnder(STAGE)) {
    files += 1;
    const relative = path.relative(STAGE, file);
    const name = path.basename(file);
    if (
      name === 'keys.json' ||
      (name.startsWith('.env') && relative !== path.join('app', '.env') && name !== '.env.example')
    ) {
      problems.push(`${relative}: a settings or key file`);
    }
    const size = statSync(file).size;
    bytes += size;
    if (size > 8 * 1024 * 1024) continue; // the runtime and other binaries
    const content = readFileSync(file);
    if (secrets.some((secret) => content.includes(secret)))
      problems.push(`${relative}: contains one of your keys`);
    else if (keyShapes.test(content.toString('latin1')))
      problems.push(`${relative}: contains something shaped like a key`);
  }
  if (problems.length > 0) fail(`The staged files must not be shipped:\n  ${problems.join('\n  ')}`);
  console.log(`  ${files} files, ${(bytes / 1024 / 1024).toFixed(1)} MB, no keys or settings among them`);
}

async function main() {
  checkPlatform();
  const iscc = options.has('--stage-only') ? null : findIscc();

  if (!options.has('--skip-build')) {
    step('Building the app');
    run('npm', ['run', 'build'], { shell: true });
  }
  step(`Staging in ${STAGE}`);
  stageApp();
  step(`Adding the Node runtime (${process.version})`);
  await stageRuntime();
  step('Drawing the icon and compiling Tarjuman.exe');
  stageLauncher(await stageIcon());
  step('Checking the staged files');
  checkStage();

  if (!iscc) {
    console.log(`\nStaged (no installer built): ${STAGE}\n`);
    return;
  }
  step('Compiling the installer');
  mkdirSync(OUT, { recursive: true });
  run(iscc, [
    '/Q',
    `/DAppVersion=${PKG.version}`,
    `/DStagingDir=${STAGE}`,
    `/DOutputDir=${OUT}`,
    path.join(ROOT, 'packaging', 'tarjuman.iss'),
  ]);
  const installer = path.join(OUT, `Tarjuman-Setup-${PKG.version}.exe`);
  console.log(`\nInstaller: ${installer} (${(statSync(installer).size / 1024 / 1024).toFixed(1)} MB)\n`);
}

await main();
