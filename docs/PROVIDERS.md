# Providers

Every step of the pipeline has several interchangeable providers behind a fallback chain.
This page lists them, what each costs, and how to change models or add your own.

Free-tier limits are what the providers or community trackers stated in November 2026.
They change often and some are not published at all, so Tarjuman does not rely on the
numbers: it reacts to what the provider answers (rate-limit responses, retry hints) and
moves on. `npm run doctor` shows the truth for your account.

Tarjuman also keeps to a per-minute budget of its own for most providers (the "Own budget"
column below), so that it stops asking before the provider answers "too many requests". When
a provider has used its budget it is skipped until the minute is over.

## Keys

| Key                     | Where to get it                                                       | Unlocks                                                                               |
| ----------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `GROQ_API_KEY`          | <https://console.groq.com/keys> (free, no card)                       | Whisper speech recognition; three translation models                                  |
| `GEMINI_API_KEY`        | <https://aistudio.google.com/apikey> (free, no card)                  | One-call audio translation (best Urdu); Gemini and Gemma translation; the live engine |
| `AZURE_SPEECH_KEY`      | Azure portal → Speech resource (free F0 tier; needs an Azure account) | Official neural voices                                                                |
| `OPENAI_COMPAT_API_KEY` | your provider                                                         | Any OpenAI-compatible chat endpoint as an extra translator                            |

You need at least one of the Groq and Gemini keys to recognize speech. Gemini alone is
enough; Groq adds fast German and English recognition, the second opinion for Urdu and a
fallback. The live engine needs the Gemini key.

On Google's free tier, Google may use what you send to improve its products. That covers the
audio streamed to the live model and the audio and text of the other Gemini calls. Keeping
Gemini out of `STT_PROVIDERS` and `MT_PROVIDERS` and setting `LIVE_ENGINE=off` keeps audio
away from Google entirely.

Keys can be set in `.env` or pasted in the app (Settings → API keys). The environment wins.
Keys pasted in the app are saved in `data/keys.json`, which is restricted to your own
account: by file mode 0600 on Linux and macOS, by an access-control list on Windows.

## Speech recognition

| Id                            | Service · model                  | Free tier (approx.)                           | Own budget    | Notes                                                                                                                                         |
| ----------------------------- | -------------------------------- | --------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `gemini-audio`                | Google · `gemini-3.5-flash-lite` | ~10–15 requests/min, ~500/day, unpublished    | 8 per minute  | Hears the audio and returns transcript **and** translations in one call. First choice for Urdu; takes the second opinion. Does not run ahead. |
| `groq-whisper-large-v3`       | Groq · `whisper-large-v3`        | 20 requests/min, 2,000/day, 2 h of audio/hour | 18 per minute | First choice for German and English. May run ahead of the end of an utterance; writes the second opinion for Urdu.                            |
| `groq-whisper-large-v3-turbo` | Groq · `whisper-large-v3-turbo`  | same, separate bucket                         | 18 per minute | Overflow.                                                                                                                                     |

**Roles.** Every recognizer except `gemini-audio` may start before an utterance is known to be
over (the browser offers it at the first short pause, about 400 ms early; see
[ARCHITECTURE.md](ARCHITECTURE.md)); a recognizer that also translates is only asked once the
utterance is confirmed. For Urdu the quick Whisper model writes a second opinion that
`gemini-audio` is given as quoted data, and waits for it at most 700 ms. An explicit
`STT_PROVIDERS` order is taken literally and asks nobody for a second opinion. The recognizers
hedge after 1.5 s (`gemini-audio` after 3.5 s plus 0.12 s per second of audio).

Fast, continuous Urdu can use more than the 8 requests a minute that Tarjuman allows itself
for `gemini-audio`. It then falls back to Whisper for the rest of that minute.

**Measured** (recorded speech, the developer's keys; the number of recordings is small, see
the README): word errors for Urdu to German 30.7 % before the second opinion and ahead-start,
17.2 % after; Urdu to English 20.0 % and 16.7 %. German and English with Whisper: 4 % for the
four directions starting in those languages. Alone, the multimodal recognizer wrote one Urdu
utterance in five in Latin letters or Hindi script; with the second opinion it never left
the script. The language is always pinned (never auto-detected), which also prevents Urdu from
coming back as Hindi in Devanagari script.

## Translation

| Id                  | Service · model                  | Free tier (approx.)                          | Own budget    | Notes                                                                                               |
| ------------------- | -------------------------------- | -------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------- |
| `gemini-flash-lite` | Google · `gemini-3.5-flash-lite` | shared with `gemini-audio`                   | 6 per minute  | First. chrF++ 60, median 0.8 s.                                                                     |
| `groq-gpt-oss-120b` | Groq · `openai/gpt-oss-120b`     | 30 requests/min, 1,000/day, 8,000 tokens/min | 14 per minute | chrF++ 58, median 0.7 s.                                                                            |
| `groq-qwen3-8-27b`  | Groq · `qwen/qwen3.8-27b`        | same, separate bucket                        | 14 per minute | chrF++ 57, median 0.4 s.                                                                            |
| `groq-gpt-oss-20b`  | Groq · `openai/gpt-oss-20b`      | same, separate bucket                        | 14 per minute | chrF++ 57, median 0.6 s.                                                                            |
| `gemma`             | Google · `gemma-4-31b-it`        | ~15 requests/min, ~1,500/day, unpublished    | 12 per minute | Same key, separate quota. Did not answer within 15 s when tried, so it comes after the Groq models. |
| `custom`            | whatever you configure           | —                                            | none          | `OPENAI_COMPAT_BASE_URL` + `OPENAI_COMPAT_MODEL` (+ key).                                           |
| `mymemory`          | MyMemory                         | 5,000 characters/day without key             | 30 per minute | Keyless safety net. No context, glossary or register; basic quality.                                |

All LLM providers receive the same interpreter prompt: the last few turns of the
conversation, your glossary, the meeting description and the form of address. The order above
is the order of the chain; it follows chrF++ over the same sentences in all six directions
(0 to 100, higher is better) and the median time, and translators are hedged after 1.5 s. With
the second opinion in place, translation over all directions scored 54.8 chrF++ (53.8
before).

## Live model

| Id                      | Service · model                                                    | Free tier                                         | Notes                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gemini-live-translate` | Google · `gemini-3.5-live-translate-preview` (Live API, WebSocket) | no charge; the concurrency limit is not published | Speech to speech while the speaker talks. Works with the free AI Studio key, two sessions at once, in all six directions. Uses the `GEMINI_API_KEY`. |

The model id is `LIVE_MODEL` in `.env` (one id, not a list; `npm run doctor` opens a session
with it). `LIVE_ENGINE=off` is a guarantee: no session with a live model is ever opened,
whatever is chosen in the app, and every channel is interpreted sentence by sentence.

What to know about it, all measured:

- The first voice came 1.2 to 3.9 s after the speaker started, and the voice ended 1.6 to
  3.9 s after the speaker stopped. It holds the last clause back until it has heard 1 to 2 s
  of silence.
- It has no source-language field; the language is guessed. Tarjuman names the source
  language in the system instruction, and with it the model heard the right language in 36 of
  36 recordings.
- It does not apply a glossary or a form of address (a glossary in the system instruction was
  not applied in one test), so those are ignored in live mode.
- A connection ends at about ten minutes; Tarjuman replaces the session at a pause before
  that. An 11-minute run on the real service, across a replacement, covered 46 of 46
  sentences. Reports from August and September 2026 describe stalls, so the stall rules and
  the automatic fall back to the sentence engine are part of the design.
- Compared with the sentence engine on the same 36 recordings it is sooner and less exact;
  the table is in the README.

## Voice

| Id            | Service                              | Free tier                           | Own budget   | Notes                                                                                                                                                          |
| ------------- | ------------------------------------ | ----------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `azure`       | Azure AI Speech                      | 0.5 million characters/month (F0)   | none         | Official API. Tried first when a key is present.                                                                                                               |
| `edge`        | Microsoft Edge read-aloud endpoint   | no key, limits unpublished          | none         | Same neural voices. Unofficial: may change or stop without notice.                                                                                             |
| `gemini-tts`  | Google · `gemini-3.8-flash-lite-tts` | 3 requests/min (same key as Gemini) | 3 per minute | Backup only: speaks the sentences the other voices fail on or are slow with (it starts beside a voice still silent after 2.5 s). Model id: `GEMINI_TTS_MODEL`. |
| browser voice | the browser's speech synthesis       | free                                | none         | Last resort when the server cannot produce audio. Cannot be routed to the virtual microphone.                                                                  |

The browser voice is used only while "Use the browser's voice if the server voice fails"
is switched on (Settings → Audio; it is on by default). The first sentence of a translation is synthesized and played on its
own, and the rest follows while it plays.

The keyless voice (`edge`) is quick only for text it has spoken before, because it caches.
For new text it sends nothing for 0.6 to 1.8 s (German) or 0.9 to 5 s (Urdu, growing with the
length) and then everything at once. Tarjuman therefore keeps the first Urdu piece to at most
55 characters and keeps two connections waiting for requests instead of one. Azure AI Speech
was not measured in this round.

On 2026-12-10 the two Pakistani Urdu voices of the keyless endpoint were slower still: about
7 s for a new sentence, or the connection dropped before the audio was complete. The two Indian
Urdu voices took about 1 s, as quick as German and English. So with `edge`, Urdu is spoken by
`ur-IN-GulNeural` unless a voice is chosen under Settings; Uzma and Asad can still be chosen.
This is one afternoon's measurement from one network; Azure keeps Uzma as its first Urdu voice.

Voices: Urdu `ur-PK-UzmaNeural`, `ur-PK-AsadNeural`, `ur-IN-GulNeural`, `ur-IN-SalmanNeural`;
German `de-DE-KatjaNeural`, `de-DE-ConradNeural` and others; English multilingual voices.
The list is in `src/server/providers/tts/voices.ts`.

## Changing models

Providers retire models regularly. All ids are configurable in `.env`:

```bash
GEMINI_MODEL=gemini-3.5-flash-lite            # candidates, first preferred
GEMMA_MODEL=gemma-4-31b-it
GROQ_STT_MODELS=whisper-large-v3,whisper-large-v3-turbo
GROQ_MT_MODELS=openai/gpt-oss-120b,qwen/qwen3.8-27b,openai/gpt-oss-20b
LIVE_MODEL=gemini-3.5-live-translate-preview  # one id
```

Gemini providers also carry built-in fallback ids and move to the next one automatically
when Google answers "model not found". For Groq, each listed model becomes its own
provider (id `groq-<model name>`), so a retired model only disables that one entry.

## Choosing which providers are used

```bash
STT_PROVIDERS=groq-whisper-large-v3,groq-whisper-large-v3-turbo   # e.g. never send audio to Google
MT_PROVIDERS=groq-gpt-oss-120b,gemini-flash-lite
TTS_PROVIDERS=azure,edge
```

A list is **exclusive**: only the listed providers are used, in that order. Anything not
listed is never contacted, which is what makes "keep audio away from provider X" or
"translate locally only" a guarantee. Unknown ids are reported when the server starts.
Without a list, all providers are used in their default order. Setting `STT_PROVIDERS` also
switches off the per-language preference (the multimodal recognizer first for Urdu, Whisper
first for German and English).

The Gemini recognizer normally translates in the same call. With an `MT_PROVIDERS` list
that does not contain `gemini-flash-lite` it only transcribes, and the translation is done
by the translators you listed.

These lists do not apply to the live model: only `LIVE_ENGINE=off` stops it.

The ids are shown in square brackets by `npm run doctor`, and in the list that opens when
you click the service dots at the top of the app.

Note that the keyless MyMemory translator is part of the default chain: when every other
translator fails or is slow, the sentence is sent to it. Leave it out of `MT_PROVIDERS` if
that is not acceptable.

## A fully local translator

Any OpenAI-compatible server works, for example [Ollama](https://ollama.com):

```bash
OPENAI_COMPAT_BASE_URL=http://localhost:11434/v1
OPENAI_COMPAT_MODEL=gemma3:12b
MT_PROVIDERS=custom
```

No key, no quota, and because the list is exclusive nothing leaves the machine for the
translation step. Quality and speed depend on the model and your hardware.

## Tried and not used

| What                                                        | Measured                                                                                                          | Why not                                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Google's transcribe model `gemini-3.5-transcribe`, for Urdu | Wrote two of four clips wrong entirely; small free quota.                                                         | Unusable for Urdu.                                                            |
| The bigger Flash model `gemini-3.8-flash`                   | Heard Urdu as well as `gemini-3.5-flash-lite` (17 % against 20 % word errors) but took 4 to 5 s instead of 1.8 s. | No better, much slower.                                                       |
| Google's speech models, as the main voice                   | Answer in 0.5 s and speak Urdu intelligibly.                                                                      | The free tier allows 3 requests a minute. Used as the backup voice instead.   |
| A lower temperature for the Urdu recognizer                 | Recognition got worse.                                                                                            | Not adopted.                                                                  |
| A glossary or source-language field for the live model      | The glossary was not applied in one test; `sourceLanguageCode` is rejected.                                       | Not controllable; the source language goes in the system instruction instead. |

## Paying for it later

The upgrade path needs configuration, not code:

| Step                             | Free now         | Paid upgrade                                     | What you gain                                    |
| -------------------------------- | ---------------- | ------------------------------------------------ | ------------------------------------------------ |
| Voice                            | Edge endpoint    | Azure AI Speech (same voices)                    | A supported API, EU regions, no surprise outages |
| Recognition + translation + live | Gemini free tier | The same key with billing enabled                | Higher limits, paid-tier data terms              |
| Recognition                      | Groq free tier   | Groq developer tier                              | Higher limits                                    |
| Translation                      | free models      | Any stronger model through the `custom` endpoint | Quality                                          |

## Adding a provider

1. Implement `SttProvider`, `MtProvider` or `TtsProvider` from
   `src/server/providers/types.ts` in its own file. Throw `ProviderError` with the right
   kind; use `httpRequest` from `http.ts` so failures are classified consistently.
2. Construct it in `buildProviders` in `src/server/services.ts`; add its key to
   `KEY_DEFINITIONS` if it needs one.
3. Add tests with an injected `fetch` (see `models.test.ts`).
4. Document it here and in `.env.example`.

Nothing else changes: the chain, the pipeline, diagnostics and the interface pick it up.
