# Benchmark

`npm run bench` measures the real providers and the whole pipeline, so that every change to
speed or accuracy can be judged by numbers. Results are JSON files under `data/bench/results/`
(git-ignored) and a Markdown summary on the console.

## What it measures

| Suite  | What is called                                                                               | Numbers                                                                                                                         |
| ------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `stt`  | every recognizer directly, language pinned, no hints                                         | time, word and character error rate vs. the text                                                                                |
| `mt`   | every translator directly, all six directions, source text only                              | time, chrF++ vs. the parallel reference sentence                                                                                |
| `tts`  | every voice directly, the shortest, a middle and the longest sentence per language           | time, audio size                                                                                                                |
| `e2e`  | the app's own `InterpreterSession` with its real chains                                      | time to transcript, translation, first speech, done; WER of the transcript; chrF++ of the translation; which providers answered |
| `live` | the live engine (`LiveProvider`), one session per direction, audio streamed at speaking pace | first and last voice, WER of what it heard, chrF++ of what it said, whether it heard the right language                         |

Error rates ignore case, punctuation and vowel marks (the same normalisation as the app's
speech check). chrF++ is sacreBLEU's definition (character 1-6-grams and word 1-2-grams,
beta 2), scale 0 to 100. Times are medians and 90th percentiles over the successful calls,
without any waiting that the harness added. Connections are opened ahead of each call, as the
app does when somebody starts to speak.

## Run it

```
npm run bench:fetch                          # once: 30 sentences x 3 languages, a few minutes, streams several hundred MB
npm run bench                                # everything, 6 sentences per language or direction
npm run bench -- --suite mt --limit 10 --label before-prompt-change
npm run bench -- --suite stt --langs ur --providers gemini-audio,groq-whisper-large-v3
npm run bench -- --set meeting               # hand-written meeting sentences (see below)
npm run bench -- --mock --limit 2            # offline, to test the harness itself
npm run bench:compare -- data/bench/results/a.json data/bench/results/b.json
```

Options: `--suite stt|mt|tts|e2e|live|all` (commas allowed), `--set fleurs|meeting`, `--langs ur,de,en`,
`--limit N`, `--providers id,id` (ids as in `npm run doctor`), `--label text`, `--out file`,
`--mock`, `--sequential` (one provider at a time instead of all at once), `--no-ahead` (`e2e`: send
each utterance only when it is over, instead of 400 ms ahead as the browser does), `--verbose` (also print
what was heard and translated; otherwise no transcript is printed). API keys are never printed
or stored.

Use the same `--set`, `--limit` and `--langs` for runs you want to compare. The sentences are
spread evenly over the set, so a small `--limit` still covers all of it.

## Sets

- **fleurs**: 30 sentences read aloud in Urdu, German and English, with their texts, from the
  FLEURS test split (n-way parallel: the same sentence in all three languages). Real speakers,
  real recording conditions. The recordings are scaled to a normal speech level, because many
  of them are far quieter than a call and the app would discard them as silence.
- **meeting**: 14 parallel business-meeting sentences (`corpus/meeting.json`) with names,
  numbers, dates and English terms. They have no recordings: for `stt` and `e2e` they are spoken
  once by the app's own voice chain and cached under `data/bench/meeting/`. Synthetic speech is
  cleaner than a person on a call, so these error rates are friendlier than real ones. Needs
  ffmpeg (on the PATH, or set `FFMPEG`; `D:/ffmpeg-9.0.1-full_build/bin/ffmpeg.exe` is tried
  last). English terms inside Urdu text are written in Urdu script, as Urdu speakers write them;
  a recognizer that writes them in Latin letters loses a word there.

## Pacing and quota

The providers are free tiers. A provider is never called more often than its `requestsPerMinute`
minus 2, and never more than once per second. Different providers run in parallel unless
`--sequential` is given. After three refused requests in a row (rate limit or rejected key) the
rest of that provider's rows are skipped and listed in the notes. `e2e` leaves 8 seconds between
utterances; the app's own chains decide which provider answers, so `--providers` does not apply
there (set `STT_PROVIDERS`, `MT_PROVIDERS` or `TTS_PROVIDERS` to restrict them).

Requests per full default run (`--limit 6`, all languages): `stt` 18 per recognizer, `mt` 36 per
translator, `tts` 9 per voice, `e2e` 36 utterances, each of which can use one or two
recognizers, a translator and a voice (several recognizers when it hedges). Expect the Groq
translators (12 requests per minute) to take about 3 minutes in `mt`, and `e2e` about 8 minutes.

## Licence

The FLEURS data are by Conneau et al., "FLEURS: Few-shot Learning Evaluation of Universal
Representations of Speech" (2022), licensed CC-BY-4.0. They are downloaded to `data/` and are
not part of this repository.
