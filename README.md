<p align="center">
  <img src="assets/hero.svg" alt="BlueRed — Say it. It's done. Voice-first AI for Windows that routes every request between GPT, Gemini and Claude." width="100%">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-3b82f6?style=for-the-badge&logo=windows11&logoColor=white&labelColor=0b0d14" alt="Windows 10 and 11">
  <img src="https://img.shields.io/badge/Electron-45-8b5cf6?style=for-the-badge&logo=electron&logoColor=white&labelColor=0b0d14" alt="Electron 45">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=for-the-badge&logo=typescript&logoColor=white&labelColor=0b0d14" alt="TypeScript">
  <img src="https://img.shields.io/badge/tests-175%20passing-34d399?style=for-the-badge&labelColor=0b0d14" alt="175 tests passing">
  <img src="https://img.shields.io/badge/wake%20word-offline-ef4444?style=for-the-badge&labelColor=0b0d14" alt="Offline wake word">
  <a href="https://github.com/ansh2807/project-bluered/releases/latest"><img src="https://img.shields.io/github/v/release/ansh2807/project-bluered?style=for-the-badge&color=8b5cf6&labelColor=0b0d14&label=download" alt="Latest release"></a>
</p>

<p align="center">
  <b>Talk to your PC like a person.</b> BlueRed listens for <i>“Hey BlueRed”</i>, works out what kind of job you asked for,<br>
  and gives it to whichever of <b>GPT</b>, <b>Gemini</b> or <b>Claude</b> does it best, while keeping an eye on your credits.
</p>

<p align="center">
  <a href="https://github.com/ansh2807/project-bluered/releases/latest"><b>Download</b></a> ·
  <a href="#-see-it-work"><b>See it work</b></a> ·
  <a href="#-new-in-v3"><b>New in v3</b></a> ·
  <a href="#-one-assistant-three-brains"><b>How routing works</b></a> ·
  <a href="#-what-it-can-do"><b>Features</b></a> ·
  <a href="#-get-started"><b>Get started</b></a>
</p>

<img src="assets/divider.svg" width="100%" alt="">

## ▸ See it work

<table>
<tr>
<td width="46%" valign="top">
<img src="assets/demo.gif" alt="BlueRed v3 HUD: the orb listens, a voice command plays a song, a research job starts in the background, Claude streams a Python fix and explains why it was chosen, a Hinglish reminder is set, and the research report arrives." width="100%">
</td>
<td valign="middle">

**“Open Chrome and play Believer”**<br>
<sub>Quick action → the cheapest fast model. Costs about $0.0003.</sub>

**“Research the best EVs under 15 lakh”**<br>
<sub>Runs as a background job. You keep talking, and BlueRed tells you when the cited report is saved.</sub>

**“Fix the bug in my Python script”**<br>
<sub>Coding → Claude. It finds the file, reads it, patches it and explains the fix.</sub>

**“Kal subah 9 baje yaad dilana”**<br>
<sub>Hinglish works too. Quick action → the cheapest fast model, and it answers in Hinglish.</sub>

<br>

Every reply shows **which model answered**, **what kind of task it was**, and **what it cost**. Nothing is hidden.

<br>

`Ctrl` + `Shift` + `Space` from anywhere, or just say **“Hey BlueRed”**.

</td>
</tr>
</table>

<img src="assets/divider.svg" width="100%" alt="">

## ▸ New in v3

| | |
|---|---|
| **Smarter router** | Understands Hindi and Hinglish (*“chrome kholo”*, *“short mein batao”*), learns which model is fastest from real response times, and tells you why it picked each model. Prompt caching cuts repeat costs, and long chats are summarised so they stay cheap |
| **Streaming replies** | Answers appear word by word. If a model fails mid-answer, the next one takes over without you noticing |
| **New look** | Bright glass design with a living blue/red orb that reacts as BlueRed listens, thinks and speaks. Budget gauge, toasts, keyboard shortcuts (Ctrl+/), dark mode (Ctrl+D) |
| **Auto-updates** | Checks GitHub releases, downloads with a progress bar, verifies the SHA-256 checksum, installs when you say so |
| **Tray** | Show/Hide, pause listening, check for updates, open logs. Window position is remembered |
| **Phone** | Place calls, send SMS, toggle the flashlight, check battery and signal, and share files or links from any Android app straight to the PC |
| **Everyday tools** | Calculator, unit and currency conversion, timers and stopwatch, quick notes, translation, Wi-Fi/Bluetooth on/off, window snapping, network check, any Windows Settings page |
| **Hardened** | Full security pass: no command injection, blocked access to private network addresses, a locked-down skill sandbox, guest mode as an allowlist, PIN brute-force limits, strict content policies, and a crash log in `%APPDATA%\BlueRed\logs` |

<img src="assets/divider.svg" width="100%" alt="">

## ▸ Gallery

<table>
<tr>
<td width="33%" align="center"><img src="assets/screens/hud-chat.png" alt="BlueRed chat: a coding request answered by Claude Sonnet with the model, cost and cache savings shown." width="100%"><br><sub><b>Chat</b> · model, task and cost on every reply</sub></td>
<td width="33%" align="center"><img src="assets/screens/hud-usage.png" alt="Usage panel with budget ring, per-provider spend bars and cache savings." width="100%"><br><sub><b>Usage</b> · budget ring, spend per provider</sub></td>
<td width="33%" align="center"><img src="assets/screens/hud-dark.png" alt="BlueRed chat in dark mode." width="100%"><br><sub><b>Dark mode</b> · Ctrl+D</sub></td>
</tr>
<tr>
<td align="center"><img src="assets/screens/hud-settings.png" alt="Settings: providers, budgets, wake word, updates." width="100%"><br><sub><b>Settings</b> · keys, budgets, updates</sub></td>
<td align="center"><img src="assets/screens/phone-chat.png" alt="BlueRed phone app chat." width="60%"><br><sub><b>Phone app</b> · chat from anywhere in the house</sub></td>
<td align="center"><img src="assets/screens/phone-tab.png" alt="Phone tab: call and SMS requests from the PC, battery, network and flashlight." width="60%"><br><sub><b>Phone tab</b> · calls, SMS, flashlight</sub></td>
</tr>
<tr>
<td colspan="3" align="center"><img src="assets/screens/whiteboard.png" alt="Whiteboard lesson drawn and narrated step by step." width="80%"><br><sub><b>Whiteboard</b> · <i>“explain how a transformer works, draw it”</i></sub></td>
</tr>
</table>

<img src="assets/divider.svg" width="100%" alt="">

## ▸ One assistant, three brains

<p align="center">
  <img src="assets/router.svg" alt="Animated diagram: each request is classified, scored per model by skill, cost and remaining budget, then answered by GPT, Gemini or Claude." width="100%">
</p>

The router runs on every request. It is local, instant and costs nothing.

| | |
|---|---|
| **1 · Classify** | Sorts the request into a task type: quick action, chat, coding, reasoning, vision, long document, creative, research, translation or summary, in English, Hindi or Hinglish |
| **2 · Score** | Rates every model for that task, minus its estimated cost and how much of that provider's monthly budget is already used |
| **3 · Answer** | The best-scoring model answers, and then handles the rest of that request's tool calls |
| **4 · Fall back** | If a provider is out of credits, BlueRed skips it for 6 h. Rate limited: 60 s. Server error: 30 s. Retired model ID: just that model. The next best model takes over within the same request |

Pick **Cheapest**, **Balanced** or **Quality** from the title bar, or pin one model. You can also just say *“use claude …”*.

<img src="assets/divider.svg" width="100%" alt="">

## ▸ What it can do

<p align="center">
  <img src="assets/capabilities.svg" alt="Capabilities: wake word, smart router, Hindi and Hinglish, streaming replies, budget guard, background agents, screen vision, WhatsApp and email, phone calls and SMS, everyday tools, auto-updates and tray, hardened security." width="100%">
</p>

<details>
<summary><b>All 170+ tools BlueRed can call</b> <sub>(click to expand)</sub></summary>
<br>

| Area | What you can say / what it does |
|---|---|
| **PC control** | open/close apps · type text · press any shortcut · *“click the blue Submit button”* (finds it on screen) · mouse move/scroll · minimize / maximize / switch windows · browser tabs · volume · brightness · media keys · wallpaper · lock / sleep / restart / shutdown *(asks first)* · hardware info (GPU, disks, temps) · run Python scripts *(asks first)* |
| **Files** | search · open · read · write · copy · move · rename · Recycle Bin delete *(asks)* · undo · zip / unzip · tidy a folder by type · batch rename with preview · find duplicates · folder sizes · clean temp files · clipboard history (passwords never kept) |
| **Documents** | real **Word**, **Excel** and **PDF** files · edit existing workbooks · ATS-friendly **résumé** (Word + PDF) · index a whole folder (PDF/Word/Excel/PowerPoint) and *ask questions across it* with sources |
| **Vision** | what’s on screen · read screen text (OCR) · explain a chart/diagram · *“tell me when the download finishes”* (watches the screen) · live commentary co-host · webcam: *“what am I holding?”* |
| **People** | *“this is Alex, remember him”* → recognises faces later · contacts with phone/email · long-term memory |
| **Voice guardian** | learns your voice · when armed, other voices get **guest mode** (no messages, email, files, power, memory) · *“who spoke while I was away?”* |
| **WhatsApp** | send messages and **files** · read unread chats · open a chat to call — every send asks first |
| **Email** | check / search / read · reply to the latest · send · empty junk · **expenses from bank alerts** → “how much did I spend on food this month?” |
| **Creator** | screen recording with system audio + mic · pause / resume · **YouTube**: link channel, stats & growth, recent uploads, comment sentiment, upload videos |
| **Whiteboard** | *“explain how a transformer works, draw it”* → animated whiteboard lesson, narrated step by step · save as PNG |
| **Agents** | background **research** → cited HTML report · background **coding** → working project · parallel helper agents |
| **Automation** | reminders & **scheduled actions** (*“every weekday at 9 check my email”*) · **macros**: record once, replay, edit, schedule, export · **skills**: *“learn a skill that…”* → BlueRed writes, dry-runs and versions it · approved **plugins** |
| **Everyday** | daily **briefing** (weather, schedule, mail, tasks, spending, YouTube) · weather · stock quotes & history · task board · 3 personalities (Blue, Red, Ops) · calculator · unit & currency conversion · timers & stopwatch · quick notes · translate · Wi-Fi / Bluetooth toggle · snap windows · network check · open any Settings page · auto-updater |
| **Phone** | pair by QR / PIN → installable phone app: chat & voice, remote control, live screen view with tap-to-click, touchpad, keyboard, file transfer both ways (checksummed), clipboard sync, *“show BlueRed what I see”* camera, **find my phone**, push notifications · **call** and **SMS** from the PC (you tap to confirm) · flashlight · battery & signal · share from any Android app to the PC |

</details>

<img src="assets/divider.svg" width="100%" alt="">

## ▸ Get started

**Install it**

```bat
build-installer.bat
```

Or grab the ready-made installer from **[Releases](https://github.com/ansh2807/project-bluered/releases/latest)**. Once installed, BlueRed updates itself from there.

Building it yourself creates `release\BlueRed-Setup-3.0.0.exe`, with the offline wake-word model, desktop and Start-menu shortcuts, and an option to start with Windows.

**Or run it from source**

```bash
npm install
npm start
```

On first launch, add a provider API key in Settings. Any supported provider works for typed commands. For microphone input, add an OpenAI or Gemini key so BlueRed can transcribe the recording. Wake-word detection runs on your PC.

| Provider | Key |
|---|---|
| Anthropic (Claude) | [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) |
| OpenAI (GPT) | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) |
| Google (Gemini) | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |

> **Private by design.** The wake word runs on your PC. Keys and passwords are encrypted with Windows secure storage and only ever sent to their own service. Messages, emails, power actions and file overwrites always wait for your approval.

**Try a command and report what happened**

Type `Chrome khol do` or `क्रोम खोल दो` in the HUD. The expected task category is **quick action**. With voice transcription configured, repeat the same words using the microphone. Check the transcript, the task category, and whether Chrome opened. If typing and speaking produce different results, include both in a [voice command report](https://github.com/ansh2807/project-bluered/issues/new?template=voice-command.md). Use a harmless example and omit keys, personal messages, and contact details.

**Optional extras**

- **Phone:** Settings → Phone → *Pair a phone*. On the phone (same Wi-Fi), open the setup link shown, install the BlueRed certificate once, then scan the QR code. Add it to your home screen to use it like an app.
- **Email:** Settings → Email, with a Gmail / Outlook / Yahoo [app password](https://myaccount.google.com/apppasswords).
- **YouTube:** in Google Cloud Console enable *YouTube Data API v3*, create an OAuth client ID (*Desktop app*), paste the ID and secret in Settings → YouTube and click Connect.
- **Wake word:** Settings → *Wake word “Hey BlueRed”*. Runs offline.
- **Plugins:** drop `.js` files in `~/BlueRed/plugins` and say *“load plugins”*. Each new file asks for approval once.

<img src="assets/divider.svg" width="100%" alt="">

## ▸ Under the hood

```mermaid
flowchart LR
  V["Hey BlueRed<br/>(offline Vosk)"] --> T["Speech → text"]
  K["Ctrl+Shift+Space"] --> H
  T --> H["HUD"]
  H --> R{"Router<br/>classify · score · budget"}
  R --> G["GPT"]
  R --> M["Gemini"]
  R --> C["Claude"]
  G & M & C --> A["Agent loop<br/>streaming · tool calls · fallback"]
  A --> X["PC · files · web · screen<br/>WhatsApp · email · memory"]
  A --> J["Background jobs<br/>research · coding"]
  A --> P["Phone app<br/>calls · SMS · share"]
```

```
src/
  core/        router, providers, agent loop, tools, jobs, memory (no Electron, fully tested)
  main/        Electron main: app:// protocol, encrypted settings, updater, tray, logs, input helper, phone server
  phone/       the installable phone app (PWA)
  renderer/    the HUD, living orb + offline wake word (Vosk WASM)
tests/         175 tests: routing, streaming, caching, budgets, agents, security, updater, tools, memory, phone server…
```

| Command | Does |
|---|---|
| `npm start` | Build and launch |
| `npm test` | Run all 175 tests |
| `npm run dist` | Build the Windows installer |
| `npm run fetch-model` | Download the offline wake-word model (~41 MB) |

**Logs:** `%APPDATA%\BlueRed\logs\main.log` (tray → *Open log folder*). API keys and passwords are redacted.

Model IDs and prices are in [`src/core/router/catalog.ts`](src/core/router/catalog.ts). Swap in new models there without touching any other code.

<p align="center">
  <img src="assets/footer.svg" width="100%" alt="BlueRed — built by Ansh Kalra (DRAG)">
</p>

<p align="center"><sub>© 2026 Ansh Kalra. Licensed under the <a href="LICENSE">MIT License</a>.</sub></p>
