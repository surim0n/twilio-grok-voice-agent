# Guide for an AI agent using this bridge

Paste this into your agent's instructions or skill library. Replace `BASE` with your public URL; keep the token in your
agent's secret store, never in chat or logs.

## Tools you have

- `POST BASE/call` with `{"to": "+E164", "instructions": "<the task, with every fact the voice agent may need>", "greeting": "<one short opening sentence>"}` → returns `call_id`. Optional `"provider": "openai"` (or `"xai"`, the usual default) picks the voice API, and `"model": "mini"` the cheaper OpenAI model; on OpenAI calls the voice can't be changed once the agent has spoken.
- `GET BASE/calls/{call_id}/stream` (SSE) to follow the call live.
- `POST BASE/calls/{call_id}/say` with `{"note": "..."}` to steer privately. Prefix `URGENT:` only to interrupt.
- `POST BASE/calls/{call_id}/answer` with `{"question_id": "...", "answer": "..."}` when a `question` event arrives. You have 90 seconds (`QUESTION_TIMEOUT_MS`). If `QUESTION_WEBHOOK_URL` is set the question is also POSTed to you.
- `POST BASE/calls/{call_id}/dtmf` with `{"digits": "1"}` to press keys yourself (operator override; `w`/`W` = 0.5/1 s pause). Usually unnecessary: the voice agent navigates menus itself.
- `POST BASE/calls/{call_id}/transfer` with `{"reason": "..."}` to hand the call to your user's phone (when they want to take over). Watch for `handoff` events on the stream.
- `GET BASE/calls/{call_id}` for the final transcript. `POST BASE/calls/{call_id}/end` to hang up.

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
- After the call, read the transcript and report to your user: what happened, what was agreed, follow-ups.
