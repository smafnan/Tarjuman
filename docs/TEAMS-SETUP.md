# Using Tarjuman in a Microsoft Teams call

Tarjuman runs next to Teams on your computer. Two things have to be connected:

| Direction      | From                        | To                                                  |
| -------------- | --------------------------- | --------------------------------------------------- |
| **You speak**  | your microphone → Tarjuman  | a _virtual cable_ that Teams uses as its microphone |
| **They speak** | the call's audio → Tarjuman | your headphones                                     |

The same steps are in the app under **Setup guide**, with live checks and test buttons.
For Zoom, Google Meet, Webex, Slack, Discord, WhatsApp and other apps see
[CALL-APPS.md](CALL-APPS.md); this page is the detailed Teams walk-through.

![The setup guide in the app](images/setup-guide.png)

Tarjuman comes in two forms, and each step below says which one it is for:

- **The desktop app** (Windows): installed with one setup file, in a window of its own. It
  hears the Teams desktop app on an output of its own, with nothing to share. See
  [the README](../README.md#windows-the-desktop-app) for installing it.
- **The browser version** (any system): a page in **Chrome** (version 141 or newer is best)
  or Edge, started with `npm start`.

Wear **headphones**.

---

## 1. Install a virtual audio cable

A virtual cable is a pretend sound device with two ends: what one program plays into it,
another program can record from it.

The setup file of the desktop app offers to download and install VB-CABLE when none is found
(Windows asks for administrator approval, and needs a restart afterwards). The steps below
are for installing it yourself, and for macOS and Linux.

### Windows

1. Download **VB-CABLE** from <https://vb-audio.com/Cable/>, unzip it, right-click
   `VBCABLE_Setup_x64.exe` → _Run as administrator_ → _Install Driver_.
2. Restart the computer.
3. You now have a playback device **CABLE Input (VB-Audio Virtual Cable)** and a recording
   device **CABLE Output (VB-Audio Virtual Cable)**.

VB-CABLE is donationware. Its licence asks companies and other organisations to pay what
they consider fair; nothing in the software enforces it.

Windows may switch your default speaker to the cable after installation. If you suddenly
hear nothing, set your headphones as the default output again (Settings → System → Sound).
If you leave the cable as the default output, choose your headphones explicitly under
**Translated voice plays on** (see step 3), or you will not hear the translation.

### macOS

```bash
brew install blackhole-2ch
```

(or the installer from <https://existential.audio/blackhole/>). The device is called
**BlackHole 2ch** and is both the playback and the recording end. BlackHole is free.

### Linux (PipeWire or PulseAudio)

Chrome does not list "monitor" sources, so each cable is a null sink plus a remap source:

```bash
pactl load-module module-null-sink sink_name=tarjuman_mic sink_properties=device.description=Tarjuman-Mic
pactl load-module module-remap-source master=tarjuman_mic.monitor source_name=tarjuman_mic_src source_properties=device.description=Tarjuman-Mic-Source
```

Tarjuman plays into **Tarjuman-Mic**; Teams uses **Tarjuman-Mic-Source** as its microphone.
The modules disappear on reboot unless you add them to your PipeWire/PulseAudio configuration.

### Check

Open the setup guide in the app. Step 1 lists the virtual devices it found. If device
names are hidden, press **Show device names** and allow microphone access.

The device lists named below, the voice and the Advanced options of each direction are in
a side sheet: press **Devices and voice** in _You speak_ or _They speak_ at the top of the
window. The sheet shows the live level of that direction, so you can see a microphone
react while you choose it.

---

## 2. Send your translated voice into Teams

**In Tarjuman** (_You speak_ → **Devices and voice**):

- **Microphone**: your real microphone or headset, chosen by name (for example "Microphone
  (Logitech USB Headset H540)"), not "System default". When the cable becomes the default
  input, "System default" turns into the cable and Tarjuman hears its own translation.
- **Translated voice goes to**: the cable's playback end, i.e. _CABLE Input_, _BlackHole 2ch_
  or _Tarjuman-Mic_. A green "virtual cable" badge appears. As long as it is not a cable,
  _You speak_ says that Teams only hears the translation through a virtual cable, with a
  button that selects the cable once one is installed.

**In Teams** → _Settings and more (…)_ → _Settings_ → _Devices_. Teams in the browser has
its own microphone setting, separate from the desktop app's: set the cable in the Teams tab
you use (and allow the microphone for teams.microsoft.com in Chrome's site controls), even if
the desktop app is already set up.

The rule: Tarjuman plays into _CABLE Input_, Teams listens to _CABLE Output_. In the desktop
app, the translated voice is sent to the cable by itself the first time one is found, and a
notice says so; only Teams' side is left to set.

- **Microphone**: the cable's recording end, i.e. _CABLE Output_, _BlackHole 2ch_ or
  _Tarjuman-Mic-Source_.
- **Noise suppression**: _Low_ or _Off_.
- **Voice isolation**: off. It keeps only your enrolled voice and removes a synthetic one.
- **Automatically adjust mic sensitivity**: off.

**Test it.** In the setup guide press **Play a test phrase** under step 2 while Teams shows
its microphone level (_Make a test call_ is ideal). The level must move, and the test call
must play the phrase back.

From now on the people in the call hear the German voice instead of your own. If you want
them to hear you quietly underneath, as with a human interpreter, raise
_Devices and voice → Advanced → Let them hear my own voice underneath_ to about 10–15 %.

To check what the others hear, raise _Advanced → Hear my translation in my headphones_ in
the same sheet.
It is at 0 % by default, so you do not hear your own translation.

---

## 3. Let Tarjuman hear the other side

Pick the option that matches how you run Teams and Tarjuman.

### Desktop app: the Teams desktop app, heard on an output of its own

Windows does not hand over the sound of a Teams call by program: in Teams calls, listening to
Teams, and even to everything this computer plays, heard nothing of the call, while the
output Teams played on carried it. So Teams plays the call on an output you do not otherwise
use, and Tarjuman listens to that output. Tarjuman finds that output by itself; the one step
on every computer is Teams' own _Speaker_ setting.

1. **In Teams** (Settings → Devices):
   - _Microphone_ = **CABLE Output**. Noise suppression and voice isolation as in step 2.
   - _Speaker_ = an output nobody hears: best the sound output of a monitor without speakers.
     Not your headset, and not a CABLE device. Do not mute it and do not turn it all the way
     down: Teams then plays the call there as silence (measured).
   - _Secondary ringer_ = your headset, so that you hear calls ring.
2. **In Tarjuman** nothing has to be chosen: under _They speak_ → **Devices and voice**,
   _Listen to_ is **A program** and _Program that plays the call_ is **Automatic** (both the
   defaults of the desktop app). Automatic listens to the output Teams plays the call on, and
   finds it as soon as the call starts. _Translated voice plays on_ is your headset (System
   default, when the headset is the Windows default). Instead of Automatic you can also choose
   **What plays on** the output you chose in Teams.
3. Press **Capture their audio**, before or after you join the call. There is nothing to share.

Tarjuman never listens on the output the translated voice plays on: there it would hear
itself. If Teams plays the call there (its _Speaker_ is still your headset), Tarjuman says so
and waits until Teams plays on another output.

Tarjuman plays the call to you quietly under the translation (_Advanced → Original voice
volume_; with _Speak their words to me_ off, at full volume). An output with loudspeakers,
such as a laptop's own, plays the call aloud in the room, where your microphone may pick it
up; it also often has sound enhancements that change the sound before Tarjuman hears it.
Prefer an output nothing is connected to.

The captions can float above the call: _Float captions_ opens a small window that stays on
top of other windows.

The options below are for the browser version.

### A. Browser version: Teams in a browser tab (simplest, works on every system)

1. Join the meeting at <https://teams.microsoft.com> in a Chrome tab.
2. In Tarjuman, _They speak_ → **Devices and voice** → _Listen to_ should be **Browser tab
   or screen** (the default). Press **Capture their audio**.
3. In Chrome's dialog choose the **Chrome Tab** with Teams and make sure
   **Also share tab audio** is ticked. Press _Share_.

Only audio is used; nothing is recorded or sent as video. A tab contains only the other
participants' voices, so there is no risk of Tarjuman hearing itself.

The captured tab goes silent (_They speak → Devices and voice → Advanced → Mute the captured
tab itself_, on by default), and Tarjuman replays the original German quietly under the Urdu
voice (_Original voice volume_, 10 % by default), lower still while the translation is
spoken. You then hear the call only through Tarjuman. Switch the mute off to hear the Teams
tab directly; it takes effect the next time you capture.

### B. Browser version: Teams desktop app on Windows

1. Press **Capture their audio**.
2. Choose **Entire screen** and tick **Also share system audio**.

Everything your computer plays is now heard by Tarjuman. On Windows 11 with a current
Chrome, Tarjuman's own voice is left out automatically. On older systems it is not, and
Tarjuman pauses listening while its translation plays (you will see "Paused while the
translation plays"). Keep notification sounds and music off.

This option is not available on Linux, and on macOS only from version 14.2.

### C. Browser version: a second virtual cable (most reliable on any system)

1. Install a second cable (Windows: _VB-Audio Hi-Fi Cable_ or _VB-CABLE A+B_; macOS:
   `brew install blackhole-16ch`; Linux: a second null sink with remap source).
2. In Teams → Settings → Devices set **Speaker** to that second cable. Never use the same
   cable for the microphone and the speaker.
3. In Tarjuman (_They speak_ → **Devices and voice**) choose **Audio device** and select the
   second cable's recording end.
4. Set _Advanced → Original voice volume_ in the same sheet to taste. Because the call no longer reaches your
   headphones directly, Tarjuman replays it for you underneath the translation.

No sharing dialog, nothing to re-approve at every call, and no way for sounds to mix.

### Then

- **Translated voice plays on**: your headphones. Choose them from the list explicitly
  whenever the Windows default output is the cable, because the default device is then the
  cable and you would hear nothing.
- _Advanced → Lower the original while the translation plays_ (on by default) turns the
  original voice down while the translation is spoken, so you can follow it.
- Press **Play a test phrase** under step 3 of the setup guide: you should hear it there.
- _Settings → Audio → Use the browser's voice if the server voice fails_ (on by default)
  lets your browser speak the translation when the voice service does not answer. The
  browser's voice always plays on the default speakers, so it helps only for what you hear;
  it cannot reach the virtual microphone.

---

## 4. During the call

- Press **Start microphone** and **Capture their audio**. Both stay on for the whole call.
- Speak a sentence, pause briefly. The conversation shows your words, the German
  translation and English; the small number beside it is the delay until the voice started.
  In a wide window each language has its own column (German, English, Urdu), in the same
  place whoever spoke, so you can read the whole call in Urdu down the right-hand column.
- If translated speech piles up ("x s of speech queued"), press **Skip** to jump to now.
- **Push-to-talk** (_You speak_ → **Devices and voice** → Advanced): hold **Space** to talk. It works only
  while the Tarjuman window has focus. Holding Space while Teams is in front goes to Teams,
  so click the Tarjuman window first. The status text says "Hold Space to talk while this
  window is focused".
- Type in the box at the bottom when a name or number must be exact.
- **New topic** clears the conversation memory when the subject changes completely.
- **Export** saves the transcript as Markdown, text or JSON: instant meeting notes.

Keep the Tarjuman window open (it may be behind Teams, but do not minimise it or close
the tab), and choose _Allow while visiting the site_ when Chrome asks about the microphone.
In the desktop app the window may stay behind Teams; closing it asks first while a call is
being interpreted, and quitting ends the interpretation.

---

## If something does not work

| Symptom                                                                           | Cause and fix                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tarjuman hears the call in Chrome, but the others hear nothing                    | Teams in the browser has its own microphone setting. Choose _CABLE Output_ in the Teams tab and allow the microphone for the site in Chrome.                                                                                                                               |
| Tarjuman hears its own translation instead of the others                          | Tarjuman's microphone is "System default", which became the cable. Choose your real microphone by name under _You speak_ → Devices and voice.                                                                                                                              |
| The Teams microphone level does not move during the test phrase                   | "Translated voice goes to" is not the cable, or the Teams microphone is not the cable's other end. On Windows the pair is _CABLE Input_ (Tarjuman) ↔ _CABLE Output_ (Teams).                                                                                               |
| The others hear a chopped or robotic voice                                        | Teams noise suppression or voice isolation. Set them to Low/Off as above.                                                                                                                                                                                                  |
| The others hear the translation twice or with echo                                | Your real microphone is still selected in Teams, or you use loudspeakers. Select the cable in Teams and wear headphones.                                                                                                                                                   |
| "Nothing to listen to: the share did not include audio"                           | The audio box in the sharing dialog was not ticked. Capture again.                                                                                                                                                                                                         |
| Tarjuman translates its own Urdu voice back into German                           | The translated voice reaches your microphone. Wear headphones, or switch off _Settings → Audio → I am using headphones_.                                                                                                                                                   |
| German and Urdu voices overlap                                                    | Check that _Mute the captured tab itself_ is on (option A; capture again after switching it), lower _Original voice volume_, or use option C.                                                                                                                              |
| No device names in the lists                                                      | Press _Show device names_ and allow the microphone.                                                                                                                                                                                                                        |
| It stops when I switch to the Teams window                                        | The Tarjuman window was minimised, or the tab was discarded. Keep it open in its own window.                                                                                                                                                                               |
| "Translated speech cannot be played: the audio device stopped."                   | The device behind "Translated voice plays on" or "Translated voice goes to" was unplugged or switched off (a headset, for example). Connect it again, or choose another one, and press **Resume audio** in the banner.                                                     |
| Where are the device, voice and Advanced controls?                                | In a side sheet: press **Devices and voice** in _You speak_ or _They speak_ at the top of the window.                                                                                                                                                                      |
| Holding Space does nothing for push-to-talk                                       | Space works only while the Tarjuman window has focus. Click the Tarjuman window first; with Teams in front the key goes to Teams.                                                                                                                                          |
| You hear no translation of what the others say                                    | If the Windows default output is the cable, the translation goes there. Set **Translated voice plays on** to your headphones.                                                                                                                                              |
| After a Windows update the cable is gone                                          | Reinstall VB-CABLE as administrator and restart.                                                                                                                                                                                                                           |
| Desktop app: "No calling app is running" or "Microsoft Teams is not running"      | Start Teams, join the call, then press **Capture their audio** again.                                                                                                                                                                                                      |
| Desktop app: "Microsoft Teams plays the call on … where you hear the translation" | Teams' _Speaker_ is your headset. Set it to an output nobody hears (Teams → Settings → Devices); Tarjuman moves there by itself.                                                                                                                                           |
| Desktop app: Teams says its speaker is muted, and Tarjuman hears nothing          | The output Teams plays on is muted or turned all the way down, and Teams then plays the call as silence. Unmute it and turn it up: Settings → System → Sound → the output → Volume. (Tarjuman 2.2.0 test builds muted it themselves.)                                      |
| Desktop app: nothing is heard although the call talks                             | With **What plays on** chosen: Teams' _Speaker_ (Settings → Devices) is not that output. Both must name the same output, or choose **Automatic**.                                                                                                                          |
| Desktop app: others hear nothing                                                  | Teams' microphone is not _CABLE Output_ (Settings → Devices), or Tarjuman's "Translated voice goes to" is not _CABLE Input_.                                                                                                                                               |
| Others hear the translation repeated, again and again                             | A device near your microphone plays the call aloud, such as a phone or a second computer in the same room. Your microphone hears the translation and it is translated again. Everyone in the call wears headphones; to test alone, keep the second device in another room. |
