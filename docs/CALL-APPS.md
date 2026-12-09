# Using Tarjuman in any calling app

Tarjuman works the same way with every calling app. Only the names of the settings differ.
The setup guide in the app (**Setup guide**, first question "Which app is the call in?")
shows the same content for your app, with live checks and test buttons.

Tarjuman comes in two forms, and this page says which one a step is for:

- **The desktop app** (Windows): its own window, installed with one setup file. It listens to
  the calling program itself.
- **The browser version** (any system): a page in Chrome or Edge, started with `npm start`.
  It hears the call through a shared tab or screen, or a second virtual cable.

Two connections have to exist:

| Direction      | From                        | To                                                       |
| -------------- | --------------------------- | -------------------------------------------------------- |
| **You speak**  | your microphone → Tarjuman  | a virtual cable that the call app uses as its microphone |
| **They speak** | the call's sound → Tarjuman | your headphones                                          |

**The rule in one line: Tarjuman plays into CABLE Input. The call app listens to CABLE Output.**

Example device names on Windows: your microphone "Microphone (Logitech USB Headset H540)",
the cable's ends "CABLE Input (VB-Audio Virtual Cable)" and "CABLE Output (VB-Audio Virtual
Cable)". On macOS the cable (BlackHole 2ch) has one name for both ends. Install the cable as in
[TEAMS-SETUP.md](TEAMS-SETUP.md#1-install-a-virtual-audio-cable) and never make it the Windows
default output.

## What to set where

| App                  | Runs in            | Tarjuman: microphone                 | Tarjuman: translated voice goes to | App: microphone | Switch off or change in the app                                                              | How the browser version hears the app                        |
| -------------------- | ------------------ | ------------------------------------ | ---------------------------------- | --------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Teams in the browser | browser tab        | your real microphone, chosen by name | CABLE Input                        | CABLE Output    | Noise suppression Low/Off; High fidelity music mode on                                       | share the tab with "Also share tab audio"                    |
| Teams desktop app    | desktop program    | same                                 | CABLE Input                        | CABLE Output    | Noise suppression Low/Off; Voice isolation off; automatic mic sensitivity off; music mode on | share the entire screen with system audio, or a second cable |
| Google Meet          | browser tab        | same                                 | CABLE Input                        | CABLE Output    | Noise cancellation off                                                                       | share the tab with "Also share tab audio"                    |
| Zoom desktop app     | desktop program    | same                                 | CABLE Input                        | CABLE Output    | Background noise suppression Low/Off; Original sound on; automatic volume off                | entire screen with system audio, or a second cable           |
| Zoom in the browser  | browser tab        | same                                 | CABLE Input                        | CABLE Output    | any noise suppression the page offers                                                        | share the tab                                                |
| Webex                | desktop or browser | same                                 | CABLE Input                        | CABLE Output    | Smart audio: Music mode                                                                      | tab if in a browser, otherwise screen or second cable        |
| Slack huddles        | desktop or browser | same                                 | CABLE Input                        | CABLE Output    | noise suppression off, if offered                                                            | as Webex                                                     |
| Discord              | desktop or browser | same                                 | CABLE Input                        | CABLE Output    | Noise Suppression None; Automatic Input Sensitivity off                                      | as Webex                                                     |
| WhatsApp             | desktop program    | same                                 | CABLE Input                        | CABLE Output    | its own processing cannot be switched off                                                    | entire screen with system audio, or a second cable           |
| Another app          | either             | same                                 | CABLE Input                        | CABLE Output    | noise suppression, voice isolation, echo cancellation, automatic volume                      | tab if it is in a browser, otherwise as above                |

Why "chosen by name": in Tarjuman, _You speak_ → **Devices and voice** → **Microphone** must be
your real microphone, not "System default". When the cable becomes the default input of
Windows or Chrome, "System default" turns into the cable and Tarjuman hears its own
translation instead of you.

## How Tarjuman hears the call

- **Desktop app, any calling program on Windows**: nothing to share and no second cable.
  Under _They speak_ → **Devices and voice**, _Listen to_ is **A program** (the default in the
  desktop app) and _Program that plays the call_ is **Automatic**: the first known calling app
  that runs (Teams, Zoom, Webex, Slack, Discord, WhatsApp, Skype, Telegram, Signal). Press
  **Capture their audio**. To use another program, choose it by name. For a call in a
  browser, choose the browser, which is listed while it plays sound; Tarjuman then hears
  everything that browser plays. **Everything this computer plays** is the last resort. It
  hears every sound except Tarjuman's own voice. This needs Windows 10 version 2004 or newer.
  While it listens, Tarjuman turns the program down in the Windows volume mixer (10 % by
  default, _Advanced → Volume of the call itself_) so that it does not talk over the
  translation, and gives it its volume back as soon as it falls silent and when you stop. What Tarjuman hears keeps its full
  level.
- **Browser version, app in a browser tab** (Meet, Teams or Zoom in the browser, and the web versions of the
  others): press **Capture their audio**, choose the tab and tick **Also share tab audio**.
- **Browser version, app as a desktop program**: either press **Capture their audio**, choose **Entire screen**
  and tick **Also share system audio** (the box is at the bottom of Chrome's dialog; works on
  Windows, and on macOS 14.2 or newer), or, most dependable, set the app's speaker to a second
  virtual cable and select its recording end under **Audio device** in _They speak_.
- Live mode on the listening side needs the tab, the second cable, or Windows 11 with a
  current Chrome, which leaves Tarjuman's own voice out of the shared sound.

## Per app

Menu paths marked (confirmed) were read on the vendor's help pages in November 2026. Where
they are not marked, the guide words them generally: look for the same settings under their
own names in your version.

### Microsoft Teams

Desktop: Settings → Devices (Microphone: **CABLE Output**); Teams in the browser has its own microphone setting, separate
from the desktop app: set it in the Teams tab, and check Chrome's site controls for
teams.microsoft.com. In a meeting, the arrow next to **Mic** → **More audio settings** →
**High fidelity music mode** (confirmed) lets you turn off echo cancellation, noise
suppression and gain control; it is chosen per meeting. Details: [TEAMS-SETUP.md](TEAMS-SETUP.md).

With the Tarjuman desktop app, the Teams desktop app is heard on an output of its own:
Windows does not hand over a Teams call by program (measured in Teams calls). Teams side:
Settings → Devices → Microphone = **CABLE Output**, Speaker = an output nobody hears (the
sound output of a monitor without speakers; not muted and not turned all the way down, or
Teams plays the call as silence), Secondary ringer = your headset. Tarjuman side: nothing to
choose, **Automatic** finds the output Teams plays the call on (or choose **What plays on**
that output), and plays you the call under the translation. Details:
[TEAMS-SETUP.md](TEAMS-SETUP.md).

### Zoom

Desktop: Settings → Audio, microphone and speaker. Set background noise suppression to Low or
Off, enable **Original sound for musicians** and switch it on in every meeting, and turn
automatic microphone volume off. The web client has fewer controls.

### Google Meet

More options → Settings → Audio → **Noise cancellation** off (confirmed; before joining, More
options is at the top right). Meet is a browser tab, so share the tab.

### Webex

**Smart audio** to **Music mode** (confirmed: the options are Noise removal, the default,
Optimize for my voice, Optimize for all voices, and Music mode, which preserves the original
sound). The path to it is not confirmed; look in the audio settings of the app or the call.

### Slack, Discord, WhatsApp

Slack huddles offer few audio controls: look in the huddle's settings. Discord: User Settings
→ Voice & Video, Input Device and Output Device; Noise Suppression None; Automatic Input
Sensitivity off, with the slider low. WhatsApp applies its own processing and has no switch
for it: expect a slightly thinner voice.

### Another app

Choose the cable's recording end as the microphone, switch off every automatic processing, or
choose the app's "original sound" or "music" mode.

## If something does not work

| What you see                                                                                                       | Cause and fix                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser version: in the Teams desktop app the others hear the German voice, but Tarjuman hears nothing of the call | The screen share had no system audio. Capture again, choose **Entire screen** and tick **Also share system audio** at the bottom of Chrome's dialog. Or use a second cable as the app's speaker.                                             |
| In Teams in Chrome Tarjuman hears the call, but the others hear nothing                                            | Teams in the browser has its own microphone setting, separate from the desktop app's. Choose "CABLE Output" there, and allow the microphone for teams.microsoft.com in Chrome's site controls.                                               |
| After choosing the cable in Teams, Tarjuman hears its own translation instead of them                              | Tarjuman's microphone was "System default", which became the cable. Choose your real microphone by name (for example "Microphone (Logitech USB Headset H540)") under _You speak_ → **Devices and voice**. The guide warns when this happens. |
| The others hear a chopped or robotic voice                                                                         | Noise suppression, voice isolation or automatic volume in the app. Switch them off as in the table.                                                                                                                                          |
| The app's microphone level does not move during **Play a test phrase**                                             | "Translated voice goes to" is not CABLE Input, or the app's microphone is not CABLE Output.                                                                                                                                                  |
| You hear nothing of the translation                                                                                | The Windows default output is the cable. Set it back to your headphones, and choose them under **Translated voice plays on**.                                                                                                                |
| "Nothing to listen to: the share did not include audio"                                                            | The audio box in the sharing dialog was not ticked. Capture again.                                                                                                                                                                           |
| Desktop app: "No calling app is running" or "<Program> is not running"                                             | Start it, then press **Capture their audio** again. With "Automatic", Tarjuman picks the first known calling app that runs; for another program, choose it by name.                                                                          |
| Desktop app: "<Program> is muted in the Windows volume mixer"                                                      | A muted program plays nothing that anyone, Tarjuman included, can listen to. Unmute it in the volume mixer (right-click the loudspeaker in the taskbar → Open volume mixer). Tarjuman turns the program down, never mutes it.                |
| Desktop app: the call sounds quiet after Tarjuman was closed by force                                              | Tarjuman had turned the program down and could not give the volume back. Open Tarjuman once (it gives the volume back at its start), or raise the program in the Windows volume mixer.                                                       |
| Desktop app: nothing is heard although the call talks                                                              | "Automatic" may have picked another calling app that runs. Choose the program by name under _They speak_ → Devices and voice, or **Everything this computer plays**.                                                                         |
| Desktop app: "Listening to a program needs Windows 10 (version 2004) or newer"                                     | This Windows cannot hand over one program's sound. Choose **Audio device** and set the app's speaker to a second virtual cable, as in the browser version.                                                                                   |
