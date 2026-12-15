/**
 * Contract between a comment source and the quiz engine.
 *
 * To add a live source: extend ChatAdapter, and pass an instance in `adapters` to createApp().
 * The engine never learns which source an event came from beyond its `source` name.
 *
 * @typedef {object} ChatEvent
 * @property {string} source     Adapter name, e.g. "simulator"
 * @property {string} sessionId  Quiz session the comment belongs to
 * @property {string} eventId    Stable id from the source; a redelivery MUST carry the same id
 * @property {{id: string, name: string}} viewer  `id` must be stable for the same person
 * @property {string} text       Raw comment text
 *
 * The receive time is stamped by the server, never by the adapter. Call emit() synchronously,
 * in arrival order: the order of emit() calls is the order answers are judged in.
 */
export class ChatAdapter {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.onEvent = null;
  }

  /** Called once when the application starts. @param {(event: ChatEvent) => Promise<unknown>} onEvent */
  async start(onEvent) { this.onEvent = onEvent; }
  /** Called when the application stops. */
  async stop() {}
  /** A session went live (also called for live sessions after a restart): connect to its stream. */
  async openSession(_sessionId) {}
  /** A session finished: disconnect from its stream. */
  async closeSession(_sessionId) {}

  emit(sessionId, { eventId, viewer, text }) {
    return this.onEvent({ source: this.source, sessionId, eventId, viewer, text });
  }
}
