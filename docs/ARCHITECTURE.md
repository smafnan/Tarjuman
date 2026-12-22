# Architecture

Tarjuman is a small Node.js server and a web application, in one TypeScript project. The web
application runs in a browser, or on Windows in the desktop app's own window (see "The desktop
app on Windows").

```
src/shared/   contracts used by both sides: wire protocol, settings, REST shapes, languages
src/server/   Fastify + WebSocket server: providers, fallback chains, per-call pipeline
src/web/      React application: audio capture, speech segmentation, mixing, interface
src/desktop/  Windows app (Electron): window, engine process, bridge, listening to one program
src/server/room/  rooms: the hub and the app's link to it (src/shared/room.ts is their protocol)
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
Urdu. Urdu with a single letter of another script (Hindi's Devanagari, Bengali, Gurmukhi and
any other; `foreignScript`) is the wrong script everywhere: as the model's transcript, as a
second opinion (which is then not given), as a translation into Urdu, and in
`hallucination.ts`. Arabic script and Latin letters (the English mixed into Urdu) pass, and so
do digits, punctuation and symbols; German and English keep their own rules. Latin letters that
neither English nor German uses ("ð", "þ", "ý"; `wrongLetters`) are a softer sign, since a name
may carry one: they make the model's transcript and a second opinion unusable, so that the
other recognizer stands in, but never drop a sentence. With an explicit
`STT_PROVIDERS` order nobody is asked for a second opinion. Measured:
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

| Rule                 | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opening              | On `live.open`, and again when audio arrives after the session was lost and no rest applies. Audio that arrives while the session is being opened is kept, at most 5 s (the oldest goes first). A change of source or target language replaces the session.                                                                                                                                                                                                                                                                                                                                             |
| Replacing a session  | At a pause (1 s without speech) once the session is older than 8 minutes, or at once when the model announces the end with less than 15 s left. Two sessions are never opened within 12 s. The old session is closed once its voice has been quiet for 2 s (at most 6 s after it was replaced); the successor's voice takes over when the old one has paused for 0.5 s, and is held for at most 8 s meanwhile.                                                                                                                                                                                          |
| Silence after speech | The model says the last clause only after 1 to 2 s of silence, and `audioStreamEnd` does not flush it. Every stretch of speech is therefore followed by 3 s of non-speech audio: the browser's own, and where that stops short (no frame for 250 ms), silence made on the server.                                                                                                                                                                                                                                                                                                                       |
| Stall                | More than 6 s of speech were sent since the last output (words or audible voice): the session is closed and the channel rests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Wrong language       | What the model reports hearing is in the wrong script for the channel's source language (Latin letters for Urdu, Arabic letters for German or English), judged per stretch of speech and only with at least 12 letters. Two such stretches in a row count like a stall, because everything it says is then wrong. The log counts the letters of each script it wrote (`lettersByScript`), never its words, so a slip into English can be told from Urdu in Bengali letters. Urdu in Devanagari is right here: the model understood it and only chose the Hindi spelling, and its translation is spoken. |
| Rest                 | After a stall, a wrong language, a refused setup, a rate limit or an unexpected close the channel rests for 30 s, doubling up to 5 minutes; 2 minutes of healthy output reset it. A rejected key rests until the keys change. While it rests, the channel reports `unavailable` with the reason in words, and the sentence engine speaks.                                                                                                                                                                                                                                                               |
| Voice out            | Silent pieces are dropped once more than 500 ms of silence in a row were passed on. The pauses inside a sentence stay, the long ones are squeezed, so the voice does not fall behind.                                                                                                                                                                                                                                                                                                                                                                                                                   |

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

## The desktop app on Windows

The code is in `src/desktop/` and `packaging/`. The page is the same one a browser shows. The desktop app (Electron) wraps it in a window of
its own, runs the server for it, and adds what a browser page cannot do: listen to the sound
of one program. Nothing in the page depends on it (see "The bridge").

### Processes

| Process | Code                            | Job                                                                                                                                                                                           |
| ------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| main    | `src/desktop/main.ts`           | The windows, the engine's life, the bridge, the permission rules. One instance: a second start brings the open window to the front.                                                           |
| engine  | `src/desktop/server.ts`         | Tarjuman's server in an Electron utility process. It runs `startServer` from `src/server/start.ts`, which `src/server/index.ts` (the browser version) uses too. It listens on 127.0.0.1 only. |
| page    | `src/web/`                      | The same React app as in a browser, in a sandboxed window, loaded from the engine.                                                                                                            |
| helper  | `src/desktop/audio-helper/*.cs` | `TarjumanAudio.exe`, started per capture, and for one-off questions ("which programs play sound", "give the volume back").                                                                    |

The main process sets the engine's environment (`serverEnvironment` in `paths.ts`), waits up
to 30 seconds for its `ready` message, and writes what the engine prints to
`tarjuman.log`; the log of the start before stays as `tarjuman.previous.log`. A start that
fails is explained in a message box, because there is no console: port in use, port refused,
an invalid setting. When the engine stops unexpectedly the app offers to start it again. On
quit the main process first lets the captures give back their programs' volume, then asks
the engine to close its connections.

`paths.ts` decides where things are. Installed, keys and settings are in
`%APPDATA%\Tarjuman` (where the browser version's installer put them, so an update keeps
them), the log in `%LOCALAPPDATA%\Tarjuman`. Started from the project, the app uses the
project's `.env` and `data` folder and a profile of its own. `TARJUMAN_DESKTOP_HOME=<folder>`
moves everything into that folder, which is how the tests and a second copy stay apart.

### Why the page comes from a fixed local address

A page's settings (`localStorage`: languages, glossary, the chosen devices) belong to its address. A random port would start the app
with nothing at every start. The engine therefore always listens on port 18797
(`DEFAULT_DESKTOP_PORT`; `DESKTOP_PORT` changes it, and with it the address the settings
belong to), and the window loads `http://127.0.0.1:18797/`. `serverEnvironment` also forces
the host to 127.0.0.1 and removes `ACCESS_TOKEN`, `PUBLIC_ORIGIN` and `KEYS_WRITABLE`: a
settings file written for a server cannot open the app to other computers.

### The bridge (`src/shared/desktop.ts`, `preload.ts`, `src/web/src/desktop.ts`)

`src/shared/desktop.ts` is the contract: `DesktopBridge` (list programs, start and stop a
capture, change the program's volume, listen to capture events, tell the app that a call
is running, tell it the page's theme), the capture request and events, the list of calling
programs, and `pickCallProgram`. The preload script runs in an isolated world and exposes
`window.tarjumanDesktop` with `contextBridge`, and only to a page served over `http:`, not to
the empty window of the captions. The page reads it through `src/web/src/desktop.ts`; where
it is missing (every browser) the page offers the browser's own ways of listening.

Messages to the main process are accepted only from the main frame of the main window, at the
app's own address, and a capture request is validated again there (the target is a file
name, or "everything", and the volume a number). The sound itself cannot cross
`contextBridge`, which copies values and cannot carry a `MessagePort`: the preload script
posts a window message (`CAPTURE_PORT_MESSAGE`) to the page and transfers the port with it.

### How a program's sound reaches speech detection

```
TarjumanAudio.exe ─ stdout: PCM16 mono, 48 kHz ─▶ main ─ MessagePort ─▶ page
page: AudioWorklet pcm-source.js ─▶ MediaStreamDestination ─▶ the same capture as a microphone
```

1. The helper captures with Windows' "process loopback" (Windows 10 version 2004 or newer):
   the sound of one program together with everything it started, and never Tarjuman's own
   voice. "Everything this computer plays" is the same call with Tarjuman's process excluded.
   The Teams desktop app reaches neither (measured 2026-12-09 in Teams calls: the call's
   mixer entry moved, while captures of Teams, of its process that owns that entry, and of
   everything except one program stayed at exact zero; the classic loopback of the output
   Teams played on carried the call). For Teams the person sets Teams' speaker to an output
   nobody hears. Choosing Teams as the program, or automatic while Teams runs, then starts
   `capture --follow ms-teams.exe` (`HEARD_ONLY_ON_AN_OUTPUT` in `src/shared/desktop.ts`):
   twice a second the helper looks at the mixer entries of every output, and listens to the
   output on which an entry of Teams' process tree is playing, never the output the page
   names as its own (`avoidOutput`) nor one where Tarjuman's own processes play (except the
   helper itself: listening to an output gives it an entry there, measured). Teams opens
   those entries only when the call starts, so the capture usually begins before there is
   anything to find. An `output` event says where it listens, or that Teams plays only on an
   avoided output (after four seconds, longer than a chime at the start of a call). "What
   plays on" an output (`outputTarget`) captures one named output the same way
   (`--device NAME`). Either way the output is left as it is: Teams plays the call as
   silence on an output that is muted or turned all the way down (measured in a Teams call,
   although the loopback of an output is not affected by its mute or volume when another
   program plays there). The helper reports such an output (`silenced`, passed on as a
   `muted` event with the output's name) and the page warns. The page replays the original
   under the translation (`suppressesLocalPlayback`).
2. It writes 16-bit mono samples at 48 kHz to its standard output. The main process cuts the
   byte stream into whole samples (a pipe may hand over half of one, which would turn speech
   into noise) and posts them on a `MessagePort` that goes straight to the page, so the
   sound does not pass through the page's main thread.
3. `src/web/src/audio/appSource.ts` makes a `MediaStream` of it in an `AudioContext` at the
   same rate. The worklet `src/web/public/worklets/pcm-source.js` plays what has arrived and
   silence when nothing has: the pieces arrive unevenly, and nothing arrives while the program
   is quiet, but speech detection counts samples to measure pauses. It keeps 80 ms in hand
   and skips ahead when more than half a second has piled up. It is driven by the audio
   clock, like everything on the capture path.
4. The stream is an ordinary source: `excludesOwnAudio` is true, so the channel may use the
   live engine, and nothing else in the pipeline knows where the sound came from. When the
   program ends or the capture fails, the stream's track ends the way an unplugged device
   does, with a message.

### Turned down, not muted

Measured on Windows 11: what a capture delivers is the program's sound after its own mixer
volume and mute, and before the loudspeakers' volume. A muted program is silent for Tarjuman
too. So the program is turned down in the Windows volume mixer (to the volume of "Volume of
the call itself", 10 % by default, never below `APP_VOLUME_MIN`, 2 %), and the helper adds
what was taken away back to the captured sound. The sound is floating point at that point, so
nothing is lost. The recognizers hear the full level; the person hears the call quietly
under the translation. A program that is muted by someone else is reported as such
(`muted` event), and the page shows a warning, because nothing fails when a muted program is
listened to.

Windows remembers a program's volume after the program has ended, and nothing can change it
while the program has no mixer entry. Measured: a volume set on the entry of a program that
was just closed is accepted and has no effect; the next start of the program is still turned
down. So giving the volume back has four layers:

- A program is only kept turned down while its mixer entry is playing. The helper looks at
  the entries of the program several times a second: a playing entry is turned down, a silent
  one gets its own volume back at once. After a call has ended, nothing is turned down any
  more, whatever happens next. (An entry that starts to play is at full volume for that
  moment; the helper never raises captured sound past full scale, so nothing clips.)
- On a normal stop the helper is asked to quit (not killed) and restores the volume first.
  When the page reloads or its process dies, the main process stops every capture the same
  way, and `before-quit` waits until every capture has restored its program.
- Before it turns an entry down, the helper writes the entry's true volume into `volumes.txt`
  (the first note of an entry is its true volume; a later one could be Tarjuman's own). A
  note is only removed once the entry of a running program reports its own volume again.
- What stays noted (the helper was killed, or the program was closed while it played) is
  given back by `restore`, which the app runs at its start and every 20 seconds for as long
  as something is noted, never while a capture runs: it gives back what is noted for
  programs that have an entry, and keeps the notes of those that do not.

### Which processes belong to which program

A calling app is many processes. The helper looks at who started whom (`ProcessTree.RootOf`) and assigns each process that plays
sound to its topmost ancestor that is not a launcher: `explorer.exe`, services, shells and
terminals are launchers and end the climb. Process numbers are reused by Windows, so a
"parent" that is younger than its child is not one. The known calling apps (`CALL_PROGRAMS`,
passed with `--also`) are always themselves, whoever started them: a browser opens Zoom from a
meeting link, an updater starts Discord. They are also listed while they have not played a
sound yet. The capture then includes the root's whole process tree. One program that runs
twice is offered once, and the instance that is playing is the one listened to.

### The captions window

The browser version floats the captions with Document Picture-in-Picture. In Electron that
API answers but never shows a window, so the desktop app opens a window of its own. The page
calls `window.open` with the name `tarjuman-captions`; the main process allows exactly that
name at the app's own address and gives the new window its options: no frame (the captions
draw their own bar to move and close it), always on top (at the level Windows gives screen savers), not in the
taskbar, shown without taking the keyboard from the window the person is working in. Any
other window the page opens is refused; an `https:` link goes to the person's browser. The positions of both windows are remembered (`windowState.ts`, `windows.json`); a saved
position that is no longer on a screen, because a monitor was unplugged, is not used.

### Security

- The window has `contextIsolation` and `sandbox` on and `nodeIntegration` off; the
  developer tools exist only when the app runs from the project.
- Permissions are an allow-list, asked of the page's own address only: the microphone and
  the device list (never a camera), speaker selection, the window placement the captions
  need, and copying text (`policy.ts`). Everything else is refused.
- The window cannot navigate away from the app's address, and `webview` is refused. The
  engine's own checks of origin and `Host` (see "Transport and security") still apply.
- The engine is a separate process that holds the keys; the page never sees them.
- The packaged executable takes no orders from its environment. Its fuses are set so that it
  cannot run as plain Node (`ELECTRON_RUN_AS_NODE`), reads no `NODE_OPTIONS`, accepts no
  inspector switches, loads its code only from the archive `resources\app.asar`, and checks
  that archive's integrity when it starts. `scripts/package.mjs` starts the packaged app once
  with the integrity check on, and drops the check only if the app does not start with it.
- The installer is not signed.

### Packaging and the installer

`npm run package` (`scripts/package.mjs`): build; stage `dist/` and the production packages
(`npm ci --omit=dev`) in the temporary folder; refuse to go on if a staged file is a key or
settings file or contains one of this computer's keys; draw the icon; pack with
`@electron/packager` into an archive, with the audio helper and the icon next to it (Windows
cannot start a program from inside an archive); set the fuses; start the packaged app once
with offline fakes and ask it for its page; compile `packaging/tarjuman.iss` with Inno Setup 6.
The installer installs for one person without administrator rights. Before an update or an
uninstall it asks the running Tarjuman to close, so that programs get their volume back, and
ends what still runs, matched by full path in the installation folder, never by name. It
removes the Node runtime and `app` folder of the older browser version (2.0.x), which has the
same application id, so that version is updated. When no virtual cable is found it offers to
download VB-CABLE from VB-Audio and run its setup, which asks for administrator approval; a
silent installation never installs the driver. An uninstall asks whether to remove the keys and
settings in `%APPDATA%\Tarjuman`.

### What replaced the launcher

The browser version's installer used a small C# program (`Tarjuman.exe`) that started a
bundled Node hidden, opened the browser, and let the server end itself five minutes after
the last page closed. The desktop app has none of that: `Tarjuman.exe` is the app, there is
no hidden server to find and end, the window is the page, the app ends with its window,
and the single-instance lock takes the place of asking `/api/health` whether Tarjuman already
runs. The flags `--open` and `--exit-when-idle` of `src/server/index.ts`, and
`start-tarjuman.cmd` (`scripts/launch.mjs`), remain for the browser version.

## Rooms

The code is in `src/shared/room.ts` and `src/server/room/`.

### Why

A call carries one sound per speaker. Someone who speaks Urdu and lets the call hear German
is German for everybody. People without Tarjuman get exactly that, and nothing can be done
for them from here. Colleagues who have Tarjuman could each get their own language, but
their apps would only have the call's sound, which is already a translation: a translation
of a translation, with the errors of both.

In a room the apps pass each other what was really said. The speaker's app sends the
sentence as it understood it (its text and language, and the translations it made anyway),
and every other app turns that into its owner's language. That is one translation from the
original, whatever each person chose.

### The three parties

- **The page** (`controller.ts`, `RoomDialog.tsx`) decides when to join and leave, tells its
  server whether this person is in a call and heard in it, and hands a colleague's sentence
  to the pipeline as text. It never talks to the hub.
- **The app's own server** (`room/link.ts`, one `RoomLink` per session) is the room member.
  It keeps the connection to the hub, retries while the person wants to be in the room (after
  2, 4, 8, 15, then every 30 seconds), remembers the sentences it received for 30 seconds (at
  most 200, trimmed with every new one), and notes when other members were heard in the call.
- **The hub** (`room/hub.ts`, `room/hubServer.ts`, started by `src/server/hub.ts`) holds rooms
  and members and passes messages between members of one room. It has no providers and no
  keys. It does not look at audio and keeps no sentence longer than it takes to send it on.
  It pings every member every 15 seconds and drops one that did not answer the last ping: a
  laptop that went to sleep closes nothing. A member counts as heard in the call for at most
  2 minutes (`AUDIBLE_MAX_MS`) without saying so again, so that one app that stopped answering
  in the middle of a sentence cannot keep every other app from listening to the call.

### The two protocols

Page to its server is the wire protocol of `src/shared/protocol.ts`, now version 4. New
messages: `room.join` (code, name, and optionally the hub's address and token), `room.leave`
and `room.presence` (`active`, `audible`) from the page; `room.state` and `room.said` to the
page. `utterance.text` also carries the sentence's language, its translations and whether
to speak it. `ServerInfo.roomPreset` says that the installation has its own hub (`ROOM_SERVER`).
A dropped sentence can have the reason `duplicate`.

Server to hub is `src/shared/room.ts`, with its own `ROOM_PROTOCOL` (1), on the path `/room`.
Member to hub: `hello` (protocol, name, spoken language), `presence` and `said`. Hub to
member: `welcome`, `members`, `said` and `error`. The hub checks the protocol in `hello` and
sends the member away on a mismatch, so an old app is told to update rather than ignored.
Everything from the network is parsed with `parseRoomClientMessage` and
`parseRoomServerMessage`; limits are in `ROOM_LIMITS` (50 members, 1,200 characters a
sentence, 600 messages a minute).

The hub refuses a connection that carries an `Origin` header (a web page), and one without
the right bearer token, which is compared in constant time.

### How a sentence travels

1. A person speaks. Their app interprets it as always, and its server calls `RoomLink.say`
   with the sentence: text, language, translations, and `callLang`, the language the call
   hears it in (the speaker's own when their own voice goes into the call, the language of
   the translated voice otherwise).
2. The hub sends it to every other member that is `active` (in a call). A member that is not
   in a call neither sends nor receives sentences, so someone who forgot to leave a room hears
   nothing of a later meeting that uses its name.
3. The receiving server passes it to its page (`room.said`) and remembers its text.
4. The page sends `utterance.text` on the incoming channel, with the speaker's language and
   translations. The pipeline translates from the original unless a translation into this
   listener's language came with it. A sentence already in the listener's language is not
   translated. Whether the listener's app speaks a sentence is the page's decision (`voice`
   in `utterance.text`, from `hearFromRoom`): it does when the call does not carry the
   sentence in the listener's language (`callLang`). When the call does, a sentence said in
   that language is left to the speaker's own voice, and a translation is still spoken as
   long as the listener's app keeps the call low under its translated voice. The sentence
   shows under the speaker's name, also in the floating captions.

### How a repeat through the call's sound is avoided

The same sentence also reaches a listener as sound through the call, and their app would
recognise and translate it a second time. Two measures:

- **The gate.** `updateGates` in `controller.ts` closes the incoming channel while a member of
  the room other than this person is `audible` (heard in the call), and for `ROOM_TAIL_MS`
  (1.2 s) afterwards, because the call delivers the voice a little after the member's app says
  they have stopped. A member is audible only while `active`; the hub enforces that.
- **`sameSaying`.** What the recognizer still writes down from the incoming channel is compared
  with the sentences and translations received in the last 30 seconds
  (`RoomLink.repeats`), but only when its audio overlaps the time another member was heard in
  the call (from 1 s before the hub said so to 2 s after it said they stopped). If at least
  70 % of its words appear there, and it has at least three words, it is dropped with the
  reason `duplicate`, and shown nowhere. Short remarks such as "Ja." never count as a repeat,
  and a guest who reads a colleague's sentence back after the colleague stopped is kept.
- **The colleague's translations are checked.** Those a colleague's app sends with a sentence
  are used only when they pass `translationDefect`, the check every translator's answer
  passes; otherwise the listener's app translates the sentence itself.

Both depend on timing, between the presence message, the sentence and the sound of the call.
They have been tested with two app instances on one computer and typed text, not in a real
meeting of several people.

### What the hub does not do

It has no accounts: everyone with the token can join any room whose name they know. It does
not translate, store, replay or log sentences; its health answer (`/api/health`) gives only
the numbers of rooms and members. It does not decide who is heard in the call: each app says
so for itself. It does not detect languages: each sentence arrives with the language its
speaker's app was set to.

## Personal language choices (`src/web/src/ui/lib/languages.ts`)

A person has four language settings, two on each side:

| Setting              | Where it is stored                                                  |
| -------------------- | ------------------------------------------------------------------- |
| I speak              | `channels.outgoing.sourceLang`                                      |
| The call hears me in | `channels.outgoing.targetLang`, or my own voice (see below)         |
| They speak           | `channels.incoming.sourceLang`                                      |
| I hear them in       | `channels.incoming.targetLang`; `channels.incoming.speak` for voice |

In a call between two languages the sides mirror each other: what they speak is what the
call hears me in, and what I speak is what I hear them in. `isMirrored` tests exactly that.
While it holds, the menus in the top bar change the pair (`pairPatch`, `choosePair`) and the
swap button works. Once someone has made their own choices (`spokenPatch` when not mirrored,
`callPatch`, `hearPatch`) each menu changes its own side only and the swap button is hidden.

"My own voice" is `outgoing.speak = false` with the microphone's pass-through at full level:
the microphone goes through the virtual cable untouched, so the calling app notices nothing,
and the person's words are still written down and sent to the room. A language for "the call
hears me in" brings the translated voice back and takes the pass-through out. On the
incoming side the `speak` switch decides between a spoken translation and the call's own
voice with captions; with it off, the desktop app does not turn the calling program down.

"I hear them in" may be the language they speak. This is the one case in which a channel's
`targetLang` equals its `sourceLang`, and only the incoming channel may be set so
(`sanitizeSessionSettings`; `followsOriginal` tests for it). Nothing of the call's sound is
translated then, apart from further caption languages; the live engine is not used for that
side (`engineOf`), and the calling program keeps its volume. What colleagues in a room say
in other languages is still turned into that language.

## Decisions and their reasons

| Decision                                                                       | Reason                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser or desktop app + virtual cable instead of a Teams bot                  | A bot that receives call audio must be a C#/.NET service on Windows in Azure with tenant-admin consent. The browser route needs no permissions from anyone and costs nothing.                                                                                                                                                                                  |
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
| Desktop app: listen to the program, turn it down                               | A screen share with system audio needs a dialog at every call and also carries other sounds; a second cable needs a second setup. Windows can hand over one program's sound, but only after its own volume, so the program is turned down rather than muted.                                                                                                   |
| Desktop app: a fixed local address                                             | The page's settings and device choices belong to its address.                                                                                                                                                                                                                                                                                                  |

## Testing

| Layer                                                    | How                                                                                                                                                                                                                                                             |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure logic (segmenter, chain, filters, prompt, protocol) | Vitest unit tests                                                                                                                                                                                                                                               |
| Providers                                                | Vitest with an injected `fetch`; the Edge voice against a local WebSocket stand-in; tokens against vectors from the reference implementation                                                                                                                    |
| Live engine                                              | Vitest: `LiveChannel` against a fake model with an injected clock (opening, replacing, stall, wrong language, rest, coverage); `LiveFeeder` and the PCM stream of `OutputBus` as pure logic; the real WebSocket provider against a local stand-in               |
| Sentences sent ahead, second opinion                     | Vitest: `Segmenter` (the ahead offer), `InterpreterSession` (commit, cancel, opinion), recognizer prompts                                                                                                                                                       |
| Server                                                   | Vitest against the real app on a real socket, with mock providers                                                                                                                                                                                               |
| Everything together                                      | Playwright: real Chromium, recorded German speech as the microphone, mock providers                                                                                                                                                                             |
| The desktop app                                          | Vitest: where files go, permissions and addresses, window positions, the helper's answers and the byte stream. Playwright (`npm run test:desktop`): the built app with mock providers, its window, the captions window, listening to a program with real sound. |
| Real providers                                           | `npm run doctor` (including one live session), with your keys                                                                                                                                                                                                   |
| Quality and speed against the real services              | `npm run bench`, see [scripts/bench/README.md](../scripts/bench/README.md)                                                                                                                                                                                      |
