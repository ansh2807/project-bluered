# BlueRed

A voice-first desktop AI assistant for Windows. Say **"Hey BlueRed"** or press **Ctrl+Shift+Space**, then ask in plain words, and it does the work on your PC. For each request it picks the right model from **GPT, Gemini or Claude**, based on the kind of task and how much credit you have left with each provider.

## Install

**Option A: build the installer.** Double-click `build-installer.bat`. It installs dependencies, runs the tests and creates `release\BlueRed Setup 1.0.0.exe`. The installer includes the offline wake-word model and adds desktop and Start-menu shortcuts.

**Option B: run from source.**

```bash
npm install
npm start
```

On first launch the Settings panel opens. Paste at least one API key there (more keys give the router more options):

| Provider | Get a key |
|---|---|
| Anthropic (Claude) | https://console.anthropic.com/settings/keys |
| OpenAI (GPT) | https://platform.openai.com/api-keys |
| Google (Gemini) | https://aistudio.google.com/apikey |

Keys and passwords are encrypted with Windows secure storage and are only ever sent to their own service.

## What it can do

| Area | Examples |
|---|---|
| **Wake word** | "Hey BlueRed, open Chrome". Detection runs fully offline, nothing is sent until you speak a request |
| **Apps & media** | open any app, play/pause/next, volume, mute, brightness |
| **Files** | "find last month's invoice PDF", open, list, read, write |
| **Web** | open sites or YouTube, quick web lookups with sources |
| **Screen** | "what's on my screen?" (screenshot → vision model) |
| **WhatsApp** | "WhatsApp Rohit that I'll be late". Uses WhatsApp Desktop and always asks before sending |
| **Email** | "any unread emails from HR?", "reply to the bank mail", "email my manager…" (Gmail/Outlook/Yahoo via app password; sends are confirmed) |
| **Research agent** | "research the best EVs under 15 lakh and write a report". Runs in the background and saves a cited HTML + Markdown report to `~/BlueRed/Reports` |
| **Coding agent** | "build me a Flask todo app with login". Writes the code, installs packages, runs and fixes it in `~/BlueRed/Projects` |
| **Memory** | "remember Rohit's number is 98765 43210", "I prefer short answers". Used across chats; you can view and delete entries in the Memory panel |
| **Everyday** | reminders (they survive restarts), clipboard, date/time, system status |
| **Power** | lock / sleep / restart / shutdown, always confirmed first |

**Setting up email:** turn on 2-step verification on your Google account, create an [app password](https://myaccount.google.com/apppasswords), then enter your address and that password in Settings → Email and click Test.

## How routing works

Every request goes through three steps:

1. **Classify.** A fast local classifier (free and instant) sorts the request into a type: quick action, chat, coding, reasoning, vision, long document, creative or research.
2. **Score.** Each model is scored on how good it is at that type of task, minus its estimated cost. The cost penalty depends on the routing mode (Cheapest / Balanced / Quality) and on how much of that provider's monthly budget is already spent.
3. **Fall back.** If a call fails, the router moves to the next model. How long a provider is skipped depends on the error:

| Error | Skipped for |
|---|---|
| Out of credits | 6 hours |
| Bad API key | 24 hours (or until you change the key) |
| Rate limit | 60 seconds |
| Server error | 30 seconds |
| Wrong or retired model ID | That model only, 10 minutes |

With the default Balanced mode, requests usually land like this:

| Request | Usually goes to |
|---|---|
| "Open Chrome", "volume 30" | Cheapest fast model |
| Code, coding agent | Claude |
| Screens, images, long documents | Gemini |
| Provider budget over 50% used | Traffic shifts to the other providers |
| "use claude …" / "ask gemini …" | The provider you named |

Background jobs go through the same router, and their cost appears on each job card. The **Usage** panel shows this month's spend for each provider. Model IDs and prices are in `src/core/router/catalog.ts`.

## Project layout

```
src/
  core/                 # no Electron imports, so it is fully unit-tested
    providers/          # OpenAI, Gemini, Anthropic adapters (plain fetch)
    router/             # classifier, model catalog, budget ledger, router
    tools/              # system, files, web, memory, comms, background agents
    agent.ts            # tool-calling loop with automatic fallback
    jobs.ts memory.ts reminders.ts markdown.ts
  main/                 # Electron main: app:// protocol, settings, mail, wake model
  renderer/             # the HUD + offline wake word (Vosk WASM)
tests/                  # 28 node:test cases
```

## Scripts

| Command | Does |
|---|---|
| `npm start` | Build and launch |
| `npm test` | Run all tests |
| `npm run typecheck` | TypeScript check |
| `npm run fetch-model` | Download the offline wake-word model (~41 MB) into `models/` |
| `npm run dist` | Build the Windows installer into `release/` |

---

© 2026 Ansh Kalra. All rights reserved.
