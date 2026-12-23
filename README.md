# Qwen Chinese-to-English Document & Text Translator

A production-ready, cross-platform **Chinese-to-English Document & Webpage Translator** combining a **Manifest V3 browser extension** (Chrome, Edge, Brave on Windows PC; Kiwi, Edge, and Firefox on Android) with a **Fastify + TypeScript inference orchestration server** tuned strictly for **`Qwen2.5-7B-Instruct` (4-bit)** inside **6 GB VRAM / 16 GB RAM**.

---

## Architecture & Repository Layout

```text
.
├── package.json                  # Root monorepo build/typecheck/test scripts
├── server/                       # Node.js + Fastify + TypeScript inference proxy
│   ├── .env.example
│   ├── src/
│   │   ├── app.ts                # Fastify app, CORS + Chromium Private Network Access headers
│   │   ├── config.ts             # Enforces num_ctx <= 8192 & 1,500–2,200 chunk bounds
│   │   ├── llm/
│   │   │   ├── provider.ts       # Ollama (/api/chat) & llama.cpp OpenAI (/v1/chat/completions)
│   │   │   └── retry.ts          # Exponential backoff (max 2 retries) for transient errors
│   │   ├── pipeline/
│   │   │   ├── tokenizer.ts      # Conservative CJK/mixed token estimator
│   │   │   ├── chunker.ts        # Paragraph/heading boundary chunker (1,500–2,200 tokens)
│   │   │   ├── glossary.ts       # Term normalization, lock protection, trailing 2–3 sentence extractor
│   │   │   ├── prompts.ts        # Qwen2.5 prompts, <GLOSSARY_JSON> parser, DOM block alignment
│   │   │   └── translator.ts     # Single-lane GPU job runner + SSE streaming text translator
│   │   ├── cache/cache.ts        # In-memory LRU + JSON file cache keyed by chunkHash + glossaryVersion
│   │   └── routes/               # /api/health, /api/translate/*, /api/glossary/*
│   └── test/                     # Unit & Fastify integration tests
└── extension/                    # Manifest V3 React + TypeScript + Tailwind CSS extension
    ├── scripts/
    │   ├── build.mjs             # Multi-target Vite builder -> dist/ (Chromium) & dist-firefox/
    │   └── generate-icons.mjs    # Generates crisp PNG toolbar/Android icons
    ├── src/
    │   ├── background/index.ts   # Context menu, CORS-safe/Mixed-Content-safe SSE port relay
    │   ├── content/              # Shadow DOM glass overlay, mobile selection detector, DOM extractor & in-place toggle
    │   ├── shared/               # Cross-browser API wrapper, storage, SSE/document/glossary client
    │   └── ui/                   # Responsive Glassmorphism Popup & Side-Panel/Full-Tab React app
    └── test/                     # Extension SSE parser & MV3 build manifest checks
```

### Hardware & VRAM Budget (6 GB VRAM / 16 GB RAM)
- **Model:** `qwen2.5:7b-instruct-q4_K_M` (~4.7 GB weights) or `qwen2.5:7b-instruct-iq4_xs`
- **Context Window:** Strictly capped at `num_ctx = 8192` per request in [`server/src/config.ts`](server/src/config.ts) and [`server/src/llm/provider.ts`](server/src/llm/provider.ts)
- **KV Cache Quantization:** `OLLAMA_KV_CACHE_TYPE=q8_0` with `OLLAMA_FLASH_ATTENTION=1` cuts KV cache footprint roughly in half so weights + 8K cache fit inside 6 GB VRAM without spilling to system RAM
- **Single-Lane GPU Queue:** `LLM_CONCURRENCY=1` serializes inference calls so document chunks never compete for VRAM and chunk $N$'s newly extracted glossary + trailing 2–3 sentences flow cleanly into chunk $N+1$

---

## 1. Setup Ollama (`Qwen2.5-7B-Instruct` on Windows PowerShell)

1. Install [Ollama for Windows](https://ollama.com/download/windows).
2. Close any running Ollama tray process so environment variables take effect cleanly:

```powershell
Stop-Process -Name "ollama*" -Force -ErrorAction SilentlyContinue
```

3. Set the required environment variables and pull `Qwen2.5-7B-Instruct` (4-bit):

```powershell
# Enable quantized KV cache (q8_0) + Flash Attention for 6 GB VRAM fit, and allow CORS
$env:OLLAMA_KV_CACHE_TYPE = "q8_0"
$env:OLLAMA_FLASH_ATTENTION = "1"
$env:OLLAMA_ORIGINS = "*"

# Optional: uncomment the line below if you also want mobile devices to reach port 11434 directly
# $env:OLLAMA_HOST = "0.0.0.0:11434"

# Start Ollama server in this terminal
Start-Process ollama -ArgumentList "serve" -NoNewWindow

# Pull the 4-bit Qwen2.5-7B-Instruct model
ollama pull qwen2.5:7b-instruct-q4_K_M
```

> **Persist these variables permanently on Windows (recommended):**
> ```powershell
> [Environment]::SetEnvironmentVariable("OLLAMA_KV_CACHE_TYPE", "q8_0", "User")
> [Environment]::SetEnvironmentVariable("OLLAMA_FLASH_ATTENTION", "1", "User")
> [Environment]::SetEnvironmentVariable("OLLAMA_ORIGINS", "*", "User")
> ```
> Then quit and relaunch Ollama from the Start menu.

### Alternative: Using `llama.cpp` (`llama-server`)
If you prefer `llama.cpp` with an OpenAI-compatible API (`qwen2.5-7b-instruct-q4_k_m.gguf` or `IQ4_XS`):

```powershell
.\llama-server.exe -m .\qwen2.5-7b-instruct-q4_k_m.gguf --host 0.0.0.0 --port 11434 --ctx-size 8192 --cache-type-k q8_0 --cache-type-v q8_0 -ngl 99
```

Set `LLM_PROVIDER=openai` in `server/.env` (or switch the **Provider** dropdown in the extension Settings).

### Alternative: Using Google Gemini API (AI Studio OpenAI-Compatible Endpoint)
You can also route inference through Google AI Studio's OpenAI-compatible endpoint by setting these values in `server/.env`:

```env
LLM_PROVIDER=openai
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_API_KEY=your_aistudio_api_key_here
LLM_MODEL=gemini-3.5-flash-lite
```

*(Keep **Model** and **Provider** in extension Settings set to **Use Server .env Default** / blank so the extension automatically uses `LLM_MODEL` from `server/.env`, or pick the **Gemini AI Studio** preset in extension Settings.)*

---

## 2. Install & Run the Local Inference Server (`/server`)

Requires **Node.js 20+** (tested with Node `v24.13.0`).

```powershell
# 1. Install dependencies for both modules
npm --prefix server install
npm --prefix extension install

# 2. Create server environment file
Copy-Item server\.env.example server\.env

# 3. Start the Fastify proxy server (listens on http://0.0.0.0:8787)
npm --prefix server run dev
```

For production mode:
```powershell
npm --prefix server run build
npm --prefix server start
```

Verify the server and Ollama connection:
```powershell
Invoke-RestMethod http://localhost:8787/api/health | ConvertTo-Json -Depth 4
```

### Server Endpoints
| Method & Path | Description |
|---|---|
| `GET /` & `GET /healthz` | Fast zero-dependency Render liveness probes (do not hit upstream LLM APIs) |
| `GET /api/health` | Verifies server config (`numCtx: 8192`), cache stats, and live Ollama/`llama.cpp`/Gemini models |
| `POST /api/translate/text` | Instant idiomatic rewrite (`tone`: `natural` \| `formal` \| `technical` \| `faithful`, `polishPass`, SSE `stream: true`) |
| `POST /api/translate/batch` | Fast viewport-batched SSE endpoint for auto-translated webpages (uses Gemini `streamGenerateContent` + minimal thinking, skips glossary/polish overhead) |
| `POST /api/translate/document` | Queues a chunked document/DOM job (1,500–2,200 token chunks) with `tone`, `polishPass`, and session continuity |
| `GET /api/translate/status/:jobId` | Returns progress `%`, completed chunks, current glossary, `partialOutput`, and aligned `translatedBlocks` |
| `POST /api/translate/cancel/:jobId` | Cancels an active document translation job |
| `GET /api/glossary/:jobId` | Retrieves active glossary terms, locked terms, and version |
| `POST /api/glossary` | Adds, updates, removes, or locks custom term translations (`term`, `translation`, `locked`) |

---

## 3. Build & Load the Browser Extension (`/extension`)

Build both the Chromium (`dist/`) and Firefox/Android (`dist-firefox/`) Manifest V3 packages:

```powershell
npm --prefix extension run build
```

### Desktop PC (Chrome / Edge / Brave)
1. Open `chrome://extensions` (Chrome/Brave) or `edge://extensions` (Edge).
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select:
   ```text
   c:\Projects\Translator Extension\extension\dist
   ```
4. Pin the **Qwen Chinese-to-English Translator** icon to the toolbar.
5. On any Chinese webpage:
   - **Highlight text** -> tap/click the floating **`译 Translate`** glass pill (or right-click -> **Translate Chinese Selection (Qwen)**).
   - Open the popup -> click **Translate Full Page** (supports **In-Place English**, **Bilingual**, **中文 Original**, or **Side-by-Side** in the Side Panel).
   - Open the **Docs** tab to paste text or upload `.txt`/`.md` files and export `.md`/`.txt`.
   - Open the **Glossary** tab to inspect auto-extracted terms or lock custom translations mid-session.

---

## 4. Connecting Android Mobile Browsers (Wi-Fi LAN or Tailscale)

Because your Windows PC runs the `Qwen2.5-7B-Instruct` GPU backend, your Android browser connects over your local network or Tailscale VPN:

### Step A: Allow Port `8787` in Windows Firewall
Run PowerShell **as Administrator** on your Windows PC:

```powershell
New-NetFirewallRule -DisplayName "Qwen Translator Proxy (8787)" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow
```

Find your PC's IP address:
- **Local Wi-Fi LAN IP:** Run `ipconfig` and note the IPv4 Address (e.g., `192.168.1.42`).
- **Tailscale IP (works across networks):** Run `tailscale ip -4` (e.g., `100.88.12.34`).

### Step B: Install the Extension on Android
- **Kiwi Browser / Edge Canary (Android):**
  1. Zip the contents of `extension\dist\` into `qwen-translator-chromium.zip` (e.g. `Compress-Archive -Path extension\dist\* -DestinationPath qwen-translator-chromium.zip`).
  2. Transfer the zip to your phone -> open Extensions -> enable **Developer mode** -> **+ (from .zip/.crx/.user.js)** -> pick `qwen-translator-chromium.zip`.
- **Firefox for Android (Nightly / Fennec):**
  1. Zip `extension\dist-firefox\*` into `qwen-translator-firefox.zip` (or load via `web-ext run` over ADB / Firefox Nightly custom add-on collection or debug add-on install).

### Step C: Point Mobile Extension to Your PC
1. Open the extension -> **Settings** tab.
2. Set **Proxy Server URL** to:
   - Wi-Fi LAN: `http://192.168.1.42:8787`
   - Tailscale: `http://100.88.12.34:8787`
3. Tap **Test** -> verify `Server Connected · num_ctx=8192` -> tap **Save Settings**.
4. Highlight Chinese text with long-press on any mobile webpage to trigger the touch-friendly bottom **`译 Translate`** pill and dismissible glass sheet!

---

## 5. Deploying Backend to Cloudflare Workers (Edge Serverless — Recommended for Zero Cold Starts)

The repository includes [wrangler.jsonc](file:///c:/Projects/Translator%20Extension/wrangler.jsonc) and [worker/src/index.ts](file:///c:/Projects/Translator%20Extension/worker/src/index.ts) (using SQLite-backed Durable Objects on the Workers Free Plan for document jobs and glossaries, plus Edge Cache for repeated paragraphs).

### Cloudflare Workers Builds (Git Integration UI)
- **Project name:** `translator-extension`
- **Build command:** `npm run build` *(or leave empty)*
- **Deploy command:** `npx wrangler deploy`
- **Preview command:** `npx wrangler preview`
- **Path (Advanced settings):** `/`
- **Protect with Cloudflare Access:** `OFF` (unless using Access service tokens; otherwise use `SERVER_AUTH_TOKEN` below)
- **Environment Variables:**
  - `LLM_API_KEY` = your Google AI Studio API key (**click Encrypt**)
  - `SERVER_AUTH_TOKEN` = *(optional)* strong random secret (**click Encrypt**)
  - *(Optional overrides, already defaulted in `wrangler.jsonc`):* `LLM_PROVIDER=openai`, `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_MODEL=gemini-3.5-flash-lite`

Once deployed, copy your Worker URL (`https://translator-extension.<your-subdomain>.workers.dev`) into extension **Settings -> Proxy Server URL**.

---

## 6. Deploying Backend to Render.com (`Production` Branch)

You can deploy `/server` to Render.com so both your desktop and mobile extensions work anywhere over HTTPS without running a local PC server:

### Option A: 1-Click Render Blueprint (`render.yaml`)
1. Push the `Production` branch to GitHub/GitLab.
2. In Render Dashboard -> **New +** -> **Blueprint**, select your repo (`render.yaml` is at the repo root).
3. Enter your `LLM_API_KEY` (Google AI Studio API key) when prompted.
4. Optionally set `SERVER_AUTH_TOKEN` in Render **Environment** variables to require an access token on `/api/*`.
5. Wait for the deploy health check (`/healthz`) to pass, then copy your Render URL (e.g., `https://qwen-translator-server.onrender.com`).

### Option B: Manual Render Web Service
- **Root Directory:** `server` (or leave `.` and set Build Command to `npm run render:build`)
- **Build Command:** `npm ci --include=dev && npm run build`
- **Start Command:** `npm start`
- **Health Check Path:** `/healthz`
- **Environment Variables:**
  - `NODE_ENV=production`
  - `LLM_PROVIDER=openai`
  - `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`
  - `LLM_MODEL=gemini-3.5-flash-lite`
  - `LLM_API_KEY=<your AI Studio key>`
  - `SERVER_AUTH_TOKEN=<optional shared secret>`
  - `CORS_ORIGIN=*`

### Connect the Extension to Render
1. Open the extension -> **Settings** tab.
2. Set **Proxy Server URL** to `https://<your-service>.onrender.com`.
3. If you configured `SERVER_AUTH_TOKEN` on Render, paste the same token into **Server Access Token**.
4. Leave **Provider** as **Use Server .env Default** and **LLM Model Override** empty -> click **Test** -> **Save Settings**. *(Note: Render Free Tier instances spin down after 15 minutes of inactivity and take ~30–45s to wake on the first request.)*

---

## 6. Development & Testing

```powershell
# Typecheck both modules
npm run typecheck

# Build server and extension
npm run build

# Run unit & integration tests (server + extension)
npm test
```
