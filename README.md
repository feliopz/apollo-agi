# WhatsApp Bridge

A self-hosted bridge between **WhatsApp** and **[OpenCode](https://opencode.ai)** — turning any phone number into a personal AI assistant with full access to your Obsidian vault.

Built with [Uazapi](https://uazapi.dev) for WhatsApp and the [MCP protocol](https://modelcontextprotocol.io) for tool extensibility.

---

## Features

- **WhatsApp ↔ OpenCode** — receives messages (text, audio, images, PDFs, polls), routes them to OpenCode, sends replies back as WhatsApp balloons
- **Audio transcription** — voice messages are transcribed via Groq Whisper before being sent to the agent
- **Obsidian Vault** — read vault status, sync with GitHub (optional), manage Obsidian Canvas mind maps
- **Dynamic MCP tools** — all tools are defined in `tools/registry.json`; add or remove without touching code
- **Dynamic models** — agent modes and model catalog live in `data/models.json`; no rebuild needed
- **Permission system** — destructive actions require WhatsApp button approval before execution
- **Real-time narration** — `<notify_user>` blocks stream to WhatsApp as the agent works
- **Message debouncing** — burst messages are aggregated before being sent to the agent
- **Commands** — `/model`, `/session`, `/clear`, `/stop`, `/stats`, `/status`, `/help`, and more

---

## Requirements

- Node.js 20+
- [OpenCode](https://opencode.ai) server running (local or remote)
- [Uazapi](https://uazapi.dev) instance with a WhatsApp number connected
- (Optional) [Groq](https://console.groq.com) API key for audio transcription
- (Optional) GitHub token for Obsidian vault git sync

---

## Quick Start

```bash
# 1. Clone
git clone https://github.com/feliopz/apollo-agi.git
cd apollo-agi

# 2. Install dependencies
npm install

# 3. Configure
cp .env.example .env
# Edit .env with your values (see Configuration section below)

# 4. Configure your models (optional — defaults work out of the box)
# Edit data/models.json to add/remove models and modes

# 5. Start
npm start
```

The bridge will:
- Start listening on `http://0.0.0.0:8787`
- Automatically register the webhook with Uazapi (if `WEBHOOK_PUBLIC_URL` is set)
- Notify the owner on WhatsApp that it's online

---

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

---

## Architecture

```
WhatsApp
  └── Uazapi → POST /webhook
        └── webhook.js          # parse, filter, classify
              └── debounce.js   # aggregate bursts
                    └── queue.js # serialize per-contact
                          └── opencode.js # send to OpenCode
                                └── permissions.js # button approval
                                └── stream.js      # real-time notify
                          └── reply.js    # split into balloons
                          └── uazapi.js   # send via Uazapi

OpenCode
  └── spawns mcp-server.js (stdio MCP)
        └── reads tools/registry.json → registers all tools dynamically
              └── each tool → POST /tools/* → server.js → Uazapi / vault / canvas
```

---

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
