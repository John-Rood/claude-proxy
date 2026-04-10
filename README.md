# Claude Code Proxy

A lightweight Node.js proxy (~150 lines, zero dependencies) that wraps Anthropic API requests with the Claude Code envelope, routing billing through your Claude Code subscription instead of direct API credits.

## What It Does

```
Your App → localhost:8082 → Proxy → api.anthropic.com
                              ↓
                        1. Pass through your API key unchanged
                        2. Add anthropic-beta: claude-code-20250219 header
                        3. Prepend Claude Code system prompt
                        4. Stream response back untouched
```

## Setup

```bash
git clone https://github.com/John-Rood/claude-proxy.git
cd claude-proxy
node index.js
```

That's it. No dependencies to install.

## Configuration

`config.json`:
```json
{
  "port": 8082
}
```

## Usage

Point your Anthropic client at `http://127.0.0.1:8082` instead of `https://api.anthropic.com`. The proxy passes through your API key and adds the Claude Code billing envelope.

```bash
curl http://127.0.0.1:8082/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_ANTHROPIC_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

## Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/messages` | POST | Proxied to Anthropic with Claude Code envelope |
| `/health` | GET | Health check |
| `/status` | GET | Proxy status and request count |

## Requirements

- Node.js 18+
- A valid Anthropic API key (from an account with Claude Code / Max subscription)

## Run as a Service (macOS)

To keep the proxy running persistently, create a launchd plist at `~/Library/LaunchAgents/com.claude-proxy.plist`. See the [troubleshooting skill](https://github.com/John-Rood/claude-proxy/wiki) for details.

## License

MIT
