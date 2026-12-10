# API reference

Base URL `https://<PUBLIC_HOST>`. Every route except `/health` and the Twilio webhooks needs
`Authorization: Bearer <BRIDGE_TOKEN>` (401 otherwise). `call_id` is Twilio's CallSid: `CA` + 32 hex characters.

| Method and path | Body | Returns |
| --- | --- | --- |
| `POST /call` | `{to, instructions, greeting?, voice?, provider?, model?, allow_handoff?, callee_is_owner?}`; `to` in E.164; `callee_is_owner:true` marks the callee as the owner (automatic when `to` is `OWNER_PHONE`; any non-boolean is 400); `provider` is `xai` or `openai` (default `VOICE_PROVIDER`); `model` is `"mini"` (openai) or a model id; `voice` must be one of that provider's voices; `allow_handoff:false` disables handoff for this call | `{call_id, status, to, from, provider, model, voice, calleeIsOwner, ...}`. 400 for an unknown provider, a provider without an API key (`provider not configured: …`), or an unknown voice/model, always before anything is dialled |
| `GET /calls/{call_id}` | | Call record (below) |
| `GET /calls?limit=20` | | Recent calls, newest first, without transcripts |
| `POST /calls/{call_id}/end` | | `{ok, call_id}`; hangs up |
| `GET /calls/{call_id}/stream` | | Server-Sent Events (below) |
| `POST /calls/{call_id}/say` | `{note}` | `{ok, urgent}`; 409 if the call is not live |
| `POST /calls/{call_id}/answer` | `{question_id, answer}` | `{ok}`; 404 unknown question, 409 already answered or timed out |
| `POST /calls/{call_id}/dtmf` | `{digits}`: 1-32 of `0-9 * # A-D`, `w` = 0.5 s pause, `W` = 1 s pause | `{ok, call_id, digits, durationMs}` once the tones have played. 400 bad digits, 404 unknown call, 409 not live / media not ready / tones already playing |
| `POST /calls/{call_id}/transfer` | `{reason?}` | `{ok, status:"connecting"}`; hands the call to `OWNER_PHONE`. 409 if not live or handoff is off |
| `GET /health` | | Public status, no secrets (below) |
| `POST /twilio/voice` | Twilio webhook | TwiML; set as the number's Voice URL (inbound calls) |
| `POST /twilio/status` | Twilio webhook | 204; status callback |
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

`configured` means the API key is set; keys are never shown.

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

## Live stream (SSE)

`GET /calls/{call_id}/stream` replays every event so far, then streams live. It sends a `: heartbeat` comment every 15 s and
closes after `ended`. Each event has an `event:` name equal to its `type`, and JSON `data`:

```
{"type":"status","status":"ringing","ts":"…"}
{"type":"status","status":"in_progress","ts":"…"}
{"type":"utterance","speaker":"agent","text":"…","ts":"…"}
{"type":"utterance","speaker":"callee","text":"…","ts":"…"}
{"type":"question","question_id":"q_…","text":"…","ts":"…"}
{"type":"dtmf","digits":"2","source":"agent"|"operator","ts":"…"}
{"type":"status","status":"ended","ts":"…"}
```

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
`agent` line `[DTMF sent 2]` (or `[DTMF sent 2 (operator)]`) and as a `dtmf` stream event.

- **The voice agent** has a `press_digits(digits)` tool. For "press N for X" menus it may only press a key the menu announced
  since its last press. When the menu asks it to *enter* a number (account, policy, PIN, date, extension…) it may send the
  whole number, with a leading/trailing `#` or `*`, but only digits that appear in its `instructions`, a `/say` note or an
  `/answer`; otherwise it must use `ask_assistant`. After a press it waits for the next menu prompt; once a person is on the
  line it stops pressing.
- **You** can override with `POST /calls/{id}/dtmf {"digits":"1"}`. This skips the agent's guards (announced-key rule,
  post-press and human locks), tells the agent privately what was pressed, and returns after the tones have played.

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
