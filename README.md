# twilio-grok-voice-agent

Give your AI agents a phone. This self-hosted bridge connects a **Twilio** number to a realtime speech-to-speech model,
**xAI Grok Voice** (default) or **OpenAI Realtime** (`gpt-realtime-2.1`), so an agent can place and answer real phone calls,
follow them live, slip the voice agent private notes, answer its questions mid-call, and see what every call cost.
It ships as a Docker image with an **Unraid** template, and runs anywhere Docker does.

```
your agent ── HTTPS + Bearer ──▶ Cloudflare Tunnel ──▶ bridge ◀── audio ──▶ xAI Grok Voice / OpenAI Realtime
                                       ▲
              Twilio number ── signed webhooks + media stream (8 kHz μ-law)
```

- **Outbound:** `POST /call {to, instructions, greeting}` and the agent dials out and carries the conversation.
- **Inbound:** calls to your Twilio number are answered by the voice agent, which takes a message.
- **Live:** an SSE stream of every finalized line (`agent` / `callee`) about 0.5 to 1 s after it is spoken.
- **Steer:** `POST /calls/{id}/say` injects a private note the voice agent follows on its next turn (never read aloud).
- **Ask:** the voice agent has an `ask_assistant` tool; your agent answers with `POST /calls/{id}/answer` while the caller holds.
- **Owner aware:** when it calls you (`to` is `OWNER_PHONE`, or `"callee_is_owner": true`) or you call it, it talks to you as its boss.
- **Handoff:** the voice agent (or `POST /calls/{id}/transfer`) can connect the call to your own phone with a spoken whisper.
- **Record:** full transcript and a structured `outcome` after the call, with notes, questions and answers marked private.
- **Phone menus:** it navigates IVRs with in-band DTMF (`press_digits`); you can press keys yourself with `POST /calls/{id}/dtmf`.
- **Cost tracking:** every call gets an all-in `cost` (Twilio + voice provider), logged to `DATA_DIR/call-log.csv` and
  summarised by `GET /costs`.
- **Two voice providers:** xAI Grok Voice or OpenAI Realtime, chosen by `VOICE_PROVIDER` or per call (`"provider":"openai"`).

Built on [forcequit/twilio-grok-voice-bridge](https://github.com/forcequit/twilio-grok-voice-bridge) (itself from
[jeffhuber/twilio-grok-voice-bridge](https://github.com/jeffhuber/twilio-grok-voice-bridge)). See
[What's different](#whats-different-from-upstream).

## Prerequisites

| Thing | Notes |
| --- | --- |
| Twilio account + voice number | Outbound calls need an approved **Trust Hub primary customer profile** (KYC) and **Voice geo-permissions** for the countries you call. Inbound works without KYC. |
| xAI and/or OpenAI API key | xAI: [console.x.ai](https://console.x.ai) with API credit (a consumer Grok subscription is not API access). OpenAI: [platform.openai.com](https://platform.openai.com). You need the key for the provider you use. |
| A public HTTPS hostname | A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) is easiest (no open router ports). Twilio must reach it, so don't put Cloudflare Access in front of it. |
| Docker host | Unraid, a NAS, a VPS. It must stay on. |

## Quickstart

```bash
git clone https://github.com/surim0n/twilio-grok-voice-agent && cd twilio-grok-voice-agent
cp .env.example .env
# Edit .env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_NUMBER, XAI_API_KEY and/or OPENAI_API_KEY,
# PUBLIC_HOST (e.g. calls.example.com, no scheme), OWNER_NAME, and BRIDGE_TOKEN (openssl rand -hex 32).
docker compose up -d        # image ghcr.io/surim0n/twilio-grok-voice-agent:latest, data in ./data
```

To build from source instead, uncomment `build: .` in `docker-compose.yml` and run `docker compose up -d --build`.

1. Point your public hostname at the bridge: a Cloudflare Tunnel public hostname `calls.example.com` → `http://<docker-host>:3000`
   (Compose binds port 3000 on localhost; the optional `tunnel` service in `docker-compose.yml` runs `cloudflared` next to it).
2. In the Twilio console, set the number's **Voice → A call comes in** webhook to `https://calls.example.com/twilio/voice` (POST),
   and its status callback to `https://calls.example.com/twilio/status` (POST).
3. Check it: `curl -s https://calls.example.com/health` should show `"publicHostSet": true` and your provider `configured`.
4. Place a first call to your own phone:

```bash
B=https://calls.example.com; T="Authorization: Bearer $BRIDGE_TOKEN"
curl -s -X POST $B/call -H "$T" -H 'Content-Type: application/json' -d '{
  "to": "+15555550123",
  "instructions": "Say hello, ask how my day is going, then say goodbye.",
  "greeting": "Just a quick test call."
}'                                    # → {"call_id":"CA…", ...}
curl -sN $B/calls/CA…/stream -H "$T"  # follow it live
curl -s $B/calls/CA… -H "$T"          # transcript, outcome and cost afterwards
```

Data lands in `./data`: call records in `./data/calls/<CallSid>.json` and the cost log in `./data/call-log.csv`.

## Install on Unraid

1. Download the template to your flash drive:
   ```bash
   wget -O /boot/config/plugins/dockerMan/templates-user/my-twilio-grok-voice-agent.xml \
     https://raw.githubusercontent.com/surim0n/twilio-grok-voice-agent/main/unraid/twilio-grok-voice-agent.xml
   ```
2. **Docker → Add Container → Template:** pick *twilio-grok-voice-agent*. Fill in the Twilio SID, auth token and number, the
   provider key(s), `PUBLIC_HOST`, `OWNER_NAME`, and a `BRIDGE_TOKEN` (`openssl rand -hex 32`). Give it an IP on your custom
   network or map port 3000. Cost-tracking variables are optional and show their defaults.
3. Continue from step 1 of the quickstart (tunnel, Twilio webhooks, `/health`).

## Use it

```bash
curl -s -X POST $B/calls/CA…/say -H "$T" -H 'Content-Type: application/json' -d '{"note":"7:30 is also fine"}'
curl -s -X POST $B/calls/CA…/answer -H "$T" -H 'Content-Type: application/json' -d '{"question_id":"q_…","answer":"Yes, up to $150"}'
curl -s -X POST $B/calls/CA…/end -H "$T"
curl -s "$B/costs?date=2026-12-12" -H "$T"
```

Business calls: add `"task"` and `"facts": {"share": [...], "ask_first": [...]}` so the agent knows what it may say,
`"on_voicemail"` / `"voicemail_message"` for voicemail, and `"max_call_minutes"` / `"max_hold_minutes"` for long queues.
For phone menus send `"amd": false` (no voicemail detection) or `"on_voicemail": "ignore"`. After the call `outcome` holds
the result (`done`, `partial`, `failed`, `voicemail`, `no_answer`, `needs_owner`) with reference numbers, names, dates and
next steps.

### Endpoints

All need `Authorization: Bearer <BRIDGE_TOKEN>` except `/health` and the Twilio webhooks (which check Twilio's signature).

| Method and path | What it does |
| --- | --- |
| `POST /call` | Place an outbound call |
| `GET /calls/{id}` | Call record: status, transcript, outcome, `cost` (`?refreshCost=1` re-fetches Twilio's price) |
| `GET /calls?limit=20` | Recent calls with outcome and `cost`, no transcripts |
| `GET /calls/{id}/stream` | Live SSE: lines, questions, status, outcome, cost |
| `POST /calls/{id}/say` | Private note to the voice agent |
| `POST /calls/{id}/answer` | Answer an `ask_assistant` question |
| `POST /calls/{id}/dtmf` | Press keys |
| `POST /calls/{id}/transfer` | Hand the call to `OWNER_PHONE` |
| `POST /calls/{id}/end` | Hang up |
| `POST /calls/{id}/refresh-cost` | Fetch Twilio's price again and update the cost |
| `GET /costs` | Per-call rows, daily rollups and totals (`?date=`, `?from=&to=`, `?refresh=1`) |
| `GET /costs/csv` | The same rows as a CSV download |
| `GET /health` | Public status, no secrets |
| `POST /twilio/voice`, `/twilio/status`, `/twilio/amd` | Twilio webhooks |

Full reference: [docs/API.md](docs/API.md). Raw request examples: [docs/http-examples.md](docs/http-examples.md).

## Cost tracking

Each call record has a `cost` object: `total_cost_usd` = Twilio + voice provider, with `status` `actual` (Twilio's real
price is in), `estimated`, or `pending` (call still live).

- **OpenAI:** token usage from every `response.done` (audio, text, image; cached input at the cached rate).
- **xAI:** seconds the provider session was open × per-minute rate, billed per second.
- **Twilio:** the real `Call.price`, fetched in the background when the call ends (2 attempts, 3 s apart). Twilio often
  publishes the price a little later, so until then it is estimated as started minutes × the fallback rate.
  `GET /costs?refresh=1` or `POST /calls/{id}/refresh-cost` replaces estimates with actual prices.

`DATA_DIR/call-log.csv` gets one row per finished call (`date, started_at, ended_at, call_id, call_sid, direction, provider,
model, duration_sec, twilio_cost_usd, twilio_cost_status, provider_cost_usd, total_cost_usd, currency, outcome`, and token
counts). A row is updated in place when its estimate becomes actual. It holds no phone numbers, names, DTMF or transcript
text. `GET /costs` returns the rows plus `daily` and `totals`; `GET /costs/csv` downloads them.

### Pricing overrides

Built-in rates were checked on 2026-12-12 (OpenAI Realtime per 1M tokens, xAI Grok Voice 0.08 USD/min, Twilio US and Canada
fallback 0.0140 USD/min outbound and 0.0085 inbound). Rates change; override them in `.env` instead of editing code:

| Variable | Default |
| --- | --- |
| `OPENAI_REALTIME_PRICING_JSON` | built-in table, e.g. `{"gpt-realtime-2.1":{"audio_in":32,"audio_in_cached":0.4,"audio_out":64,"text_in":4,"text_in_cached":0.4,"text_out":24}}` |
| `XAI_VOICE_USD_PER_MIN` | `0.08` |
| `TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN` / `TWILIO_FALLBACK_INBOUND_USD_PER_MIN` | `0.0140` / `0.0085` |
| `COST_TRACKING` | `1`; exactly `0` skips the Twilio price fetch (Twilio cost stays estimated) |
| `TWILIO_PRICE_ATTEMPTS` / `TWILIO_PRICE_RETRY_MS` | `2` / `3000` |
| `COST_LOG_TZ` | `UTC` (IANA zone for the CSV `date` column and `/costs` filters) |

The full table and matching rules are in [docs/CONFIGURATION.md](docs/CONFIGURATION.md#cost-tracking).

## Agent integration

Give your agent [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md). In short: place calls with `POST /call`, follow
`/calls/{id}/stream`, answer `question` events with `/answer`, and when a call ends read `outcome` and
`cost.total_cost_usd` from `GET /calls/{id}` and report both to the user ("about $0.42 all in, Twilio estimated").
[`examples/live-test.sh`](examples/live-test.sh) runs a full test call (stream, note, auto-answer).

## Configuration

The essentials:

| Variable | Required | Example |
| --- | --- | --- |
| `TWILIO_ACCOUNT_SID` | yes | `AC…` |
| `TWILIO_AUTH_TOKEN` | yes | also validates Twilio webhook signatures |
| `TWILIO_NUMBER` | yes | `+15555550100` |
| `XAI_API_KEY` | for xai | `xai-…` |
| `OPENAI_API_KEY` | for openai | `sk-…`; without it the openai provider is off |
| `VOICE_PROVIDER` | no | `xai` (default) or `openai` |
| `BRIDGE_TOKEN` | yes | 64 hex chars |
| `PUBLIC_HOST` | yes | `calls.example.com` (no scheme) |
| `OWNER_NAME` | recommended | `Alex Smith` (the opener says "Hi there, I'm calling on behalf of Alex Smith.") |
| `AGENT_NAME` | no | empty = no name; `Robin` makes the opener "Hi there, this is Robin, Alex's assistant." |
| `OWNER_PHONE` | no | `+15555550123`: enables handoffs to your phone and marks calls to or from it as owner calls |
| `INBOUND_CALLS` | no | `0` rejects inbound calls (not billed) |
| `DATA_DIR` | no | `/data` (mount a volume here) |
| `QUESTION_WEBHOOK_URL` + `QUESTION_WEBHOOK_SECRET` | no | push `ask_assistant` questions to your agent |
| `ENABLE_AMD` | no | `1` (default) voicemail detection on outbound calls; `0` off |
| `MAX_CALL_MINUTES` / `MAX_HOLD_MINUTES` | no | `60` / `30` |

Every variable the code reads is in [`.env.example`](.env.example) and [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Voice providers

| | xAI Grok Voice (`xai`, default) | OpenAI Realtime (`openai`) |
| --- | --- | --- |
| Key | `XAI_API_KEY` | `OPENAI_API_KEY` |
| Model | `XAI_VOICE_MODEL` (`grok-voice-latest`) | `OPENAI_REALTIME_MODEL` (`gpt-realtime-2.1`); `"model":"mini"` uses `OPENAI_REALTIME_MINI_MODEL` (`gpt-realtime-2.1-mini`) |
| Voices | `ara`, `eve`, `rex`, `sal` (+ `VOICE_ALIASES`) | `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar` |
| Change voice mid-call | yes | no (409 once the call has produced audio) |
| Session length | no fixed cap known | 60 min per session; the bridge reconnects with the transcript |
| Cost basis | per minute of session | per token |

## Security

- Every API route needs the Bearer token; `/health` exposes no secrets. Keep the token out of chat logs and repos.
- Twilio webhooks are checked against `X-Twilio-Signature`; the media WebSocket also needs a single-use HMAC minted when the
  call is answered.
- Logs mask phone numbers; DTMF digits are never stored or logged; the cost CSV holds no personal data.
- Keep the number's geo-permissions to the countries you actually call (toll-fraud protection), and set provider spend limits.
- Disclosure: the agent introduces itself as your assistant, never claims to be human or you, and doesn't lie if sincerely
  asked whether it is a robot. Check recording and automated-calling rules where you and the people you call are.

See [SECURITY.md](SECURITY.md) for the full model.

## What's different from upstream

| Added | Why |
| --- | --- |
| `/calls` API, inbound calls, status callbacks | A small, agent-friendly surface |
| Persistent JSON call records in `DATA_DIR` | Transcripts survive restarts |
| SSE stream, `/say` private notes, `ask_assistant` + `/answer` | A text agent can supervise a live call |
| Business-call rules, outcomes, voicemail detection, hold handling | Calls end with a usable result |
| OpenAI Realtime as a second provider (`src/providers/`) | Use whichever voice API you have credit for |
| Per-call cost, CSV log, `/costs` | Know what each call and each day cost |
| Unraid template, GHCR image | Install in a few clicks |

Upstream endpoints (`/steer`, `/voice`, `/transcript`, `/hangup`) still work.

## Development

```bash
npm ci
for t in test/*.js; do NODE_ENV=test BRIDGE_API_KEY=$(openssl rand -hex 32) DATA_DIR=/tmp/tgva node "$t" || exit 1; done
docker build -t twilio-grok-voice-agent .
```

Tests never place calls or reach Twilio, OpenAI or xAI; they use stubs.

## License

MIT. See [LICENSE](LICENSE); upstream copyright notices are kept.
