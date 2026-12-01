/*
 * What the setup guide and docs/CALL-APPS.md say about each calling app. Pure data.
 *
 * Only the paths marked `confirmed` were read on the vendor's own help page (November 2026).
 * Everything else is worded generally on purpose: an invented menu name is worse than none.
 */
import { CALL_APPS, type CallApp } from '../../state/types';

/** Where the app runs: a browser tab can be shared with its audio, a desktop program cannot. */
export type CallAppSurface = 'browser' | 'desktop' | 'either';

export interface ProcessingSwitch {
  /** The kind of processing, as the app names it where known. */
  name: string;
  /** What to set it to so the translated voice arrives whole. */
  setTo: string;
}

export interface CallAppInfo {
  id: CallApp;
  name: string;
  surface: CallAppSurface;
  /** Where the app's microphone and speaker are chosen. */
  devicePath: string;
  /** True when `devicePath` and the switches were confirmed on the vendor's help pages. */
  confirmed: boolean;
  /** Processing that damages a synthetic voice. */
  processing: readonly ProcessingSwitch[];
  /** One sentence that is true of this app and no other. */
  quirk: string;
}

const GENERAL_PATH = "In the app's audio settings (also in the meeting's microphone menu)";

export const CALL_APP_INFO: Readonly<Record<CallApp, CallAppInfo>> = {
  'teams-web': {
    id: 'teams-web',
    name: 'Microsoft Teams in the browser',
    surface: 'browser',
    devicePath:
      "Teams' own device settings, and separately the browser's site controls for teams.microsoft.com (the lock icon in the address bar, or chrome://settings/content/microphone)",
    confirmed: false,
    processing: [
      { name: 'Noise suppression', setTo: 'Low or Off' },
      {
        name: 'High fidelity music mode (in the meeting: arrow next to Mic, More audio settings)',
        setTo: 'On',
      },
    ],
    quirk:
      'Teams in the browser has its own microphone choice, separate from the desktop app: set it in the Teams tab itself.',
  },
  'teams-desktop': {
    id: 'teams-desktop',
    name: 'Microsoft Teams desktop app',
    surface: 'desktop',
    devicePath: 'Settings, then Devices; in a meeting, the arrow next to Mic',
    confirmed: false,
    processing: [
      { name: 'Noise suppression', setTo: 'Low or Off' },
      { name: 'Voice isolation', setTo: 'Off' },
      {
        name: 'High fidelity music mode (in the meeting: arrow next to Mic, More audio settings)',
        setTo: 'On',
      },
      { name: 'Automatically adjust mic sensitivity', setTo: 'Off' },
    ],
    quirk: 'High fidelity music mode is chosen per meeting and may be off again in the next one.',
  },
  meet: {
    id: 'meet',
    name: 'Google Meet',
    surface: 'browser',
    devicePath: 'More options, then Settings, then Audio (before joining: More options at the top right)',
    confirmed: true,
    processing: [{ name: 'Noise cancellation (Settings, Audio)', setTo: 'Off' }],
    quirk:
      'Meet already runs in a browser tab, so sharing that tab is the simplest way to let Tarjuman hear it.',
  },
  'zoom-desktop': {
    id: 'zoom-desktop',
    name: 'Zoom desktop app',
    surface: 'desktop',
    devicePath: 'Settings, then Audio: Microphone and Speaker',
    confirmed: false,
    processing: [
      { name: 'Background noise suppression', setTo: 'Low or Off' },
      {
        name: 'Original sound for musicians (enable it in the audio settings, switch it on in the meeting)',
        setTo: 'On',
      },
      { name: 'Automatically adjust microphone volume', setTo: 'Off' },
    ],
    quirk: 'Original sound has to be switched on again in every meeting.',
  },
  'zoom-web': {
    id: 'zoom-web',
    name: 'Zoom in the browser',
    surface: 'browser',
    devicePath: `${GENERAL_PATH}, and the browser's site controls for the Zoom page`,
    confirmed: false,
    processing: [{ name: 'Any noise suppression the page offers', setTo: 'Off or Low' }],
    quirk: 'The web client has fewer audio controls than the desktop app.',
  },
  webex: {
    id: 'webex',
    name: 'Cisco Webex',
    surface: 'either',
    devicePath: `${GENERAL_PATH}; Smart audio sits next to the microphone`,
    confirmed: true,
    processing: [
      {
        name: 'Smart audio',
        setTo:
          'Music mode (it keeps the original sound; Noise removal is the default and cuts synthetic speech)',
      },
    ],
    quirk: 'Smart audio is a per-user setting: it stays as you left it.',
  },
  slack: {
    id: 'slack',
    name: 'Slack huddles',
    surface: 'either',
    devicePath: `${GENERAL_PATH}, or in the huddle's own settings`,
    confirmed: false,
    processing: [{ name: 'Noise suppression, if the huddle offers it', setTo: 'Off' }],
    quirk:
      'A huddle has few audio controls: if the voice arrives chopped, use the second cable for what you hear and keep the microphone clean.',
  },
  discord: {
    id: 'discord',
    name: 'Discord',
    surface: 'either',
    devicePath: 'User Settings, then Voice & Video: Input Device and Output Device',
    confirmed: false,
    processing: [
      { name: 'Noise Suppression (Krisp or Standard)', setTo: 'None' },
      { name: 'Automatic Input Sensitivity', setTo: 'Off, with the slider low so syllables are not cut' },
      { name: 'Echo cancellation and automatic gain control, if shown', setTo: 'Off' },
    ],
    quirk: 'Use voice activity as the input mode, not push to talk.',
  },
  whatsapp: {
    id: 'whatsapp',
    name: 'WhatsApp',
    surface: 'desktop',
    devicePath: "In the app's settings or the call window's device menu",
    confirmed: false,
    processing: [
      {
        name: "The app's own voice processing",
        setTo: 'Cannot be switched off: keep the cable signal loud and clean',
      },
    ],
    quirk:
      'WhatsApp applies its own processing and offers no switch for it, so the translated voice may sound slightly thinner.',
  },
  other: {
    id: 'other',
    name: 'Another app',
    surface: 'either',
    devicePath: GENERAL_PATH,
    confirmed: false,
    processing: [
      {
        name: 'Noise suppression, voice isolation, echo cancellation, automatic volume',
        setTo: 'Off, or the app\'s "original sound" or "music" mode',
      },
    ],
    quirk: 'Every call app wants one microphone: choose the cable end, not your headset.',
  },
};

export function callAppInfo(id: CallApp): CallAppInfo {
  return CALL_APP_INFO[id];
}

export const CALL_APP_LIST: readonly CallAppInfo[] = CALL_APPS.map((id) => CALL_APP_INFO[id]);

export type HearingRoute = 'tab' | 'screen-or-cable';

/** How Tarjuman can hear the app: a browser tab shares its audio; a desktop program needs the whole screen or a cable. */
export function hearingRoutes(app: CallAppInfo): readonly HearingRoute[] {
  if (app.surface === 'browser') return ['tab'];
  if (app.surface === 'desktop') return ['screen-or-cable'];
  return ['tab', 'screen-or-cable'];
}

/** Names for the device pair on the platform; the guide shows the Windows pair and says macOS differs. */
export const CABLE_PLAYBACK = 'CABLE Input (VB-Audio Virtual Cable)';
export const CABLE_RECORDING = 'CABLE Output (VB-Audio Virtual Cable)';
