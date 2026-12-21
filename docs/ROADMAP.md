# Roadmap

What the app does today is described in the README. This is what is not done, in the order
that makes it more useful per unit of effort. The live engine, sending utterances ahead, the
second opinion for Urdu and all six language directions are built and measured on recorded
speech; they are not listed here.

## 1. Confirm on real calls

The measurements are read-aloud recordings, six per direction. What they cannot show is below.

- Run `npm run doctor` with real keys and fix whatever the providers have changed since.
- One full call per calling app and operating system in use, following
  [CALL-APPS.md](CALL-APPS.md) and [TEAMS-SETUP.md](TEAMS-SETUP.md). Nobody has yet tried a
  real call in each app. That includes the desktop app listening to the Teams desktop app:
  listening on a named output ("What plays on" that output) has worked in real Teams calls;
  only "Automatic", which finds that output by itself, has not been tried in one yet.
- Run `npm run bench` on your own voices (20 Urdu sentences, several with English terms, and
  20 German ones) to confirm the default recognizer order for you.
- Watch the live engine over a working day. Its concurrency limit on the free tier is not
  published, and reports from August and September 2026 describe stalls. The stall rules and
  the fall back to the sentence engine are tested with a fake model and for 11 minutes on the
  real service, not for hours.
- Tune "Pause that ends a sentence" and the detection sensitivity for your rooms and headsets.
- A real meeting of several people in a room (see [DEPLOYMENT.md](DEPLOYMENT.md)). The way the
  apps avoid hearing a colleague twice, by closing the call's sound while a colleague is heard
  and by comparing text, depends on timing, and has been tried only with two app instances on
  one computer and typed text.

## 2. Sooner and more exact

What the measurements point to:

- **Urdu to German and Urdu to English are the slowest sentence directions** (2.8 s and 2.4 s
  from the end of the utterance to the first voice, against 1.6 to 1.8 s for the others) and
  the least exact in recognition (17.2 % and 16.7 % word errors). Urdu recognition is the
  weak link; try other models for it as they appear on the free tier.
- **Urdu voice synthesis is slow on long sentences.** The keyless voice sends nothing for 0.9
  to 5 s for new Urdu text. A voice that streams, or a faster one, would help more than any
  other single change. Google's speech models answer in 0.5 s but the free tier allows 3
  requests a minute.
- **Eager (speculative) recognition**: start recognizing while the speaker is still talking
  and correct it, instead of only after the first short pause.
- **Streamed translation into the voice**: speak the first clause of a translation before the
  rest is translated.
- **Close the gap of the live engine**: it is 2.5 to 3 s behind because the model holds the
  last clause back until it hears 1 to 2 s of silence. Its translation scored 35 to 59 chrF++
  against 42 to 66 for the sentence engine before the speed-up; if Google's model improves,
  re-run the benchmark and reconsider the defaults.
- A glossary and form of address for live mode, if the model learns to apply them. Today
  they apply to the sentence engine and the captions only.

## 3. Quality of life

- Interim captions while a sentence is still being spoken (live mode already shows the
  model's running words).
- A glossary that learns: one click on a wrong term in the transcript adds a correction.
- Speaker names in the transcript when several people share one side. Colleagues in a room
  already appear by name; people without Tarjuman on the call do not.
- Recognising the language of each sentence by itself, so that "They speak" is not one fixed
  language. Recognition is pinned to a language on purpose: automatic detection turned Urdu
  into Hindi too often.
- Giving people without the app more than the one language each speaker sends. A call carries
  one sound per speaker, so this needs a way to reach them outside the call, such as the shared
  room link under "Easier setup".
- Roman Urdu captions as an option.
- A meeting summary and action items from the exported transcript.
- Speech detection model v6, after comparing it with v5 on real recordings.

## 4. Easier setup

- A virtual microphone of Tarjuman's own for the desktop app. It already listens to the
  calling program directly, with no sharing dialog and no second cable, but the translated
  voice still reaches the call through a separate virtual cable (VB-CABLE).
- A signed installer, so that Windows SmartScreen does not warn, and a desktop app for macOS.
- A browser extension that acts as a virtual microphone, so the cable is not needed.
- Captions inside Teams itself: Teams accepts caption lines from external captioners
  (CART) through a per-meeting URL, so everyone in the meeting could switch on Tarjuman's
  captions in the normal Teams caption view.
- A shared room: a link the other side opens on a phone to read and hear the translation,
  for meetings outside Teams.

## 5. Production

- Paid tiers for the providers already integrated (see [PROVIDERS.md](PROVIDERS.md)): Azure AI
  Speech in an EU region for voices, Gemini with billing for recognition, translation and the
  live engine. Free-tier data terms let Google use what is sent to it.
- Accounts for the room hub. Today everyone who has its token can join any room whose name
  they know.
- Hosted deployment behind single sign-on, with per-user settings and usage reporting.
- A data-protection review: processing agreements with the providers, a retention policy
  (today nothing is stored), consent wording for participants.
- An interpreter that joins the meeting as a participant, so nobody runs anything locally.
  Microsoft's route for that (a real-time media bot) requires a C#/.NET service on Windows
  in Azure and tenant-admin consent; Azure Communication Services is the alternative.
- More language pairs: adding one is a registry entry, voices and a few phrases (see
  [CONTRIBUTING.md](../CONTRIBUTING.md)).

## Not planned

- Microsoft's own Interpreter in Teams does not offer Urdu, and Teams' translated captions
  are text only and need a paid licence; Tarjuman exists because of that gap, and would be
  retired for any language pair Teams starts to cover well.
- Meta's SeamlessM4T covers Urdu and German speech to speech, but its licence is
  non-commercial.
