# Architecture

Tarjuman is a small Node.js server and a browser application, in one TypeScript project.

```
src/shared/   contracts used by both sides: wire protocol, settings, REST shapes, languages
src/server/   Fastify + WebSocket server: providers, fallback chains, per-call pipeline
src/web/      React application: audio capture, speech segmentation, mixing, interface
```

## The shape of the problem

A human interpreter in a call does four things: decides when a thought is complete,
understands it, says it in the other language, and stays out of the way while doing so.
The design follows the same four concerns.

1. **When is a sentence finished?** Decided in the browser, by voice activity detection.
2. **What was said, and what does it mean in the other language?** Decided on the server,
   by speech recognition and a translation model with conversation context.
3. **Say it.** A neural voice, played to the correct device.
4. **Stay out of the way.** Two fully independent directions, no feedback loops, and
   graceful behaviour when a free-tier provider says "not now".

```mermaid
sequenceDiagram
  participant B as Browser (audio engine)
  participant S as Server (pipeline)
  participant P as Providers
  participant L as Live model
  B->>B: VAD: speech frames → utterance (0.16–15 s of speech)
  B->>S: speech.start hint
  S->>P: open connections that will be needed
  opt channel is set to Live
    B->>S: live.audio (lead-in, speech, about 2.5 s after)
    S->>L: audio
    L-->>S: voice (24 kHz PCM), running words
    S-->>B: live.speech, live.caption
  end
  B->>S: utterance.audio, early (after 256 ms of silence)
  S->>P: recognition starts, quick recognizer only; second opinion for Urdu
  alt the speaker goes on
    B->>S: utterance.cancel
  else the pause that ends the utterance has passed
    B->>S: utterance.commit
  end
  S-->>B: utterance.transcript
  S->>P: translation with context, glossary, register
  S-->>B: utterance.translation (target + English)
  alt the live voice covered the utterance
    S-->>B: utterance.done (spokenBy: live)
  else
    loop per sentence of the translation
      S->>P: voice synthesis
      S-->>B: binary frame: speech chunk (MP3)
    end
    S-->>B: utterance.done (timings)
  end
  B->>B: decode, schedule on the output bus of that direction
```

The sentence path is the one drawn in full. The live path runs next to it on a channel that
is set to Live; both are described below.

## Two engines: sentence by sentence, and live

There are two ways to build this: a _cascade_ (recognize → translate → speak) or an
end-to-end speech-to-speech model. Tarjuman has both, per channel (`ChannelSettings.engine`,
`'sentence'` or `'live'`).

The **sentence engine** is a cascade. It is the dependable core because every stage can be
swapped, measured and given a fallback independently, the translation step can be steered
(glossary, register, context), and English captions fall out for free. Its cost is latency:
a sentence is interpreted after it ends. Measured (read-aloud recordings): the median first
voice comes 2.1 s after the end of the utterance.

The **live engine** is Google's end-to-end translation model. It speaks while the speaker is
still talking, but its voice ends 2.5 to 3 seconds after the speaker stops, it is less
exact (see the table in the README), and it accepts no glossary and no form of address.

The sentence engine always runs, in both modes. It writes the conversation: accurate
text, English captions, the context for the next sentence. Which engine's voice is heard for
an utterance is decided on the server (see "Who speaks"). Defaults: sentence for the outgoing
channel (what the other side hears should be exact and you cannot check it), live for the
incoming one (you can check it against the captions).

## Browser

### Capture and segmentation (`src/web/src/audio`)

- `sources.ts` opens the three kinds of input: the microphone (noise suppression on, echo
  cancellation only without headphones), screen/tab sharing (all voice processing off,
  own-audio exclusion requested), and a plain input device such as a virtual cable (raw).
- `capture.ts` runs the Silero VAD model in the page (ONNX Runtime Web, via
  `@ricky0123/vad-web`, loaded on first use). The library is used only as a source of
  per-frame speech probabilities.
- `segmenter.ts` turns those probabilities into utterances. It is the part that decides how
  "live" the product feels, and it is pure logic with unit tests:
  - an utterance ends after `pauseMs` of silence (default 650 ms, user-adjustable);
  - after 9 s of continuous speech a breath (260 ms) is enough;
  - at 15 s the speech is cut at the quietest recent frame and continues in a new utterance,
    flagged as a fragment so the translator does not "complete" the sentence;
  - 320 ms of audio before the first speech frame is kept, so word onsets are not clipped;
  - 160 ms of detected speech is enough for an utterance, so a one-word answer ("Ja.",
    "جی") is not lost;
  - after 256 ms of silence the utterance is offered ahead (`Segmenter.onAhead`), about
    400 ms before the pause that ends it has passed (see "Utterances sent ahead").

The speech detector runs in a 16 kHz audio context, so the conversion from the device's
sample rate is done by the browser. The detection library's own converter is not used: it
lets frequencies above 8 kHz fold back into the speech band, and that audio is what the
recognizer would hear.
When somebody starts to speak, the browser sends a `speech.start` hint so that the server
can open its connections to the providers before the utterance is finished.

### Live feeding (`liveFeeder.ts`)

`LiveFeeder` decides which of a channel's audio is streamed to the live engine. It is pure
logic driven by audio frames, with no timers. While nobody speaks it remembers the last
320 ms and sends nothing; when speech starts it sends that lead-in first (the start of the
first word is in it), then every frame while the utterance runs, then 2.5 s of the audio that
follows, and is quiet again. Pieces are batched to about 100 ms. Frames that the capture
ignores (the echo gate is closed, push-to-talk is not held) are sent as silence of the same
length, so the model neither hears what the gate hides nor loses the time. Each piece goes
out as a `live.audio` frame whose `speech` flag is false for the lead-in, the audio after the
speech and the silenced frames.

The controller opens live for a channel together with its capture (`live.open`) and closes
it with the capture or when the engine is switched (`live.close`). A channel is eligible only
when its capture cannot contain this page's own sound (`source.excludesOwnAudio`: the
microphone, a shared browser tab, or a share the browser confirms leaves it out); otherwise
the model would hear its own voice and translate it back, and the channel shows the reason
and stays on the sentence engine.

Only audio containing speech is sent. This is what makes free speech-recognition quotas
sufficient, and it keeps recognizers from inventing text for silence.

### Output (`output.ts`)

One `OutputBus` per destination, each an `AudioContext` routed with `setSinkId`:

| Bus      | Device             | Carries                                                                |
| -------- | ------------------ | ---------------------------------------------------------------------- |
| outgoing | virtual microphone | your translation, optionally your own voice underneath                 |
| incoming | headphones         | their translation, optionally their original voice underneath (ducked) |
| monitor  | headphones         | a quiet copy of your own translation, if you want to hear it           |

Each bus has a second input next to the sentence queue: a PCM stream (`streamPcm`) for the
live voice. Its pieces are scheduled gaplessly on the context's clock with a 100 ms lead; the
bus decides from the samples whether anything is audible, and that feeds the ducking, the
echo gate and the "speaking" light exactly as the sentence queue does. A skip flushes it.

Speech chunks are decoded in arrival order and scheduled on the context's clock, so
playback is independent of timers. The voice service puts silence around every sentence
(about 0.2 s before, 0.8 to 1.4 s after); the browser trims it and inserts a short,
deliberate pause between sentences instead. The translated voice is routed to the chosen
device again after a microphone permission that was granted "this time" only. If the audio
device stops (a headset is unplugged), a banner says so and **Resume audio** restarts it;
browsers allow that only in response to a click. The reported queue length feeds
back to the server, which speaks faster when the interpreter falls behind.

### Feedback control (`app/controller.ts`)

A capture channel has a gate. While closed, its input is treated as silence.

- Without headphones the microphone gate closes while any translated speech is audible in
  the room, and reopens 600 ms after its last sample has left the device (the output
  latency of the device is counted in).
- When the whole system's audio is shared and the browser cannot exclude this page's own
  audio, the incoming gate closes while Tarjuman is speaking.
- In push-to-talk mode the microphone gate is closed unless the key (Space) is held. The
  key is read from the Tarjuman window, so it works after clicking a button, but only while
  that window has focus: Space held while Teams is in front goes to Teams.

Nothing on this path uses timers: browsers slow timers to once per second, or minute, when
a window is hidden, and Tarjuman is by design hidden behind Teams. The gate delay is
measured against the audio frames themselves.

### State (`state/`, `ui/`)

One store (zustand). The controller is its only writer; React components read it with
narrow selectors and call controller methods. `state/types.ts` is the contract between
the two halves.

The interface is dark by design (a Daylight variant is in the settings) and laid out the
same at every window size: a console with your side on the left and theirs, mirrored, on the
right (which way it interprets, lamp, start/stop key, the pipeline of the current sentence,
level meter), the conversation below it, and the typing box at the bottom. Ember is your
voice and frost is theirs. What is set once per call (devices, voice, Advanced) lives in a
side sheet behind each side's **Devices and voice** button. The conversation measures its
own width (a `ResizeObserver`, never a timer) and, when every language gets at least 300 px,
sets the languages side by side in fixed columns (theirs, captions, mine) with hairline
rules between them; otherwise it stacks them per sentence. While it is empty it shows
`Interlude`, a title page set on those same columns: it drafts the rules, writes the name
and lists the three steps to begin. Styles are plain CSS with design tokens in
`ui/styles/base.css`; `contrast.test.ts` checks the token colours against WCAG AA.

Followed during a call, the conversation rests on whole sentences. `ui/lib/reading.ts` is
the geometry (pure, with tests): the top edge falls between two sentences, room is left
under the newest one so that the page turns by whole sentences and one that fits in that
room simply appears, and a line still waiting for its words never takes the page from the
sentence being read. `Transcript` measures, leaves the room and glides there.

Motion only shows what the store already says and never sits on the capture path:

- `VoiceField` is the surface across the console: the damped wave equation on a small grid,
  drawn on a canvas as ridgelines. Each live level drives its own side, so the two voices
  meet in the middle, and the pointer disturbs it. At rest it runs at a third of the frame
  rate.
- `hooks/useEntrance.ts` plays the page's arrival once (GSAP) and then hands every property
  back to the stylesheet; the first sentences arrive on CSS delays.
- `ui/lib/motion.ts` registers GSAP and its SplitText plugin once; `RevealLines` uses it to
  let a new translation rise line by line, writing the text itself so React never reconciles
  the split. Translations that arrive together (a restore, the demo) appear without it.
- `hooks/useSmoothScroll.ts` gives the conversation Lenis wheel smoothing on GSAP's ticker.
- With reduced motion all of it is off and everything is drawn in its final state.

Type: Roboto Flex, set wide and light, for the interface's own words; Atkinson Hyperlegible
Next for captions and running text; Martian Mono for measurements only (times, delays,
counts); Noto Nastaliq Urdu (or Naskh) for Urdu. All are bundled; the build never inlines a
font, because the Content-Security-Policy only allows fonts from the server itself.

## Server

### Providers and the fallback chain (`src/server/providers`)

Three interfaces, `SttProvider`, `MtProvider`, `TtsProvider` (`types.ts`). Providers are
stateless and classify every failure as a `ProviderError` kind. `FallbackChain` (`chain.ts`)
owns everything that makes free tiers usable in a live conversation:

| Situation                                             | Reaction                                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No key                                                | provider is skipped                                                                                                                                                                                                                                              |
| Rate limited                                          | cooldown for the time the provider asks for, next provider answers                                                                                                                                                                                               |
| Per-minute budget used up                             | skipped before it can answer 429                                                                                                                                                                                                                                 |
| Timeout or server error                               | exponential cooldown, 5 s → 60 s                                                                                                                                                                                                                                 |
| Keeps answering slowly                                | rested (30 s, doubling up to 2 min) after two requests in a row that the fallback, started later, answered first                                                                                                                                                 |
| Key rejected                                          | disabled until keys change                                                                                                                                                                                                                                       |
| Repeated "bad request"                                | assumed misconfigured (retired model), rested for a minute                                                                                                                                                                                                       |
| Slow answer                                           | _hedging_: after 1.5 s the next provider is started in parallel and the first valid answer wins (the pure recognizers and the translators answer in 0.4 to 1.0 s); the recognizer that also translates (Gemini audio) gets 3.5 s plus 0.12 s per second of audio |
| Everything resting, or the only usable provider fails | one resting provider is tried as a last resort                                                                                                                                                                                                                   |
| Voice service timed out                               | the voice step fails fast; the caption is already on screen                                                                                                                                                                                                      |

A rest that a provider asked for itself (a rate limit) is never shortened or lifted by an
unrelated request. Each provider also has a per-minute budget that Tarjuman keeps to by
itself; see [PROVIDERS.md](PROVIDERS.md).

Per-language preference is applied per request: for Urdu the multimodal model is tried
first, for German and English Whisper. The live model is a fourth, separate interface
(`LiveProvider`); it is not part of a fallback chain, because its fallback is the sentence
engine as a whole (see below).

The translator order follows what was measured on the same sentences (chrF++ over all six
directions, median time): Gemini Flash-Lite 60 and 0.8 s, gpt-oss-120b 58 and 0.7 s, qwen 57
and 0.4 s, gpt-oss-20b 57 and 0.6 s. Gemma did not answer within 15 s when it was tried, so
it comes after the Groq models: a translator that hangs must not be the first to step in.

Because the APIs change faster than this code, the model-backed providers negotiate:
`GeminiNegotiator` walks to the next candidate model on "not found" and to a plainer
request shape on "bad request"; `OpenAiCompatMtProvider` steps from strict JSON schema to
JSON mode to plain. The first shape that works is remembered.

### One prompt (`mt/prompt.ts`)

All LLM providers use the same interpreter prompt and the same answer parser. The model
returns JSON with English first and the spoken language second; the parser rejects answers
in the wrong script, missing languages and rambling, which sends the request to the next
provider. Everything said in the meeting, the sentence being translated as well as the
earlier turns given as context, is passed as data inside delimiters that it cannot close,
and the prompt states that it is never an instruction. A model can still be talked into a
wrong translation; it cannot be talked out of the answer format.

### The pipeline (`pipeline/session.ts`)

One `InterpreterSession` per WebSocket.

```
utterance N    [ STT ]──▶[ translate ]──▶[ synthesize + send ]
utterance N+1     [ STT ]─────▶[ translate ]────▶[ synthesize + send ]
```

- Recognition starts the moment audio arrives (or is sent ahead, see below), for all
  utterances in parallel.
- Translation runs in arrival order per channel (the _text lane_): each sentence is context
  for the next.
- Synthesis runs in order on a second lane, so translating sentence N+1 never waits for the
  audio of sentence N. The first sentence of a translation is synthesized and sent on its
  own, and the first Urdu piece is at most 55 characters, cut at a comma if there is one;
  the rest follows while it plays. A translation that would be spoken more than 15 s
  late is not spoken; the caption stays and is marked as not spoken. When a chunk of speech
  cannot be handed to the browser (it has stopped reading and 16 MB are queued), the rest is
  still sent, and the caption is marked as only partly spoken (`notSpoken: 'incomplete'`).
- The voice needs a connection to the voice service. Idle connections to the providers are
  kept for a minute (Node closes them after 4 s by default, which cost a TLS handshake of
  230 to 320 ms on nearly every request), and the `speech.start` hint opens the ones that
  will be needed. On the keyless voice a sentence took about 1.0 to 1.5 s with a new
  connection per request and about 0.4 s with the connection opened ahead.
- The two channels share nothing but the conversation memory (the last few turns, in RAM
  only), so one direction cannot hold up the other.
- Every failure becomes exactly one event for that utterance. A voice failure still
  delivers the caption. English captions are optional: a missing one does not discard the
  spoken translation.

Before anything is spoken, `hallucination.ts` checks the transcript: Whisper's own
no-speech rule, a confidence floor, repetition loops, known artefacts ("Untertitel der
Amara.org-Community"), wrong script for the channel, an echoed prompt, stock phrases on
weak audio, and more text than the audio could hold. Recognizer boilerplate is removed
sentence by sentence instead of dropping the whole utterance, text in parentheses that
people really said is kept, and a real one-word answer ("Ja.", "جی") is not dropped on
ordinary confidence. The patterns are deliberately narrow, because this tool is used to
talk about subtitles and translation.

### Utterances sent ahead of their end

The pause that ends an utterance (650 ms by default) used to be dead time: nothing could be
recognized before it had passed. The browser now offers the utterance after 256 ms of silence
as `utterance.audio` with `early: true`. The server (`InterpreterSession.startAhead`) starts
recognition at once, but only with the recognizers that may run ahead (`RecognizerRoles.ahead`:
Whisper on Groq, which is quick and has the larger quota), and shows and says nothing yet.

- If the utterance ends as offered, the browser sends `utterance.commit {id, channel}`; the
  audio is identical, sample for sample, so it is not sent again. From there it is an
  ordinary utterance, whose recognition has a head start of about 400 ms.
- If the speaker goes on, the browser sends `utterance.cancel {id}`, and the whole utterance
  follows later under a new id.
- Work for an utterance that nobody confirms is dropped after 10 s (a browser that is gone).

### The second opinion for Urdu

Left alone, the multimodal recognizer wrote one Urdu utterance in five in Latin letters or
Hindi script. For the languages it is tried first for (Urdu), the quick Whisper model also
transcribes the utterance, ahead, and its text is given to the multimodal recognizer as a
"second opinion" (`SttRequest.secondOpinion`), in the audio prompt as quoted data, never as
an instruction. The first recognizer waits for it at most 700 ms, counted from when it was
asked for; asked ahead, it is normally there already. If the model's transcript is in the
wrong script, it is replaced by the opinion while the model's own translation is kept
(`parseInterpreterAnswer({transcriptFallback})`), and `plausibleTranscript` rejects Roman
Urdu. With an explicit `STT_PROVIDERS` order nobody is asked for a second opinion. Measured:
word errors for Urdu to German fell from 30.7 % to 17.2 % and for Urdu to English from
20.0 % to 16.7 %; translations scored the same or better. A lower temperature made recognition
worse and was not adopted.

### The voice

The keyless voice (Edge read-aloud endpoint) is quick only for text it has spoken before: it
caches. For new text it sends nothing for 0.6 to 1.8 s (German) or 0.9 to 5 s (Urdu, growing
with the length) and then everything at once, so streaming its audio would gain nothing. What
was done instead: the first Urdu piece is at most 55 characters, cut at a comma, otherwise
before a word one breathes at; and two connections wait for requests instead of one, so the
second piece no longer pays for a handshake. Google's speech models answer in 0.5 s and speak
Urdu intelligibly, but the free tier allows 3 requests a minute: too few to be the voice of a call,
enough for a backup. On a bad day the keyless voice drops one Urdu request in three (measured:
3 of 8), and a sentence that is shown but not spoken is the one failure a listener cannot recover
from. So `gemini-tts` is last in the voice chain, and it is started beside a voice that is still
silent after 2.5 s; whichever answers first is played.

### The live engine

`LiveProvider` (`providers/types.ts`, `providers/live/geminiLive.ts`, id
`gemini-live-translate`) is a stateless factory of sessions and throws `ProviderError`.
`open(request, events)` resolves when the model has confirmed the setup. The session is a
bidirectional WebSocket: 16 kHz PCM goes in, 24 kHz PCM comes out in 250 ms pieces, with the
words it hears (source) and says (target) as text deltas. The setup names the target language
and carries a system instruction that names the source language: the model has no
source-language field and guesses, and without the instruction one Urdu clip was heard as
English three times out of three. The model announces the end of the connection (`goAway`,
the connection ends at about ten minutes) with the time left.

`LiveChannel` (`pipeline/liveChannel.ts`) is one per channel and call. It owns the session
and its health; the sentence pipeline only asks it one question. All time comes from an
injected clock, which is how its rules are tested.

| Rule                 | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opening              | On `live.open`, and again when audio arrives after the session was lost and no rest applies. Audio that arrives while the session is being opened is kept, at most 5 s (the oldest goes first). A change of source or target language replaces the session.                                                                                                                                                    |
| Replacing a session  | At a pause (1 s without speech) once the session is older than 8 minutes, or at once when the model announces the end with less than 15 s left. Two sessions are never opened within 12 s. The old session is closed once its voice has been quiet for 2 s (at most 6 s after it was replaced); the successor's voice takes over when the old one has paused for 0.5 s, and is held for at most 8 s meanwhile. |
| Silence after speech | The model says the last clause only after 1 to 2 s of silence, and `audioStreamEnd` does not flush it. Every stretch of speech is therefore followed by 3 s of non-speech audio: the browser's own, and where that stops short (no frame for 250 ms), silence made on the server.                                                                                                                              |
| Stall                | More than 6 s of speech were sent since the last output (words or audible voice): the session is closed and the channel rests.                                                                                                                                                                                                                                                                                 |
| Wrong language       | What the model reports hearing is in the wrong script for the channel's source language (Latin letters for Urdu, Arabic letters for German or English), judged per stretch of speech and only with at least 12 letters. Two such stretches in a row count like a stall, because everything it says is then wrong.                                                                                              |
| Rest                 | After a stall, a wrong language, a refused setup, a rate limit or an unexpected close the channel rests for 30 s, doubling up to 5 minutes; 2 minutes of healthy output reset it. A rejected key rests until the keys change. While it rests, the channel reports `unavailable` with the reason in words, and the sentence engine speaks.                                                                      |
| Voice out            | Silent pieces are dropped once more than 500 ms of silence in a row were passed on. The pauses inside a sentence stay, the long ones are squeezed, so the voice does not fall behind.                                                                                                                                                                                                                          |

**Who speaks.** When the sentence pipeline is about to speak utterance U on channel C, it asks
the channel whether the live voice _covered_ U. It did if the channel is `ready` and produced
output (words or audible voice) later than 300 ms after U's audio began, in a stretch in which
the model heard the right language. If that has not happened yet and U began less than 4.5 s
ago, the pipeline waits until it has, or until that time is up. Covered: the pipeline sends no
voice, and `utterance.done` carries `spokenBy: 'live'`. Not covered, or the channel is not
live at all: the pipeline speaks as it always did. So when live fails there is nothing to
switch, and when the pipeline fails for an utterance, the live voice was heard anyway and its
running words were on screen.

### Transport and security (`http/`)

- JSON text frames for events; binary frames (`[length][JSON header][payload]`) for audio in
  both directions. Everything from the browser is validated before it reaches the pipeline.
  The wire protocol is at version 3 (`PROTOCOL_VERSION` in `src/shared/protocol.ts`).
  Version 2 added `speech.start`. Version 3 added:
  - browser to server: `utterance.commit`, `live.open`, `live.close`, the `early` flag on
    `utterance.audio` (`utterance.cancel` now also withdraws an utterance sent ahead), and a
    binary frame `live.audio` (`channel`, `sampleRate: 16000`, `speech`) followed by PCM16;
  - server to browser: `live.state` (`off`, `connecting`, `ready` or `unavailable`, with a
    `detail` in words), `live.caption` (`kind` `source` or `target`, `text` is a delta to
    append), a binary frame `live.speech` (`channel`, `sampleRate: 24000`, `seq`, counting up
    from 0 for each session) followed by PCM16, `spokenBy: 'live'` on `utterance.done`, and
    `ServerInfo.live` (`available`, `label`, `detail`);
  - settings: `ChannelSettings.engine`, `'live'` or `'sentence'`.
- The server listens on 127.0.0.1 by default. A local server is reachable by every web page
  the user visits, so requests are checked for same origin and for a loopback `Host`
  (against cross-site requests and DNS rebinding).
- Any other listen address requires `ACCESS_TOKEN`; the server refuses to start without it.
- API keys live on the server (environment first, then `data/keys.json`) and are never sent
  to the browser; only masked hints are. The file is restricted to the current account when
  it is saved: mode 0600 on Linux and macOS, an access-control list (`icacls`) on Windows.
- The page is served with a strict Content-Security-Policy and loads nothing from third
  parties: fonts, the VAD model and the ONNX runtime are bundled.
- Transcripts and translations are not logged unless `LOG_TRANSCRIPTS=1`; request URLs are
  logged without their query string.
- The server uses its own HTTP client for the providers. It honours `HTTPS_PROXY`,
  `HTTP_PROXY` and `NO_PROXY`, including values set in `.env`, on every supported Node
  version. Only `NODE_EXTRA_CA_CERTS` (for a proxy that inspects TLS) has to be set in the
  real environment, because Node reads it at start-up.
- `.env`, the data folder and the built web app are found relative to the project folder,
  whatever the current directory is. A `.env` saved by Windows PowerShell 5.1 (UTF-16) is
  read correctly.
- Behind a reverse proxy the Host header no longer identifies the site, so `PUBLIC_ORIGIN`
  names the one origin requests may come from.

### The installed app on Windows (`packaging/`, `launcher.ts`, `launch.ts`)

The installer (`npm run package`) ships the built app, its production packages and the Node
that built it, and installs for one person without administrator rights. Its shortcuts run
`Tarjuman.exe`, a small C# program compiled with the C# compiler built into Windows. It
starts the bundled Node on `dist/server/launcher.js` without a window, and shows the
launcher's message in a message box when it fails. It is a program of its own, not a node.exe
patched to have no window, so the runtime keeps its publisher's signature.

The launcher reads `.env` like the server, puts the keys in `%APPDATA%\Tarjuman` (an update
or an uninstall keeps them) and asks `/api/health` whether a Tarjuman already answers on the
port. `{ ok: true, app: 'tarjuman' }` tells it apart from another program. If one answers, it
opens that page. Otherwise it starts the server detached and hidden with `--open
--exit-when-idle`, logs to `%LOCALAPPDATA%\Tarjuman\tarjuman.log`, and waits until it
answers. The server ends itself five minutes after the last page closes (`IdleExit`): with
no window, closing the browser is how a person ends Tarjuman. The installer stops the
server of its own installation (matched by the runtime's path, never another Node) before
an update and an uninstall. When VB-CABLE is missing, it offers to download it from
VB-Audio's site and run its setup, which asks for administrator approval. A silent
installation never installs the driver.

## Decisions and their reasons

| Decision                                                                       | Reason                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser + virtual cable instead of a Teams bot                                 | A bot that receives call audio must be a C#/.NET service on Windows in Azure with tenant-admin consent. The browser route needs no permissions from anyone and costs nothing.                                                                                                                                                                                  |
| Speech detection in the browser                                                | Saves quota and bandwidth, keeps silence away from recognizers, and makes endpointing tunable per user.                                                                                                                                                                                                                                                        |
| Own segmenter on top of the VAD library                                        | The library has no maximum segment length and no adaptive pause, both essential for interpreting monologues.                                                                                                                                                                                                                                                   |
| Multimodal model for Urdu recognition, with Whisper's text as a second opinion | Measured on recorded speech, the multimodal model alone wrote one Urdu utterance in five in the wrong script; with the second opinion word errors were 17.2 % (to German) and 16.7 % (to English) and it never left the script. Whisper is not an order of magnitude behind: the gap is smaller and the two complement each other. One call also replaces two. |
| Two engines per channel                                                        | Live is sooner and less exact; the sentence engine is exact and steerable. Neither replaces the other, and the sentence engine is also the automatic fallback.                                                                                                                                                                                                 |
| Utterances sent ahead, confirmed or withdrawn                                  | The pause that ends an utterance was dead time. Recognition now starts about 400 ms earlier, at the cost of work that is thrown away when the speaker goes on.                                                                                                                                                                                                 |
| Translator order by measurement                                                | Gemini Flash-Lite, then the three Groq models, then Gemma: Gemma did not answer within 15 s.                                                                                                                                                                                                                                                                   |
| Silence after speech for the live model                                        | The model holds the last clause back until it hears 1 to 2 s of silence; sending silence flushes it, `audioStreamEnd` does not.                                                                                                                                                                                                                                |
| Source language named to the live model                                        | It has no source-language field and guesses; without the hint Urdu was heard as English.                                                                                                                                                                                                                                                                       |
| Live channel only when its capture excludes this page's sound                  | Otherwise the model hears its own voice and translates it back.                                                                                                                                                                                                                                                                                                |
| LLM translation instead of classic MT                                          | The input is imperfect recognizer output. An LLM repairs it from context, keeps names and terms, and controls the form of address.                                                                                                                                                                                                                             |
| Edge read-aloud voices by default                                              | The only keyless source of natural Urdu voices. Azure AI Speech (same voices, official) is the configured upgrade and is preferred automatically once a key is present.                                                                                                                                                                                        |
| Hedged requests                                                                | A slow answer hurts a live conversation more than a failed one; a second request costs little.                                                                                                                                                                                                                                                                 |
| Single package, shared contracts                                               | One install, one build, and the protocol cannot drift between client and server.                                                                                                                                                                                                                                                                               |
| No database                                                                    | Settings live in the browser, keys in one file, transcripts only on screen until exported. Nothing to leak, nothing to migrate.                                                                                                                                                                                                                                |

## Testing

| Layer                                                    | How                                                                                                                                                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure logic (segmenter, chain, filters, prompt, protocol) | Vitest unit tests                                                                                                                                                                                                                                 |
| Providers                                                | Vitest with an injected `fetch`; the Edge voice against a local WebSocket stand-in; tokens against vectors from the reference implementation                                                                                                      |
| Live engine                                              | Vitest: `LiveChannel` against a fake model with an injected clock (opening, replacing, stall, wrong language, rest, coverage); `LiveFeeder` and the PCM stream of `OutputBus` as pure logic; the real WebSocket provider against a local stand-in |
| Sentences sent ahead, second opinion                     | Vitest: `Segmenter` (the ahead offer), `InterpreterSession` (commit, cancel, opinion), recognizer prompts                                                                                                                                         |
| Server                                                   | Vitest against the real app on a real socket, with mock providers                                                                                                                                                                                 |
| Everything together                                      | Playwright: real Chromium, recorded German speech as the microphone, mock providers                                                                                                                                                               |
| Real providers                                           | `npm run doctor` (including one live session), with your keys                                                                                                                                                                                     |
| Quality and speed against the real services              | `npm run bench`, see [scripts/bench/README.md](../scripts/bench/README.md)                                                                                                                                                                        |
