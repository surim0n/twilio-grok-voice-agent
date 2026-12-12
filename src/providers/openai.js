/**
 * OpenAI Realtime (GA API) provider.
 *
 * The call flow in server.js emits client events in the xAI dialect (flat `session.voice`,
 * `session.turn_detection`, ...). This adapter translates them to the GA nested schema and
 * normalises OpenAI server events back, so the call flow stays provider-agnostic.
 *
 * Transport: wss://api.openai.com/v1/realtime?model=<model>, `Authorization: Bearer`, no OpenAI-Beta header.
 * Audio: Twilio's μ-law 8 kHz passes straight through as `audio/pcmu` both ways (no resampling, no rate field).
 * Limits: a Realtime session lasts at most 60 minutes; the voice cannot change once the session has produced
 * audio. When OpenAI closes the socket, the bridge reconnects (up to 3x) with the transcript so far.
 */
'use strict';

const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];
const SERVER_VAD_FIELDS = ['threshold', 'prefix_padding_ms', 'silence_duration_ms', 'interrupt_response', 'create_response', 'idle_timeout_ms'];
/** μ-law 8 kHz: 8 bytes per millisecond. */
const PCMU_BYTES_PER_MS = 8;

/**
 * @param {{
 *   apiKey?: string, model: string, miniModel: string, voiceDefault: string,
 *   transcribeModel?: string, turnDetection?: 'server_vad'|'semantic_vad', eagerness?: string,
 * }} cfg
 */
function createOpenAIProvider(cfg) {
  const model = cfg.model || 'gpt-realtime-2.1';
  const transcribeModel = cfg.transcribeModel || 'gpt-4o-mini-transcribe';
  const vadType = cfg.turnDetection === 'semantic_vad' ? 'semantic_vad' : 'server_vad';
  const eagerness = ['low', 'medium', 'high', 'auto'].includes(cfg.eagerness) ? cfg.eagerness : 'auto';

  function turnDetection(td) {
    if (td === null) return null;
    if (vadType === 'semantic_vad') {
      const out = { type: 'semantic_vad', eagerness };
      if (td && td.interrupt_response != null) out.interrupt_response = td.interrupt_response;
      if (td && td.create_response != null) out.create_response = td.create_response;
      return out;
    }
    const out = { type: 'server_vad' };
    for (const k of SERVER_VAD_FIELDS) if (td && td[k] != null) out[k] = td[k];
    return out;
  }

  /** Bridge `session.update` (flat, xAI dialect) -> GA nested `session.update`. */
  function translateSession(session, s) {
    const out = { type: 'realtime' };
    const full = Boolean(s.tools || s.audio);
    if (full) {
      out.model = (session && session.model) || model;
      out.output_modalities = ['audio'];
    }
    if (s.instructions != null) out.instructions = s.instructions;
    if (Array.isArray(s.tools)) {
      out.tools = s.tools.map(toOpenAITool);
      out.tool_choice = 'auto';
    }
    const input = {};
    const output = {};
    if (s.audio && s.audio.input) {
      input.format = { type: 'audio/pcmu' };
      if ('transcription' in s.audio.input) input.transcription = { model: transcribeModel };
    }
    if (s.turn_detection !== undefined) input.turn_detection = turnDetection(s.turn_detection);
    if (s.audio && s.audio.output) output.format = { type: 'audio/pcmu' };
    // OpenAI rejects a voice change once this socket's session produced audio; the bridge refuses
    // such switches earlier, this only keeps a stray update from erroring.
    if (s.voice && !(session && session.providerAudioProduced)) output.voice = String(s.voice).toLowerCase();
    if (Object.keys(input).length || Object.keys(output).length) {
      out.audio = {};
      if (Object.keys(input).length) out.audio.input = input;
      if (Object.keys(output).length) out.audio.output = output;
    }
    return out;
  }

  /**
   * Ms of the current assistant audio item that Twilio has actually played: the position of the last playback
   * mark Twilio echoed for this item (`ackedMs`). Before any mark for the item comes back, falls back to a
   * wall-clock estimate from when its audio started playing.
   */
  function playedMs(session, now) {
    const p = session && session.playback;
    if (!p || !p.itemId || !p.sentBytes) return null;
    const sentMs = Math.floor(p.sentBytes / PCMU_BYTES_PER_MS);
    if (typeof p.ackedMs === 'number') return { played: Math.min(sentMs, Math.floor(p.ackedMs)), sentMs, source: 'mark' };
    const t = now || Date.now();
    const played = Math.max(0, Math.min(sentMs, t - (p.startAt || t)));
    return { played: Math.floor(played), sentMs, source: 'estimate' };
  }

  return {
    id: 'openai',
    tag: 'openai',
    label: 'OpenAI Realtime',
    configured: Boolean(cfg.apiKey),
    apiKey: cfg.apiKey || '',
    model,
    miniModel: cfg.miniModel || 'gpt-realtime-2.1-mini',
    voiceDefault: cfg.voiceDefault || 'marin',
    voices: () => OPENAI_VOICES.slice(),
    transcribeModel,
    turnDetectionType: vadType,
    capabilities: { midCallVoiceSwitch: false },
    realtimeUrl(m) {
      return `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(m || model)}`;
    },
    headers(key) {
      return { Authorization: `Bearer ${key}` };
    },
    playedMs,

    translateOutgoing(session, msg) {
      if (!msg || typeof msg !== 'object') return [msg];
      switch (msg.type) {
        case 'session.update':
          return [{ ...msg, session: translateSession(session, msg.session || {}) }];
        case 'response.cancel': {
          // Barge-in: stop generation, then cut the assistant item at what the caller actually heard
          // so the model's memory matches the audio (Twilio's buffer is cleared by the caller of cancel).
          const out = [msg];
          const p = playedMs(session);
          if (p && p.played < p.sentMs) {
            out.push({
              type: 'conversation.item.truncate',
              item_id: session.playback.itemId,
              content_index: session.playback.contentIndex || 0,
              audio_end_ms: p.played,
            });
          }
          if (session) session.playback = null;
          return out;
        }
        default:
          return [msg];
      }
    },

    normalizeIncoming(session, event) {
      if (!event || typeof event !== 'object') return [event];
      switch (event.type) {
        case 'session.created':
        case 'session.updated': {
          const s = event.session || {};
          const voice = s.audio && s.audio.output && s.audio.output.voice;
          const v = voice && typeof voice === 'object' ? voice.id : voice;
          return [{ ...event, session: { ...s, voice: v || s.voice } }];
        }
        case 'response.output_audio.delta':
          if (session) session.providerAudioProduced = true;
          return [event];
        // Fragments, not cumulative text: the call flow uses the .completed transcript only.
        case 'conversation.item.input_audio_transcription.delta':
          return [];
        // Without a name the call flow cannot route it; response.output_item.done carries the full call.
        case 'response.function_call_arguments.done':
          return event.name ? [event] : [];
        case 'error': {
          const code = event.error && event.error.code;
          // response.cancel is sent defensively on barge-in; "nothing to cancel" is not an error for us.
          if (code === 'response_cancel_not_active') return [];
          return [event];
        }
        default:
          return [event];
      }
    },
  };
}

/** Tools are defined once (xAI/OpenAI function shape); keep only the fields the GA schema accepts. */
function toOpenAITool(t) {
  return { type: 'function', name: t.name, description: t.description, parameters: t.parameters };
}

module.exports = { createOpenAIProvider, OPENAI_VOICES, PCMU_BYTES_PER_MS };
