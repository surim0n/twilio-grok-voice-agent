# API reference

Base URL `https://<PUBLIC_HOST>`. Every route except `/health` and the Twilio webhooks needs
`Authorization: Bearer <BRIDGE_TOKEN>` (401 otherwise). `call_id` is Twilio's CallSid: `CA` + 32 hex characters.

| Method and path | Body | Returns |
| --- | --- | --- |
| `POST /call` | `{to, instructions, greeting?, voice?, allow_handoff?}`; `to` in E.164; `allow_handoff:false` disables handoff for this call | `{call_id, status, to, from, ...}` |
| `GET /calls/{call_id}` | | Call record (below) |
| `GET /calls?limit=20` | | Recent calls, newest first, without transcripts |
| `POST /calls/{call_id}/end` | | `{ok, call_id}`; hangs up |
| `GET /calls/{call_id}/stream` | | Server-Sent Events (below) |
| `POST /calls/{call_id}/say` | `{note}` | `{ok, urgent}`; 409 if the call is not live |
| `POST /calls/{call_id}/answer` | `{question_id, answer}` | `{ok}`; 404 unknown question, 409 already answered or timed out |
| `POST /calls/{call_id}/transfer` | `{reason?}` | `{ok, status:"connecting"}`; hands the call to `OWNER_PHONE`. 409 if not live or handoff is off |
| `GET /health` | | Public status, no secrets |
| `POST /twilio/voice` | Twilio webhook | TwiML; set as the number's Voice URL (inbound calls) |
| `POST /twilio/status` | Twilio webhook | 204; status callback |
| `POST /twilio/whisper`, `POST /twilio/handoff-result` | Twilio webhooks | Used during a handoff |

Upstream routes still work: `/steer`, `/voice`, `/transcript`, `/hangup` (see [CONFIGURATION.md](CONFIGURATION.md)).

## Opener

Outbound calls open with `Hi, this is an AI assistant calling for <OWNER_NAME>.` followed by `greeting`. If `greeting`
already names the owner and says "AI", it is used as is. Inbound calls open with `INBOUND_GREETING`.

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
  "transcript": [
    {"type": "utterance", "speaker": "agent", "text": "Hi, this is an AI assistant calling for Alex Smith. …", "at": "…"},
    {"type": "utterance", "speaker": "callee", "text": "Sure, go ahead.", "at": "…"},
    {"type": "note", "text": "Mention 7:30 works too", "urgent": false, "private": true, "at": "…"},
    {"type": "question", "question_id": "q_96c972521a25", "text": "They offer $180, accept?", "private": true, "at": "…"},
    {"type": "answer", "question_id": "q_96c972521a25", "text": "Up to $150 only", "timed_out": false, "private": true, "at": "…"}
  ]
}
```

`status` is Twilio's (`queued`, `ringing`, `in-progress`, `completed`, `busy`, `no-answer`, `failed`, `canceled`).
`done` is true once it is final.

## Live stream (SSE)

`GET /calls/{call_id}/stream` replays every event so far, then streams live. It sends a `: heartbeat` comment every 15 s and
closes after `ended`. Each event has an `event:` name equal to its `type`, and JSON `data`:

```
{"type":"status","status":"ringing","ts":"…"}
{"type":"status","status":"in_progress","ts":"…"}
{"type":"utterance","speaker":"agent","text":"…","ts":"…"}
{"type":"utterance","speaker":"callee","text":"…","ts":"…"}
{"type":"question","question_id":"q_…","text":"…","ts":"…"}
{"type":"status","status":"ended","ts":"…"}
```

Status only moves forward. A callee line is emitted once, after it settles (`CALLEE_SETTLE_MS`, default 350 ms) or as soon as
the agent starts replying.

## Private notes (`/say`)

The note is injected into the live Grok Voice session as a system message. The agent is told never to read it aloud, quote it
or mention it, and applies it on its next turn. A note starting with `URGENT:` interrupts the agent and gets an immediate
response.

## Questions (`ask_assistant`)

The voice agent has a function tool `ask_assistant(question)`. Its prompt tells it to use it for decisions or facts it doesn't
have (prices to accept, personal details, whether to agree to terms), after telling the callee "one moment, let me check".
The bridge emits a `question` event and waits `ASK_ASSISTANT_TIMEOUT_MS` (default 60 s) for `/answer`. On timeout the tool
returns `ASK_ASSISTANT_TIMEOUT_TEXT` ("No answer from …; don't commit to anything, offer to call back or take a message").

## Handoff to a human

Set `OWNER_PHONE`. Two ways to start one:

1. **The voice agent decides.** It has a `transfer_to_owner(reason)` tool and is told to use it when the other person asks for
   the owner or a real person, or when the task or a `/say` note says to hand off. It first says it is connecting them.
2. **Your agent decides.** `POST /calls/{id}/transfer {"reason": "..."}` makes the voice agent say it is connecting them, then
   transfers.

The bridge waits for the agent's last words to finish playing, then redirects the live call to `<Dial>` `OWNER_PHONE`
(caller ID = your Twilio number). The callee hears ringing. When the owner answers they hear a whisper: "Handoff from your AI
assistant. <reason>. Connecting you now." Then the two are connected and the AI leaves the call.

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
