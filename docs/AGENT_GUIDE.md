# Guide for an AI agent using this bridge

Paste this into your agent's instructions or skill library. Replace `BASE` with your public URL; keep the token in your
agent's secret store, never in chat or logs.

## Tools you have

- `POST BASE/call` with `{"to": "+E164", "instructions": "<the task, with every fact the voice agent may need>", "greeting": "<one short opening sentence>"}` → returns `call_id`. Optional `"provider": "openai"` (or `"xai"`, the usual default) picks the voice API, and `"model": "mini"` the cheaper OpenAI model; on OpenAI calls the voice can't be changed once the agent has spoken.
- Optional on `/call`: `"task"` (the job in one paragraph) and `"facts": {"share": [...], "ask_first": [...]}`, `"amd": false`, `"on_voicemail": "leave_message" | "hangup" | "ignore"`, `"voicemail_message"`, `"max_call_minutes"` (default 60), `"max_hold_minutes"` (default 30).
- `GET BASE/calls/{call_id}/stream` (SSE) to follow the call live.
- `POST BASE/calls/{call_id}/say` with `{"note": "..."}` to steer privately. Prefix `URGENT:` only to interrupt.
- `POST BASE/calls/{call_id}/answer` with `{"question_id": "...", "answer": "..."}` when a `question` event arrives. You have 90 seconds (`QUESTION_TIMEOUT_MS`). If `QUESTION_WEBHOOK_URL` is set the question is also POSTed to you.
- `POST BASE/calls/{call_id}/dtmf` with `{"digits": "1"}` to press keys yourself (operator override; `w`/`W` = 0.5/1 s pause). Usually unnecessary: the voice agent navigates menus itself.
- `POST BASE/calls/{call_id}/transfer` with `{"reason": "..."}` to hand the call to your user's phone (when they want to take over). Watch for `handoff` events on the stream.
- `GET BASE/calls/{call_id}` for the final transcript. `POST BASE/calls/{call_id}/end` to hang up.
- `GET BASE/costs?date=YYYY-MM-DD` (or `?from=&to=`) for what calls cost per day; `POST BASE/calls/{call_id}/refresh-cost` to pull Twilio's final price later.

All requests send `Authorization: Bearer <token>`.

## Etiquette

- Only call when your user asked for this call (or this exact campaign) in their own words.
- Put everything the voice agent needs in `instructions`: names, dates, limits, what it may agree to, and what it must not.
  It will use `ask_assistant` for anything missing. Answer fast; the caller is on hold.
  It also routes requests it can't handle itself (look something up, check a system, take an action) through `ask_assistant`.
- Calling your user themselves? It is automatic when `to` is `OWNER_PHONE`; otherwise pass `"callee_is_owner": true` so the agent talks
  to them as its boss instead of offering to pass messages along.
- The voice agent introduces itself as your user's assistant (by name if `AGENT_NAME` is set, e.g. "Robin"). It never claims to be human or your
  user; if sincerely asked whether it is a robot it deflects honestly and offers a handoff or callback. Don't instruct it to
  claim to be a person.
- Never invent prices, account details or phone numbers in instructions, notes or answers.
- **Phone menus.** The voice agent has a `press_digits` tool and tries to reach a live person: it listens to the full menu,
  prefers "agent/representative" options (or 0/#/*), waits silently on hold, and introduces itself when a person answers.
  It can only press keys the menu announced, or, when asked to enter a number, digits you gave it. So put account, policy,
  member and phone numbers it may need (and the date of birth format, if relevant) in `instructions`, or answer its
  `ask_assistant` question with the exact digits. A `dtmf` event appears on the stream for every press.
- **Task and facts.** Put the job in `task`, and split personal details into `facts.share` (things the voice agent may say,
  e.g. a member number) and `facts.ask_first` (things it must ask you about before saying, e.g. date of birth, address).
  Anything not listed also comes to you as a `question`. Never put card numbers or PINs in either list; the agent asks for a
  payment link or invoice instead.
- **Business calls.** On outbound calls the agent gets straight to the point, asks one thing at a time, reads numbers back
  digit by digit, confirms every reference number, name and date, never agrees to prices, cancellations or renewals unless
  the task allows it (otherwise it asks you), and recaps before hanging up.
- **Voicemail.** Answering machine detection is on by default: when the greeting ends the agent leaves your
  `voicemail_message` (or a short default) once and hangs up; `"on_voicemail": "hangup"` hangs up without a message. Watch for
  `{"status":"amd"}` on the stream. For calls expected to hit phone menus/IVRs use `"amd": false`, or `"on_voicemail": "ignore"`.
- **Hold.** On long queues the agent waits silently. You get `hold_started` / `hold_ended` events, and after
  `max_hold_minutes` a `hold_cap_reached` event plus a `question` ("On hold for N min, still waiting…"). It keeps waiting
  until `max_call_minutes`; `POST /calls/{id}/end` to give up, or `/answer` it with a note for the agent.
- **Outcome.** The agent calls `report_outcome` before hanging up. Read `outcome` from `GET /calls/{call_id}` (or the `outcome`
  stream event, which comes right after `ended`): `outcome` (`done`, `partial`, `failed`, `voicemail`, `no_answer`,
  `needs_owner`), `summary`, `reference_numbers`, `names`, `dates`, `next_steps`, `commitments_made`, `callback_info`, and
  `source` (`agent`, `status`, `extracted` from the transcript, or `missing`). Use it, plus the transcript, to report to your
  user: what happened, what was agreed, follow-ups.
- **Cost.** When a call ends, read `cost.total_cost_usd` (from `GET /calls/{call_id}`, or the `cost` on the `outcome` /
  `ended` stream events, then the follow-up `cost` event) and tell your user, with `cost.status`: for example "this call cost
  about $0.42 all in, Twilio estimated". `status` is `actual` once Twilio's real price is in, `estimated` before that (Twilio
  publishes prices a little after the call), `pending` while the call is live. Exact schema:

  ```json
  {
    "currency": "USD",
    "status": "actual | estimated | pending",
    "twilio_cost_usd": 0.028,
    "twilio_cost_status": "actual | estimated | pending",
    "twilio_price_unit": "USD",
    "provider": "openai | xai",
    "model": "gpt-realtime-2.1",
    "provider_cost_usd": 0.43376,
    "provider_cost_basis": "tokens | duration",
    "total_cost_usd": 0.46176,
    "duration_sec": 94,
    "usage": {"input_audio_tokens": 5200, "cached_input_tokens": 1800, "output_audio_tokens": 4100, "input_text_tokens": 2400, "output_text_tokens": 310},
    "rates": {"...": "rates actually used"},
    "rates_source": "builtin | env | fallback",
    "updated_at": "2026-12-12T18:04:41.000Z"
  }
  ```

  For a daily or weekly total use `GET /costs` (`totals.totalCostUsd`, `daily[]`); add `?refresh=1` to replace estimates with
  Twilio's actual prices first.
