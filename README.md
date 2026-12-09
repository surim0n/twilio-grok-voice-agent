# twilio-grok-voice-agent

Give your AI agents a phone. This self-hosted bridge connects a **Twilio** number to **xAI Grok Voice** (realtime
speech-to-speech), so an agent can place and answer real phone calls, follow them live, slip the voice agent private notes,
and answer its questions mid-call. It ships as a Docker image with an **Unraid** template, and runs anywhere Docker does.

```
your agent ── HTTPS + Bearer ──▶ Cloudflare Tunnel ──▶ bridge ◀── audio ──▶ xAI Grok Voice realtime
                                       ▲
              Twilio number ── signed webhooks + media stream (8 kHz μ-law)
```

- **Outbound:** `POST /call {to, instructions, greeting}` and the agent dials out and carries the conversation.
- **Inbound:** calls to your Twilio number are answered by the voice agent, which takes a message.
- **Live:** an SSE stream of every finalized line (`agent` / `callee`) about 0.5–1 s after it is spoken.
- **Steer:** `POST /calls/{id}/say` injects a private note the voice agent follows on its next turn (never read aloud).
- **Ask:** the voice agent has an `ask_assistant` tool; your agent answers with `POST /calls/{id}/answer` while the caller holds.
- **Handoff:** the voice agent (or your agent via `POST /calls/{id}/transfer`) can connect the call to your own phone, with a
  spoken whisper telling you who it is; if you don't pick up, the AI comes back and takes a message.
- **Record:** full transcript after the call, with notes, questions and answers marked private.
- **Persona:** the agent introduces itself as your assistant, optionally by name (`AGENT_NAME`, e.g. "Robin"); it never claims to be human or you.
- **Phone menus:** it navigates IVRs with in-band DTMF (`press_digits`), and you can press keys yourself with `POST /calls/{id}/dtmf`.

Built on [forcequit/twilio-grok-voice-bridge](https://github.com/forcequit/twilio-grok-voice-bridge) (itself from
[jeffhuber/twilio-grok-voice-bridge](https://github.com/jeffhuber/twilio-grok-voice-bridge)), which already handled outbound
calls, μ-law streaming, barge-in and Twilio signature checks. See [What's different](#whats-different-from-upstream).

## What you need

| Thing | Notes |
| --- | --- |
| Twilio account + voice number | Outbound calls need an approved **Trust Hub primary customer profile** (KYC) and **Voice geo-permissions** for the countries you call. Inbound works without KYC. |
| xAI API key | From [console.x.ai](https://console.x.ai), with credit. A consumer Grok / X Premium subscription does **not** include API access. |
| A public HTTPS hostname | A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) is easiest: no router ports. Twilio must reach it, so don't put Cloudflare Access in front of it. |
| Docker host | Unraid, a NAS, a VPS. It must stay on. |

## Install on Unraid

1. Download [`unraid/twilio-grok-voice-agent.xml`](unraid/twilio-grok-voice-agent.xml) to
   `/boot/config/plugins/dockerMan/templates-user/my-twilio-grok-voice-agent.xml` on your server:
   ```bash
   wget -O /boot/config/plugins/dockerMan/templates-user/my-twilio-grok-voice-agent.xml \
     https://raw.githubusercontent.com/surim0n/twilio-grok-voice-agent/main/unraid/twilio-grok-voice-agent.xml
   ```
2. **Docker → Add Container → Template:** pick *twilio-grok-voice-agent*. Fill in the Twilio SID, auth token and number, the
   xAI key, `PUBLIC_HOST`, `OWNER_NAME`, and a `BRIDGE_TOKEN` (`openssl rand -hex 32`). Give it an IP on your custom network
   (br0) or map port 3000.
3. Add a public hostname to your Cloudflare Tunnel, e.g. `calls.example.com` → `http://<container-ip>:3000`.
4. In Twilio, set the number's **Voice → A call comes in** webhook to `https://calls.example.com/twilio/voice` (POST), and
   optionally its status callback to `https://calls.example.com/twilio/status`.
5. Check `https://calls.example.com/health` shows `"publicHostSet": true`.

## Install with Docker Compose

```bash
git clone https://github.com/surim0n/twilio-grok-voice-agent && cd twilio-grok-voice-agent
cp .env.example .env    # fill in the keys, PUBLIC_HOST, OWNER_NAME, BRIDGE_TOKEN
docker compose up -d    # uses ghcr.io/surim0n/twilio-grok-voice-agent:latest
```

Uncomment the `tunnel` service in `docker-compose.yml` to run `cloudflared` alongside it with a dashboard tunnel token.

## Use it

```bash
B=https://calls.example.com; T="Authorization: Bearer $BRIDGE_TOKEN"

# place a call
curl -s -X POST $B/call -H "$T" -H 'Content-Type: application/json' -d '{
  "to": "+14165550100",
  "instructions": "Book a table for two this Friday around 7pm. Ask what times they have.",
  "greeting": "I am calling to book a table for Friday."
}'                                   # → {"call_id":"CA…", ...}

curl -sN $B/calls/CA…/stream -H "$T"  # live lines, questions, status
curl -s -X POST $B/calls/CA…/say -H "$T" -H 'Content-Type: application/json' -d '{"note":"7:30 is also fine"}'
curl -s -X POST $B/calls/CA…/answer -H "$T" -H 'Content-Type: application/json' -d '{"question_id":"q_…","answer":"Yes, up to $150"}'
curl -s $B/calls/CA… -H "$T"          # status + full transcript
curl -s -X POST $B/calls/CA…/end -H "$T"
```

Full reference: [docs/API.md](docs/API.md). To wire an LLM agent to it, give it [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md).
[`examples/live-test.sh`](examples/live-test.sh) runs a full test call (stream, note, auto-answer).

## Configuration

The essentials:

| Variable | Required | Example |
| --- | --- | --- |
| `TWILIO_ACCOUNT_SID` | yes | `AC…` |
| `TWILIO_AUTH_TOKEN` | yes | also validates Twilio webhook signatures |
| `TWILIO_NUMBER` | yes | `+14165550100` |
| `XAI_API_KEY` | yes | `xai-…` |
| `BRIDGE_TOKEN` | yes | 64 hex chars |
| `PUBLIC_HOST` | yes | `calls.example.com` (no scheme) |
| `OWNER_NAME` | recommended | `Alex Smith` (the opener says "Hi there, I'm calling on behalf of Alex Smith.") |
| `AGENT_NAME` | no | empty (default) = no name; `Robin` makes the opener "Hi there, this is Robin, Alex's assistant." |
| `XAI_VOICE` | no | `rex` (default), `ara`, `eve`, `sal`, or a custom voice id |
| `QUESTION_WEBHOOK_URL` + `QUESTION_WEBHOOK_SECRET` | no | push `ask_assistant` questions to your agent (see docs/API.md) |
| `VAD_SILENCE_MS` | no | `500` for snappy replies |
| `AUTO_HANGUP` | no | `1` to hang up after the agent says goodbye |
| `DATA_DIR` | no | `/data` (mount a volume here) |
| `OWNER_PHONE` | no | `+14165550123`, enables handoffs to your phone |
| `INBOUND_CALLS` | no | `0` to reject inbound calls (not billed) |

Every other knob (voice activity, barge-in, inbound prompts, timeouts, recording, the security model) is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Security

- Every API route needs the Bearer token; `/health` exposes no secrets.
- Twilio webhooks are checked against `X-Twilio-Signature` with your auth token; the media WebSocket also needs a single-use
  HMAC minted when the call is answered.
- Keep the number's geo-permissions to the countries you actually call (toll-fraud protection).
- Disclosure: the agent introduces itself as your assistant by name, never claims to be human or you, and doesn't lie if
  sincerely asked whether it is a robot. Check the recording and automated-calling (AI disclosure) rules where you and the
  people you call are.

## What's different from upstream

| Added | Why |
| --- | --- |
| `/calls` API (`POST /call {to, instructions, greeting}`, `GET /calls/{id}`, `/end`, list) | A small, agent-friendly surface |
| Inbound calls (`/twilio/voice`) and status callbacks (`/twilio/status`) | Answer the number, track call state |
| Persistent JSON call records in `DATA_DIR` | Transcripts survive restarts |
| SSE stream, `/say` private notes, `ask_assistant` tool + `/answer` | A text agent can supervise a live call |
| `agent` call style | Speaks the disclosure immediately; tuned for one-to-one calls rather than switchboards and hold music |
| Auto-reconnect to xAI if the realtime socket drops mid-call | Avoids dead air |
| Deduped callee lines, ordered status events, serialized writes | Clean stream output |
| Unraid template, GHCR image | Install in a few clicks |

Upstream endpoints (`/steer`, `/voice`, `/transcript`, `/hangup`) still work.

## Development

```bash
npm ci
for t in test/*.js; do NODE_ENV=test BRIDGE_API_KEY=$(openssl rand -hex 32) DATA_DIR=/tmp/tgva node "$t" || exit 1; done
docker build -t twilio-grok-voice-agent .
```

## License

MIT. See [LICENSE](LICENSE); upstream copyright notices are kept.
