<div align="center">

# 📱 Apollo AGI

### Turn any WhatsApp number into your personal AI agent.

**Text it. Send it a voice note. Forward it a PDF.
It reads your notes, runs your tools, and answers like a person — in WhatsApp balloons.**

![Node.js](https://img.shields.io/badge/Node.js_20+-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=flat-square&logo=express&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Model_Context_Protocol-8A2BE2?style=flat-square)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-green?style=flat-square)

**Self-hosted · Your data stays yours**

</div>

---

## 🤔 Why

Every AI assistant lives behind an app you have to *remember to open*.

But there is one app you already have open all day — the one where you talk to
your family, your clients and your team.

Apollo AGI puts the agent **there**. No new app, no new habit. You already know
how to use it: you type.

```
You  ▸  remind me to call the client tomorrow at 9
        and check what my notes say about the proposal

Apollo ▸ 📌 Reminder set for tomorrow, 09:00.
         Reading your vault…
         Your notes mention a R$4k scope with 30-day delivery.
         Want me to draft the follow-up message?
```

---

## ✨ What it does

<table>
<tr>
<td width="50%" valign="top">

### 💬 Speaks WhatsApp natively

Text, **voice notes** (auto-transcribed), images, PDFs and polls.
Replies are split into natural balloons instead of one wall of text.

</td>
<td width="50%" valign="top">

### 🧠 Knows your notes

Reads and syncs an **Obsidian vault** — status, git pull/push, diffs, and even
Canvas mind maps.

</td>
</tr>
<tr>
<td valign="top">

### 🔧 Extensible by config, not by code

Every tool lives in `tools/registry.json`. The MCP server and the system prompt
both read from it. **Add a tool without touching the core.**

</td>
<td valign="top">

### 🛡️ Asks before it breaks things

Destructive actions stop and wait for a **button tap on WhatsApp** before
running. The agent narrates what it is doing in real time.

</td>
</tr>
</table>

Plus: burst **debouncing** (send five messages in a row, get one coherent answer),
per-contact **queueing**, hot-swappable **models and modes**, token/cost **stats**,
and a full command set — `/model`, `/session`, `/stats`, `/wait`, `/an`, and more.

---

## 🏗️ How it works

```
WhatsApp ──▶ Uazapi ──(webhook)──▶ Bridge ──▶ OpenCode agent ──▶ your vault
   ▲                                  │
   └────── balloons + buttons ◀───────┘
                    │
              MCP server (stdio)
                    │
        tools/registry.json ──▶ /tools/*
```

The bridge is a small Express server doing four jobs: **parse** the webhook,
**aggregate** message bursts, **serialize** work per contact, and **stream** the
agent's progress back as it happens.

Built with [Uazapi](https://uazapi.dev) for WhatsApp, [OpenCode](https://opencode.ai)
as the agent runtime and the [MCP protocol](https://modelcontextprotocol.io)
for tools.

---

## 🚀 Quick Start

```bash
git clone https://github.com/feliopz/apollo-agi.git
cd apollo-agi

npm install
cp .env.example .env      # fill in your values — see Configuration below

npm start
```

The bridge will listen on `http://0.0.0.0:8787`, register the webhook with Uazapi
(if `WEBHOOK_PUBLIC_URL` is set) and ping the owner on WhatsApp that it is online.

---

## Requirements

- Node.js 20+
- [OpenCode](https://opencode.ai) server running (local or remote)
- [Uazapi](https://uazapi.dev) instance with a WhatsApp number connected
- (Optional) [Groq](https://console.groq.com) API key for audio transcription
- (Optional) GitHub token for Obsidian vault git sync

## Configuration

Copy `.env.example` to `.env` and fill in the required values:

| Variable | Required | Description |
|---|---|---|
| `OWNER_NAME` | Yes | Your name (appears in agent prompts) |
| `AGENT_NAME` | Yes | Agent name (e.g. Bridge, Jarvis, Apollo) |
| `UAZAPI_BASE_URL` | Yes | Your Uazapi instance URL |
| `UAZAPI_TOKEN` | Yes | Uazapi instance token |
| `OWNER_NUMBER` | Yes | Your WhatsApp number (digits only) |
| `ALLOWED_SENDERS` | Yes | Comma-separated list of allowed JIDs |
| `OPENCODE_BASE_URL` | Yes | OpenCode server URL |
| `OPENCODE_PASSWORD` | Yes | OpenCode server password |
| `BRIDGE_API_TOKEN` | Yes | Secret token for `/tools/*` auth |
| `VAULT_PATH` | Yes | Absolute path to your Obsidian vault |
| `GROQ_API_KEY` | No | Enables audio transcription |
| `VAULT_GIT_ENABLED` | No | Enable git sync for vault (default: false) |
| `GITHUB_TOKEN` | No | Required if `VAULT_GIT_ENABLED=true` |

See `.env.example` for the full list with documentation.

---

## Models & Modes

Edit `data/models.json` to configure available models and agent modes — no code changes required:

```json
{
  "defaultMode": "chat",
  "modes": {
    "chat": {
      "label": "Chat",
      "agent": "build",
      "modelId": "openrouter/google/gemini-2.5-flash"
    },
    "developer": {
      "label": "Developer",
      "agent": "developer",
      "modelId": "openrouter/anthropic/claude-sonnet-4-5"
    }
  },
  "catalog": [
    { "id": "openrouter/google/gemini-2.5-flash", "name": "Gemini 2.5 Flash", "default": true }
  ]
}
```

---

## Adding MCP Tools (Modules)

The bridge is built around a **single source of truth**: `tools/registry.json`.

To **add a tool**:
1. Add the tool definition to `tools/registry.json` (defines MCP registration + prompt injection)
2. Add the corresponding route in `src/server.js` under `/tools/<your-endpoint>`
3. Restart the bridge

The MCP server (`src/mcp-server.js`) and the system prompt (`src/prompt.js`) both read from `registry.json` automatically — no other changes needed.

To **remove a tool**: delete its entry from `registry.json` and remove the route from `src/server.js`.

### Example module: Web Search

Add to `tools/registry.json`:
```json
{
  "name": "search_web",
  "group": "web",
  "summary": "Search the web via SearXNG.",
  "endpoint": "/tools/search-web",
  "method": "POST",
  "input": {
    "query": { "type": "string", "required": true }
  }
}
```

Add to `tools/registry.json` groups:
```json
"web": "Web search and scraping"
```

Add the route in `src/server.js` + the env vars for SearXNG. Done.

---

## Commands

| Command | Description |
|---|---|
| `/model` | View and change the AI model |
| `/session` | View and switch sessions |
| `/session new` | Start a new session |
| `/session kill` | Delete a session |
| `/clear` | Clear current session history |
| `/reset-sessions` | Delete all sessions |
| `/stop` | Stop the current response |
| `/stats` | Token and cost usage |
| `/stats all` | Global totals |
| `/status` | Current status (queue, session) |
| `/wait` | Accumulate messages before processing |
| `/go` | Process accumulated messages |
| `/cancel` | Discard accumulated messages |
| `/an <question>` | Anonymous query (no history saved) |
| `/help` | Show all commands |

## Vault Git Sync

If `VAULT_GIT_ENABLED=true`:

- `vault_status` shows commit history, ahead/behind GitHub, dirty files
- `vault_pull` commits local changes + pulls + pushes
- `vault_diff` shows files differing from GitHub

Requires `GITHUB_TOKEN` with repo scope and your vault initialized as a git repo with a GitHub remote.

---

## Project Structure

```
apollo-agi/
├── src/
│   ├── server.js          # Express server + /tools/* routes
│   ├── webhook.js         # WhatsApp webhook processing
│   ├── opencode.js        # OpenCode API client
│   ├── uazapi.js          # Uazapi API client
│   ├── mcp-server.js      # MCP stdio server (spawned by OpenCode)
│   ├── vault.js           # Obsidian vault git sync
│   ├── canvas.js          # Obsidian Canvas operations
│   ├── models.js          # Dynamic model/mode management
│   ├── prompt.js          # System prompt builder
│   ├── commands.js        # /command handlers
│   ├── permissions.js     # Permission approval system
│   ├── debounce.js        # Message burst aggregation
│   ├── queue.js           # Per-contact response serialization
│   ├── reply.js           # Split long responses into balloons
│   ├── media.js           # Audio transcription + image/PDF processing
│   ├── stream.js          # Real-time notify_user streaming
│   └── config.js          # Config from env vars
├── tools/
│   └── registry.json      # MCP tools registry (single source of truth)
├── prompts/
│   ├── 00-base.md         # Agent identity and core rules
│   ├── 10-whatsapp-format.md
│   ├── 20-notify-policy.md
│   ├── 30-permissions.md
│   ├── 40-tools.md        # {{TOOLS}} placeholder (auto-generated)
│   ├── 50-skills.md       # {{SKILLS}} placeholder
│   └── 60-modes.md
├── data/
│   └── models.json        # Model catalog and modes (edit without rebuild)
├── skills/
│   └── registry.json      # Task → skill mapping
├── .env.example           # Configuration template
└── package.json
```

---

## License

MIT
