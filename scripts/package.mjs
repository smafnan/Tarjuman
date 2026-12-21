/**
 * npm run package: the Windows installer, release/Tarjuman-Setup-<version>.exe.
 *
 * One file that installs the desktop app: Electron with Tarjuman's code in an archive
 * (resources\app.asar), its production packages, the audio helper and the icon. Steps:
 * stage the app in the temporary folder (outside the repository, so that the app cannot
 * quietly load a package from the repository's node_modules), check the staged files for
 * keys, package them with Electron, lock the executable's fuses, start the packaged app once
 * to see that it works, and compile the installer. Needs Windows, Inno Setup 6 (ISCC) and the
 * Playwright browser of the browser tests (for the icon).
 *
 *   --skip-build     use the current dist/ as it is
 *   --stage-only     stop after staging and checking; prints the folder
 *   --allow-dirty    build from uncommitted changes (a test build, never a release)
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { projectUrl } from './projectUrl.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const WORK = path.join(os.tmpdir(), 'tarjuman-package');
/** What goes into the archive: dist/ and the production packages. */
const STAGE = path.join(WORK, 'app');
/** Where the packager writes the app folder. */
const PACKED = path.join(WORK, 'packed');
const ICON = path.join(WORK, 'tarjuman.ico');
const OUT = path.join(ROOT, 'release');
const HELPER = path.join(ROOT, 'dist', 'desktop', 'TarjumanAudio.exe');
const CHECK_PORT = 18821;
const CHECK_TIMEOUT_MS = 60_000;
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

/**
 * A release is built from a commit, so that what was tested and what was shipped can be told
 * apart and built again. A new file that is not committed counts too: it would ship unseen.
 * What the build makes (dist/, release/) is ignored by git and does not show here.
 */
function checkCommitted() {
  const status = spawnSync('git', ['status', '--porcelain'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (status.status !== 0) fail('git status failed: the installer is built from a git checkout.');
  const changed = status.stdout.trim();
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).stdout.trim();
  if (changed && !options.has('--allow-dirty')) {
    fail(
      `These files have uncommitted changes:\n${changed}\n\n` +
        'Commit them first, or pass --allow-dirty for a test build that is not released.',
    );
  }
  console.log(`  from commit ${commit}${changed ? ', with uncommitted changes (test build)' : ''}`);
}

/** The address the setup shows: where this checkout comes from, or none. */
function originUrl() {
  const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' });
  return origin.status === 0 ? projectUrl(origin.stdout) : '';
}

function checkPlatform() {
  if (process.platform !== 'win32') fail('The installer is for Windows and is built on Windows.');
  // Electron, its native modules and the audio helper are packaged for x64 only.
  if (process.arch !== 'x64') fail(`The installer is built on an x64 Windows (this is ${process.arch}).`);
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
  mkdirSync(STAGE, { recursive: true });
  // The web app's source maps are for development; the server's stay for readable errors.
  // The audio helper is an executable Windows starts, which it cannot do from inside the
  // archive: it is shipped next to it (see packageApp).
  cpSync(path.join(ROOT, 'dist'), path.join(STAGE, 'dist'), {
    recursive: true,
    filter: (source) =>
      !(source.endsWith('.map') && source.includes(`${path.sep}web${path.sep}`)) && source !== HELPER,
  });
  // npm ci wants the project's own package.json: it checks it against the lock file.
  for (const file of ['package.json', 'package-lock.json']) {
    cpSync(path.join(ROOT, file), path.join(STAGE, file));
  }
  // Exactly the locked production packages; their install scripts are not needed and not run.
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], STAGE);
  // What the packaged app needs to know about itself, and nothing of the build.
  const { name, version, type, main, license, dependencies } = PKG;
  writeFileSync(
    path.join(STAGE, 'package.json'),
    `${JSON.stringify({ name, version, type, main, license, dependencies }, null, 2)}\n`,
  );
  // Needed by npm ci above; of no use to the app.
  rmSync(path.join(STAGE, 'package-lock.json'));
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
  writeFileSync(ICON, Buffer.concat([header, ...entries, ...images.map((image) => image.data)]));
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
  const secretName = /(_API_KEY|_KEY|_TOKEN|PASSWORD|SECRET)$/i;
  // The project's key store, and the installed desktop app's, where a developer's own keys
  // usually are.
  const appFolder = process.env.APPDATA ? path.join(process.env.APPDATA, 'Tarjuman') : null;
  for (const keysFile of [
    path.join(ROOT, 'data', 'keys.json'),
    appFolder && path.join(appFolder, 'keys.json'),
  ]) {
    if (keysFile && existsSync(keysFile)) collect(JSON.parse(readFileSync(keysFile, 'utf8')));
  }
  for (const envFile of [path.join(ROOT, '.env'), appFolder && path.join(appFolder, '.env')]) {
    if (!envFile || !existsSync(envFile)) continue;
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (match && secretName.test(match[1])) collect(match[2].replace(/^(['"])(.*)\1$/, '$2'));
    }
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (secretName.test(name)) collect(value);
  }
  return [...values].map((value) => Buffer.from(value));
}

/**
 * Refuse to build an installer that carries keys, settings or anything personal. The files
 * are checked unpacked, before they go into the archive: a check of the finished archive
 * would skip it as one big file.
 */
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
    if (name === 'keys.json' || (name.startsWith('.env') && name !== '.env.example')) {
      problems.push(`${relative}: a settings or key file`);
    }
    const size = statSync(file).size;
    bytes += size;
    if (size > 8 * 1024 * 1024) continue; // binaries
    const content = readFileSync(file);
    if (secrets.some((secret) => content.includes(secret)))
      problems.push(`${relative}: contains one of your keys`);
    else if (keyShapes.test(content.toString('latin1')))
      problems.push(`${relative}: contains something shaped like a key`);
  }
  if (problems.length > 0) fail(`The staged files must not be shipped:\n  ${problems.join('\n  ')}`);
  console.log(`  ${files} files, ${(bytes / 1024 / 1024).toFixed(1)} MB, no keys or settings among them`);
}

/**
 * The version of the Electron that is installed, which is the one that gets packaged. It must
 * be the one package.json pins: an older one left in node_modules would ship unnoticed.
 */
function electronVersion() {
  const file = path.join(ROOT, 'node_modules', 'electron', 'package.json');
  if (!existsSync(file)) fail('Electron is not installed: run "npm ci" first.');
  const installed = JSON.parse(readFileSync(file, 'utf8')).version;
  const pinned = PKG.devDependencies?.electron;
  if (installed !== pinned) {
    fail(`Electron ${installed} is installed, but package.json pins ${pinned}: run "npm ci" first.`);
  }
  return installed;
}

const COPYRIGHT = 'Copyright (c) 2026 Tarjuman contributors';
const LICENCE_FILE = /^(licen[cs]e|copying|notice)([.-][a-z0-9-]+)*(\.(md|txt|markdown))?$/i;
/** Licence texts for packages that ship without one, from the projects themselves. */
const NOTICES = path.join(ROOT, 'packaging', 'notices');
const SUPPLIED = {
  '@ricky0123/vad-web': ['vad-web.txt'],
  'onnxruntime-web': ['onnxruntime.txt'],
  'onnxruntime-common': ['onnxruntime.txt'],
};
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
const ISC = `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;

/** Every package folder under a node_modules folder, nested ones included. */
function* packageFolders(modules) {
  if (!existsSync(modules)) return;
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const full = path.join(modules, entry.name);
    if (entry.name.startsWith('@')) {
      for (const scoped of readdirSync(full, { withFileTypes: true })) {
        if (scoped.isDirectory()) yield* withNested(path.join(full, scoped.name));
      }
    } else {
      yield* withNested(full);
    }
  }
}

function* withNested(folder) {
  if (existsSync(path.join(folder, 'package.json'))) yield folder;
  yield* packageFolders(path.join(folder, 'node_modules'));
}

/** The packages whose code the web page's bundle holds, read from its source maps. */
function webPackages() {
  const names = new Set();
  const assets = path.join(ROOT, 'dist', 'web');
  for (const file of filesUnder(assets)) {
    if (!file.endsWith('.js.map')) continue;
    for (const source of JSON.parse(readFileSync(file, 'utf8')).sources ?? []) {
      const at = source.lastIndexOf('node_modules/');
      if (at < 0) continue;
      const [first, second] = source.slice(at + 'node_modules/'.length).split('/');
      names.add(first.startsWith('@') ? `${first}/${second}` : first);
    }
  }
  // Fonts come in through the style sheets and the speech detection is copied as files
  // (vite.config.ts): neither shows in the scripts' maps.
  for (const file of filesUnder(path.join(ROOT, 'src', 'web'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/['"](@fontsource[^/'"]*\/[^/'"]+)/g))
      names.add(match[1]);
  }
  names.add('@ricky0123/vad-web');
  names.add('onnxruntime-web');
  return [...names].map((name) => path.join(ROOT, 'node_modules', ...name.split('/')));
}

function noticeOf(folder) {
  const pkg = JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8'));
  const licence = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? 'see the package');
  const texts = readdirSync(folder)
    .filter((name) => LICENCE_FILE.test(name) && statSync(path.join(folder, name)).isFile())
    .map((name) => readFileSync(path.join(folder, name), 'utf8').trim());
  for (const file of SUPPLIED[pkg.name] ?? [])
    texts.push(readFileSync(path.join(NOTICES, file), 'utf8').trim());
  if (texts.length === 0) {
    const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
    const holder = author ? author.replace(/\s*[<(].*$/, '') : `the authors of ${pkg.name}`;
    const template = { MIT, ISC }[licence];
    texts.push(
      template
        ? `${licence} License\n\nCopyright (c) ${holder}\n\n${template}`
        : `Licence: ${licence}. The package carries no licence text of its own.`,
    );
  }
  const home =
    typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? pkg.homepage ?? '');
  return {
    key: `${pkg.name}@${pkg.version}`,
    heading: `${pkg.name} ${pkg.version} (${licence})`,
    home,
    texts,
  };
}

/**
 * Tarjuman's own licence and the notices of everything it ships, next to Tarjuman.exe: the
 * MIT, ISC, BSD and OFL licences of the bundled packages and fonts ask for their text to
 * travel with the software. Electron's and Chromium's are already there (LICENSE and
 * LICENSES.chromium.html).
 */
function writeNotices(folder) {
  const seen = new Map();
  const add = (packageFolder) => {
    if (!existsSync(path.join(packageFolder, 'package.json'))) fail(`No package at ${packageFolder}.`);
    const notice = noticeOf(packageFolder);
    if (!seen.has(notice.key)) seen.set(notice.key, notice);
  };
  for (const packageFolder of packageFolders(path.join(STAGE, 'node_modules'))) add(packageFolder);
  for (const packageFolder of webPackages()) add(packageFolder);
  const line = '-'.repeat(72);
  const sections = [...seen.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((notice) =>
      [line, notice.heading, notice.home, line, '', ...notice.texts].filter((part) => part !== '').join('\n'),
    );
  const silero = readFileSync(path.join(NOTICES, 'silero-vad.txt'), 'utf8').trim();
  const text = [
    `Third-party software in Tarjuman ${PKG.version}`,
    '',
    'Tarjuman is free software under the MIT License (LICENSE.Tarjuman.txt in this folder).',
    'It includes the software listed below, each under its own licence. Electron and',
    'Chromium: LICENSE and LICENSES.chromium.html in this folder. The speech detection model',
    '(resources\\app.asar: dist/web/vad/silero_vad_v5.onnx) is the Silero VAD model:',
    '',
    silero,
    '',
    ...sections,
    '',
  ].join('\n');
  writeFileSync(path.join(folder, 'THIRD-PARTY-NOTICES.txt'), text.replace(/\r?\n/g, '\r\n'));
  writeFileSync(
    path.join(folder, 'LICENSE.Tarjuman.txt'),
    readFileSync(path.join(ROOT, 'LICENSE'), 'utf8').replace(/\r?\n/g, '\r\n'),
  );
  console.log(`  ${seen.size} packages, with the Silero VAD model, Electron and Chromium`);
}

async function packageApp() {
  const { packager } = await import('@electron/packager');
  const paths = await packager({
    dir: STAGE,
    out: PACKED,
    name: 'Tarjuman',
    platform: 'win32',
    arch: 'x64',
    electronVersion: electronVersion(),
    // One archive instead of thousands of loose files. Its packages are production packages
    // only (npm ci --omit=dev), so there is nothing to prune.
    asar: true,
    prune: false,
    icon: ICON,
    appVersion: PKG.version,
    // Otherwise the executable says "Copyright (C) 2015 GitHub, Inc.", Electron's own.
    appCopyright: COPYRIGHT,
    win32metadata: {
      CompanyName: 'Tarjuman contributors',
      FileDescription: 'Tarjuman, live voice interpreter',
      ProductName: 'Tarjuman',
    },
    // Next to the archive, where src/desktop/paths.ts looks for them.
    extraResource: [HELPER, ICON],
    overwrite: true,
    quiet: true,
  });
  if (paths.length !== 1) fail(`The packager made ${paths.length} folders, one was expected.`);
  return paths[0];
}

/**
 * The executable of the packaged app takes no orders from its environment: no node mode, no
 * NODE_OPTIONS, no inspector, and it loads its code from the archive only, and only while
 * the archive is the one it was built with.
 */
async function lockFuses(exe) {
  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');
  await flipFuses(exe, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  });
}

function killTree(child) {
  if (child.exitCode === null && child.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  }
}

async function get(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return { status: response.status, body: await response.text() };
  } catch {
    return null;
  }
}

/**
 * Starts the packaged app with offline fakes instead of providers and asks its server for
 * the page. That the page comes from the archive is the point: the engine reads dist/web
 * out of app.asar. Ends exactly the processes it started. Returns an error text, or null.
 */
async function startsAndServes(exe) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tarjuman-check-'));
  const env = {
    ...process.env,
    TARJUMAN_DESKTOP_HOME: home,
    TARJUMAN_MOCK: '1',
    DESKTOP_PORT: String(CHECK_PORT),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [], { cwd: home, env, stdio: 'ignore' });
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });
  child.on('error', () => {
    exited = true;
  });
  const base = `http://127.0.0.1:${CHECK_PORT}`;
  let problem = `Tarjuman did not answer within ${CHECK_TIMEOUT_MS / 1_000} seconds.`;
  try {
    const deadline = Date.now() + CHECK_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exited) {
        problem = 'Tarjuman.exe ended before it answered.';
        break;
      }
      const health = await get(`${base}/api/health`);
      if (health?.status === 200) {
        const answer = (() => {
          try {
            return JSON.parse(health.body);
          } catch {
            return null;
          }
        })();
        if (answer?.ok !== true || answer.app !== 'tarjuman') {
          problem = `/api/health answered ${health.body.slice(0, 200)}.`;
          break;
        }
        const page = await get(`${base}/`);
        if (page?.status === 200 && page.body.includes('Tarjuman')) {
          problem = '';
          break;
        }
        problem = `The page was not served from the archive (${page ? `status ${page.status}` : 'no answer'}).`;
        break;
      }
      await sleep(500);
    }
    if (problem) {
      const log = path.join(home, 'logs', 'tarjuman.log');
      if (existsSync(log)) {
        const tail = readFileSync(log, 'utf8').trimEnd().split(/\r?\n/).slice(-30).join('\n');
        problem += `\n\nEnd of ${log}:\n${tail}`;
      }
    }
  } finally {
    killTree(child);
    for (let i = 0; i < 20 && !exited; i++) await sleep(250);
    // Chromium's processes release their files a moment after the app is gone.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  return problem || null;
}

/**
 * Locks the fuses and starts the app once. A start that fails ends the build, whatever the
 * reason: an installer whose app does not start, or starts only without the check of its
 * archive, is not one to hand out.
 */
async function lockAndCheck(exe) {
  await lockFuses(exe);
  const problem = await startsAndServes(exe);
  if (problem) fail(`The packaged app does not start:\n${problem}`);
}

async function main() {
  checkPlatform();
  const iscc = options.has('--stage-only') ? null : findIscc();
  step('Checking the source');
  checkCommitted();

  if (!options.has('--skip-build')) {
    step('Building the app');
    run('npm', ['run', 'build'], { shell: true });
  }
  if (!existsSync(HELPER)) fail(`${HELPER} is missing: "npm run build" builds it.`);
  step(`Staging in ${STAGE}`);
  stageApp();
  step('Checking the staged files');
  checkStage();

  if (!iscc) {
    console.log(`\nStaged (no installer built): ${STAGE}\n`);
    return;
  }
  step('Drawing the icon');
  await stageIcon();
  step(`Packaging with Electron ${electronVersion()}`);
  const folder = await packageApp();
  step('Writing the licence notices');
  writeNotices(folder);
  step('Locking the fuses, then starting the packaged app once');
  await lockAndCheck(path.join(folder, 'Tarjuman.exe'));
  console.log('  it starts and serves its page from the archive, whose integrity it checks');

  step('Compiling the installer');
  mkdirSync(OUT, { recursive: true });
  run(iscc, [
    '/Q',
    `/DAppVersion=${PKG.version}`,
    `/DStagingDir=${folder}`,
    `/DOutputDir=${OUT}`,
    `/DLicenseFile=${path.join(ROOT, 'LICENSE')}`,
    `/DProjectUrl=${originUrl()}`,
    path.join(ROOT, 'packaging', 'tarjuman.iss'),
  ]);
  const installer = path.join(OUT, `Tarjuman-Setup-${PKG.version}.exe`);
  // The checksum the release lists, so that a download can be checked against it.
  const sha256 = createHash('sha256').update(readFileSync(installer)).digest('hex');
  console.log(`\nInstaller: ${installer} (${(statSync(installer).size / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`SHA-256:   ${sha256}\n`);
}

await main();
