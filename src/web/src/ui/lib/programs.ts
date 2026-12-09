import {
  EVERYTHING,
  HEARD_ONLY_ON_AN_OUTPUT,
  outputOfTarget,
  outputTarget,
  pickCallProgram,
  speakerAdvice,
  type AudioApp,
} from '../../../../shared/desktop';
import type { AudioDevice } from '../../state/types';
import type { SelectOption } from './devices';

/**
 * The choices for "which program plays the call" (desktop app): automatic first, then what
 * runs, then the outputs a calling app can be told to play the call on, then everything. A
 * saved choice that is not there stays listed, so that the field never shows another source
 * than the one that will be listened to.
 *
 * An output is offered unless it is a virtual cable (which carries the translation into the
 * call) or the one the translated voice plays on (`ownOutput`): listening to that one would
 * be listening to the translation.
 */
export function programOptions(
  apps: readonly AudioApp[],
  chosen: string,
  outputs: readonly AudioDevice[] = [],
  ownOutput?: string,
): SelectOption[] {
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
  for (const output of outputs) {
    if (output.virtual || output.label === '' || output.label === ownOutput) continue;
    const value = outputTarget(output.label);
    if (seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: `What plays on ${output.label}` });
  }
  if (!seen.has(chosen)) {
    const output = outputOfTarget(chosen);
    options.push({
      value: chosen,
      label: output === null ? `${chosen} · not running` : `What plays on ${output} · not available`,
    });
  }
  options.push({ value: EVERYTHING, label: 'Everything this computer plays' });
  return options;
}

/**
 * The calling app the choice listens to on the output it plays on (the Teams app), by the
 * name people know it by; null for any other choice.
 */
export function followedProgram(apps: readonly AudioApp[], chosen: string): string | null {
  if (chosen === '') {
    const automatic = pickCallProgram(apps);
    return automatic && HEARD_ONLY_ON_AN_OUTPUT.has(automatic.exe) ? automatic.name : null;
  }
  if (!HEARD_ONLY_ON_AN_OUTPUT.has(chosen)) return null;
  return apps.find((app) => app.exe === chosen)?.name ?? 'Microsoft Teams';
}

/** Whether the note under the field is a warning: as chosen, Tarjuman would hear its own voice. */
export function programWarns(chosen: string, ownOutput?: string): boolean {
  const output = outputOfTarget(chosen);
  return output !== null && output === ownOutput;
}

/** What to say under the field, or null when the choice explains itself. */
export function programNote(
  apps: readonly AudioApp[],
  chosen: string,
  supported: boolean,
  problem?: string,
  ownOutput?: string,
): string | null {
  if (problem) return problem;
  const output = outputOfTarget(chosen);
  if (output !== null) {
    if (output === ownOutput) {
      return `The translated voice plays on ${output} too, and Tarjuman would hear it. Choose another output for the translated voice below.`;
    }
    return (
      `Tarjuman listens to everything that plays on ${output}: you hear the call through ` +
      'Tarjuman, under the translation. In Teams, set Speaker (Settings → Devices) to ' +
      `${output}. Nobody should hear that output, and it must not be muted or turned all the ` +
      'way down: Teams then plays the call as silence.'
    );
  }
  if (!supported) {
    return 'This Windows cannot listen to a single program (that needs Windows 10 version 2004 or newer). Choose "Audio device" instead.';
  }
  const followed = followedProgram(apps, chosen);
  if (followed !== null) {
    return (
      `Tarjuman listens to the output ${followed} plays the call on: you hear the call through ` +
      `Tarjuman, under the translation. ${speakerAdvice(followed)}`
    );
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
