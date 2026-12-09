/**
 * Speech-to-speech provider registry.
 *
 * A provider is an object with:
 *   id, tag, label, configured, apiKey, model, voiceDefault, voices(), capabilities.midCallVoiceSwitch
 *   realtimeUrl(model)            -> wss URL to connect to
 *   headers(apiKey)               -> socket headers
 *   translateOutgoing(session, m) -> provider client events for one bridge-dialect event
 *   normalizeIncoming(session, e) -> bridge-dialect events for one provider server event
 *
 * The bridge dialect is the xAI realtime event set (session.update with flat voice/turn_detection,
 * response.output_audio.delta, conversation.item.create, ...). To add a provider, write an adapter that
 * maps to and from it and register it here.
 */
'use strict';

const { createXaiProvider } = require('./xai');
const { createOpenAIProvider, OPENAI_VOICES } = require('./openai');

const PROVIDER_IDS = ['xai', 'openai'];

/**
 * @param {{ defaultId?: string, xai: object, openai: object }} cfg
 */
function createProviderRegistry(cfg) {
  const providers = {
    xai: createXaiProvider(cfg.xai),
    openai: createOpenAIProvider(cfg.openai),
  };
  const requested = String(cfg.defaultId || 'xai').trim().toLowerCase();
  const defaultId = PROVIDER_IDS.includes(requested) ? requested : 'xai';
  return {
    providers,
    defaultId,
    requestedDefaultInvalid: !PROVIDER_IDS.includes(requested),
    ids: PROVIDER_IDS.slice(),
    get(id) {
      return providers[id] || providers[defaultId];
    },
    has(id) {
      return Object.prototype.hasOwnProperty.call(providers, id);
    },
  };
}

module.exports = { createProviderRegistry, PROVIDER_IDS, OPENAI_VOICES };
