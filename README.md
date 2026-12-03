<p align="center">
  <img src="assets/hero.svg" alt="BlueRed — Say it. It's done. Voice-first AI for Windows that routes every request between GPT, Gemini and Claude." width="100%">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-3b82f6?style=for-the-badge&logo=windows11&logoColor=white&labelColor=0b0d14" alt="Windows 10 and 11">
  <img src="https://img.shields.io/badge/Electron-45-8b5cf6?style=for-the-badge&logo=electron&logoColor=white&labelColor=0b0d14" alt="Electron 45">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=for-the-badge&logo=typescript&logoColor=white&labelColor=0b0d14" alt="TypeScript">
  <img src="https://img.shields.io/badge/tests-28%20passing-34d399?style=for-the-badge&labelColor=0b0d14" alt="28 tests passing">
  <img src="https://img.shields.io/badge/wake%20word-offline-ef4444?style=for-the-badge&labelColor=0b0d14" alt="Offline wake word">
</p>

<p align="center">
  <b>Talk to your PC like a person.</b> BlueRed listens for <i>“Hey BlueRed”</i>, works out what kind of job you asked for,<br>
  and gives it to whichever of <b>GPT</b>, <b>Gemini</b> or <b>Claude</b> does it best, while keeping an eye on your credits.
</p>

<p align="center">
  <a href="#-see-it-work"><b>See it work</b></a> ·
  <a href="#-one-assistant-three-brains"><b>How routing works</b></a> ·
  <a href="#-what-it-can-do"><b>Features</b></a> ·
  <a href="#-get-started"><b>Get started</b></a>
</p>

<img src="assets/divider.svg" width="100%" alt="">

## ▸ See it work

<table>
<tr>
<td width="46%" valign="top">
<img src="assets/demo.gif" alt="BlueRed HUD: a voice command opens YouTube, a research job starts in the background, a Python bug gets fixed, and the research report arrives." width="100%">
</td>
<td valign="middle">

**“Open Chrome and play Believer”**<br>
<sub>Quick action → the cheapest fast model. Costs about $0.0003.</sub>

**“Research the best EVs under 15 lakh”**<br>
<sub>Runs as a background job. You keep talking, and BlueRed tells you when the cited report is saved.</sub>

**“Fix the bug in my Python script”**<br>
<sub>Coding → Claude. It finds the file, reads it, patches it and explains the fix.</sub>

<br>

Every reply shows **which model answered**, **what kind of task it was**, and **what it cost**. Nothing is hidden.

<br>

`Ctrl` + `Shift` + `Space` from anywhere, or just say **“Hey BlueRed”**.

</td>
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
| **1 · Classify** | Sorts the request into a task type: quick action, chat, coding, reasoning, vision, long document, creative or research |
| **2 · Score** | Rates every model for that task, minus its estimated cost and how much of that provider's monthly budget is already used |
| **3 · Answer** | The best-scoring model answers, and then handles the rest of that request's tool calls |
| **4 · Fall back** | If a provider is out of credits, BlueRed skips it for 6 h. Rate limited: 60 s. Server error: 30 s. Retired model ID: just that model. The next best model takes over within the same request |

Pick **Cheapest**, **Balanced** or **Quality** from the title bar, or pin one model. You can also just say *“use claude …”*.

<img src="assets/divider.svg" width="100%" alt="">

## ▸ What it can do

<p align="center">
  <img src="assets/capabilities.svg" alt="Capabilities: wake word, three brains, budget guard, research agent, coding agent, WhatsApp and email, screen vision, memory." width="100%">
</p>

<details>
<summary><b>Every tool BlueRed can call</b> <sub>(click to expand)</sub></summary>
<br>

| Area | Tools |
|---|---|
| **PC** | open any app · play/pause/next/previous · volume · mute · brightness · system status · lock / sleep / restart / shutdown *(always asks first)* |
| **Files** | search your folders by name · open · list · read · write *(asks before overwriting)* |
| **Web** | open sites & YouTube · web search with sources · read any page |
| **Screen** | screenshot → best vision model → answer |
| **WhatsApp** | send to saved contacts or numbers through WhatsApp Desktop *(shows the message, waits for Allow)* |
| **Email** | check unread · search · read · send via Gmail / Outlook / Yahoo app password *(full preview before sending)* |
| **Agents** | `start_research` → cited HTML + Markdown report in `~/BlueRed/Reports` · `start_coding_project` → working project in `~/BlueRed/Projects` |
| **Memory** | remember · recall · forget people, numbers, preferences, projects |
| **Everyday** | reminders that survive restarts · clipboard · date & time |

</details>

<img src="assets/divider.svg" width="100%" alt="">

## ▸ Get started

**Install it**

```bat
build-installer.bat
```

This creates `release\BlueRed Setup 1.0.0.exe`, with the offline wake-word model, desktop and Start-menu shortcuts, and an option to start with Windows.

**Or run it from source**

```bash
npm install
npm start
```

On first launch, paste at least one key. More keys give the router more options.

| Provider | Key |
|---|---|
| Anthropic (Claude) | [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) |
| OpenAI (GPT) | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) |
| Google (Gemini) | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |

> **Private by design.** The wake word runs on your PC. Keys and passwords are encrypted with Windows secure storage and only ever sent to their own service. Messages, emails, power actions and file overwrites always wait for your approval.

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
  G & M & C --> A["Agent loop<br/>tool calls · fallback"]
  A --> X["PC · files · web · screen<br/>WhatsApp · email · memory"]
  A --> J["Background jobs<br/>research · coding"]
```

```
src/
  core/        router, providers, agent loop, tools, jobs, memory (no Electron, fully tested)
  main/        Electron main: app:// protocol, encrypted settings, mail, wake-word model
  renderer/    the HUD + offline wake word (Vosk WASM)
tests/         28 tests: routing, fallback, budgets, agents, WhatsApp, email, memory
```

| Command | Does |
|---|---|
| `npm start` | Build and launch |
| `npm test` | Run all 28 tests |
| `npm run dist` | Build the Windows installer |
| `npm run fetch-model` | Download the offline wake-word model (~41 MB) |

Model IDs and prices are in [`src/core/router/catalog.ts`](src/core/router/catalog.ts). Swap in new models there without touching any other code.

<p align="center">
  <img src="assets/footer.svg" width="100%" alt="BlueRed — built by Ansh Kalra (DRAG)">
</p>

<p align="center"><sub>© 2026 Ansh Kalra. All rights reserved.</sub></p>
