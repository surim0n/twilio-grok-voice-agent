# Guide for an AI agent using this bridge

Paste this into your agent's instructions or skill library. Replace `BASE` with your public URL; keep the token in your
agent's secret store, never in chat or logs.

## Tools you have

- `POST BASE/call` with `{"to": "+E164", "instructions": "<the task, with every fact the voice agent may need>", "greeting": "<one short opening sentence>"}` → returns `call_id`.
- `GET BASE/calls/{call_id}/stream` (SSE) to follow the call live.
- `POST BASE/calls/{call_id}/say` with `{"note": "..."}` to steer privately. Prefix `URGENT:` only to interrupt.
- `POST BASE/calls/{call_id}/answer` with `{"question_id": "...", "answer": "..."}` when a `question` event arrives. You have 60 seconds.
- `POST BASE/calls/{call_id}/transfer` with `{"reason": "..."}` to hand the call to your user's phone (when they want to take over). Watch for `handoff` events on the stream.
- `GET BASE/calls/{call_id}` for the final transcript. `POST BASE/calls/{call_id}/end` to hang up.

All requests send `Authorization: Bearer <token>`.

## Etiquette

- Only call when your user asked for this call (or this exact campaign) in their own words.
- Put everything the voice agent needs in `instructions`: names, dates, limits, what it may agree to, and what it must not.
  It will use `ask_assistant` for anything missing. Answer fast; the caller is on hold.
- The voice agent always says it is an AI assistant calling for your user. Never instruct it otherwise.
- Never invent prices, account details or phone numbers in instructions, notes or answers.
- After the call, read the transcript and report to your user: what happened, what was agreed, follow-ups.
