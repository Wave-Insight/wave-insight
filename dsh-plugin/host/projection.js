// The `waveInsight` session projection.
//
// Tools attach the whole view to their result meta; this fold turns the last
// non-failed one into the state the Client panel reads. State is a pure
// function of the session log and never carries Host-local values. The viewer
// URL belongs to the running Host process, so it is injected only into the
// client view (`wire.view`) at read time: it is not written by tool results,
// not stored in projection checkpoints, and a resumed session therefore never
// iframes a port from a previous DSH run.
import { checkRange, createSchema, isInteger, isRecord, isStringOrNull } from './schema.js'

export const PROJECTION_KEY = 'waveInsight'

/**
 * Version of the tool-result meta payload. Bumped when the view shape changes
 * in a way an older Host could misread.
 */
export const META_VERSION = 1

/** Key under `tool/result.data.meta` and `tool/ptc-dispatch.data.meta`. */
export const META_KEY = PROJECTION_KEY

/** Bump when the state fields or fold semantics change (checkpoint invalidation). */
export const STATE_VERSION = 7

/** Display formats `set_signal_style` may set on a row. */
const STYLE_FORMATS = new Set(['hex', 'dec', 'signed', 'oct', 'bin', 'ascii'])

/** @param {unknown} value @returns {string | null} */
function checkStyles(value) {
  if (value === undefined) return null
  if (!isRecord(value)) return 'styles must be an object'
  for (const [path, style] of Object.entries(value)) {
    if (!isRecord(style)) return `styles.${path} must be an object`
    if (style.color !== undefined) {
      const color = style.color
      if (
        !Array.isArray(color) ||
        color.length !== 3 ||
        color.some((channel) => !isInteger(channel) || channel < 0 || channel > 255)
      ) {
        return `styles.${path}.color must be three bytes`
      }
    }
    if (style.format !== undefined && !STYLE_FORMATS.has(style.format)) {
      return `styles.${path}.format is not a known display format`
    }
    if (style.color === undefined && style.format === undefined) {
      return `styles.${path} must set color, format or both`
    }
  }
  return null
}

/** @param {unknown} value @returns {string | null} */
function checkDump(value) {
  if (value === null) return null
  if (!isRecord(value)) return 'dump must be an object or null'
  for (const field of ['name', 'path', 'format']) {
    if (typeof value[field] !== 'string') return `dump.${field} must be a string`
  }
  if (!isStringOrNull(value.timescale)) return 'dump.timescale must be a string or null'
  if (!isInteger(value.signalCount) || value.signalCount < 0) return 'dump.signalCount must be a non-negative integer'
  return checkRange(value.timeRange === undefined ? null : value.timeRange)
}

/** @param {unknown} value @returns {string | null} */
function checkView(value) {
  if (!isRecord(value)) return 'the view must be an object'
  const dump = checkDump(value.dump === undefined ? null : value.dump)
  if (dump) return dump
  if (!Array.isArray(value.rows) || value.rows.some((row) => typeof row !== 'string')) {
    return 'rows must be an array of strings'
  }
  const styles = checkStyles(value.styles)
  if (styles) return styles
  const visible = checkRange(value.visible === undefined ? null : value.visible)
  if (visible) return visible
  if (!isRecord(value.cursors)) return 'cursors must be an object'
  for (const cursor of ['one', 'two']) {
    if (!isInteger(value.cursors[cursor]) && value.cursors[cursor] !== null) return `cursors.${cursor} must be an integer or null`
  }
  if (!Array.isArray(value.sources) || value.sources.some((source) => typeof source !== 'string')) {
    return 'sources must be an array of file paths'
  }
  if (typeof value.status !== 'string') return 'status must be a string'
  if (!isRecord(value.ui)) return 'ui must be an object'
  for (const field of ['url', 'error']) {
    if (!isStringOrNull(value.ui[field])) return `ui.${field} must be a string or null`
  }
  return null
}

export const viewSchema = createSchema('waveInsight view', checkView)

/** State of a session that has not loaded a waveform yet. */
export function emptyView() {
  return {
    dump: null,
    rows: [],
    // Per-path colour/format settings set through the AI tool. A path absent
    // here keeps whatever the viewer already shows (its own row preferences);
    // the map is keyed by the full signal path, like the viewer's.
    styles: {},
    visible: null,
    cursors: { one: null, two: null },
    // The sources the panel's design database has open. They are part of the
    // durable view because the viewer is told to open them from here: a resumed
    // session has to replay the same files, or the panel's source pane is empty
    // while the design tools still answer about them.
    sources: [],
    status: 'No waveform is loaded. Call load_waveform with a .vcd, .fst, .ghw or .fsdb path.',
    ui: { url: null, error: null },
  }
}

/**
 * Whether two views are equal in everything the panel renders. The registry
 * publishes only when the folded state reference changes, so an unchanged tool
 * result must return the previous reference.
 * @param {ReturnType<typeof emptyView>} left
 * @param {ReturnType<typeof emptyView>} right
 */
export function sameView(left, right) {
  if (left === right) return true
  if (!left || !right) return false
  if (left.status !== right.status) return false
  if (left.ui?.url !== right.ui?.url || left.ui?.error !== right.ui?.error) return false
  if (!sameDump(left.dump, right.dump)) return false
  if (!sameRange(left.visible, right.visible)) return false
  if ((left.cursors?.one ?? null) !== (right.cursors?.one ?? null)) return false
  if ((left.cursors?.two ?? null) !== (right.cursors?.two ?? null)) return false
  const leftRows = left.rows ?? []
  const rightRows = right.rows ?? []
  if (leftRows.length !== rightRows.length) return false
  if (!leftRows.every((row, index) => row === rightRows[index])) return false
  if (!sameStyles(left.styles, right.styles)) return false
  const leftSources = left.sources ?? []
  const rightSources = right.sources ?? []
  if (leftSources.length !== rightSources.length) return false
  return leftSources.every((source, index) => source === rightSources[index])
}

function sameDump(left, right) {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.name === right.name &&
    left.path === right.path &&
    left.format === right.format &&
    (left.timescale ?? null) === (right.timescale ?? null) &&
    (left.signalCount ?? 0) === (right.signalCount ?? 0) &&
    sameRange(left.timeRange, right.timeRange)
  )
}

/** @param {Record<string, any> | undefined} left @param {Record<string, any> | undefined} right */
function sameStyles(left, right) {
  const a = left ?? {}
  const b = right ?? {}
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => {
    const x = a[key]
    const y = b[key]
    if (!x || !y) return x === y
    if ((x.format ?? null) !== (y.format ?? null)) return false
    const xColor = x.color ?? null
    const yColor = y.color ?? null
    if ((xColor === null) !== (yColor === null)) return false
    return xColor === null || (xColor[0] === yColor[0] && xColor[1] === yColor[1] && xColor[2] === yColor[2])
  })
}

function sameRange(left, right) {
  if (left === right) return true
  if (!left || !right) return false
  return left.start === right.start && left.end === right.end
}

/**
 * Normalize whatever `register()` handed back into a reader the session cache
 * can call: `reader.stateOf(session)`.
 *
 * The registry changed shape inside the range this plugin supports. 0.2.2 hands
 * back an awaitable handle whose `stateOf(session)` reads this unit; 0.2.1 hands
 * back the Cordis effect disposer, and the value has to be read back through
 * `registry.stateOf(session, key)` — which takes the key, not just the session.
 * Reading `stateOf` off the 0.2.1 value throws a TypeError, and a caller that
 * swallows it turns a permanent wiring bug into "this session has no dump".
 *
 * @param {unknown} registration what `ctx.sessionProjections.register()` resolved to
 * @param {{ stateOf?: (session: unknown, key: string) => unknown } | null | undefined} registry
 * @returns {{ stateOf: (session: unknown) => any } | null}
 */
export function projectionReader(registration, registry) {
  const handle = /** @type {{ stateOf?: unknown } | null | undefined} */ (registration)
  if (typeof handle?.stateOf === 'function') {
    return { stateOf: (session) => /** @type {any} */ (handle).stateOf(session) }
  }
  if (typeof registry?.stateOf === 'function') {
    return { stateOf: (session) => registry.stateOf(session, PROJECTION_KEY) }
  }
  return null
}

/**
 * Build the projection definition.
 * @param {{ live: () => { url: string | null, error: string | null } }} options
 */
export function createProjection({ live }) {
  // The client view is cached by state and live-viewer identity so repeated
  // snapshots of an unchanged session return the same reference, as the
  // projection registry expects.
  let cachedState = null
  let cachedUrl = null
  let cachedError = null
  let cachedView = null

  /** @param {ReturnType<typeof emptyView>} state */
  function clientView(state) {
    const viewer = live()
    if (
      cachedView &&
      state === cachedState &&
      viewer.url === cachedUrl &&
      viewer.error === cachedError
    ) {
      return cachedView
    }
    cachedState = state
    cachedUrl = viewer.url
    cachedError = viewer.error
    cachedView = { ...state, ui: { url: viewer.url, error: viewer.error } }
    return cachedView
  }

  return {
    key: PROJECTION_KEY,
    stateSchema: viewSchema,
    stateVersion: STATE_VERSION,
    // State is durable and log-derived: never stamp the Host-local viewer URL
    // into it. The client view adds the current URL when it is read.
    init: () => emptyView(),
    /**
     * @param {ReturnType<typeof emptyView>} state
     * @param {{ type: string, seq?: number, data?: any }} event
     */
    apply: (state, event) => {
      const data = event.data
      /** @type {boolean} */
      let failed
      /** @type {unknown} */
      let meta
      if (event.type === 'tool/result') {
        failed = data?.message?.isError === true
        meta = data?.meta
      } else if (event.type === 'tool/ptc-dispatch') {
        // A sub-call inside `run_code` carries the same vocabulary directly on
        // the event data instead of nesting it under `message`.
        failed = data?.isError === true
        meta = data?.meta
      } else {
        return state
      }
      if (failed) return state
      const payload = meta?.[META_KEY]
      if (!payload || payload.version !== META_VERSION || !payload.state) return state
      // The log payload is durable; any viewer fields an older payload might
      // carry are stripped here so the state stays checkpointable and clean.
      const next = { ...emptyView(), ...payload.state, ui: { url: null, error: null } }
      return sameView(next, state) ? state : next
    },
    wire: {
      viewSchema,
      view: clientView,
      // A per-session waveform view is not a list-row summary.
      summary: false,
    },
  }
}
