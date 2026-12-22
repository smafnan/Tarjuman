# Changelog

What changed in each released version of Tarjuman. Versions follow
[Semantic Versioning](https://semver.org/); the format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [2.2.4] - 2026-12-22

### Fixed

- The live voice no longer pauses for 30 seconds when the live engine writes down Urdu in Hindi
  letters. It had understood the words and translated them correctly, but the letters were taken
  for another language. English spoken on the Urdu side still counts as another language.

### Changed

- The conventions for contributors are in `CONTRIBUTING.md`.
- The project address that the Windows setup shows is no longer fixed in the script: it is the
  `origin` of the checkout the setup is built from. The app itself does not change.

## [2.2.3] - 2026-12-11

### Fixed

- A recognizer that understood an Urdu sentence (its German translation was right) wrote it
  down as gibberish in Latin letters with "ð", "þ" and "ý", and 2.2.2 let it through because
  Latin letters are allowed for the English mixed into Urdu. Latin letters that neither English
  nor German uses now make such a transcript unusable: the other recognizer's text stands in
  and the translation is kept, or the next recognizer is asked. Such text is not passed on as a
  hint either. Because a name can carry such a letter ("René"), this never drops a sentence on
  its own.

## [2.2.2] - 2026-12-11

### Fixed

- Urdu written in the letters of another script is no longer accepted. In a test call a
  recognizer wrote an Urdu sentence in Bengali letters, and only Hindi letters were caught.
  Now any letter outside Arabic script and Latin (for the English mixed into Urdu) counts as
  the wrong script: the other recognizer's text stands in and the translation is kept, or the
  next recognizer is asked. Such text is never passed on as a hint either. German and English
  are judged as before.

### Added

- When the live engine takes what it heard for another language, the log says how many letters
  of each script it wrote (for example 18 Bengali, 4 Latin), never the words, so that the cause
  can be found.

## [2.2.1] - 2026-12-11

A review of the whole project before delivery: security, installer, code, accessibility and
documentation.

### Security

- Dependencies: `ws` 8.23.2 (fixes [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr),
  memory exhaustion through unbounded pong replies), `glob` 14.0.9 and `minimatch` 11.0.12.
  `npm audit` reports no known vulnerability.
- The setup runs the VB-CABLE installer only when the downloaded package is exactly the expected
  file (SHA-256 pinned): it runs with administrator rights.
- The room server asks every member every 15 seconds whether it is still there and drops it when
  it does not answer, and a member counts as heard in the call for at most 2 minutes without
  saying so again. Before, a laptop that went to sleep while its translated voice played could
  keep every other member's app from listening to the call for hours.
- A room server address that only starts like a private address (`10.example.com`) is treated as
  an address on the internet and reached encrypted.
- The page may connect only to its own server (`connect-src 'self'`).
- The audio helper never receives a device or program name that starts with a dash.
- A colleague's translations from the room pass the same check as every translation before they
  are spoken; the meeting description and the glossary go into the translation prompt as single,
  cleaned lines.
- `npm run package` refuses to build from uncommitted changes (`--allow-dirty` for test builds),
  checks the staged files against the keys of the installed desktop app too, and checks that the
  installed Electron is the pinned one.

### Fixed

- A guest who read a colleague's sentence back ("Das Angebot gilt bis Freitag, ja") could be
  dropped as a repeat. Only speech that overlaps the time a colleague is heard in the call counts
  as a repeat now.
- The app's memory of colleagues' sentences is trimmed with every new sentence and capped, also
  in a call it does not listen to.
- Version information: `Tarjuman.exe` showed Electron's "Copyright (C) 2015 GitHub, Inc."; the
  setup and the audio helper had no company or copyright.
- Accessibility: screen readers no longer read the timing line of every new sentence; the Export
  menu is a plain list of buttons; the language menus show a visible focus ring.
- Documentation: two links into the architecture document, and the roadmap's statement about
  Teams calls.

### Added

- `THIRD-PARTY-NOTICES.txt` and `LICENSE.Tarjuman.txt` next to `Tarjuman.exe`: the licences of
  every package, font and model Tarjuman ships.
- The setup shows the licence, names the project's page, support and updates under Installed apps,
  and refuses to run twice at once.
- [docs/INSTALL.md](docs/INSTALL.md): installation step by step, including the VB-CABLE virtual
  cable, the free keys, the Teams settings and rooms.
- CI: actions pinned to commits, time limits, and `npm audit` for the shipped packages.

## [2.2.0] - 2026-12-10

The first public release.

- Desktop app for Windows that hears the calling program itself, including the Teams desktop
  app on the output it plays the call on.
- Personal language choices, and rooms that let several colleagues in one meeting each get their
  own language.
- Live and sentence engines per side; Urdu, German and English in all six directions.

[Unreleased]: ../../compare/v2.2.4...HEAD
[2.2.4]: ../../compare/v2.2.3...v2.2.4
[2.2.3]: ../../compare/v2.2.2...v2.2.3
[2.2.2]: ../../compare/v2.2.1...v2.2.2
[2.2.1]: ../../compare/v2.2.0...v2.2.1
[2.2.0]: ../../releases/tag/v2.2.0
