# API reference

Base URL `https://<PUBLIC_HOST>`. Every route except `/health` and the Twilio webhooks needs
`Authorization: Bearer <BRIDGE_TOKEN>` (401 otherwise). `call_id` is Twilio's CallSid: `CA` + 32 hex characters.

| Method and path | Body | Returns |
| --- | --- | --- |
| `POST /call` | `{to, instructions, greeting?, voice?, provider?, model?, allow_handoff?, callee_is_owner?, task?, facts?, amd?, on_voicemail?, voicemail_message?, max_call_minutes?, max_hold_minutes?}` (see [POST /call options](#post-call-options)); `to` in E.164; `callee_is_owner:true` marks the callee as the owner (automatic when `to` is `OWNER_PHONE`; any non-boolean is 400); `provider` is `xai` or `openai` (default `VOICE_PROVIDER`); `model` is `"mini"` (openai) or a model id; `voice` must be one of that provider's voices; `allow_handoff:false` disables handoff for this call | `{call_id, status, to, from, provider, model, voice, calleeIsOwner, ...}`. 400 for an unknown provider, a provider without an API key (`provider not configured: …`), or an unknown voice/model, always before anything is dialled |
| `GET /calls/{call_id}` | `?refreshCost=1` (optional) | Call record (below), with `cost`. `refreshCost=1` fetches Twilio's price once first |
| `GET /calls?limit=20` | | Recent calls, newest first, without transcripts; each item has `cost` |
| `POST /calls/{call_id}/refresh-cost` | | `{ok, call_id, cost}` after fetching Twilio's price once; 404 unknown call |
| `GET /costs` | `?date=YYYY-MM-DD`, or `?from=YYYY-MM-DD&to=YYYY-MM-DD` (inclusive), `?refresh=1` | Cost report from the CSV call log (see [Cost](#cost)); 400 bad dates |
| `GET /costs/csv` | same filters | `text/csv` download (`call-log.csv`), header row always included |
| `POST /calls/{call_id}/end` | | `{ok, call_id}`; hangs up |
| `GET /calls/{call_id}/stream` | | Server-Sent Events (below) |
| `POST /calls/{call_id}/say` | `{note}` | `{ok, urgent}`; 409 if the call is not live |
| `POST /calls/{call_id}/answer` | `{question_id, answer}` | `{ok}`; 404 unknown question, 409 already answered or timed out |
| `POST /calls/{call_id}/dtmf` | `{digits}`: 1-32 of `0-9 * # A-D`, `w` = 0.5 s pause, `W` = 1 s pause | `{ok, call_id, digits, count, durationMs}` once the tones have played (`digits` echoes your request only; it is never stored or logged). 400 bad digits, 404 unknown call, 409 not live / media not ready / tones already playing |
| `POST /calls/{call_id}/transfer` | `{reason?}` | `{ok, status:"connecting"}`; hands the call to `OWNER_PHONE`. 409 if not live or handoff is off |
| `GET /health` | | Public status, no secrets (below) |
| `POST /twilio/voice` | Twilio webhook | TwiML; set as the number's Voice URL (inbound calls) |
| `POST /twilio/status` | Twilio webhook | 204; status callback |
| `POST /twilio/amd` | Twilio webhook | 204; async answering machine detection result (`AsyncAmdStatusCallback`, set automatically on outbound calls). Signed like the other Twilio webhooks (403 otherwise) |
| `POST /twilio/whisper`, `POST /twilio/handoff-result` | Twilio webhooks | Used during a handoff |

Upstream routes still work: `/steer`, `/voice`, `/transcript`, `/hangup` (see [CONFIGURATION.md](CONFIGURATION.md)).

## Health

`GET /health` keeps its original fields; `voiceDefault`, `model`, `voices` and `voiceSwitch` describe the default provider.
Provider fields:

```json
{
  "providerDefault": "xai",
  "providers": {
    "xai": {"configured": true, "model": "grok-voice-latest", "voiceDefault": "rex", "voices": ["ara","eve","rex","sal"], "midCallVoiceSwitch": true},
    "openai": {"configured": false, "model": "gpt-realtime-2.1", "miniModel": "gpt-realtime-2.1-mini", "voiceDefault": "marin",
               "voices": ["alloy","ash","ballad","coral","echo","sage","shimmer","verse","marin","cedar"], "midCallVoiceSwitch": false, "maxSessionMinutes": 60}
  }
}
```

`configured` means the API key is set; keys are never shown. `/health` also reports `amd`, `outcomeExtraction`,
`maxCallMinutes` and `maxHoldMinutes` (the defaults from the environment).

## POST /call options

All optional; existing callers behave as before.

| Field | Type | Default | What it does |
| --- | --- | --- | --- |
| `task` | string, max 4000 chars | | The job, rendered into the prompt under `## Your task`. Without `instructions`, `task` is used as the instructions. |
| `facts` | `{share?: string[], ask_first?: string[]}` (max 50 items, 500 chars each; no other keys) | | Rendered under `## Facts`: `share` items the agent may say; `ask_first` items it must clear through `ask_assistant` before saying. Anything not listed also goes through `ask_assistant`. Stored on the record, left out of `GET /calls`. |
| `amd` | boolean | `true` | Answering machine detection for this call. `false` sends no `MachineDetection`/`AsyncAmd*` params to Twilio. Cannot turn it on when `ENABLE_AMD=0`. Non-boolean is 400 `amd must be a boolean`. |
| `on_voicemail` | `"leave_message"`, `"hangup"` or `"ignore"` | `leave_message` | What to do when answering machine detection hears the end of a voicemail greeting (see below). `ignore` records `answeredBy` and emits the `amd` event but never acts (no hangup, even for `fax`). |
| `voicemail_message` | string, max 1000 chars | | Message to leave, said word for word. Without it the agent leaves a short one: who it is, who it represents, why, and a callback number only if the task gives one. |
| `max_call_minutes` | number, > 0 and ≤ 240 | `MAX_CALL_MINUTES` (60) | Hard call length; sent to Twilio as `timeLimit` (seconds). |
| `max_hold_minutes` | number, > 0 and ≤ 240 | `MAX_HOLD_MINUTES` (30) | After this long on one hold the bridge asks you (below). |

Anything else (wrong type, out of range, unknown `on_voicemail`, unknown `facts` key) is 400 before anything is dialled.
The response adds `onVoicemail`, `maxCallMinutes`, `maxHoldMinutes` and `amd` (the effective value for this call, also stored on the record).

### Business-call rules

Outbound `agent` and `support` calls carry a "Business calls" block in the prompt (both providers): one thing at a time,
never agree to prices, bookings, cancellations, payments or renewals unless the task allows it or `ask_assistant` approves,
never read a card number or PIN aloud, read numbers digit by digit and spell with the phone alphabet, repeat back every
reference number, name, extension and date and wait for "yes", recap before hanging up, then `report_outcome`. When the
callee is the owner the third-party parts are dropped. `restaurant-book` and `custom` calls keep their own prompts. Recording
behaviour is unchanged (`ENABLE_RECORDING`).

### Voicemail (answering machine detection)

Outbound calls are created with `MachineDetection=DetectMessageEnd` and `AsyncAmd=true` unless `ENABLE_AMD=0` or the call sets `amd:false`. The call and
its `<Connect><Stream>` start as usual; Twilio analyses the audio in the background (no extra Media Stream is used, so the
one-bidirectional-stream-per-call limit is not affected) and POSTs the result to `/twilio/amd`. `answeredBy` is stored on the
record and emitted as `{"type":"status","status":"amd","answeredBy":"…"}`.

| `answeredBy` | Action |
| --- | --- |
| `human`, `unknown` | Recorded only. |
| `machine_start` | The agent is told to stay silent until the greeting ends. |
| `machine_end_beep`, `machine_end_silence`, `machine_end_other` | `leave_message`: the agent leaves the message now, then the bridge hangs up once it has played (60 s backstop). The outcome is `voicemail` with `voicemail_message:"requested"` at once, and becomes `"left"` (summary "left a message", record `voicemail_left_at`, stream `status: voicemail_left`) only when Twilio confirms the message has played (its playback mark comes back). `hangup`: the bridge hangs up. Outcome `voicemail` either way. |
| `fax` | Hang up, outcome `failed`. |

With `on_voicemail:"ignore"` every result is recorded and emitted only: no note, no hangup, no outcome.

The callback is ignored (no record is created or changed) for an unknown call SID, for a call placed with `amd:false`
(records without an `amd` field count as on), and for a call that has already ended. It is idempotent: a repeated result is a
no-op, and once a hangup or voicemail message has been acted on, later results are no-ops.

Twilio bills AMD per call, and the machine result takes a few seconds (the end-of-greeting result waits for the beep or
silence). The transcript heuristics that keep the opener off voicemail greetings still apply when AMD is off or undecided.

### Hold

On agent-style calls the bridge now detects hold music (sustained steady audio, twice `HOLD_FRAMES`) when hold is plausible:
before anyone has spoken, or after a menu, a queue message, or someone saying "please hold" / "let me transfer you". While the
music plays the agent's audio is dropped, so it never talks into it; it speaks again as soon as a person does. The hold counts
as over when a person greets the agent, or 15 s after the music stops (backdated to when it stopped).
Events: `status` `hold_started`, `hold_ended` (with `holdSeconds`), and `hold_cap_reached` after `max_hold_minutes` on one
hold, together with a `question` event (`kind:"hold_cap"`, also sent to the question webhook): "On hold for N min, still
waiting; end with POST /calls/{id}/end". The call keeps waiting until you end it or `max_call_minutes` is reached. An
`/answer` to that question is passed to the agent as a private note.

## Opener

The voice agent is `<first name>`'s assistant, optionally named by `AGENT_NAME` (default empty = no name). Outbound calls
open with `OUTBOUND_GREETING` followed by `greeting`. The default greeting is `Hi there, this is <AGENT_NAME>, <first name>'s
assistant.` when `AGENT_NAME` is set, otherwise `Hi there, I'm calling on behalf of <OWNER_NAME>.` If `greeting` already
introduces the agent (by name, or "…'s assistant" / "calling on behalf of" when there is no name) it is used as is. The opener is spoken to the first live person; if a menu,
recording or voicemail answers, the agent holds it until a person comes on. Inbound calls open with `INBOUND_GREETING`
(default `Hi, you've reached <first name>'s assistant, this is <AGENT_NAME>. …`, or without the name part if unset).

The agent never says it is an AI, bot or automated assistant, never claims to be human or the owner, and if sincerely asked
deflects honestly ("I'm Robin, Alex's assistant, I'm calling on Alex's behalf", or "I'm Alex's assistant, …" with no name), offering a handoff or callback if pressed.

## Call record

```json
{
  "call_id": "CA…",
  "direction": "outbound",
  "to": "+14165550100",
  "from": "+14165550199",
  "status": "completed",
  "done": true,
  "created_at": "2026-12-09T20:10:11.000Z",
  "answered_at": "2026-12-09T20:10:14.700Z",
  "ended_at": "2026-12-09T20:10:57.100Z",
  "duration_seconds": 42,
  "instructions": "…",
  "greeting": "…",
  "provider": "xai",
  "model": "grok-voice-latest",
  "calleeIsOwner": false,
  "answeredBy": "human",
  "holdSeconds": 312,
  "holdStartedAt": null,
  "holdEvents": 1,
  "task": "…",
  "facts": {"share": ["…"], "ask_first": ["…"]},
  "outcome": {
    "outcome": "done",
    "summary": "Cancelled the membership effective end of month.",
    "reference_numbers": ["CX-4821"],
    "names": ["Jordan, member services"],
    "dates": ["Last billing date: the 30th"],
    "next_steps": ["Confirmation email within 24 hours"],
    "commitments_made": [],
    "callback_info": "Member services direct line, extension 2",
    "source": "agent",
    "at": "…"
  },
  "transcript": [
    {"type": "utterance", "speaker": "agent", "text": "Hi there, this is Robin, Alex's assistant. …", "at": "…"},
    {"type": "utterance", "speaker": "callee", "text": "Sure, go ahead.", "at": "…"},
    {"type": "note", "text": "Mention 7:30 works too", "urgent": false, "private": true, "at": "…"},
    {"type": "question", "question_id": "q_96c972521a25", "text": "They offer $180, accept?", "private": true, "at": "…"},
    {"type": "answer", "question_id": "q_96c972521a25", "text": "Up to $150 only", "timed_out": false, "private": true, "at": "…"}
  ]
}
```

`status` is Twilio's (`queued`, `ringing`, `in-progress`, `completed`, `busy`, `no-answer`, `failed`, `canceled`).
`done` is true once it is final.
`calleeIsOwner` is true when the person on the line is the owner (outbound `to` or inbound `From` equals `OWNER_PHONE`,
formatting ignored, or `callee_is_owner:true` on `POST /call`). The agent then talks to them as its boss and never offers to
pass a message along to them; there is no handoff on those calls. `GET /calls` lists it too.

`answeredBy` is Twilio's AMD result (null without AMD). `holdSeconds` is the total time on hold (including a hold in
progress), `holdStartedAt` is set while on hold, `holdEvents` counts holds.

`outcome` is how the call went. `outcome.outcome` is one of `done`, `partial`, `failed`, `voicemail`, `no_answer`,
`needs_owner`, or null when unknown. `source` says where it came from:

- `agent`: the voice agent called its `report_outcome` tool before hanging up (always wins).
- `status`: from Twilio: `no_answer` for no-answer / busy / canceled, `failed` for failed; or from AMD (voicemail, fax).
- `extracted`: the call ended without a report, so the bridge read the transcript with the call's provider text model
  (`OUTCOME_MODEL_XAI` / `OUTCOME_MODEL_OPENAI`, JSON output, `OUTCOME_TIMEOUT_MS`). Includes `model`.
- `missing`: extraction failed, was disabled (`ENABLE_OUTCOME_EXTRACTION=0`) or there was nothing to read; `error` says why.
- `provider_failed`: the speech provider failed (no session acknowledgement within `PROVIDER_SESSION_ACK_MS`, a bad key or
  model, or reconnects exhausted). `outcome` is `failed`, `error` is a short non-secret reason, and the caller heard a short
  apology before the bridge hung up. The record also has `provider_failure: {reason, at}`.

It is set a second or two after the call ends (longer when extracted). `GET /calls` includes the `outcome` object but not
`task`, `facts` or `instructions`.

## Live stream (SSE)

`GET /calls/{call_id}/stream` replays every event so far, then streams live. It sends a `: heartbeat` comment every 15 s and
closes once the call has `ended` and both its outcome and its cost have settled: right after `ended`, or after the `outcome`
or `cost` event that follows it (the cost waits up to 15 s for Twilio's final status callback, then a few seconds for the
price).
Each event has an `event:` name equal to its `type`, and JSON `data`:

```
{"type":"status","status":"ringing","ts":"…"}
{"type":"status","status":"in_progress","ts":"…"}
{"type":"utterance","speaker":"agent","text":"…","ts":"…"}
{"type":"utterance","speaker":"callee","text":"…","ts":"…"}
{"type":"question","question_id":"q_…","text":"…","ts":"…"}
{"type":"dtmf","direction":"sent","count":1,"source":"agent"|"operator","status":"sent","ts":"…"}
{"type":"dtmf","direction":"received","count":1,"ts":"…"}
{"type":"provider_failed","reason":"no session acknowledgement within 8000 ms","ts":"…"}
{"type":"status","status":"amd","answeredBy":"machine_end_beep","ts":"…"}
{"type":"status","status":"hold_started","holdEvents":1,"ts":"…"}
{"type":"status","status":"hold_cap_reached","holdMinutes":30,"ts":"…"}
{"type":"question","question_id":"q_…","text":"On hold for 30 min, still waiting; end with POST /calls/CA…/end","kind":"hold_cap","ts":"…"}
{"type":"status","status":"hold_ended","holdSeconds":1834,"totalHoldSeconds":1834,"ts":"…"}
{"type":"outcome","outcome":{"outcome":"done","summary":"…","source":"agent","at":"…"},"cost":{…},"ts":"…"}
{"type":"status","status":"ended","cost":{…},"ts":"…"}
{"type":"cost","cost":{…},"ts":"…"}
```

`ended` and `outcome` carry the cost as known at that moment (usually `status:"estimated"`, Twilio still `pending`). The
`cost` event follows when the Twilio price is settled (`actual`, or `estimated` when Twilio has no final price yet) and again
after any refresh while the stream is open.

Status only moves forward. A callee line is emitted once, after it settles (`CALLEE_SETTLE_MS`, default 350 ms) or as soon as
the agent starts replying.

## Private notes (`/say`)

The note is injected into the live voice session (xAI or OpenAI) as a system message. The agent is told never to read it aloud, quote it
or mention it, and applies it on its next turn. A note starting with `URGENT:` interrupts the agent and gets an immediate
response.

## Questions (`ask_assistant`)

The voice agent has a function tool `ask_assistant(question)`. Its prompt tells it to use it for decisions or facts it doesn't
have (prices to accept, personal details, whether to agree to terms), after telling the callee "one moment, let me check".
The bridge emits a `question` event and waits `QUESTION_TIMEOUT_MS` (default 90 s) for `/answer`. Every `QUESTION_FILLER_MS`
(20 s) it prompts the agent for a short "still checking, bear with me". On timeout the tool returns `ASK_ASSISTANT_TIMEOUT_TEXT`
("No answer from …; don't commit to anything, offer to call back or take a message").

**Webhook (optional).** With `QUESTION_WEBHOOK_URL` and `QUESTION_WEBHOOK_SECRET` set, each question is also POSTed
(fire-and-forget, 5 s timeout, one retry) with `Authorization: Bearer <secret>`:

```json
{"type":"question","call_id":"CA…","question_id":"q_…","question":"…","direction":"outbound","to":"+1…","from":"+1…",
 "recent":[{"speaker":"callee","text":"…"},{"speaker":"agent","text":"…"}],
 "answer_url":"https://<PUBLIC_HOST>/calls/CA…/answer","ts":"2026-12-09T20:42:22.087Z"}
```

`recent` is the last 8 spoken lines. Answer by POSTing `{question_id, answer}` to `answer_url` with the bridge token.

## Keypad (DTMF)

Keys are sent **in-band**: the bridge synthesises the DTMF tones as 8 kHz μ-law and writes them into the same Twilio Media
Stream the agent talks on. The call is not redirected, so the Grok session, the stream and the transcript continue. While the
tones play, agent audio is cancelled and suppressed so it can't overlap them. This works the same on both providers. Each press appears in the transcript as an
`agent` line `[DTMF: 1 digit, sent]` (or `[DTMF: 1 digit, sent by operator]`) and as a `dtmf` stream event with `count`.
Keys the far end presses appear as `[DTMF: 1 digit, received]`. The digits themselves are never written to logs,
transcripts, events, the call record or outcome extraction (they can be PINs or account numbers).

- **The voice agent** has a `press_digits(digits)` tool. For "press N for X" menus it may only press a key the menu announced
  since its last press. When the menu asks it to *enter* a number (account, policy, PIN, date, extension…) it may send the
  whole number, with a leading/trailing `#` or `*`, but only digits that appear in its `instructions`, a `/say` note or an
  `/answer`; otherwise it must use `ask_assistant`. After a press it waits for the next menu prompt; once a person is on the
  line it stops pressing.
- **You** can override with `POST /calls/{id}/dtmf {"digits":"1"}`. This skips the agent's guards (announced-key rule,
  post-press and human locks), tells the agent privately how many keys were pressed, and returns after the tones have played.

## Voices

**xAI:** built-in voices are `ara`, `eve`, `rex`, `sal` (plus `VOICE_ALIASES`); the default is `XAI_VOICE`, else `rex`. Switch with `voice` on
`POST /call`, `POST /voice {callSid, voice}` mid-call, or by asking the agent (it has a `set_voice` tool limited to the real
voices and is told never to claim a switch the tool didn't confirm).

**OpenAI:** `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`; the default is `OPENAI_VOICE`,
else `marin`. Pick it with `voice` on `POST /call`. OpenAI cannot change the voice once the session has produced audio, so on
an openai call `POST /voice` returns **409** `{"error":"voice switching is not supported mid-call on openai"}` (it only works
before the agent has spoken), the agent has no `set_voice` tool, and its prompt says the voice can't be changed.

## Providers

`provider` on `POST /call` (or `VOICE_PROVIDER`) picks the speech-to-speech model: `xai` (Grok Voice) or `openai` (Realtime,
GA API over WebSocket, `audio/pcmu` both ways so Twilio's 8 kHz μ-law passes through untouched). All endpoints, events and
the call record look the same on both; the record has `provider` and `model`. Differences: the voice switching rule above, and
OpenAI sessions last at most 60 minutes, after which the bridge reconnects with the transcript (as it does for any unexpected
socket close, up to 3 times per call). On barge-in the bridge clears Twilio's buffer, cancels the response and, on OpenAI,
truncates the assistant item at the milliseconds the caller actually heard so the model's memory matches the audio.

## Handoff to a human

Set `OWNER_PHONE`. Two ways to start one:

1. **The voice agent decides.** It has a `transfer_to_owner(reason)` tool and is told to use it when the other person asks for
   the owner or a real person, or when the task or a `/say` note says to hand off. It first says it is connecting them.
2. **Your agent decides.** `POST /calls/{id}/transfer {"reason": "..."}` makes the voice agent say it is connecting them, then
   transfers.

The bridge waits for the agent's last words to finish playing, then redirects the live call to `<Dial>` `OWNER_PHONE`
(caller ID = your Twilio number). The callee hears ringing. When the owner answers they hear a whisper: "Handoff from your
assistant. <reason>. Connecting you now." (spoken in `TWILIO_SAY_VOICE`, default `Polly.Matthew-Neural`; the callee never
hears it). Then the two are connected and the AI leaves the call.

If the owner doesn't answer within `HANDOFF_RING_SECONDS`, the AI comes back on the line, says the owner isn't available, and
offers to take a message. The conversation after the handoff isn't transcribed. The owner's leg is billed as a second
outbound call.

The stream reports it as `handoff` events, also kept in the transcript as private entries:

```
{"type":"handoff","status":"dialing","reason":"…","source":"agent"|"operator","ts":"…"}
{"type":"handoff","status":"owner_answered","ts":"…"}
{"type":"handoff","status":"completed","duration_seconds":95,"ts":"…"}
{"type":"handoff","status":"no_answer","dial_status":"no-answer","ts":"…"}
```

A voicemail or call screener that picks up counts as answered. Save your Twilio number as a contact so your phone rings
through.

## Cost

Every call record has a `cost` object (also on each `GET /calls` item, the `ended` / `outcome` / `cost` stream events):

```json
{
  "currency": "USD",
  "status": "actual",
  "twilio_cost_usd": 0.028,
  "twilio_cost_status": "actual",
  "twilio_price_unit": "USD",
  "provider": "openai",
  "model": "gpt-realtime-2.1",
  "provider_cost_usd": 0.43376,
  "provider_cost_basis": "tokens",
  "total_cost_usd": 0.46176,
  "duration_sec": 94,
  "usage": {
    "input_audio_tokens": 5200,
    "cached_input_tokens": 1800,
    "output_audio_tokens": 4100,
    "input_text_tokens": 2400,
    "output_text_tokens": 310
  },
  "rates": {
    "audio_in": 32, "audio_in_cached": 0.4, "audio_out": 64,
    "text_in": 4, "text_in_cached": 0.4, "text_out": 24,
    "image_in": 5, "image_in_cached": 0.5,
    "unit": "USD per 1M tokens", "model_key": "gpt-realtime-2.1"
  },
  "rates_source": "builtin",
  "updated_at": "2026-12-12T18:04:41.000Z"
}
```

| Field | Meaning |
| --- | --- |
| `status` | `pending` while the call is live; `actual` once Twilio's real price is in; otherwise `estimated`. Provider cost is always computed. |
| `twilio_cost_usd` | Twilio's `Call.price` as a positive number, or the estimate `ceil(duration_sec / 60)` × fallback rate for the direction. |
| `twilio_cost_status` | `pending` (call not final yet), `estimated`, or `actual`. |
| `twilio_price_unit` | `USD`. If Twilio reports another currency, its value is kept in `twilio_cost_reported`, `twilio_price_unit` names that currency, the total uses the USD estimate and `note` explains. |
| `provider_cost_usd`, `provider_cost_basis` | OpenAI: `tokens` (sum of every `response.done` `usage`, cached input at the cached rate). xAI: `duration` (seconds the provider socket was open × per-minute rate, billed per second). |
| `total_cost_usd` | `twilio_cost_usd + provider_cost_usd`, rounded to 6 decimals like every USD value. |
| `rates` | The rates actually used. xAI: `{usd_per_min, billed_seconds}`. While Twilio is not `actual`, also `twilio_fallback_usd_per_min`. |
| `rates_source` | `builtin`, `env` (an env override was used) or `fallback` (unknown OpenAI model, priced as `gpt-realtime-2.1`). |
| `note` | Optional, e.g. why Twilio is estimated. |

Twilio's price is fetched in the background when Twilio reports the final status (2 attempts, 3 s apart; never delays the
webhook). Twilio often publishes the price a little later, so a fresh call is usually `estimated`. Refresh later with
`POST /calls/{id}/refresh-cost`, `GET /calls/{id}?refreshCost=1` or `GET /costs?refresh=1`. Rates and the env overrides are
in [CONFIGURATION.md](CONFIGURATION.md#cost-tracking).

### CSV call log and `/costs`

`DATA_DIR/call-log.csv` has one row per finished call, columns in this order:

```
date,started_at,ended_at,call_id,call_sid,direction,provider,model,duration_sec,twilio_cost_usd,twilio_cost_status,provider_cost_usd,total_cost_usd,currency,outcome,input_audio_tokens,cached_input_tokens,output_audio_tokens,input_text_tokens,output_text_tokens
```

`date` is the day of `started_at` in `COST_LOG_TZ` (default UTC). `outcome` is the outcome enum (`done`, `voicemail`,
`no_answer`, …) or Twilio's status; never free text. No phone numbers, names, DTMF, transcripts or instructions. Fields are
RFC 4180 quoted, and string fields starting with `=`, `+`, `-` or `@` get a leading `'` (spreadsheet formula guard).

`GET /costs` returns the rows (numbers as numbers) plus rollups:

```json
{
  "currency": "USD",
  "calls": [{"date": "2026-12-12", "call_sid": "CA…", "total_cost_usd": 0.46176, "...": "every CSV column"}],
  "daily": [{"date": "2026-12-12", "callCount": 3, "totalDurationSec": 240, "twilioCostUsd": 0.07, "providerCostUsd": 0.61, "totalCostUsd": 0.68}],
  "totals": {"callCount": 3, "totalDurationSec": 240, "twilioCostUsd": 0.07, "providerCostUsd": 0.61, "totalCostUsd": 0.68},
  "refreshed": 1
}
```

`?date=YYYY-MM-DD` picks one day; `?from=` / `?to=` an inclusive range (either end optional). Invalid dates, `from` after
`to`, or `date` combined with `from`/`to` are 400. `?refresh=1` first fetches Twilio's price for matching calls whose
`twilio_cost_status` is not `actual` (4 at a time), updates their records and CSV rows, and adds `refreshed` (how many were
tried). `GET /costs/csv` takes the same filters and returns `text/csv` with `Content-Disposition: attachment;
filename="call-log.csv"`.
