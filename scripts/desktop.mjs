/**
 * npm run desktop: the desktop app, started from the project (the build comes first).
 *
 *   --mock   every provider replaced by an offline fake, as with "npm run start:mock"
 *
 * A script rather than "NAME=value electron .", which only works in a POSIX shell.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import electron from 'electron';

const ROOT = path.resolve(import.meta.dirname, '..');

if (!existsSync(path.join(ROOT, 'dist', 'desktop', 'main.js'))) {
  console.error('The desktop app has not been built yet. Run "npm run build" first, then try again.');
  process.exit(1);
}

const env = { ...process.env };
if (process.argv.includes('--mock')) env.TARJUMAN_MOCK = '1';

// The package "electron" exports the path of its program.
const child = spawn(electron, ['.'], { cwd: ROOT, env, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
