# Installing Tarjuman on Windows

This guide takes you from the download to your first call, step by step. It takes about
15 minutes, plus one restart of the computer. For the technical details behind each step,
see the [README](../README.md).

## What you need

- **Windows 10 (version 2004 or newer) or Windows 11, 64-bit.** To check: Start → Settings →
  System → About. "System type" must say 64-bit; under "Windows specifications", "Version" must
  be 2004, 20H2, 21H1 or later.
- **A headset or headphones.** Without them your microphone hears the translation and translates
  it again.
- **Administrator approval, once**, for the virtual audio cable (VB-CABLE). On a computer that
  your IT department manages, ask them to install VB-CABLE for you (step 3), then do the rest
  yourself: Tarjuman itself needs no administrator rights.
- **A free key** from Groq or Google (step 4). It costs nothing and needs no credit card.
- **For a meeting with colleagues:** the address and the token of your office's room server
  (step 7). Whoever set it up has them.

## 1. Download

Open the [latest release](https://github.com/smafnan/Tarjuman/releases/latest) and download
`Tarjuman-Setup-<version>.exe` (for example `Tarjuman-Setup-2.2.2.exe`).

Optional, to make sure the file is the one that was published: open PowerShell and run

```
Get-FileHash "$env:USERPROFILE\Downloads\Tarjuman-Setup-*.exe" -Algorithm SHA256
```

The long number it prints next to the file you downloaded must be the same as the SHA-256 on
the release page.

## 2. Install Tarjuman, and VB-CABLE with it

1. Double-click the downloaded file.
2. Windows may say **"Windows protected your PC"**, because the file is not signed. Click
   **More info**, then **Run anyway**.
3. Read the licence (MIT) and accept it.
4. On **Select Additional Tasks**:
   - "Create a desktop shortcut", if you want one.
   - **"Download and install VB-CABLE"**: this appears only when no virtual cable is installed
     yet. Leave it ticked. VB-CABLE is the virtual cable that carries your translated voice into
     the call. It is made by VB-Audio, and it is donationware: free to use, and VB-Audio asks
     companies to pay what they consider fair ([licensing](https://vb-audio.com/Services/licensing.htm)).
5. Click **Install**. When VB-CABLE was ticked:
   - Setup downloads VB-CABLE (about 1.3 MB) and checks that it is exactly the file it expects.
   - A message says "VB-CABLE is installed next". Click **OK**.
   - Windows asks whether to allow **VBCABLE_Setup_x64** from **BUREL VINCENT Entrepreneur
     individuel** (the author of VB-Audio) to make changes. Click **Yes**.
   - In the VB-CABLE window, click **Install Driver**. The window may show "Not responding" for a
     few seconds; wait until it says the installation is complete, then click **OK**.
6. On the last page, setup offers to restart the computer. **Restart**: the cable works only
   after a restart.

If setup says VB-CABLE could not be downloaded, or Windows did not allow it, Tarjuman is
installed anyway. Install VB-CABLE by hand (step 3).

## 3. Install VB-CABLE by hand (only if step 2 did not)

1. Open [vb-audio.com/Cable](https://vb-audio.com/Cable/) and download **VB-CABLE Driver for
   Windows** (a ZIP file, `VBCABLE_Driver_Pack46.zip` at the time of writing).
2. Right-click the ZIP file → **Extract All** → **Extract**. Do not start the setup from inside
   the ZIP: it needs the other files next to it.
3. In the extracted folder, right-click **VBCABLE_Setup_x64.exe** → **Run as administrator** →
   **Yes**.
4. Click **Install Driver** and wait for the confirmation.
5. **Restart the computer.**

To check: Start → Settings → System → Sound. Under Output there is now **CABLE Input (VB-Audio
Virtual Cable)**, and under Input **CABLE Output (VB-Audio Virtual Cable)**.

If after the restart you hear nothing at all, Windows may have made the cable your default device.
Set your headset back as the default output and input on the same Sound page. The cable must
never be the default: all sound of the computer would disappear into it.

## 4. Get a free key

Tarjuman uses online services to understand, translate and speak. Each person uses their own
key: a free key is sized for one person.

- **Google Gemini** (the best Urdu, and the live engine): open
  [aistudio.google.com/apikey](https://aistudio.google.com/apikey), sign in with a Google account,
  click **Create API key**, and copy it. It starts with `AIza`.
- **Groq** (fast German and English, and a fallback): open
  [console.groq.com/keys](https://console.groq.com/keys), sign up, click **Create API Key**, and
  copy it. It starts with `gsk_`.

One of the two is enough to start; both together work best. Keep keys to yourself.

Before you use the free keys in a real meeting, read "Things to know before a real meeting" in
the [README](../README.md#things-to-know-before-a-real-meeting): on its free tier Google may use
what is sent to it, and Google's terms require its paid tier for users in the EU, the UK and
Switzerland.

## 5. First start

1. Start **Tarjuman** from the Start menu or the desktop.
2. **Settings → API keys**: paste your key or keys, save, and press **Test providers**.
3. **Settings → Languages & style**: what you speak, and what you want to hear the others in.
4. Under **You speak → Devices and voice**, choose your **headset's microphone by name** (not
   "System default", and never the cable). The translated voice goes to **CABLE Input** by
   itself once the cable is installed; the app says so in a notice.
5. A quick test without a call: type a sentence in the box at the bottom and press **Translate**.
   The translation appears in the conversation.

## 6. Set up Microsoft Teams

In the Teams desktop app: **Settings and more (…) → Settings → Devices**:

| Setting               | Choose                                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Microphone**        | **CABLE Output (VB-Audio Virtual Cable)**. The others then hear your translated voice.                                                                                                                             |
| **Speaker**           | An output nobody hears, such as the sound output of a **monitor without speakers**. Not your headset and not a CABLE device. **Do not mute it or turn it all the way down**: Teams then plays the call as silence. |
| **Secondary ringer**  | Your headset, so that you still hear calls ring.                                                                                                                                                                   |
| **Noise suppression** | Low or Off.                                                                                                                                                                                                        |

In Tarjuman, under **They speak → Devices and voice**: **Listen to** is **A program**, and
**Program that plays the call** is **Automatic**. If Automatic hears nothing in a call, choose
**What plays on** followed by the output you chose as Teams' speaker. Then press **Capture their
audio**, before or after you join the call.

No output that nobody hears? Use Teams in Chrome instead (teams.microsoft.com) and choose Chrome
as the program. Details, and other calling apps (Zoom, Meet, Webex and more): the **Setup guide**
in the app, [TEAMS-SETUP.md](TEAMS-SETUP.md) and [CALL-APPS.md](CALL-APPS.md).

## 7. Meetings with colleagues (rooms)

When several people in a meeting use Tarjuman, their apps join the same **room**.

1. Ask whoever runs your office's room server for its **address** and **token**.
2. Check that you can reach it: open `http://<address>:8790/api/health` in your browser. It
   answers `{"ok":true,"app":"tarjuman-hub",...}`. If not: are you on the office network or VPN?
3. In Tarjuman, click **Room**. Enter your name and the room name everyone agreed on. Under
   **Room server**, enter the address (`http://<address>:8790`) and the token. Click **Join**.

   Instead of typing the address and token every time, put them in Tarjuman's settings file:
   open PowerShell, run `notepad $env:APPDATA\Tarjuman\.env`, let Notepad create the file, add
   the two lines below, save, and start Tarjuman again.

   ```
   ROOM_SERVER=http://<address>:8790
   ROOM_TOKEN=<token>
   ```

4. Turn on your microphone and press **Capture their audio**. Your name in the room then shows
   "in the call", and the others see your sentences.

Running the room server itself is described in [DEPLOYMENT.md](DEPLOYMENT.md).

## Before every meeting

- Headset on.
- Tarjuman: your microphone is your headset; the translated voice goes to CABLE Input.
- Teams: microphone CABLE Output; speaker the output nobody hears, not muted.
- **Start microphone** and **Capture their audio** pressed; **Room** joined if colleagues use
  Tarjuman too.
- Tell the participants that the call is interpreted by software.

## Updating and removing

- **Update:** run the new setup file. It closes Tarjuman first and keeps your keys and settings.
- **Remove Tarjuman:** Start → Settings → Apps → Installed apps → Tarjuman → Uninstall. It asks
  whether to remove your keys and settings too.
- **Remove VB-CABLE** (only when no other program uses it): run `VBCABLE_Setup_x64.exe` as
  administrator again, choose to remove the driver, and restart (VB-Audio's own readme says a
  restart finishes the removal).

## When something does not work

| What you see                                                    | What to do                                                                                                             |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| "Windows protected your PC"                                     | The file is not signed. **More info** → **Run anyway**.                                                                |
| "VB-CABLE could not be downloaded, or ... not the expected one" | Install VB-CABLE by hand (step 3).                                                                                     |
| No CABLE devices under Sound                                    | Restart the computer. If they are still missing, install VB-CABLE again (step 3).                                      |
| All sound is gone after installing VB-CABLE                     | Set your headset back as the default output and input (Settings → System → Sound).                                     |
| "Speech recognition needs a free API key"                       | Add a key under Settings → API keys (step 4).                                                                          |
| The others hear nothing                                         | Teams' microphone must be **CABLE Output**.                                                                            |
| Teams says its speaker is muted, and Tarjuman hears nothing     | Unmute the output you chose as Teams' speaker and turn it up (Settings → System → Sound).                              |
| Tarjuman hears nothing of the call                              | Press **Capture their audio** again. Choose **What plays on** your Teams speaker instead of Automatic.                 |
| The Room dialog says "failed"                                   | The room server cannot be reached: check the health address of step 7, your network or VPN, and the address you typed. |
| "The room server refused the token."                            | The token differs from the server's. Ask for it again.                                                                 |

Tarjuman keeps a log of its last start in `%LOCALAPPDATA%\Tarjuman\tarjuman.log`. It holds no
meeting text and no keys, so it can be sent to whoever helps you.
