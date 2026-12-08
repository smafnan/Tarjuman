import { EVERYTHING, pickCallProgram, type AudioApp } from '../../../../shared/desktop';
import type { SelectOption } from './devices';

/**
 * The choices for "which program plays the call" (desktop app): automatic first, then what
 * runs, then everything. A saved program that is not running stays listed, so that the field
 * never shows another program than the one that will be listened to.
 */
export function programOptions(apps: readonly AudioApp[], chosen: string): SelectOption[] {
  const automatic = pickCallProgram(apps);
  const options: SelectOption[] = [
    { value: '', label: automatic ? `Automatic · ${automatic.name}` : 'Automatic · the calling app' },
  ];
  const seen = new Set<string>(['', EVERYTHING]);
  for (const app of apps) {
    if (seen.has(app.exe)) continue;
    seen.add(app.exe);
    options.push({ value: app.exe, label: app.playing ? `${app.name} · playing now` : app.name });
  }
  if (!seen.has(chosen)) options.push({ value: chosen, label: `${chosen} · not running` });
  options.push({ value: EVERYTHING, label: 'Everything this computer plays' });
  return options;
}

/** What to say under the field, or null when the choice explains itself. */
export function programNote(
  apps: readonly AudioApp[],
  chosen: string,
  supported: boolean,
  problem?: string,
): string | null {
  if (problem) return problem;
  if (!supported) {
    return 'This Windows cannot listen to a single program (that needs Windows 10 version 2004 or newer). Choose "Audio device" instead.';
  }
  if (chosen === EVERYTHING) {
    return "Everything except Tarjuman's own voice: other sounds of the computer are interpreted too, and the call keeps its full volume.";
  }
  if (chosen === '') {
    return pickCallProgram(apps)
      ? null
      : 'No calling app is running yet. Tarjuman looks again when you press "Capture their audio".';
  }
  return apps.some((app) => app.exe === chosen)
    ? null
    : 'Start the program before you press "Capture their audio".';
}
