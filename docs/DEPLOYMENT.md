# Tarjuman for a whole office

Version 2.2.0 lets several people of one office use Tarjuman in the same meeting, each with
their own languages. This page is for whoever sets that up. For one person on one computer,
the [README](../README.md) is enough.

How it works, in short: every person runs the desktop app on their own computer. The apps
find each other through a small program, the **hub**, which the office runs once. The hub
only passes sentences between the apps of one meeting. It needs no keys and hears no audio.
The reasons are in [ARCHITECTURE.md](ARCHITECTURE.md#rooms).

## What each person needs

- **The desktop app** (Windows 10 version 1809 or newer, 64-bit; listening to one program
  needs version 2004 or newer). See "Windows: the desktop app" in the README.
- **A virtual cable**, so that the translated voice reaches the calling app. Without one,
  the person still reads and hears the others, but the call hears only their own voice.
- **Keys**: a free Groq key, a free Gemini key, or both. Tarjuman needs at least one of them
  to understand speech.
- **The address and token of the hub**, once the office has one.

## Three things to decide first

The code does not decide these for you. Each has a cost.

### 1. Where the keys come from

- **Every person adds their own free key** under Settings. A free key is sized for one
  person: the README says to expect roughly one to three hours of conversation a day before
  limits bite, and [PROVIDERS.md](PROVIDERS.md) says the providers' limits change often and
  some are not published. Tarjuman reacts to what a provider answers and moves on to the
  next one, so a limit slows a call down and does not end it.
- **The office buys keys** and puts the same `keys.json` in each person's
  `%APPDATA%\Tarjuman` folder. PROVIDERS.md, "Paying for it later", says what the paid
  tiers change: higher limits and different data terms. One file with keys is a secret: keep
  it away from shared folders and mail.
- **Several people on one free key** will hit its rate limits. Do not plan on it.

A key can also be set in the `.env` of the same folder (`GROQ_API_KEY`, `GEMINI_API_KEY`).
The `.env` wins, and a key set there cannot be changed from the app.

### 2. Who runs the hub, and where

One program, running whenever a meeting is on, on a computer that every participant reaches.
Inside the office network this can be any PC that stays on. Off the office network (people
at home, a second office) it must be reachable from the internet, and then it belongs behind
a reverse proxy with TLS: the sentences of the meeting pass through it. See
[Running the hub](#running-the-hub).

Everyone who has the token can join any room whose name they know. There are no user
accounts. Choose a token that is not guessed, and give it only to people of the office.

### 3. Data protection

Speech and text leave each person's computer for the providers that person's keys belong
to. In a room it is more than before:

- the speaker's app sends their audio to its providers, as always;
- the speaker's app sends each sentence as text, with its translations, to the hub, which
  passes it on and keeps nothing;
- every other app in the room translates that text through its own providers, with its
  owner's keys.

So the text of a sentence reaches the providers of everyone who listens. The README ("What
it uses", "Things to know before a real meeting") and [PROVIDERS.md](PROVIDERS.md) say what
is known about the free tiers: they may come with weaker data terms, Google may use what is
sent to it on its free tier, and Google's terms require its paid tier for users in the EEA,
the UK and Switzerland. That matters for colleagues in the EU. PROVIDERS.md also shows how
to keep a provider out of use. This page gives no legal advice; ask whoever is responsible
for data protection in your office, and tell the participants that the call is interpreted
by software.

## Installing on many computers

Download `Tarjuman-Setup-<version>.exe` from the Releases page of this repository, where each
release also lists the file's SHA-256 checksum. Or build it yourself, on a Windows computer
with Inno Setup 6:

```
npm ci
npm run package
```

That writes `release\Tarjuman-Setup-<version>.exe`. Copy the file to the computers, or to a
share they can read.

A silent installation, for a script or a software distribution tool:

```
Tarjuman-Setup-2.2.0.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
```

What it does and does not do (from `packaging/tarjuman.iss`):

- It installs for the person who runs it, without administrator rights, into
  `%LOCALAPPDATA%\Programs\Tarjuman`.
- It never installs the virtual cable. That driver needs administrator approval and a
  restart, and a silent installation does not ask for either. Install VB-CABLE separately
  (see the README, "Limits, plainly"), or have each person run the normal setup once.
- It does not start the app afterwards. It makes the Start menu entry and a desktop icon;
  pass `/MERGETASKS="!desktopicon"` to leave the desktop icon out.
- It stops a running Tarjuman before it replaces it. It does not touch keys or settings.
- A silent uninstallation keeps `%APPDATA%\Tarjuman`, because nobody is there to be asked.
- The setup file is not signed. Windows SmartScreen warns about it, and some company
  computers do not run unsigned programs.

Where the app keeps its things, per person:

| What                      | Where                                                              |
| ------------------------- | ------------------------------------------------------------------ |
| Keys                      | `%APPDATA%\Tarjuman\keys.json`                                     |
| Settings for the app      | `%APPDATA%\Tarjuman\.env`                                          |
| Languages, devices, names | `%APPDATA%\Tarjuman\profile`                                       |
| Log of the last start     | `%LOCALAPPDATA%\Tarjuman\tarjuman.log` and `tarjuman.previous.log` |

### One settings file for everyone

Put the hub's address and token in `%APPDATA%\Tarjuman\.env` on every computer, and start
the app again:

```
ROOM_SERVER=http://office-pc:8790
ROOM_TOKEN=the-office-secret
```

People then only type their name and the name of the room. Without these two lines they
can type the address and the token into the Room dialog instead; a token typed there is sent
only to the address typed with it.

How an address is read: written with `http://` or `ws://`, it is reached without TLS;
with `https://` or `wss://`, with TLS. Written without any of these, it is reached with TLS
(`wss`), unless it is the name of a computer without a dot (`office-pc`), this computer, or
a private address (`10.`, `192.168.`, `172.16.` to `172.31.`). For a name such as
`pc.office.example` on the office network, write `http://` in front.

If the office has a proxy for the internet, add it to the same file; see "Behind a company
proxy" in the README. The connection to the hub goes through that proxy too, except for
this computer, names without a dot (`office-pc`) and private addresses (`10.`, `192.168.`,
`172.16.` to `172.31.`). A hub with a name that has a dot, such as `pc.office.example`, is
reached through the proxy, which must then be able to reach it (`NO_PROXY` is not read for
the hub).

A script that writes the file for the current user, in PowerShell:

```
New-Item -ItemType Directory -Force "$env:APPDATA\Tarjuman" | Out-Null
Add-Content -Encoding ascii "$env:APPDATA\Tarjuman\.env" "ROOM_SERVER=http://office-pc:8790", "ROOM_TOKEN=the-office-secret"
```

Run it once only: it appends. If the file exists already, edit it instead.

## Running the hub

The hub is part of the same project. It needs Node.js 22.13 or newer.

### On a computer of the office

```
npm ci
npm run build
```

Set the token and start it. In PowerShell:

```
$env:HUB_TOKEN = "the-office-secret"
npm run hub
```

or write `HUB_TOKEN=the-office-secret` into the project's `.env`. The hub listens on all
interfaces, port 8790. Windows Firewall must allow that port for the office network; the
first start usually asks.

| Setting     | Meaning                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------- |
| `HUB_TOKEN` | Required, at least 8 characters. The same value goes into the apps as `ROOM_TOKEN`.         |
| `HUB_PORT`  | Default 8790.                                                                               |
| `HUB_HOST`  | Default `0.0.0.0` (every interface). A hub that only its own computer reaches is of no use. |

Without `HUB_TOKEN` the hub does not start and says so. The hub is an ordinary program: if
it should start with the computer, a scheduled task or a Windows service is for the office
to set up; the project does not provide one.

### With Docker

This is written from the `Dockerfile` and has not been run. The image already contains the
hub; only the command is different. The image's own health check asks the app's port 8787,
so the service must replace it.

```yaml
services:
  tarjuman-hub:
    build: .
    restart: unless-stopped
    command: ['node', '--enable-source-maps', 'dist/server/hub.js']
    ports:
      - '8790:8790'
    environment:
      HUB_TOKEN: ${HUB_TOKEN:?Set HUB_TOKEN (at least 8 characters)}
      HUB_PORT: 8790
      HUB_HOST: 0.0.0.0
    healthcheck:
      test:
        [
          'CMD',
          'node',
          '-e',
          "fetch('http://127.0.0.1:8790/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ]
      interval: 30s
      timeout: 5s
      retries: 3
```

Start it with `HUB_TOKEN` set in the environment or in a `.env` next to the file.

### Outside the office network

Put a reverse proxy with a certificate in front of the hub, and publish the hub's port on
the local machine only (`127.0.0.1:8790:8790` in the compose file above). The proxy must

- pass WebSocket connections on the path `/room`,
- pass the `Authorization` header on unchanged,
- keep an idle connection open: nobody may speak for minutes,
- not add an `Origin` header: the hub refuses connections that carry one, because only the
  app's own engine joins rooms, never a web page.

The apps then use `ROOM_SERVER=https://hub.office.example` (or just `hub.office.example`).
A proxy that forwards WebSockets without further settings, such as Caddy's `reverse_proxy`,
is enough in principle; this has not been tried here.

## Checking it

1. Open `http://<hub>:8790/api/health`. It answers
   `{"ok":true,"app":"tarjuman-hub","rooms":0,"members":0}`. Rooms and members are the only
   things the hub ever reports about itself.
2. On two computers, open the app, click **Room**, enter a name and the same room name, and
   join. Each computer lists the other under the room's members.
3. Both people start their microphone or capture. A member shows "in the call" when their
   app is listening or their microphone is on. Say something on one computer: the other
   shows it under the speaker's name.

## How a meeting goes

1. Everyone joins the call as usual, with the virtual cable as microphone.
2. Each person sets their own languages under Settings → Languages: what they speak, what
   the call hears them in (a translated voice, or their own voice), what the people without
   Tarjuman speak, and what they hear them in. Someone who understands the other office
   chooses that office's own language there: they then hear those people as they are, and
   their app translates nothing of the call's sound.
3. Everyone joins the room, with the same room name. Capitals and spaces do not matter.
4. Everyone starts their microphone and the capture of the call.

People without Tarjuman, such as the other office, hear exactly what each speaker lets the
call hear: one language per speaker. Someone who speaks Urdu and lets the call hear German
is German for the other office, and for everyone else who does not use the room.

Colleagues in the room get a sentence as text, from the original, and their app turns it
into their language. While a colleague of the room is heard in the call, the other apps do
not listen to the call's sound; a comparison of text drops what still slips through.

## Updating

Install the new setup file over the old one: it keeps keys and settings. The hub and the
apps must speak the same room protocol. When they do not, the hub refuses the app with
"This Tarjuman and the room server are of different versions. Update the older one."

## When something does not work

| What you see                                                    | What it means                                                                                                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "No room server is set"                                         | The app has no address. Set `ROOM_SERVER` in its `.env`, or type the address into the Room dialog.                                                                                         |
| "is not the address of a room server"                           | The address cannot be read. Write it as `http://name:8790` or `https://name`.                                                                                                              |
| The Room dialog stays on "failed" and tries again               | The hub cannot be reached: wrong address or port, the hub is not running, or the firewall blocks it. The app tries again after 2, 4, 8, 15 and then every 30 seconds. Check `/api/health`. |
| "The room server refused the token."                            | `ROOM_TOKEN` (or the token typed in the dialog) differs from `HUB_TOKEN`.                                                                                                                  |
| "A room name has 3 to 64 letters, digits, dots or dashes."      | The room name is too short or has other characters.                                                                                                                                        |
| "The room is full."                                             | A room holds 50 members.                                                                                                                                                                   |
| "different versions"                                            | The app and the hub speak different room protocols. Update the older one.                                                                                                                  |
| A colleague shows "not in a call"                               | Their microphone is off and their app is not capturing. Sentences go only between members who are in a call.                                                                               |
| A colleague hears nothing from me                               | They or I are not in a call, or we are in different rooms. Compare the room names and the "in the call" marks.                                                                             |
| I hear a colleague twice: from the app, and again from the call | The gate that keeps the app from listening to the call while a colleague is heard did not catch it. See below.                                                                             |

On hearing a colleague twice: this is the part of rooms that has been tested least (see
[ROADMAP.md](ROADMAP.md)). It depends on timing: the apps must know that a colleague is
heard in the call before the call's sound of the sentence arrives. A sentence that slips
through is caught by comparing it with what the room passed on in the last 30 seconds, but
only when it was spoken while a colleague was heard in the call; it is then shown nowhere.
Someone who repeats a colleague's words afterwards is kept. If you still hear someone twice,
note what happened and report it.

The hub notices a member that went away without closing its connection (a laptop that went to
sleep, a network that dropped) within about 30 seconds, and takes it out of the room. A member
counts as heard in the call for at most two minutes at a time, so one app that stopped
answering cannot keep the others from listening to the call.
