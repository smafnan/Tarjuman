# Tarjuman · ترجمان

**A live voice interpreter for calls.** You speak Urdu, the other side hears German. They
speak German, you hear Urdu. Everything is also shown as captions, with English alongside.
All six directions between Urdu, German and English work, and it works next to any calling
app: Microsoft Teams, Zoom, Google Meet, Webex, Slack, Discord, WhatsApp or another. It runs
on free tiers; nothing to pay for a proof of concept.

![The Tarjuman interface during a call](docs/images/interface.png)

- **Two directions at once.** Your microphone is interpreted into a virtual microphone
  that the calling app listens to; the call's audio is interpreted into your headphones.
- **Two engines per side.** _Live_ speaks while the other person is still talking, about
  three seconds behind them, and is less exact. _Sentence_ interprets each sentence after
  it has ended and is the most exact. You choose per side; see
  [Choosing the engine](#choosing-the-engine).
- **Accuracy first in sentence mode.** Urdu is heard by a multimodal model that transcribes
  and translates in one step, checked against a second recognizer, with the conversation so
  far, a glossary of your names and terms, and the right form of address ("Sie" / "آپ").
- **Built for free tiers.** Every step has several providers behind an automatic fallback
  chain, so a rate limit on one does not interrupt the call. When the live engine stalls,
  the sentence engine speaks instead, without anything to switch.
- **Only the people who want it need it.** It runs on your computer next to the calling app.
  The other participants install nothing.

> **Status: proof of concept.** The pipeline, the browser audio engine and the interface
> are covered by automated tests, including a real browser listening to recorded speech.
> The live engine and the recognizers were measured against the real services on recorded
> speech (see [What was measured](#what-was-measured)). What has not been tried is a real
> call in each calling app. Run `npm run doctor` after adding your keys: it tests every
> provider, including the live model, and tells you exactly what works. See
> [What has and has not been verified](#what-has-and-has-not-been-verified).

## Quick start

### Windows: one installer

`Tarjuman-Setup-<version>.exe` holds everything Tarjuman needs, its own Node runtime
included: nothing else to download, and no administrator rights. Run it, start Tarjuman
from the Start menu or the desktop, and the app opens in your browser at
**http://localhost:8797**. Use Chrome or Edge: they can share a tab's audio. Then continue
with step 1 below.

- When no virtual audio cable is installed, setup offers to download and install VB-CABLE
  (made by VB-Audio, donationware, [www.vb-cable.com](https://vb-cable.com)). That step
  asks for administrator approval, and Windows needs a restart afterwards.
- Keys are not part of the installer: everyone adds their own free keys on the first start.
  They are saved in `%APPDATA%\Tarjuman` and survive updates and uninstalling.
- Tarjuman runs in the background without a window and ends by itself five minutes after
  the last Tarjuman page closes. Starting it while it runs just opens the page.
- Settings such as the port go in `app\.env` in the installation folder
  (`%LOCALAPPDATA%\Programs\Tarjuman`); an update keeps that file. The log of the last start
  is `%LOCALAPPDATA%\Tarjuman\tarjuman.log`.
- The installer is not code-signed. Windows SmartScreen says "Windows protected your PC":
  choose _More info_ → _Run anyway_. Some company computers do not run unsigned programs.

The installer is built from this repository with `npm run package` (see
[Development](#development)).

### From the source (any system)

You need [Node.js](https://nodejs.org) 22.13 or newer and Chrome (or Edge) on a computer.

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
on macOS and Linux). Keys can also simply be pasted in the app, as in step 1.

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

The browser listens, and a small neural network (Silero VAD, running locally) decides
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
- **API keys** saved from the app are stored in `data/keys.json`, which only your own
  account can read (file mode 0600 on Linux and macOS, an access-control list on Windows).
- **The keyless voice** uses the endpoint the Edge browser uses for "Read aloud". It is not
  an official public API and may stop working without notice. For regular use add an
  Azure AI Speech key: same voices, supported API, free tier of 0.5 million characters a month.
- **VB-CABLE** (the usual virtual cable on Windows) is donationware; its licence asks
  companies to pay what they consider fair. BlackHole on macOS is free.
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
  (version 3), ordering, audio decoding and playback; the layout in narrow windows, and
  push-to-talk.
- The live engine's rules (opening, replacing a session, stall, wrong language, rest) with a
  simulated clock and a fake model, and the browser side that feeds it.
- The fallback chain (cooldowns, budgets, hedged requests), the hallucination filter,
  prompt parsing, and the request each provider sends, against recorded response shapes.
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

Not verified:

- A real call in each calling app with a virtual cable on your operating system. The
  measurements above are read-aloud recordings, not a conversation.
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
```

`start:mock` works in every shell. You can also put `TARJUMAN_MOCK=1` in `.env`.

`http://localhost:5173/?demo=1` shows the interface with sample data and no server.
Configuration is described in [.env.example](.env.example); conventions for contributors
in [AGENTS.md](AGENTS.md). A `Dockerfile` and `docker-compose.yml` are included for
running the server elsewhere. An access token is then mandatory, browsers require HTTPS
for the microphone on anything but `localhost`, and behind a reverse proxy `PUBLIC_ORIGIN`
must be set to the address people open.

### Windows installer

```bash
npm run package      # release/Tarjuman-Setup-<version>.exe
```

It needs Windows, an x64 Node 22.13 or newer (the Node that runs the command is the one the
installer ships), [Inno Setup 6](https://jrsoftware.org/isinfo.php)
(`winget install --id JRSoftware.InnoSetup -e --scope user`) and the Playwright browser,
which draws the icon. The files are staged in the temporary folder, outside the repository,
so the packaged app cannot load a package from the repository's `node_modules` by accident.
The script refuses to build when a staged file is a settings or key file or contains one
of this computer's keys. `--stage-only` stops before the installer; `--skip-build` uses
the current `dist/`.

The installer script is [packaging/tarjuman.iss](packaging/tarjuman.iss), and the launcher
behind the shortcuts is [packaging/Tarjuman.cs](packaging/Tarjuman.cs). The launcher starts
`dist/server/launcher.js` with the bundled Node and shows a message box when it fails. The
launcher script either opens the page of a Tarjuman that already runs, or starts the
server in the background with `--open --exit-when-idle`. `BROWSER=none` starts without
opening a page, for tests.

### Docker

1. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a value of at least 8 characters
   (add your keys there too, or paste them in the app).
2. Run `docker compose up --build`.
3. Open `http://localhost:8787/?token=<your ACCESS_TOKEN>`.

The port is published on this computer only. Keys saved from the app are kept in a Docker
volume.

## Troubleshooting

| Symptom                                                          | What to do                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Speech recognition needs a free API key"                        | Add a Groq or a Gemini key under Settings → API keys.                                                                                                                                                                                                                                            |
| A provider shows FAIL in `npm run doctor` with "model not found" | The provider retired that model. Set a current one in `.env` (see `.env.example`, section Models).                                                                                                                                                                                               |
| The other side hears nothing                                     | "Translated voice goes to" must be the virtual cable, and the call app's microphone its other end. Use "Play a test phrase" in the setup guide and watch the call app's microphone level.                                                                                                        |
| The other side hears a chopped voice                             | In the call app, set noise suppression to Low or Off and turn voice isolation off (names per app: [docs/CALL-APPS.md](docs/CALL-APPS.md)).                                                                                                                                                       |
| Nothing happens when they speak                                  | When sharing, the "Also share tab audio" box must be ticked. Stop and capture again.                                                                                                                                                                                                             |
| You hear the original and the translation on top of each other   | Check that "Mute the captured tab itself" is on (They speak → Devices and voice → Advanced; it is by default) and capture again, then lower "Original voice volume". With an audio device as the source, lower the original voice volume or the call app's volume.                               |
| Your own translation is translated back                          | Wear headphones, or switch off "I am using headphones".                                                                                                                                                                                                                                          |
| Translations arrive late                                         | Look at the delay shown beside each sentence. Shorten "Pause that ends a sentence", speak in shorter sentences, or click the service dots at the top to see which provider is active.                                                                                                            |
| Live shows "Sentence by sentence" with a reason                  | The note beside it says why: no Gemini key, `LIVE_ENGINE=off`, a capture that could contain Tarjuman's own sound, or the live model paused after a stall (it is tried again after 30 seconds, then after longer rests). Nothing needs switching: each sentence is interpreted once it has ended. |
| Voice is missing, captions work                                  | The voice provider failed (see the note on the entry). Add an Azure AI Speech key.                                                                                                                                                                                                               |
| Behind a company proxy nothing connects                          | Put `HTTPS_PROXY` in `.env` (see "Behind a company proxy" below).                                                                                                                                                                                                                                |
| "Translated speech cannot be played: the audio device stopped."  | The audio device was unplugged or switched off. Plug it in again, or choose another one, and press **Resume audio** in the banner.                                                                                                                                                               |
| Where are the device and voice controls?                         | In a side sheet: press **Devices and voice** in _You speak_ or _They speak_ at the top of the window.                                                                                                                                                                                            |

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

What is not built yet (a desktop wrapper, a browser extension as a virtual microphone,
streamed translation into the voice, a bot that joins the meeting by itself):
[docs/ROADMAP.md](docs/ROADMAP.md).

## Licence

MIT. See [LICENSE](LICENSE).
