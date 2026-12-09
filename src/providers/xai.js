/**
 * xAI Grok Voice realtime provider.
 *
 * The bridge's call flow (server.js) speaks the xAI realtime dialect natively, so this adapter is
 * pass-through in both directions. It exists so the call flow can treat every provider the same way.
 */
'use strict';

const BUILT_IN_VOICES = ['ara', 'eve', 'rex', 'sal'];

/**
 * @param {{ apiKey?: string, model: string, voiceDefault: string, voices: () => string[] }} cfg
 */
function createXaiProvider(cfg) {
  const model = cfg.model || 'grok-voice-latest';
  return {
    id: 'xai',
    /** Log tag; kept as "grok" so existing log searches keep working. */
    tag: 'grok',
    label: 'xAI Grok Voice',
    configured: Boolean(cfg.apiKey),
    apiKey: cfg.apiKey || '',
    model,
    voiceDefault: cfg.voiceDefault,
    voices: cfg.voices,
    capabilities: { midCallVoiceSwitch: true },
    realtimeUrl(m) {
      return `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(m || model)}`;
    },
    headers(key) {
      return { Authorization: `Bearer ${key}` };
    },
    /** Outgoing client event (bridge dialect) -> list of provider events. */
    translateOutgoing(_session, msg) {
      return [msg];
    },
    /** Incoming provider event -> list of bridge-dialect events. */
    normalizeIncoming(_session, event) {
      return [event];
    },
  };
}

module.exports = { createXaiProvider, BUILT_IN_VOICES };
