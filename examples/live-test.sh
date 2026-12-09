#!/bin/bash
# Live end-to-end test: place a call, follow the stream, send a /say note after a few lines, auto-answer questions.
# Usage: BASE=https://calls.example.com BRIDGE_TOKEN=... ./examples/live-test.sh +14165550100
set -u
B=${BASE:?set BASE}; BT=${BRIDGE_TOKEN:?set BRIDGE_TOKEN}; TO=${1:?usage: live-test.sh +E164}
L=$(mktemp -t live-test.XXXX)
ID=$(curl -s -X POST "$B/call" -H "Authorization: Bearer $BT" -H 'Content-Type: application/json' -d @- <<J | sed -n 's/.*"call_id":"\([^"]*\)".*/\1/p'
{"to":"$TO","instructions":"Test call about planning dinner this Friday for two. Ask which cuisine and a rough time. Keep it short. If asked about budget or anything you don't know, use ask_assistant. When settled, say goodbye.","greeting":"I'm calling to help plan a dinner out this Friday. Is now an okay time?"}
J
)
[ -z "$ID" ] && { echo "call failed"; exit 1; }
echo "call_id=$ID  log=$L"
( curl -sN "$B/calls/$ID/stream" -H "Authorization: Bearer $BT" | while IFS= read -r line; do [ -n "$line" ] && echo "$(date +%H:%M:%S) $line"; done ) >> "$L" &
said=0; answered=""
for _ in $(seq 1 600); do
  sleep 0.5
  if [ $said = 0 ] && [ "$(grep -c '"type":"utterance"' "$L")" -ge 4 ]; then
    curl -s -X POST "$B/calls/$ID/say" -H "Authorization: Bearer $BT" -H 'Content-Type: application/json' \
      -d '{"note":"Suggest an Italian place at 7:30pm."}' >/dev/null; said=1; echo ">> note sent" >> "$L"
  fi
  for q in $(grep -o '"question_id":"q_[0-9a-f]*"' "$L" | cut -d'"' -f4 | sort -u); do
    case " $answered " in *" $q "*) continue;; esac
    curl -s -X POST "$B/calls/$ID/answer" -H "Authorization: Bearer $BT" -H 'Content-Type: application/json' \
      -d "{\"question_id\":\"$q\",\"answer\":\"Budget is up to 150 dollars for two.\"}" >/dev/null
    answered="$answered $q"; echo ">> answered $q" >> "$L"
  done
  grep -q '"status":"ended"' "$L" && break
done
cat "$L"
