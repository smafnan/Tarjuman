# Tarjuman · ترجمان

[![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6)](#windows-the-desktop-app)
[![Browser version: Chrome and Edge](https://img.shields.io/badge/browser-Chrome%20%7C%20Edge-4285F4)](#from-the-source-any-system)
[![Urdu, German, English](https://img.shields.io/badge/languages-Urdu%20%C2%B7%20German%20%C2%B7%20English-6E7781)](#languages)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-2EA44F)](LICENSE)

**A live voice interpreter for calls.** You speak Urdu, the other side hears German. They
speak German, you hear Urdu. Everything is also shown as captions, with English alongside.
All six directions between Urdu, German and English work, and it works next to any calling
app: Microsoft Teams, Zoom, Google Meet, Webex, Slack, Discord, WhatsApp or another. It runs
on free tiers; nothing to pay for a proof of concept.

**[Download for Windows](../../releases/latest)** · [Installation guide](docs/INSTALL.md) ·
[Quick start](#quick-start) · [A whole office in one meeting](#a-whole-office-in-one-meeting) ·
[How it works](#how-it-works) · [Troubleshooting](#troubleshooting)

![Tarjuman during a meeting: each sentence in German, English and Urdu, with the colleagues from the room shown by name](docs/images/interface.png)

## Features

- **Two directions at once.** Your microphone is interpreted into a virtual microphone
  that the calling app listens to; the call's audio is interpreted into your headphones.
- **Two engines per side.** _Live_ speaks while the other person is still talking, about
  three seconds behind them, and is less exact. _Sentence_ interprets each sentence after
  it has ended and is the most exact. You choose per side; see
  [Choosing the engine](#choosing-the-engine).
- **Accuracy first in sentence mode.** Urdu is heard by a multimodal model that transcribes
  and translates in one step, checked against a second recognizer, with the conversation so
  far, a glossary of your names and terms, and the right form of address ("Sie" / "آپ").
- **A whole office in one meeting.** Colleagues who each run Tarjuman join a room. Their apps
  pass each other the original sentence, so everyone gets one translation from the original
  into their own language, under the speaker's name. Each person chooses what they speak, what
  the call hears them in, and what they hear. See
  [A whole office in one meeting](#a-whole-office-in-one-meeting).
- **Built for free tiers.** Every step has several providers behind an automatic fallback
  chain, so a rate limit on one does not interrupt the call. When the live engine stalls,
  the sentence engine speaks instead, without anything to switch.
- **Only the people who want it need it.** It runs on your computer next to the calling app.
  The other participants install nothing.
- **A Windows app or a browser page.** On Windows it installs as an app that listens to the
  calling program itself (the Teams desktop app, Zoom and others), with no screen share and
  no second cable. Everywhere else, and on Windows if you prefer, it runs as a page in Chrome
  or Edge.

> **Status: proof of concept.** The pipeline, the browser audio engine, the interface and the
> built Windows app are covered by automated tests, including a real browser listening to
> recorded speech. Tarjuman has been used in real Microsoft Teams calls, with Teams in Chrome
> and with the Teams desktop app. The live engine and the recognizers were measured against
> the real services on recorded speech (see [What was measured](#what-was-measured)). Not
> tried yet: a real call in each of the other calling apps, and a real meeting of several
> people in a room. Run `npm run doctor` after adding your keys: it tests every provider,
> including the live model, and tells you exactly what works. See
> [What has and has not been verified](#what-has-and-has-not-been-verified).

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/room.png" alt="The Room dialog: your name, the room's name, and the colleagues in it with the language each speaks">
      <p><b>Rooms.</b> Colleagues type the same room name. The dialog lists who is in the room,
      the language each of them speaks, and whether they are in the call.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/languages.png" alt="Settings, Languages and style: I speak, the call hears me in, they speak, I hear them in">
      <p><b>Your own languages.</b> What you speak, what the call hears you in, what the others
      speak and what you hear them in, and for each side whether it is interpreted live or
      sentence by sentence.</p>
    </td>
  </tr>
</table>

## Quick start

### Windows: the desktop app

**[Download `Tarjuman-Setup-<version>.exe`](../../releases/latest)** from the latest release.
It is one file that holds everything: no Node.js, no browser and no administrator rights are
needed. Each release lists the file's SHA-256 checksum. You can also build the file from this
repository with `npm run package` (see [Windows installer](#windows-installer)); it is then
in `release\`.

**Step by step, for anyone installing it for the first time:** [docs/INSTALL.md](docs/INSTALL.md)
covers everything Tarjuman needs: the setup, the VB-CABLE virtual cable (installed by the setup,
or by hand), the free keys, the Teams settings and joining a room with colleagues.

Run it and start Tarjuman from the Start menu or the desktop. It opens in its own window.
There is no address to open and no server to start; the server runs inside the app. It
installs for your user account in `%LOCALAPPDATA%\Programs\Tarjuman`, and an installation of
the older browser version (2.0.x) is updated by it: its settings file (`app\.env` in the
installation, with a proxy or model names) moves to `%APPDATA%\Tarjuman\.env`, and your keys
stay where they are.

**First start**

1. **Add a free key.** Settings → API keys: a [Groq key](https://console.groq.com/keys) or a
   [Google AI Studio key](https://aistudio.google.com/apikey) (Gemini). Neither needs a credit
   card, and one of the two is enough to understand speech. Keys are not part of the setup
   file: everyone adds their own.
2. **The virtual cable is chosen by itself.** The first time the app finds a virtual audio cable
   (VB-CABLE is the usual one) while no output was chosen, it sends the translated voice to it
   and says so in a notice. It does this once; what you choose afterwards stays. Setup offers to install VB-CABLE when none is found (see the limits below).
3. **Set the calling app's microphone once.** In Teams (Settings → Devices) or the app your
   call is in, choose **CABLE Output** as the microphone. The other side then hears the
   translation. Details per app: [docs/CALL-APPS.md](docs/CALL-APPS.md) and, for Teams,
   [docs/TEAMS-SETUP.md](docs/TEAMS-SETUP.md).

Wear headphones, then press **Start microphone** and **Capture their audio**.

The **Setup guide** in the app walks through these steps for the app your call is in, and
shows what it has found, such as the virtual cable:

![The setup guide: choose the app the call is in, then follow its steps](docs/images/setup-guide.png)

**How it hears the call.** The desktop app listens to the calling program itself. There is
no screen share and no second virtual cable. Under _They speak_ → **Devices and voice**,
_Listen to_ is **A program**, and _Program that plays the call_ is:

- **Automatic**, the default: the first known calling app that is running (Teams, Zoom,
  Webex, Slack, Discord, WhatsApp, Skype, Telegram or Signal, in about that order; one that
  is playing sound before one that is silent). The Teams desktop app is heard on the output
  it plays the call on (see below).
- A program from the list, by name. For a call in a browser, choose the browser: it is in
  the list while it plays sound. Tarjuman then hears everything that browser plays, so keep
  other tabs quiet.
- **What plays on** an output: everything that plays on that one output (see below).
- **Everything this computer plays**, as the last resort: every sound except Tarjuman's own
  voice, so other sounds are interpreted too.

**The Teams desktop app is heard on an output of its own.** Windows does not hand over the
sound of a Teams call by program: in Teams calls, listening to Teams, and even to everything
this computer plays, heard nothing of the call, while the output it played on carried it. So
Teams plays the call on an output nobody hears, and Tarjuman listens to that output:

1. In Teams (Settings → Devices), set _Speaker_ to an output nobody hears, such as the sound
   output of a monitor without speakers. Set _Secondary ringer_ to your headset, so that you
   still hear calls ring. This is the one step on every computer.
2. In Tarjuman nothing has to be chosen: **Automatic** finds the output Teams plays the call
   on as soon as the call starts, also when **Capture their audio** was pressed before. It
   never listens on the output the translated voice plays on (your headset); if Teams plays
   the call there, Tarjuman says so. **What plays on** that output does the same for an
   output you name yourself.

Do not mute that output or turn it all the way down: Teams then plays the call there as
silence, and Tarjuman hears nothing (measured in a Teams call; Tarjuman warns when it
happens). Tarjuman plays the call to you quietly under the translation (_Advanced → Original
voice volume_). An output that has loudspeakers, such as a laptop's own, plays the call
aloud, and your microphone may pick it up; it also often has sound enhancements that change
the sound before Tarjuman hears it.

**The calling program is turned down while Tarjuman listens.** Windows hands over a program's
sound after the program's own volume, so a muted program would be silent for Tarjuman too.
Tarjuman therefore turns the program down in the Windows volume mixer (to 10 % by default,
_Advanced → Volume of the call itself_, never below 2 %) and raises what it hears by the
same amount, so the recognizers get the full level. The program is only turned down while
it plays: it gets its volume back as soon as it falls silent (the call ended) and when you
stop. If Tarjuman was ended by force, or the program was closed in the middle of a call,
Windows keeps the low volume; Tarjuman gives it back the next time it runs and the program
plays. "Everything this computer plays" is not turned down.

**Floating captions** (_Float captions_ above the conversation) open as a small window
without a frame that stays on top of other windows and does not take the keyboard from the
window you are in. Drag it by its bar. It remembers its
place.

**Closing the window** while a call is being interpreted asks first. Starting Tarjuman again
while it runs brings the open window to the front.

**Where things are**

| What                                               | Where                                                                |
| -------------------------------------------------- | -------------------------------------------------------------------- |
| Keys                                               | `%APPDATA%\Tarjuman\keys.json` (readable by your account only)       |
| Optional settings                                  | `%APPDATA%\Tarjuman\.env`, the names of [.env.example](.env.example) |
| The page's settings (languages, devices, glossary) | `%APPDATA%\Tarjuman\profile`                                         |
| Window positions, volumes still owed               | `%APPDATA%\Tarjuman\windows.json` and `volumes.txt`                  |
| Log of the last start, and the one before          | `%LOCALAPPDATA%\Tarjuman\tarjuman.log` and `tarjuman.previous.log`   |

`PORT`, `HOST`, `ACCESS_TOKEN` and `PUBLIC_ORIGIN` in that `.env` are ignored: the app's
server listens on this computer only, on port 18797 (`DESKTOP_PORT` changes it; the app's
settings belong to the port).

**Uninstalling**: Settings → Apps → Installed apps → Tarjuman. The uninstaller asks whether to
remove your keys and settings as well; answer No to keep them for a later installation. The
log is removed either way.

**Limits, plainly**

- The setup file is not signed. Windows SmartScreen says "Windows protected your PC": choose
  _More info_ → _Run anyway_. Some company computers do not run unsigned programs.
- The virtual cable is a separate driver, VB-CABLE by VB-Audio (donationware,
  [vb-cable.com](https://vb-cable.com)). Setup can offer to download and install it, but it
  cannot contain it: Windows asks for administrator approval and needs a restart afterwards. A
  silent installation never installs it.
- Listening to one program needs Windows 10 version 2004 or newer. On an older Windows the app
  still runs, and you choose **Audio device** (a second virtual cable) as in the browser.
- The desktop app is for Windows (64-bit). On macOS and Linux the browser version remains.
- The desktop app does not take over the settings of the browser version: it starts with its
  own, because settings belong to the address a page is opened from.

### From the source (any system)

This is the browser version. It also runs on Windows, next to the desktop app. You need [Node.js](https://nodejs.org) 22.13 or newer and Chrome (or Edge) on a computer.

```bash
npm install
npm run build
npm start
```

Open **http://localhost:8787**.

On Windows you can instead double-click **start-tarjuman.cmd** in the project folder. It
installs and builds what is missing or out of date (the first time, and after an update),
starts the server and opens the browser.

Settings can go in a file named `.env` (see [.env.example](.env.example)); you do not need
one to start. To create it, run `Copy-Item .env.example .env` in PowerShell (`cp .env.example .env`
on macOS and Linux). Keys can also simply be pasted in the app, as in the first step below.

1. **Add a free key.** Settings → API keys. Paste a [Groq key](https://console.groq.com/keys)
   and a [Google AI Studio key](https://aistudio.google.com/apikey). Neither needs a credit
   card. At least one of the two is needed to understand speech: Gemini alone is enough
   and gives the best Urdu accuracy; Groq adds fast German and English recognition and a
   fallback. The Gemini key is also the one the live engine uses. Press **Test providers**, then **Test speech recognition**.
2. **Try it without a call.** Put on headphones, or switch off "I am using headphones"
   under Settings → Audio first: that setting is on by default, and with loudspeakers the
   microphone would hear the translation and translate it again. Then press **Start
   microphone**, say a sentence in Urdu, pause. The German translation appears and is
   spoken. Typing in the box at the bottom works too, even before you have any key.
3. **Connect it to your calling app.** Open the **Setup guide** in the app and choose the
   app the call is in (Teams, Zoom, Google Meet, Webex, Slack, Discord, WhatsApp or another),
   or read [docs/CALL-APPS.md](docs/CALL-APPS.md) and, for Teams, the detailed
   [docs/TEAMS-SETUP.md](docs/TEAMS-SETUP.md). In short: install a virtual audio cable,
   choose your real microphone by name, send the translated voice to "CABLE Input", make
   "CABLE Output" the microphone of the call app, and let Tarjuman listen to the call's tab
   or screen.

Check the whole setup from the command line at any time:

```bash
npm run doctor
```

## A whole office in one meeting

From version 2.2.0 several people of one office can use Tarjuman in the same meeting, each
with their own languages: one speaks English and lets the call hear German, another speaks
Urdu and reads English. How to set it up is in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

A call carries one sound per speaker. Someone who speaks Urdu and lets the call hear German
is German for everybody. People without Tarjuman get exactly that, one language per speaker.
People with Tarjuman could each get their own language, but from the call's sound alone that
would be a translation of a translation. So the apps of a meeting join a **room**, through
the **Room** button in the top bar: your name, a room name that everyone types the same
(capitals and spaces do not matter), Join and Leave. In a room the apps pass each other the
original sentence as text, with the speaker's name, its language and the translations the
speaker's app made anyway. Every other app turns it into its owner's language, which is one
translation from the original. Colleagues appear by name in the conversation and in the
floating captions.

While a colleague from the room is heard in the call, the other apps do not listen to the
call's sound, and a comparison of text drops what slips through while they are heard (someone
who repeats their words afterwards is kept). The hub drops a member whose computer stopped
answering within about 30 seconds. A sentence in your own
language is not translated; your app speaks it only when the call does not carry the
speaker's own voice. If you follow the call in its own language, your app also leaves a
colleague's sentence to the call when the call already hears it in that language. Sentences
are passed only between members who are in a call
(microphone on or capturing).

The apps meet through a **hub**, a small program that the office runs once (`npm run hub`).
It needs no keys, hears no audio, keeps nothing and logs no meeting text. It needs a token
(`HUB_TOKEN`); every app gets the hub's address and the same token as `ROOM_SERVER` and
`ROOM_TOKEN` in its `.env`, or types them into the Room dialog. Off the office network the
hub belongs behind a reverse proxy with TLS, because the sentences of a meeting pass through it.

What is not built:

- Recognising the language of each sentence by itself. **They speak** is still one language:
  recognition is pinned to a language on purpose, because automatic detection turned Urdu
  into Hindi too often.
- People without the app only ever get the one language each speaker sends.
- The way the apps avoid hearing a colleague twice depends on timing. It has been tried with
  two app instances on one computer, and with one installed app and a scripted second member
  through a hub on a Linux server reached over a company VPN (a sentence took about 150 ms
  from one member to the other). It has not been tried in a real meeting of several people.
- The hub has no user accounts: everyone with the token can join any room whose name they know.

## How it works

```mermaid
flowchart LR
  subgraph You
    mic[Microphone] --> vad1[Speech detection]
    hp[Headphones]
  end
  subgraph Server["Tarjuman server (your computer)"]
    stt[Speech recognition] --> mt[Translation] --> tts[Voice]
    live[Live model]
  end
  subgraph Call["Calling app"]
    tmic[Microphone of the call app = virtual cable]
    tout[Audio of the call]
  end
  vad1 -- "sentence" --> stt
  vad1 -. "audio while speaking" .-> live
  tts -- "German speech" --> tmic
  live -. "German speech" .-> tmic
  tout --> vad2[Speech detection] -- "German sentence" --> stt
  tout -. "audio while speaking" .-> live
  tts -- "Urdu speech" --> hp
  live -. "Urdu speech" .-> hp
```

The page listens (in the desktop app the window shows the same page, and the calling program's
sound reaches it from the app), and a small neural network (Silero VAD, running locally) decides
where each sentence ends. Only speech leaves your computer. Two engines can interpret it:

- **Sentence.** The server sends each sentence to speech recognition, translation and a
  neural voice, and the result is played to the right device: the virtual microphone for what
  you said, your headphones for what they said. The sentence is offered to the server at the
  first short pause, about 400 ms before the pause that ends it has passed, so recognition
  has already started when the sentence is over.
- **Live.** While somebody speaks, the browser streams that channel's audio to the server,
  which relays it to Google's live translation model and plays back the voice it returns.
  The model holds the last words of a sentence back until it has heard a second or two of
  silence, so its voice ends 2.5 to 3 seconds after the speaker stops.

The sentence engine always runs, in both modes: it writes the conversation (accurate text,
English captions, the context for the next sentence). Where the live engine is working, its
voice is the one heard; for every sentence it did not cover, or when it is not available,
the sentence engine's voice is heard instead.

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Choosing the engine

Each side has its own engine, set in the top bar next to the language menus (**Live** or
**Sentence**).

| Side           | Default  | Why                                                                                                                          |
| -------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **I speak**    | Sentence | What the other side hears should be exact, and you cannot check it.                                                          |
| **They speak** | Live     | You can check what you hear against the captions, and following a long turn while it is spoken is worth more than exactness. |

Live is available on a side only when its capture cannot contain this page's own sound
(the microphone, a shared browser tab, or a share the browser confirms leaves it out);
otherwise the model would hear its own voice and translate it back. The app says so on that
side. Live needs a Google AI Studio key; with `LIVE_ENGINE=off` in `.env` it is never used.
The live model accepts no glossary and no form of address: those apply to the sentence
engine and to the captions.

## Languages

Urdu, German and English, in every direction: Urdu to German, German to Urdu, Urdu to
English, English to Urdu, German to English and English to German. Choose them with the two
menus in the top bar, **I speak** (the language you speak and the language it is translated
into) and **They speak**; the swap button exchanges the two sides. English captions are shown
alongside whatever the pair is.

While the two sides mirror each other (a call between two languages) the two menus keep
them in step. Settings → Languages has four separate choices: **I speak**, **The call hears
me in** (a language as a translated voice, or **My own voice**, which is not translated),
**They speak** (the language of the people in the call who do not use Tarjuman; one language)
and **I hear them in**, with the switch **Speak their words to me in that language** (off:
you hear their own voice and read the captions). **I hear them in** can also be the language
they speak: you then hear them as they are, nothing of the call's sound is translated or
turned down, and only what colleagues in your room say in other languages is turned into
that language. Once you have made your own choices, each
menu in the top bar changes its own side only, and the swap button is hidden. "My own
voice" passes your microphone through the virtual cable untouched, so nothing changes in
the calling app. See [A whole office in one meeting](#a-whole-office-in-one-meeting).

## What it uses

| Step                                 | First choice                                                               | Fallbacks                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Live interpreting                    | Google `gemini-3.5-live-translate-preview` (speech to speech, streaming)   | The sentence engine, automatically                                                                              |
| Speech recognition, Urdu             | Google Gemini Flash-Lite (hears the audio and translates in the same call) | Whisper large-v3, then large-v3-turbo, on Groq                                                                  |
| Speech recognition, German / English | Whisper large-v3 on Groq                                                   | Whisper large-v3-turbo, Gemini                                                                                  |
| Translation                          | Gemini Flash-Lite                                                          | Three models on Groq, then Gemma, any OpenAI-compatible endpoint you configure, MyMemory (no key)               |
| Voice                                | Azure AI Speech, when you have added a key                                 | Microsoft neural voices through the Edge read-aloud endpoint (no key); the browser's own voice as a last resort |

For Urdu, the quick Whisper model also writes a "second opinion" that the Gemini recognizer
is given as a hint; this keeps it from writing Urdu in Latin letters or Hindi script. With
only a Groq key everything works except live; Urdu recognition is then Whisper's alone, without
the Gemini recognizer it is checked against. Model names, limits and how to change them:
[docs/PROVIDERS.md](docs/PROVIDERS.md).

## What was measured

Both engines were run on the same 36 recordings: 6 read-aloud sentences per direction from
the FLEURS test set, with the developer's free keys, on one laptop. chrF++ compares the
translation with a reference translation (0 to 100, higher is better). "Words misheard" is
the share of words the recognizer got wrong.

| Direction | chrF++ live | chrF++ sentence | Words misheard live | Words misheard sentence | Live: voice starts after the speaker starts | Live: voice ends after the speaker stops | Sentence: voice starts after the speaker stops |
| --------- | ----------- | --------------- | ------------------- | ----------------------- | ------------------------------------------- | ---------------------------------------- | ---------------------------------------------- |
| ur to de  | 35.9        | 42.4            | 22 %                | 31 %                    | 2.8 s                                       | 2.5 s                                    | 3.7 s                                          |
| de to ur  | 34.7        | 43.7            | 12 %                | 4 %                     | 3.4 s                                       | 2.7 s                                    | 5.9 s                                          |
| ur to en  | 43.7        | 64.7            | 24 %                | 20 %                    | 2.8 s                                       | 2.5 s                                    | 3.4 s                                          |
| en to ur  | 41.2        | 48.4            | 11 %                | 4 %                     | 3.2 s                                       | 3.1 s                                    | 4.4 s                                          |
| de to en  | 58.9        | 66.5            | 10 %                | 4 %                     | 3.6 s                                       | 2.7 s                                    | 3.1 s                                          |
| en to de  | 52.4        | 56.9            | 13 %                | 4 %                     | 2.8 s                                       | 2.5 s                                    | 3.0 s                                          |

The sentence times in this table are from before the sentence engine was sped up (next
table) and include the 650 ms pause that ends a sentence. Live speaks sooner and is less
exact in every direction; that is why there are two engines.

What the sentence engine gained from the same work. Time is from the end of the utterance to
the first voice, median:

| Direction | Before | After |
| --------- | ------ | ----- |
| de to ur  | 5.2 s  | 1.8 s |
| en to ur  | 3.8 s  | 1.8 s |
| de to en  | 2.4 s  | 1.6 s |
| en to de  | 2.4 s  | 1.6 s |
| ur to de  | 3.1 s  | 2.8 s |
| ur to en  | 2.8 s  | 2.4 s |

Over all directions the median first voice came 2.9 s after the end of the utterance before
and 2.1 s after. Other changes:

| Change                                                  | Measured                                                                                                                                                                                        |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Urdu recognition checked against a second recognizer    | Words misheard: 30.7 % to 17.2 % for Urdu to German, 20.0 % to 16.7 % for Urdu to English. Without the check the recognizer wrote one Urdu sentence in five in the wrong script.                |
| Sentence offered to the server at the first short pause | Recognition starts about 400 ms before the pause that ends the sentence has passed.                                                                                                             |
| Translator order by measured quality and speed          | chrF++ over all six directions and median time: Gemini Flash-Lite 60 and 0.8 s, gpt-oss-120b 58 and 0.7 s, qwen 57 and 0.4 s. The translation score over all directions went from 53.8 to 54.8. |

The live engine was also run for 11 minutes on the real service, across the replacement of
its session, and covered 46 of 46 sentences.

**Limits of these numbers.** They come from six read-aloud recordings per direction, not a
real call: no crosstalk, one speaker at a time, a small sample. They show how the engines
compare and what each change did. They are not a promise for your calls.

### Run the benchmark yourself

```bash
npm run bench:fetch   # once: downloads the recordings (several hundred MB)
npm run bench         # recognizers, translators, voices and the whole pipeline
```

It measures the real providers with your keys and prints times, word error rates and chrF++.
Options, the test sets and how much quota a run uses are in
[scripts/bench/README.md](scripts/bench/README.md). `npm run bench:compare` compares two
result files.

## Getting good results

- **Speak in sentences and pause briefly between them.** In sentence mode a sentence is
  interpreted when you pause. Someone who talks without pausing is interpreted in pieces of
  about 10–15 seconds. In live mode the voice follows while you speak.
- **Use Sentence where exactness matters most.** Live is quicker and less exact (see
  [What was measured](#what-was-measured)). Numbers, names and decisions are safer in
  sentence mode, which is why it is the default for what you say.
- **Wear headphones.** Otherwise the translated voice reaches your microphone. If you
  cannot, switch off "I am using headphones" under Settings → Audio; the microphone is then
  paused while a translation plays.
- **Fill in the glossary** (Settings → Languages & style) with the names of people,
  products and projects. It fixes most "wrong word" problems.
- **Describe the meeting** in one sentence in the same place. It helps with jargon.
- **Float the captions over the call.** _Float captions_ above the conversation opens a small
  window that stays on top of every other window (Chrome and Edge), so what the other side
  said can be read while Teams is in front. It shows captions only; close it like any window.
  In the desktop app it is a window of the app, without a frame.
- **The small time under each translation** counts from the end of the sentence: first how
  long until the translated text was there, then, where the sentence voice spoke it, how
  long until that voice started. A line the live voice spoke says _live voice_ instead; on a
  live side, a voice time there means the sentence voice had to step in.
- **Push-to-talk** (_You speak_ → Devices and voice → Advanced) avoids interpreting side conversations. Hold
  Space to talk. It works only while the Tarjuman window has focus: holding Space while
  Teams is in front sends the key to Teams.

## Things to know before a real meeting

- **Data leaves your computer.** Speech and text go to the providers you configure (Groq
  and Google in the US, Microsoft for the voice). Free tiers may come with weaker data
  terms than paid ones. Do not use the free setup for confidential meetings, tell
  participants that the call is being interpreted by software, and check your company's
  rules. Transcripts and translations are not written to Tarjuman's own logs. You can restrict exactly
  which providers are ever contacted; see [docs/PROVIDERS.md](docs/PROVIDERS.md).
- **On Google's free tier, Google may use what you send to improve its products.** That
  includes the audio streamed to the live model and the audio and text of the other Gemini
  calls. A paid key changes the terms; `LIVE_ENGINE=off` stops the live audio, and the
  provider lists in [docs/PROVIDERS.md](docs/PROVIDERS.md) keep audio away from Google entirely.
- **Google's terms** require its paid tier for applications offered to users in the EEA,
  the UK and Switzerland. Leave the Gemini key out, or enable billing on it, if that applies to you.
- **API keys** saved from the app are stored in `data/keys.json` (in the installed Windows
  app: `%APPDATA%\Tarjuman\keys.json`), which only your own account can read (file mode
  0600 on Linux and macOS, an access-control list on Windows).
- **The keyless voice** uses the endpoint the Edge browser uses for "Read aloud". It is not
  an official public API and may stop working without notice. For regular use add an
  Azure AI Speech key: same voices, supported API, free tier of 0.5 million characters a month.
  Through the keyless endpoint, Urdu is spoken by an Indian Urdu voice (Gul) unless you choose
  another one: in December 2026 its Pakistani voices took about 7 seconds for each new sentence
  (see [docs/PROVIDERS.md](docs/PROVIDERS.md)).
- **VB-CABLE** (the usual virtual cable on Windows) is donationware; its licence asks
  companies to pay what they consider fair. BlackHole on macOS is free.
- **The desktop app turns the calling program down** in the Windows volume mixer while it
  plays, and gives its volume back when it falls silent and when you stop (see [Windows: the desktop app](#windows-the-desktop-app)).
  With "Speak their words to me" switched off it does not turn the program down.
- **Free tiers are small.** Expect roughly one to three hours of conversation a day before
  limits bite, depending on the providers. The three service dots at the top (speech
  recognition, translation, voice) turn amber when a step is cooling down; click them to
  see which provider is in use.
- **Interpreting is not perfect.** Read the captions when something sounds wrong, and
  confirm numbers, dates and decisions in writing.

## What has and has not been verified

Verified by automated tests (`npm run check`, `npm run test:e2e`):

- Speech detection and sentence segmentation in a real Chromium, fed with recorded German speech.
- The complete path browser → server → browser with the offline mock providers: protocol
  (version 4), ordering, audio decoding and playback; the layout in narrow windows, and
  push-to-talk.
- The live engine's rules (opening, replacing a session, stall, wrong language, rest) with a
  simulated clock and a fake model, and the browser side that feeds it.
- The fallback chain (cooldowns, budgets, hedged requests), the hallucination filter,
  prompt parsing, and the request each provider sends, against recorded response shapes.
- The desktop app's rules without a window: where it keeps its files, which permissions and
  addresses its page may use, window positions, and how the audio helper's answers are read
  (unit tests). `npm run test:desktop` starts the built app with the offline fakes: it checks
  the window, the captions window, and listening to one program with real sound played by the
  test.
- The hub and the room link (unit tests), and the page's room
  logic: when the call's sound is not listened to, what is shown, which languages a person
  can choose. A desktop test starts two app instances and has them exchange sentences through
  a hub.
- Playback, device changes and reconnects in the browser, against stand-ins for the audio
  and network interfaces whose behaviour was measured in Chromium first.
- The Edge voice protocol against a local stand-in service, with authentication tokens
  checked against the reference implementation.

Verified against the real services (November 2026), with the developer's free keys:

- The live model in all six directions, two sessions at once, and the benchmark numbers in
  [What was measured](#what-was-measured).
- The Gemini and Groq recognizers and translators on recorded speech.
- The keyless Microsoft neural voices: Urdu, German and English speech synthesized, and
  every voice in the catalogue exists on the service.
- Connections to Groq and Google: a request on a connection that had been idle for 30
  seconds took as long as one on a fresh connection minus the handshake (about 300 ms and
  150 ms instead of 540 ms and 400 ms, measured with requests that carry no key).

Used for real (December 2026), on the developer's computer:

- Microsoft Teams calls with Teams in Chrome, and with the Teams desktop app heard on the
  output it plays the call on ("What plays on" that output).
- Installing 2.2.0 over 2.1.0, and over an earlier build of 2.2.0. Keys and settings stayed.
- A room through the hub running as a service on a Linux server, reached over a company VPN:
  the installed app and a scripted second member exchanged sentences in both directions, each
  shown under the speaker's name and spoken in the listener's language.
- The keyless voice's speed for new Urdu sentences, per voice ([docs/PROVIDERS.md](docs/PROVIDERS.md)).

Not verified:

- A real meeting of several people in a room, with Teams. The way the apps avoid hearing a
  colleague twice has only been tried with two app instances on one computer, and with one
  app and a scripted member through a hub (above).
- The setup's own installation of VB-CABLE, from download to restart. Checked by hand: the
  download address answers, the package's checksum is the one the setup expects, and its
  `VBCABLE_Setup_x64.exe` carries a valid signature of VB-Audio's author. Every computer it
  has run on so far had a cable already, and then the setup does not offer it.
- A real call in each calling app with a virtual cable on your operating system. The
  measurements above are read-aloud recordings, not a conversation.
- Listening to the Teams desktop app through its own output in a real Teams call. Measured
  in Teams calls: the output Teams played on carried the call, while listening to Teams, to
  its process that owns the call's mixer entry, or to everything except one program heard
  nothing of it. A Teams call heard on a named output ("What plays on") was translated once
  the output was no longer muted. Automatic, which finds the output by itself, has been
  tried only with a recording played into an output in Teams' place (it found the output,
  and the live engine translated what it heard), not yet in a Teams call.
- Updating an installed 2.0.x in place, and uninstalling. The step that carries `app\.env`
  over to `%APPDATA%\Tarjuman` was checked with a small test installer. Whether the captions
  window stays above a full-screen call has not been tried either.
- How the free tiers behave over a whole working day. The live model's concurrency limit
  is not published, and reports from autumn 2026 describe stalls; the sentence engine takes
  over in that case.

`npm run doctor` tests every provider, and the live model, with your own keys in a minute.
The setup guide covers the call.

## Development

```bash
npm run dev          # server on :8787 with reload, web app on http://localhost:5173
npm run check        # type-check, lint, unit and integration tests
npx playwright install chromium   # once, before the first browser test
npm run test:e2e     # browser tests (builds first)
npm run build && npm run start:mock   # offline fakes instead of real providers
npm run desktop      # build, then the desktop app from the project (Windows)
npm run desktop:mock # the same with offline fakes instead of real providers
npm run test:desktop # tests of the desktop app: builds, then starts it
npm run hub          # the room hub of an office, after npm run build (needs HUB_TOKEN)
```

`start:mock` works in every shell. You can also put `TARJUMAN_MOCK=1` in `.env`.

Started from the project, the desktop app uses the project's `.env` and `data` folder, like
`npm start`, and a profile of its own, so it can run next to the installed app. With
`TARJUMAN_DESKTOP_HOME=<folder>` set, it keeps everything (profile, data, logs, window
positions) in that one folder: for tests and for a second copy. Set it with an npm script or
a Node script, not `NAME=value command`, which does not work in every shell.

`http://localhost:5173/?demo=1` shows the interface with sample data and no server, and
`?demo=1&state=room` a meeting in a room without the sample's errors (the screenshots in this
file come from it).
Configuration is described in [.env.example](.env.example); conventions for contributors
in [CONTRIBUTING.md](CONTRIBUTING.md). A `Dockerfile` and `docker-compose.yml` are included for
running the server elsewhere. An access token is then mandatory, browsers require HTTPS
for the microphone on anything but `localhost`, and behind a reverse proxy `PUBLIC_ORIGIN`
must be set to the address people open.

### Windows installer

```bash
npm run package      # release/Tarjuman-Setup-<version>.exe
```

It needs Windows on an x64 processor, Node.js 22.13 or newer,
[Inno Setup 6.3 or newer](https://jrsoftware.org/isinfo.php)
(`winget install --id JRSoftware.InnoSetup -e --scope user`, or set `ISCC` to the path of
`ISCC.exe`) and the Playwright browser, which draws the icon (`npx playwright install
chromium`). No separate Node runtime is bundled: the installer holds Electron, which runs
Tarjuman's own server too.

A release is built from a commit: the script refuses to start while a file has uncommitted
changes (`--allow-dirty` builds anyway, for a test build that is not released), and it checks
that the installed Electron is the one `package.json` pins. It builds the app, stages it in the
temporary folder (outside the repository, so the packaged app cannot load a package from the
repository's `node_modules` by accident), and refuses to go on when a staged file is a settings
or key file or contains one of this computer's keys (those of the project and of the installed
desktop app). It packs the app with Electron into one archive, writes `THIRD-PARTY-NOTICES.txt`
(the licence of every package, font and model it ships; texts that a package lacks are in
[packaging/notices](packaging/notices)) and `LICENSE.Tarjuman.txt` next to `Tarjuman.exe`, locks
the executable against being started as plain Node or with debugging switches, starts the
packaged app once with offline fakes to see that it answers with its page, and only then
compiles the installer with [packaging/tarjuman.iss](packaging/tarjuman.iss). At the end it
prints the installer's SHA-256 for the release notes. `--stage-only` stops after staging;
`--skip-build` uses the current `dist/`.

The setup shows the licence, fills in the version information and the publisher's links under
Installed apps, and does not run twice at once. It offers VB-CABLE when none is installed: it
downloads VB-Audio's package, accepts it only when its SHA-256 is the one written in the script
(it runs with administrator rights), and never does so in a silent installation. It stops a
running Tarjuman before an update or an uninstall, and asks at the end of an uninstall whether
to remove keys and settings. Changes per version are in [CHANGELOG.md](CHANGELOG.md).
How the app is built: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-desktop-app-on-windows).

### Docker

1. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a value of at least 8 characters
   (add your keys there too, or paste them in the app).
2. Run `docker compose up --build`.
3. Open `http://localhost:8787/?token=<your ACCESS_TOKEN>`.

The port is published on this computer only. Keys saved from the app are kept in a Docker
volume.

## Troubleshooting

| Symptom                                                                     | What to do                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Speech recognition needs a free API key"                                   | Add a Groq or a Gemini key under Settings → API keys.                                                                                                                                                                                                                                            |
| A provider shows FAIL in `npm run doctor` with "model not found"            | The provider retired that model. Set a current one in `.env` (see `.env.example`, section Models).                                                                                                                                                                                               |
| The other side hears nothing                                                | "Translated voice goes to" must be the virtual cable, and the call app's microphone its other end. Use "Play a test phrase" in the setup guide and watch the call app's microphone level.                                                                                                        |
| The other side hears a chopped voice                                        | In the call app, set noise suppression to Low or Off and turn voice isolation off (names per app: [docs/CALL-APPS.md](docs/CALL-APPS.md)).                                                                                                                                                       |
| Nothing happens when they speak                                             | When sharing, the "Also share tab audio" box must be ticked. Stop and capture again.                                                                                                                                                                                                             |
| You hear the original and the translation on top of each other              | Check that "Mute the captured tab itself" is on (They speak → Devices and voice → Advanced; it is by default) and capture again, then lower "Original voice volume". With an audio device as the source, lower the original voice volume or the call app's volume.                               |
| Your own translation is translated back                                     | Wear headphones, or switch off "I am using headphones".                                                                                                                                                                                                                                          |
| Translations arrive late                                                    | Look at the delay shown beside each sentence. Shorten "Pause that ends a sentence", speak in shorter sentences, or click the service dots at the top to see which provider is active.                                                                                                            |
| Live shows "Sentence by sentence" with a reason                             | The note beside it says why: no Gemini key, `LIVE_ENGINE=off`, a capture that could contain Tarjuman's own sound, or the live model paused after a stall (it is tried again after 30 seconds, then after longer rests). Nothing needs switching: each sentence is interpreted once it has ended. |
| Voice is missing, captions work                                             | The voice provider failed (see the note on the entry). Add an Azure AI Speech key.                                                                                                                                                                                                               |
| Behind a company proxy nothing connects                                     | Put `HTTPS_PROXY` in `.env` (see "Behind a company proxy" below).                                                                                                                                                                                                                                |
| "Translated speech cannot be played: the audio device stopped."             | The audio device was unplugged or switched off. Plug it in again, or choose another one, and press **Resume audio** in the banner.                                                                                                                                                               |
| Desktop app: "No calling app is running" or "<Program> is not running"      | Start the calling app, then press **Capture their audio** again. With "Automatic", Tarjuman picks the first known calling app that runs; to use another program, choose it by name under _They speak_ → Devices and voice.                                                                       |
| Desktop app: "Tarjuman's audio helper (TarjumanAudio.exe) could not be run" | Security software has blocked or removed the small program that listens to the calling app. Allow `TarjumanAudio.exe` (in the `resources` folder of the installation) there, or install Tarjuman again.                                                                                          |
| Desktop app: nothing is heard although the call talks                       | Choose the program by name instead of "Automatic", or "Everything this computer plays". The program can be muted in the Windows volume mixer: Tarjuman says so and the call is silent for it too; unmute it there.                                                                               |
| Desktop app: the call sounds quiet after Tarjuman was closed                | Tarjuman was ended by force, or the program was closed in the middle of a call, before the volume was given back. Open Tarjuman (it gives the volume back once the program plays again), or raise the program in the Windows volume mixer.                                                       |
| Windows says "Windows protected your PC" when running the setup             | The setup file is not signed. Choose _More info_ → _Run anyway_.                                                                                                                                                                                                                                 |
| Where are the device and voice controls?                                    | In a side sheet: press **Devices and voice** in _You speak_ or _They speak_ at the top of the window.                                                                                                                                                                                            |

### Behind a company proxy

Put the proxy in `.env`; the server honours it for every provider:

```
HTTPS_PROXY=http://proxy.example:3128
```

An address written without `http://` (`proxy.example:3128`) is read the same way. Requests
to this computer itself, such as a local model server, never go through the proxy; list
other addresses that must bypass it in `NO_PROXY`. A value that is not a proxy address is
ignored with a warning when the server starts. If the proxy
inspects TLS, Node must also trust your company's certificate. Node reads
`NODE_EXTRA_CA_CERTS` only when it starts, so set it in the real environment before
`npm start`, not in `.env`:

```
# PowerShell
$env:NODE_EXTRA_CA_CERTS = "C:\certs\company-ca.pem"; npm start

# cmd
set NODE_EXTRA_CA_CERTS=C:\certs\company-ca.pem
npm start

# bash
NODE_EXTRA_CA_CERTS=/etc/ssl/company-ca.pem npm start
```

## Roadmap

What is not built yet (a browser extension as a virtual microphone, streamed translation
into the voice, a bot that joins the meeting by itself, a signed installer, and the app for
macOS):
[docs/ROADMAP.md](docs/ROADMAP.md).

## Licence

MIT. See [LICENSE](LICENSE).
