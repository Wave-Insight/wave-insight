// Per-session working view.
//
// The durable truth is the session log (folded into the `waveInsight`
// projection); this map is only the latest decoded snapshot, so a tool call
// does not fold the log again. It is rebuilt from the projection when a session
// first touches a tool after a Host restart, and dropped when the session is
// disposed.
import { emptyView } from './projection.js'
import { waveError } from './errors.js'

/** @type {Set<string>} */
const warned = new Set()

/**
 * Warn about a wiring failure once per process. The restore path runs on every
 * tool call of every session, so an unconditional warning would bury the log.
 * @param {string} message
 */
function warnOnce(message) {
  if (warned.has(message)) return
  warned.add(message)
  console.warn(message)
}

/** Copy the parts of a view that a tool may replace later; never alias the projection value. */
function cloneView(view) {
  return {
    dump: view.dump ? { ...view.dump, timeRange: view.dump.timeRange ? { ...view.dump.timeRange } : null } : null,
    rows: [...(view.rows ?? [])],
    styles: structuredClone(view.styles ?? {}),
    visible: view.visible ? { ...view.visible } : null,
    cursors: { one: view.cursors?.one ?? null, two: view.cursors?.two ?? null },
    sources: [...(view.sources ?? [])],
    status: view.status ?? emptyView().status,
    // The viewer URL belongs to the running Host process and is not part of
    // durable state; the projection's client view stamps the live one.
    ui: { url: null, error: null },
  }
}

export class SessionViews {
  /** @type {Map<string, ReturnType<typeof emptyView>>} */
  #cache = new Map()

  /**
   * @param {{ projection: { stateOf: (session: unknown) => any } | null }} options
   * The projection is a reader built by `projectionReader()`: whatever the
   * registry's `register()` resolved to, normalized to `stateOf(session)`.
   */
  constructor(options) {
    this.projection = options.projection
  }

  get size() {
    return this.#cache.size
  }

  /**
   * The executing session's key. Tool calls always carry an Agent bound to a
   * Session; an agentless call is a wiring mistake rather than a reason to
   * share one view across every session.
   * @param {{ agent?: { id?: unknown, session?: { id?: unknown } } }} exec
   * @returns {string}
   */
  keyOf(exec) {
    const sessionId = exec?.agent?.session?.id
    if (sessionId !== undefined && sessionId !== null) return String(sessionId)
    const agentId = exec?.agent?.id
    if (agentId !== undefined && agentId !== null) return `agent:${String(agentId)}`
    throw waveError('NO_SESSION', 'this tool needs an agent session; nothing was dispatched to the waveform viewer')
  }

  /**
   * Current view for a session, restored from the projection on first use.
   * @param {{ agent?: any }} exec
   */
  get(exec) {
    const key = this.keyOf(exec)
    const cached = this.#cache.get(key)
    if (cached) return cached
    const restored = this.#restore(exec) ?? emptyView()
    this.#cache.set(key, restored)
    return restored
  }

  /**
   * Replace the session's view with the next state a tool computed.
   * @param {{ agent?: any }} exec
   * @param {ReturnType<typeof emptyView>} next
   */
  update(exec, next) {
    const key = this.keyOf(exec)
    const state = { ...emptyView(), ...next, ui: { url: null, error: null } }
    this.#cache.set(key, state)
    return state
  }

  /** @param {string} sessionId */
  evict(sessionId) {
    this.#cache.delete(String(sessionId))
  }

  clear() {
    this.#cache.clear()
  }

  /**
   * The durable view this session's log folded to, or null when it never
   * loaded a dump.
   *
   * A projection the wiring could not build is a permanent condition, not a
   * transient one: saying so once is what keeps "the tools cannot see the dump
   * the panel is showing" from being rediscovered by every resumed session.
   * @param {{ agent?: any }} exec
   */
  #restore(exec) {
    const session = exec?.agent?.session
    if (!session) return null
    if (typeof this.projection?.stateOf !== 'function') {
      warnOnce(
        'wave-insight: no session projection reader, so a resumed session starts with an empty view and the tools answer NO_WAVEFORM until load_waveform runs again',
      )
      return null
    }
    const durable = this.projection.stateOf(session)
    if (!durable?.dump?.path) return null
    return cloneView(durable)
  }
}
