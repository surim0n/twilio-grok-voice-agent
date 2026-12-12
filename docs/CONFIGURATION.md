# Configuration reference

Full reference for every environment variable and the security model. Most of it comes from the upstream
[forcequit/twilio-grok-voice-bridge](https://github.com/forcequit/twilio-grok-voice-bridge) README, which was derived from
[jeffhuber/twilio-grok-voice-bridge](https://github.com/jeffhuber/twilio-grok-voice-bridge) (both MIT). The settings this
project adds (inbound calls, the `/calls` API, live stream, notes, `ask_assistant`) are under
[Added by twilio-grok-voice-agent](#added-by-twilio-grok-voice-agent) at the end. Start with the [root README](../README.md).

Paths below are relative to the repo root.

## Prerequisites

- Node.js **18+**, or Docker / Docker Compose
- A **Twilio** account + a voice-capable From number in the country you will call from
- An **xAI** API key with Grok Voice / realtime access ([Voice overview](https://docs.x.ai/developers/model-capabilities/audio/voice)). Built-in voices such as `rex` work as-is. Cloning your own voice is optional: see [Custom Voices](https://docs.x.ai/developers/model-capabilities/audio/custom-voices) and the "Clone your voice" section in the root guide. Creation is currently US-only (except Illinois); a US VPN may be needed to create the voice, after which the `voice_id` works from anywhere. Set it as `XAI_VOICE` or pass `voice` on `/call`.
- A **public WSS host** Twilio can reach for Media Streams
  - Recommended: a named [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) with a stable hostname, then set `PUBLIC_HOST`
  - Local testing: `scripts/tunnel.sh` starts a Quick Tunnel (`trycloudflare.com`). The hostname changes each run, so you must update `PUBLIC_HOST` and restart the bridge. Quick Tunnels are for development, not production.
  - ngrok also works, but do not put a local forwarder that accepts a client-supplied `CF-Connecting-IP` in front of the bridge (see architecture notes below).
  - Or deploy this server behind HTTPS/WSS yourself

### Buy a local Twilio number (outside the US)

Twilio will not sell many non-US numbers until a **Regulatory Bundle** (and often a local address) is approved.

- Look up your country in the [Twilio regulatory guidelines](https://www.twilio.com/en-us/guidelines).
- **Ireland:** local numbers usually need a name, contact email, and an address **with an Eircode in the locality or region of the number prefix**. A PO Box is not acceptable where a local address is required. Mobile and national numbers need an address in Ireland. See [Ireland guidelines](https://www.twilio.com/en-us/guidelines/ie/regulatory).
- **United Kingdom:** UK long codes need an approved Regulatory Bundle before purchase. Local and national numbers need a valid UK address; mobile and toll-free numbers may use an address anywhere in the world. See [UK guidelines](https://www.twilio.com/en-us/guidelines/gb/regulatory) and the [UK KYC article](https://help.twilio.com/articles/21038555454875).
- Other EU countries have their own address and identity rules. Requirements change; trust the Twilio console and the guidelines page for your country, not a blog post.

Create the bundle in the Twilio Console (Phone Numbers → Regulatory Compliance), wait for approval, then buy a voice-capable number and copy it into `TWILIO_FROM_NUMBER` as E.164 (for example `+353…` or `+44…`).

## Quickstart (Node)

1. Copy `.env.example` to `.env` and fill keys. Generate a strong `BRIDGE_API_KEY` (`openssl rand -hex 32`). Set `OWNER_NAME` / `OWNER_ORG` or a full `CALLER_OPENER`.
2. `npm ci` and `npm start` (or `npm run dev`).
3. Expose the server with a tunnel (see below), set `PUBLIC_HOST` to that hostname (no `https://`), and restart.
4. Check `GET /health`. `publicHostSet` should be true.

Request bodies: docs/http-examples.md and docs/API.md. Agent wiring: docs/AGENT_GUIDE.md.

## Quickstart (Docker)

```bash
cp .env.example .env   # then edit
docker compose up --build -d
```

This publishes the API at `127.0.0.1:3000`. Point a host-level Cloudflare Tunnel (or ngrok) at that port, set `PUBLIC_HOST`, and recreate the container.

To run a dashboard-managed tunnel in Compose as well:

1. In Cloudflare Zero Trust, create a Cloudflared tunnel whose published hostname routes to `http://bridge:3000`.
2. Put the install token in `.env` as `CLOUDFLARE_TUNNEL_TOKEN`.
3. Set `PUBLIC_HOST` to that hostname.
4. `docker compose --profile tunnel up --build -d`

## systemd (Linux, including Omarchy)

User-unit templates are in `systemd/`. Copy them to `~/.config/systemd/user/`, fix `WorkingDirectory` and the `node` path (`which node`), then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now grok-voice-bridge.service
# optional, if you use scripts/tunnel.sh rather than Compose:
# systemctl --user enable --now grok-voice-tunnel.service
sudo loginctl enable-linger "$USER"   # keep user services running after logout
```

`scripts/tunnel.sh` prefers `CLOUDFLARE_TUNNEL_TOKEN` or `CLOUDFLARED_CONFIG`, and otherwise starts a Quick Tunnel for testing.



## HTTP API

### POST /call

Body JSON:

- `to` (required) — destination E.164 (`+` and 2 to 15 digits). Any other value is 400 and the response does not include it.
- `goal` (required) — what the voice agent should accomplish
- `context` (optional)
- `style` (optional) — `support` | `restaurant-book` | `custom`
- `voice` (optional) — voice of the chosen provider (xAI id or alias; OpenAI voice name). Unknown voices are 400
- `provider` (optional) — `xai` or `openai` (default `VOICE_PROVIDER`). 400 if unknown or if that provider has no API key. Checked before Twilio is called
- `model` (optional) — `"mini"` (openai: `OPENAI_REALTIME_MINI_MODEL`) or an explicit model id
- `softContinue` (optional bool)
- `callee_is_owner` (optional boolean) — `true` marks the person being called as the owner (see `OWNER_PHONE`). Automatic when `to` equals `OWNER_PHONE`. Any other JSON type is 400.
- `task`, `facts`, `on_voicemail`, `voicemail_message`, `max_call_minutes`, `max_hold_minutes` (optional) — task/facts sheet, voicemail handling and call/hold caps. See [API.md](API.md#post-call-options).
- `openerOnConnect` (optional boolean) — omit to follow `DISABLE_OPENER_ON_CONNECT` (default: greet once). `false` skips that greeting. `true` forces it even when `DISABLE_OPENER_ON_CONNECT` is exactly `1`. Any other JSON type, including `"false"`, `0`, and `null`, is 400.

Outbound calls greet once the model has accepted `audio/pcmu` output. The first `session.updated` clears the wait whether or not it reports `audio/pcmu`. The greeting is one `response.create`, and only when that same ack reports output format `audio/pcmu`. An `error` event, or a thrown send of the first `session.update`, clears the wait. The greeting is skipped when the callee is already speaking or already has a transcript line. `DISABLE_OPENER_ON_CONNECT` set to exactly `1` disables the default. Other values, including unset, `0`, and `false`, leave it on.

Returns `callSid`, `style`, `voice`, etc.

### POST /steer

Body: `{ "callSid": "...", "text": "operator coaching", "respond": false }`

Updates instructions mid-call without announcing coaching. Each request replaces the previous operator coaching: instructions are rebuilt from the call goal, context, and style, then the new text is appended. Earlier `/steer` text is not kept.

`respond` is optional. Omit it or set JSON `true` to force a model response (the default). Set JSON `false` to update instructions only, with no `response.create`. Any other JSON value, including the string `"false"`, `0`, or `null`, is rejected with 400.

### POST /hangup

Body: `{ "callSid": "..." }` — operator hangup gate. Model may set `hangupRequested` by emitting `[[HANGUP_REQUESTED]]`; bridge never auto-completes the Twilio leg.

### GET /transcript?callSid=...

Returns transcript lines plus hangup/hold flags.

### POST /voice

Body: `{ "callSid": "...", "voice": "rex" }` — mid-call TTS voice switch. Built-in voices: `ara`, `eve`, `rex`, `sal` (plus any `VOICE_ALIASES`).
The bridge only reports a switch once xAI echoes the new voice in `session.updated` (xAI silently keeps the old voice for an
unknown id). Response: `{ok, voice, actualVoice, previous, label, unchanged, confirmed}`; `200` confirmed, `202` if the model is
not connected yet (applied on connect), `502` if xAI did not confirm within 3 s (the bridge rolls back to `actualVoice`).
`unchanged:true` only when xAI already confirmed that voice. The voice agent has a matching `set_voice` tool restricted to the real voices.

### GET /health

Liveness + config summary (no secrets). `providerDefault` and `providers.{xai,openai}` (`configured`, `model`,
`miniModel` for openai, `voiceDefault`, `voices`) describe the voice providers; the top-level `voiceDefault`, `model`,
`voices` and `voiceSwitch` describe the default provider. `mediaAuthDedicated` stays in this body so an operator can confirm a dedicated `MEDIA_STREAM_SECRET` is configured rather than the operator-key fallback, without revealing either secret. The value is only a boolean. It is true only when `BRIDGE_API_KEY` is set and `MEDIA_STREAM_SECRET` is non-empty after trim. Neither secret is included.

## Voice providers (xAI / OpenAI Realtime)

The bridge speaks to one of two realtime speech-to-speech APIs per call. Code: `src/providers/` (`xai.js`, `openai.js`,
`index.js`). The call flow in `src/server.js` is shared; each adapter translates client events out and normalises server
events in, so a new provider is one more adapter.

- **xAI Grok Voice** (`xai`, default): `wss://api.x.ai/v1/realtime?model=XAI_VOICE_MODEL`.
- **OpenAI Realtime** (`openai`): GA API over WebSocket, `wss://api.openai.com/v1/realtime?model=OPENAI_REALTIME_MODEL`,
  `Authorization: Bearer OPENAI_API_KEY`, no `OpenAI-Beta` header. Session config uses the GA nested schema
  (`session.type:"realtime"`, `output_modalities:["audio"]`, `audio.input.format/turn_detection/transcription`,
  `audio.output.format/voice`). Audio is `audio/pcmu` both ways, so Twilio's 8 kHz μ-law passes through with no resampling.

Differences that matter on calls:

- **Voice is fixed once the agent has spoken** on OpenAI. `POST /voice` returns 409 `voice switching is not supported mid-call
  on openai` after the first audio (before that it works), the agent gets no `set_voice` tool, and its prompt says the voice
  can't be changed.
- **60-minute session cap** on OpenAI. When OpenAI closes the socket the bridge reconnects with the transcript so far, like any
  unexpected close (up to 3 per call), and the agent carries on without repeating its opener.
- **Barge-in:** both providers get `response.cancel` and Twilio's buffer is cleared; on OpenAI the bridge also sends
  `conversation.item.truncate` for the playing assistant item at the milliseconds the caller actually heard (estimated from
  the μ-law bytes sent and Twilio's real-time playback), so the model's memory matches what was said.

Everything else (opener and menu hold, IVR/DTMF in-band tones, `/say` notes and URGENT, `ask_assistant`, handoff and rejoin,
`[[HANGUP_REQUESTED]]` / `AUTO_HANGUP`, transcripts and SSE events) is provider-agnostic. Call records store `provider` and `model`.

## Security

**WARNING:** Without authentication, anyone who can reach this bridge can place Twilio calls and spend your account.

### Media Stream Authentication (WebSocket)

The `/media-stream` WebSocket endpoint checks an HMAC-SHA256 signature on the Twilio `start` event. The socket is unauthenticated until that event binds.

**How it works:**
1. When `/call` is invoked, Twilio fetches TwiML from the `/twiml-connect` endpoint
2. The bridge generates an HMAC-SHA256 signature over `callSid:timestamp` when BRIDGE_API_KEY is set. The media secret is `MEDIA_STREAM_SECRET` when that value is non-empty after trimming; otherwise `BRIDGE_API_KEY`. If `BRIDGE_API_KEY` is unset, the signature is not minted, even when `MEDIA_STREAM_SECRET` is set.
3. The `<Stream url>` is the bare path `wss://HOST/media-stream` with no query string. Twilio error [31920](https://www.twilio.com/docs/api/errors/31920) rejects Stream URLs that include a query string.
4. `callSid`, `timestamp`, and `signature` are `<Parameter>` values. Twilio delivers them on the start message as `start.customParameters` ([WebSocket messages](https://www.twilio.com/docs/voice/media-streams/websocket-messages)).
5. The WebSocket upgrade accepts `/media-stream` without reading auth from the query string. Until `start` binds, the socket is unauthenticated. Messages are limited to 64 KiB. One Twilio `connected` event is ignored. Any other frame before `start` closes the socket with 1008, and a socket with no bound `start` within 5 seconds is closed with 1008. Those closes terminate about 1 second later if the peer does not finish the handshake. At most 4 unbound sockets are accepted per client, and at most 32 at once. When the global cap is full, the oldest unbound socket is evicted instead of refusing the new one. The per-client key is `CF-Connecting-IP` only when the TCP peer is loopback; otherwise it is the remote address. IPv6 clients are keyed by the /64 prefix. `CF-Connecting-IP` is safe only behind cloudflared on this host. A valid `X-Twilio-Signature` leaves the unsigned pool and is counted in a separate pool of 8 unbound sockets per client and 128 globally. That signature is static for the host and does not expire. A full signed pool evicts the oldest unbound signed socket. A leaked signature sent from 16 or more client addresses can fill that global pool of 128. The next signed socket then evicts the oldest unbound signed socket, which can be a Twilio stream that has not sent `start` yet. If the signature leaks, rotate `TWILIO_AUTH_TOKEN`. A signature header that is present but does not validate is logged at most once per second, without the header value. Pre-bind logs do not include the client event name. Rate limit `/media-stream` at the edge as well.
6. On Twilio's `start` event the bridge:
   - Reads `callSid`, `timestamp`, and `signature` only from `start.customParameters`
   - Requires `start.callSid` to match that `callSid`
   - Requires the pending session's CallSid to match that `callSid`
   - Verifies the HMAC signature using constant-time comparison
   - Checks the timestamp is within `MEDIA_AUTH_WINDOW_MS` (default 2 minutes)
   - Rejects a signature that was already consumed in this process, or that has no pending session
7. Only after that verification binds the socket does the bridge open the xAI Realtime WebSocket

Anyone who captures the TwiML `<Parameter>` values can open `/media-stream` and race the real Twilio stream until the signature is consumed or it expires. The upgrade itself does not authenticate.

**This mitigates:**
- **Replay attacks:** Signatures are single-use within a process instance and time-limited (default 2 minutes)
- **Forged signatures:** HMAC signatures cannot be forged without the media secret (`MEDIA_STREAM_SECRET` when non-empty after trim and `BRIDGE_API_KEY` is set; otherwise `BRIDGE_API_KEY`). Signatures are not minted or verified when `BRIDGE_API_KEY` is unset, even if `MEDIA_STREAM_SECRET` is set
- **CallSid forgery:** Signature verification fails if CallSid is tampered with
- **Parameter injection:** `start.callSid` must match the signed `callSid` parameter and the pending session. Goal, context, and voice are not taken from the start event.
- **Unauthenticated sockets:** Oversized frames, extra waiting sockets, non-start frames, and a missing `start` are closed instead of left open

**Signature verification:**
- HMAC-SHA256 signature over `callSid:timestamp` using `MEDIA_STREAM_SECRET` when non-empty after trim and `BRIDGE_API_KEY` is set; otherwise `BRIDGE_API_KEY`. Not minted or verified when `BRIDGE_API_KEY` is unset
- Constant-time comparison prevents timing attacks
- Timestamp must be within `MEDIA_AUTH_WINDOW_MS` (default 2 minutes)
- Signatures are single-use (claimed when the start event is accepted; a second start with the same signature is rejected)
- Old signatures invalidated on `/twiml-connect` retry (prevents multi-sig accumulation)

**Security properties:**
- **Call binding:** The signature covers that CallSid and timestamp. Replays in this process are rejected, and the timestamp must fall inside `MEDIA_AUTH_WINDOW_MS`
- **Single-use per process:** Each call gets a unique signature; replays are rejected within the same process instance
- **Time-limited:** Timestamps expire after `MEDIA_AUTH_WINDOW_MS`
- **No bearer tokens:** Cannot be used without knowing the secret key

**Note:** This HMAC-based approach provides cryptographic signature verification and time-limited, single-use tokens. Replay protection is process-local (in-memory state), so horizontal scaling requires sticky sessions. The signature cannot be forged without the secret key, and leaked credentials only work for the specific CallSid + timestamp they were generated for, within the expiration window.

### Session Lifecycle & Error Handling

**Crash containment:** All WebSocket message handlers validate and parse JSON defensively. Malformed or null frames are logged and ignored per-socket; parsing errors never crash the Node process.

**Session garbage collection:** Every 2 minutes, a session that has connected and whose Twilio and Grok sockets are both not open is removed without a hangup. A session that has never connected (still ringing) is kept until it is older than `NEVER_CONNECTED_TIMEOUT_MS` (default 10 minutes), so an early sweep does not make `/twiml-connect` return 404. That timeout must be an integer of at least 60000 milliseconds. `NaN`, `0`, `999`, `1000`, `59999`, a negative number, and `Infinity` warn and use the default. A session that still has a socket open and is older than `SESSION_MAX_AGE_MS` (default 2 hours) is hung up.

**One stream per CallSid:** The bridge enforces one active Twilio Media Stream per CallSid. Duplicate stream attempts for the same call are rejected with WebSocket close code 1008.

**Duplicate start protection:** After CallSid bind, subsequent `start` events on the same WebSocket are ignored to prevent re-applying custom parameters from potentially forged data.

### BRIDGE_API_KEY (CRITICAL)

Set `BRIDGE_API_KEY` to a strong random secret to protect operator control-plane routes:
- POST /call
- POST /steer
- POST /hangup
- POST /voice
- GET /transcript

The bridge accepts either header:
- `Authorization: Bearer <BRIDGE_API_KEY>`
- `X-Bridge-Key: <BRIDGE_API_KEY>`

### Auth policy

- **BRIDGE_API_KEY set:** operator routes require the key (401 JSON `{ error: "unauthorized" }` on miss/mismatch).
- **No BRIDGE_API_KEY:** operator routes return 401 unless `ALLOW_UNAUTHENTICATED_OPERATOR=1` is set (server exits on startup without this escape hatch).
- **ALLOW_UNAUTHENTICATED_OPERATOR=1:** server starts with a loud warning; operator routes are OPEN (localhost demos only — never use for shared/public deployments).

### Recording and Disclosure

- **Recording** is off unless `ENABLE_RECORDING` is exactly `1`. Other values, including `true`, do not enable it.
- **Identity section** (the agent is the owner's assistant, named `AGENT_NAME` if set; never claims to be human; deflects honestly if asked whether it is a robot) is in every non-agent prompt unless `SKIP_AI_DISCLOSURE` is exactly `1`. The agent style always includes it. The agent does not volunteer that it is an AI; review local automated-calling and AI-disclosure rules before use.

### Public deployment

For public hosts, **always** use one of:
1. Set `BRIDGE_API_KEY` to a strong secret
2. Put the server behind Cloudflare Access or equivalent
3. Bind to localhost only and access via tunnel

**Do NOT** deploy this bridge publicly without authentication.

## Environment table

Values are read from the process environment. `src/server.js` calls `require('dotenv').config({ override: true })`, so values in `.env` replace existing environment variables. **Never set `NODE_ENV=test` in `.env`.** The test hooks use the shell `NODE_ENV` captured before dotenv loads. Only dotenv's own `config` entry point (via `-r`, `--require`, or `--import` in `process.execArgv` or `NODE_OPTIONS`) and Node's `--env-file*` flags (`--env-file` and `--env-file-if-exists`, in `process.execArgv` only; Node rejects them in `NODE_OPTIONS`) are detected and refuse test-hook export, even when the shell `NODE_ENV` is `test`. `--env-file-if-exists` only refuses when the target file exists. Other preload packages (such as `dotenv-expand/config`) and launchers that inject `.env` into the environment before node starts (`dotenv-cli`, `dotenvx`) can't be told apart from the shell, so `NODE_ENV=test` must never be put in `.env`. `ALLOW_UNAUTHENTICATED_OPERATOR`, `ENABLE_RECORDING`, `SKIP_AI_DISCLOSURE`, and `LOG_TRANSCRIPTS` are on only when the value is exactly `1`. `true`, `yes`, and `0` do not turn them on. `DISABLE_OPENER_ON_CONNECT` disables the connect greeting only when the value is exactly `1`. Unset, `0`, and `false` leave the greeting on.

Numeric settings use `Number(process.env.NAME || default)`. The environment value is a string, so `"0"` is kept and becomes numeric 0; it is not replaced by the default. An empty or unset value uses the default. `Number(value) || default` would drop numeric 0; these settings do not use that form.

The process calls `process.exit(1)` at startup when `BRIDGE_API_KEY` is unset or empty and `ALLOW_UNAUTHENTICATED_OPERATOR` is not exactly `1`.

`TWILIO_AUTH_TOKEN` enables `X-Twilio-Signature` checks on `/twiml-connect` only when it is non-empty. The signed URL is `https://${PUBLIC_HOST}` plus the request path and query. If `PUBLIC_HOST` is not the host Twilio used, validation fails with **403**. An empty `PUBLIC_HOST` makes `POST /call` return 500 and makes `/twiml-connect` return 500 when it builds TwiML.

Media-stream HMAC uses `MEDIA_STREAM_SECRET` when that value is non-empty after trim and `BRIDGE_API_KEY` is set; otherwise it uses `BRIDGE_API_KEY`. Both keys are read once at startup. Signatures are not minted or verified when `BRIDGE_API_KEY` is unset, even if `MEDIA_STREAM_SECRET` is set, and `/twiml-connect` returns 500 because minting throws. `ALLOW_UNAUTHENTICATED_OPERATOR=1` leaves operator routes open and does not let calls complete the media handshake.

| Variable | Purpose | Default |
|----------|---------|---------|
| `TWILIO_ACCOUNT_SID` | Twilio account SID | unset |
| `TWILIO_AUTH_TOKEN` | Twilio auth token. Non-empty enables `/twiml-connect` signature checks | unset |
| `TWILIO_FROM_NUMBER` | E.164 Twilio voice number | unset |
| `XAI_API_KEY` | xAI API key | unset |
| `XAI_VOICE` | Default TTS voice id or alias | `rex` |
| `GROK_VOICE` | Fallback when `XAI_VOICE` is unset | unset |
| `XAI_VOICE_MODEL` | Realtime model query parameter | `grok-voice-latest` |
| `VOICE_PROVIDER` | Default speech provider: `xai` or `openai`. Anything else warns and uses `xai` | `xai` |
| `OPENAI_API_KEY` | OpenAI API key. Unset = openai provider unconfigured (one startup warning; xai unchanged) | unset |
| `OPENAI_REALTIME_MODEL` | OpenAI Realtime model (GA API) | `gpt-realtime-2.1` |
| `OPENAI_REALTIME_MINI_MODEL` | Model used for `"model":"mini"` on `POST /call` | `gpt-realtime-2.1-mini` |
| `OPENAI_VOICE` | Default OpenAI voice: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar` | `marin` |
| `OPENAI_TRANSCRIBE_MODEL` | Input transcription model for the callee's speech | `gpt-4o-mini-transcribe` |
| `OPENAI_TURN_DETECTION` | `server_vad` (uses the `VAD_*` thresholds) or `semantic_vad` | `server_vad` |
| `OPENAI_VAD_EAGERNESS` | `semantic_vad` eagerness: `low`, `medium`, `high`, `auto` | `auto` |
| `VOICE_ALIASES` | JSON object merged over built-in aliases (`ara`, `eve`, `rex`, `sal`) | unset |
| `PORT` | HTTP listen port | `3000` |
| `NODE_ENV` | Exactly `test` in the shell, captured before dotenv, exports `setTwilioClientForTests` and `setGrokRealtimeUrlForTests`. Any other value, including unset, omits them from the module export. **Never set `NODE_ENV=test` in `.env`.** Only dotenv's `config` (via `-r`, `--require`, or `--import` in `execArgv` or `NODE_OPTIONS`) and Node's `--env-file*` flags (`--env-file` and `--env-file-if-exists`, in `execArgv` only; Node rejects them in `NODE_OPTIONS`) are detected and refuse test-hook export. `--env-file-if-exists` only refuses when the target file exists. Other preload packages and launchers that inject `.env` before node starts can't be told apart from the shell. Leave unset for a normal run | unset |
| `PUBLIC_HOST` | Public hostname only (no scheme). Wrong value causes 403s when a Twilio token is set | unset |
| `PUBLIC_URL` | Optional full URL. Used only when `PUBLIC_HOST` is empty; the hostname is extracted | unset |
| `OWNER_NAME` | Builds the default spoken opener when `CALLER_OPENER` is unset | unset |
| `OWNER_ORG` | Organisation name used in the default spoken opener | unset |
| `CALLER_OPENER` | Exact first-line spoken opener for the non-agent styles (overrides `OWNER_NAME` / `OWNER_ORG`) | "Hi there, this is Robin, Alex's assistant …" line |
| `AUTO_HANGUP` | Exactly `1` hangs up after a goodbye or `[[HANGUP_REQUESTED]]`. Any other value leaves the operator hangup gate on | off |
| `BRIDGE_API_KEY` | Operator secret (Bearer or `X-Bridge-Key`). Required for media HMAC. When `MEDIA_STREAM_SECRET` is empty, this value is the HMAC key | unset; process exits unless the override below is exactly `1` |
| `MEDIA_STREAM_SECRET` | Dedicated media HMAC key only when `BRIDGE_API_KEY` is also set. When non-empty after trim, signatures use this instead of `BRIDGE_API_KEY`. If `BRIDGE_API_KEY` is unset, signatures are not minted or verified | unset |
| `ALLOW_UNAUTHENTICATED_OPERATOR` | Exactly `1` starts without `BRIDGE_API_KEY` and leaves operator routes open. It does not enable media HMAC | off |
| `MEDIA_AUTH_WINDOW_MS` | HMAC timestamp window in milliseconds | `120000` |
| `SESSION_MAX_AGE_MS` | A session older than this with a socket still open is hung up. A session that already connected and whose sockets are both closed is removed without a hangup, at any age | `7200000` |
| `NEVER_CONNECTED_TIMEOUT_MS` | How long a never-connected (still ringing) session is kept before the sweep removes it. An integer of at least 60000; other values warn and use the default | `600000` |
| `DISABLE_OPENER_ON_CONNECT` | Exactly `1` disables the greeting sent when the stream connects. Any other value, including unset, `0`, and `false`, leaves the greeting on. Per-call `openerOnConnect: true` still greets | off (greeting on) |
| `ENABLE_RECORDING` | Exactly `1` passes `record: true` and dual-channel recording to Twilio | off |
| `SKIP_AI_DISCLOSURE` | Exactly `1` omits the Identity block from non-agent prompts | off (block on) |
| `LOG_TRANSCRIPTS` | Exactly `1` writes transcript lines to stdout. The placed-call log masks the destination. `[call] error:`, `[hangup] Twilio update failed:`, `[twiml-connect] Error:`, `[http] unexpected error:`, `[http] 400 body parse error:`, and `[grok] error` log `err.message` after digit runs of 7 or more in that text are masked. The same mask covers `[grok] server error`, `[grok] JSON parse error`, `[twilio] JSON parse error`, and `[twilio] ws error`. An IPv4 address or calendar date is exempt per whitespace-delimited token. An IPv4 address with leading zeros is not exempt. Dotted quads that parse as IPv4 (for example 123.45.67.89) are kept unmasked as IPv4 | off |
| `CONTACT_FULL_NAME` | Optional name for restaurant-book instructions | unset |
| `CONTACT_MOBILE` | Optional callback number for restaurant-book instructions | unset |
| `VAD_THRESHOLD` | Server VAD threshold | `0.7` |
| `VAD_SILENCE_MS` | Server VAD silence duration | `800` |
| `VAD_PREFIX_MS` | Server VAD prefix padding | `300` |
| `VAD_SOFT_THRESHOLD` | VAD threshold when soft-continue is on | `0.72` |
| `VAD_SOFT_SILENCE_MS` | VAD silence when soft-continue is on | `350` |
| `BARGE_IN_CONFIRM_MS` | How long user speech must last before barge-in | `280` |
| `BARGE_IN_COOLDOWN_MS` | Minimum gap between barge-ins | `450` |
| `BARGE_IN_MIN_AGENT_MS` | Ignore barge-in during the start of an agent utterance | `300` |
| `SOFT_CONTINUE_MS` | Delay after playback before a soft-continue nudge | `400` |
| `SOFT_CONTINUE_MAX` | Cap on soft-continue nudges per call | `8` |
| `HOLD_GRACE_MS` | No hold heuristics until this many milliseconds after start | `8000` |
| `HOLD_FRAMES` | Consecutive hold-like frames required to enter hold mode | `120` |
| `FAST_ANSWER_SILENCE_MS` | VAD silence used when the bridge forces a short pickup reply | `300` |
| `FAST_ANSWER_DEBOUNCE_MS` | Debounce before a fast pickup reply | `250` |
| `FAST_ANSWER_WATCHDOG_MS` | Watchdog window for a fast pickup reply | `1000` |

### Ops script variables

These are not read by `src/server.js`. This template runs with Docker Compose or systemd. The original `ops/*.sh` helper scripts are not shipped here; see `ops/README.md`. The names below are reserved for those scripts if you add them: `BRIDGE_HOME`, `TWILIO_BRIDGE_RUN_DIR`, `TWILIO_BRIDGE_LOG_DIR`, `TWILIO_BRIDGE_LOG_MAX_BYTES`, `CLOUDFLARED_BIN`, `CLOUDFLARED_CONFIG`, `TUNNEL_NAME`, `NODE_BIN`, `BRIDGE_ENTRY`, `SKIP_TUNNEL`, `BRIDGE_ENV_FILE`, `PROC_ROOT`, and `XDG_RUNTIME_DIR` (not used for pid files; the default run directory is `/tmp/twilio-bridge-<uid>` unless `TWILIO_BRIDGE_RUN_DIR` is set). `CLOUDFLARE_TUNNEL_TOKEN` is used by `docker-compose.yml` and `scripts/tunnel.sh` only.

Do not commit a real dotenv file. Use `.env.example` as the template only.

## Styles

See templates/styles.md: support (default), restaurant-book (sample), custom (goal+context).

Optional softContinue true on POST /call enables post-playback soft-continue.

## Docs

- docs/architecture.md
- docs/http-examples.md — request bodies for call/steer/hangup
- templates/caller-bot-persona.md
- docs/API.md
- docs/AGENT_GUIDE.md

## Security notes

- **BRIDGE_API_KEY**: The process exits unless this is set or `ALLOW_UNAUTHENTICATED_OPERATOR` is exactly `1`. It is required for media HMAC. When `MEDIA_STREAM_SECRET` is empty, this value is the HMAC key. Signatures are not minted or verified when `BRIDGE_API_KEY` is unset, even if `MEDIA_STREAM_SECRET` is set. `/twiml-connect` then returns 500 because signature minting throws.
- **Media Stream WebSocket** checks an HMAC-SHA256 signature on the `start` event. The `<Stream>` URL is the bare path `wss://HOST/media-stream`. `callSid`, `timestamp`, and `signature` travel as `<Parameter>` values. The socket is unauthenticated until `start` binds. Captured TwiML parameters can race the real stream until the signature is consumed or it expires. A signature covers a CallSid and timestamp, is single-use in this process, and expires after `MEDIA_AUTH_WINDOW_MS`.
- **X-Twilio-Signature validation**: Runs on `/twiml-connect` only when `TWILIO_AUTH_TOKEN` is non-empty. The checked URL uses `PUBLIC_HOST`; a different host than the one Twilio signed returns 403.
- **Recording** is on only when `ENABLE_RECORDING` is exactly `1`.
- The **Identity** block stays on unless `SKIP_AI_DISCLOSURE` is exactly `1`.
- **Privacy defaults:** The placed-call log masks the destination. `[call] error:`, `[hangup] Twilio update failed:`, `[twiml-connect] Error:`, `[http] unexpected error:`, `[http] 400 body parse error:`, and `[grok] error` log `err.message` after digit runs of 7 or more in that text are masked. The same mask covers `[grok] server error`, `[grok] JSON parse error`, `[twilio] JSON parse error`, and `[twilio] ws error`. The HTTP 500 body from `POST /call` uses it too. Spaces, hyphens, parentheses, and periods inside the run count. A letter or digit on either side is left alone, so Call SIDs and short error codes stay intact. A whole IPv4 address and a whole calendar date are left alone. That exemption is checked per whitespace-delimited token. An IPv4 address with leading zeros is not exempt. Dotted quads that parse as IPv4 (for example 123.45.67.89) are kept unmasked as IPv4. There is no epoch-millisecond exemption, so a 13-digit run is masked, including a run that starts with + and the country code. Transcript lines are written to stdout only when `LOG_TRANSCRIPTS` is exactly `1`.
- Keep Twilio tokens, xAI keys, BRIDGE_API_KEY, and real phone numbers out of git.
- Twilio needs a public WSS URL for Media Streams.

## Deployment requirements

- **BRIDGE_API_KEY must be set for media HMAC**. `MEDIA_STREAM_SECRET` is only a separate rotation key and is not used unless the operator key is set. `ALLOW_UNAUTHENTICATED_OPERATOR=1` opens operator routes and does not mint or verify signatures
- **Sticky/single-node required**: In-memory pending session state means replay protection and session tracking are process-local; load balancers must route all requests from the same call to the same server instance
- **HTTPS/WSS required**: Twilio Media Streams require secure WebSocket connections
- **TWILIO_AUTH_TOKEN recommended**: Enables X-Twilio-Signature validation on `/twiml-connect` to prevent sessionId theft

## License

MIT — see LICENSE.


## Added by twilio-grok-voice-agent

| Variable | Default | What it does |
| --- | --- | --- |
| `TWILIO_NUMBER` | | Alias for `TWILIO_FROM_NUMBER` (E.164). |
| `BRIDGE_TOKEN` | | Alias for `BRIDGE_API_KEY`: the Bearer token for every API route. |
| `OWNER_NAME` | `the owner` | Person the agent works for. The agent introduces itself as "`<AGENT_NAME>`, `<first name>`'s assistant", or just "`<first name>`'s assistant" when `AGENT_NAME` is empty. |
| `AGENT_NAME` | (empty = no name) | Optional spoken name for the voice agent, e.g. `Robin`. It never calls itself an AI or bot, never claims to be human or the owner, and deflects honestly ("I'm Robin, Alex's assistant, calling on Alex's behalf") if sincerely asked. |
| `OUTBOUND_GREETING` | `Hi there, this is <AGENT_NAME>, <first name>'s assistant.` with a name; `Hi there, I'm calling on behalf of <OWNER_NAME>.` without | Full override of the default outbound first line (used verbatim). A per-call `greeting` is used instead if it already introduces the agent, otherwise it is appended after this intro. |
| `OPERATOR_LABEL` | `<first name>'s assistant` | How the agent refers to whoever answers `ask_assistant` and sends `/say` notes. |
| `DATA_DIR` | `/data` | Call records are written to `DATA_DIR/calls/<CallSid>.json`. Mount it as a volume. |
| `INBOUND_GREETING` | message-taker line | First words on inbound calls. |
| `INBOUND_INSTRUCTIONS` | take a message | Task prompt for inbound calls. |
| `QUESTION_TIMEOUT_MS` | `90000` | How long an `ask_assistant` question waits for `POST /calls/{id}/answer`. Falls back to `ASK_ASSISTANT_TIMEOUT_MS` (older name). |
| `ASK_ASSISTANT_TIMEOUT_MS` | | Older name for `QUESTION_TIMEOUT_MS`. |
| `QUESTION_FILLER_MS` | `20000` | While a question is open, prompt a short "still checking, bear with me" line this often (max 3). `0` disables. |
| `QUESTION_WEBHOOK_URL` | | Optional. Every `question` event is also POSTed here (fire-and-forget, 5 s timeout, one retry) so your agent can answer without holding the SSE stream open. Body: `{type:"question", call_id, question_id, question, direction, to, from, recent:[last 8 {speaker,text}], answer_url, ts}`. |
| `QUESTION_WEBHOOK_SECRET` | | Sent as `Authorization: Bearer <secret>` on webhook POSTs. Required with the URL: if empty, the webhook stays off and one warning is logged. Never logged. `/health` shows `questionWebhook: true/false`. |
| `ASK_ASSISTANT_TIMEOUT_TEXT` | "No answer from …; don't commit…" | Tool result when the question times out. |
| `OWNER_PHONE` | | E.164 number for handoffs. Enables the agent's `transfer_to_owner` tool and `POST /calls/{id}/transfer`. Also identifies the owner on calls: an outbound call to it, or an inbound call from it (formatting ignored), is an owner call (`calleeIsOwner`), where the agent talks to the owner as its boss, never offers to pass messages along, opens with "Hey <first name>, it's <intro>" unless a greeting is given, and has no handoff. Empty = no handoffs and no owner detection. |
| `HANDOFF_RING_SECONDS` | `25` | How long `OWNER_PHONE` rings before the AI comes back and offers to take a message. |
| `TWILIO_SAY_VOICE` | `Polly.Matthew-Neural` | Voice for every TwiML `<Say>` (the handoff whisper to the owner and the error fallbacks). Set it empty for Twilio's default voice; any Twilio `<Say>` voice works, e.g. `Polly.Joanna-Neural`. |
| `INBOUND_CALLS` | `1` | `0` rejects inbound calls with a busy signal (Twilio does not bill rejected calls). |
| `ENABLE_AMD` | `1` | Twilio answering machine detection on outbound calls (`MachineDetection=DetectMessageEnd`, `AsyncAmd=true`, result POSTed to `/twilio/amd`). Exactly `0` disables it. Billed by Twilio per call; the machine result takes a few seconds. No extra Media Stream is used, so `<Connect><Stream>` is unaffected. Inbound calls never use AMD. |
| `MAX_CALL_MINUTES` | `60` | Default call length cap (minutes, at most 240), sent to Twilio as `timeLimit`. `POST /call` `max_call_minutes` overrides it. |
| `PROVIDER_SESSION_ACK_MS` | `8000` | How long the speech provider (xAI or OpenAI) has to acknowledge the session config (`session.updated`) after the bridge opens its socket. Missed, a permanent provider error (bad API key, unknown model, no quota, rejected session config, HTTP 400/401/403/404 on connect), or a transient disconnect that still fails after 3 reconnects all end the call the same way, once: the caller hears "Sorry, we're having a technical problem. We'll call back shortly." (TwiML `<Say>`, `TWILIO_SAY_VOICE`) and the call hangs up (REST hangup if that update fails). The record gets `provider_failure: {reason, at}`, outcome `failed` with `source:"provider_failed"` and a short non-secret `error`, and a `provider_failed` stream event. A transient disconnect that reconnects keeps the call going. |
| `MAX_HOLD_MINUTES` | `30` | Minutes on one hold before the bridge emits `hold_cap_reached` and a `question` asking whether to keep waiting (it keeps waiting by default). `POST /call` `max_hold_minutes` overrides it. |
| `ENABLE_OUTCOME_EXTRACTION` | `1` | When a call ends without the agent's `report_outcome`, read the transcript with the provider's text model to fill `outcome` (`source:"extracted"`). Exactly `0` disables it (`outcome` is then `source:"missing"`). |
| `OUTCOME_MODEL_XAI` | `grok-3-mini` | xAI chat model for outcome extraction (`https://api.x.ai/v1/chat/completions`, uses `XAI_API_KEY`). |
| `OUTCOME_MODEL_OPENAI` | `gpt-4.1-mini` | OpenAI chat model for outcome extraction on openai calls (uses `OPENAI_API_KEY`). Falls back to the other provider if the call's provider has no key. |
| `OUTCOME_TIMEOUT_MS` | `20000` | Timeout for one extraction request. On timeout or error the outcome is `source:"missing"` with `error`. |

**DTMF redaction.** Keypresses can be PINs or account numbers, so the digits themselves (sent by the agent or the operator,
received from the far end, or rejected by the agent's guards) never go to logs, transcripts, stream events, the call record or
outcome extraction. Only the key count is kept (pauses `w`/`W` are not counted): transcript lines read
`[DTMF: 5 digits, sent]`, `[DTMF: 5 digits, sent by operator]` or `[DTMF: 1 digit, received]`, and the `dtmf` event carries
`count`. The `press_digits` tool result tells the model only `sent N digits`. Outcome extraction also replaces any other
`[DTMF …]` tag (from older records) with `[DTMF keypress]`. Routine logs carry the call goal's length and the length of
suppressed stage directions, never their text; `LOG_TRANSCRIPTS=1` remains the only switch that logs spoken text.
| `CALLEE_SETTLE_MS` | `350` | A callee line is emitted on the stream once it has been stable this long (or as soon as the agent starts replying). |
| `COST_TRACKING` | `1` | Fetch Twilio's actual call price (`Call.price`) when a call ends. Default on; exactly `0` disables the fetch only (the Twilio part of the cost is then estimated). Provider cost is always computed. |
| `TWILIO_PRICE_ATTEMPTS` | `2` | Twilio price fetch attempts when a call ends (1 to 5). The fetch runs in the background and never delays the status webhook. |
| `TWILIO_PRICE_RETRY_MS` | `3000` | Delay between those attempts in milliseconds (`0` allowed). |
| `OPENAI_REALTIME_PRICING_JSON` | built-in table | JSON object merged over the built-in OpenAI Realtime rates (USD per 1M tokens), e.g. `{"gpt-realtime-2.1":{"audio_in":32,"audio_in_cached":0.4,"audio_out":64,"text_in":4,"text_in_cached":0.4,"text_out":24}}`. Keys: `audio_in`, `audio_in_cached`, `audio_out`, `text_in`, `text_in_cached`, `text_out`, `image_in`, `image_in_cached`. Invalid JSON or values warn once and the built-in table is used. |
| `XAI_VOICE_USD_PER_MIN` | `0.08` | xAI Grok Voice price per minute of provider session, billed per second (no rounding up). |
| `TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN` | `0.0140` | Twilio estimate for outbound calls, used only until Twilio reports the real price. Billed per started minute. |
| `TWILIO_FALLBACK_INBOUND_USD_PER_MIN` | `0.0085` | Same for inbound calls (local number). |
| `COST_LOG_TZ` | `UTC` | IANA time zone (e.g. `America/Toronto`) for the `date` column of `DATA_DIR/call-log.csv` and the `/costs` date filters. Invalid values warn and use UTC. |

### Cost tracking

Every call gets a `cost` object (see [API.md](API.md#cost)). Provider cost: OpenAI from the `usage` of every `response.done`
(audio, text and image tokens, cached input at the cached rate); xAI from the seconds the provider socket was open. Twilio
cost: the real `Call.price` fetched when the call ends, or an estimate (`ceil(duration / 60)` minutes at the fallback rate for
the call direction) until it is available; `GET /costs?refresh=1` or `POST /calls/{id}/refresh-cost` fetches it again later.
Built-in rates (USD) were checked on 2026-12-12:

| Model | audio in | cached audio in | audio out | text in | cached text in | text out |
| --- | --- | --- | --- | --- | --- | --- |
| `gpt-realtime-2.1` | 32.00 | 0.40 | 64.00 | 4.00 | 0.40 | 24.00 |
| `gpt-realtime-2.1-mini` | 10.00 | 0.30 | 20.00 | 0.60 | 0.06 | 2.40 |
| `gpt-realtime` | 32.00 | 0.40 | 64.00 | 4.00 | 0.40 | 16.00 |
| `gpt-realtime-mini` | 10.00 | 0.30 | 20.00 | 0.60 | 0.06 | 2.40 |
| `gpt-4o-realtime-preview` | 40.00 | 2.50 | 80.00 | 5.00 | 2.50 | 20.00 |

Per 1M tokens. Image input: `gpt-realtime-2.1` 5.00 / cached 0.50, `gpt-realtime-2.1-mini` 0.80 / cached 0.08, other models
use their text rates. Models match by exact name, then by the longest known name followed by `-` (so dated snapshots
resolve); an unknown model uses the `gpt-realtime-2.1` rates with `rates_source: "fallback"`. When a `usage` reports
`cached_tokens` without `cached_tokens_details`, cached tokens are attributed to text first, then audio, then image (the
conservative choice: audio stays at the higher uncached rate). xAI Grok Voice: 0.08 per minute. Twilio fallback (US and
Canada): 0.0140 per minute outbound, 0.0085 inbound. Prices change; set the variables above rather than editing code.

The CSV log `DATA_DIR/call-log.csv` has one row per finished call (header created on startup). A row is rewritten in place
when its Twilio cost moves from estimated to actual or the outcome arrives. Writes are serialized and atomic (temp file +
rename). It holds ids, enums, numbers and timestamps only: no phone numbers, names, DTMF, transcripts or instructions.

Recommended for person-to-person calls: `VAD_SILENCE_MS=500` and `AUTO_HANGUP=1` (see the table above for both).
