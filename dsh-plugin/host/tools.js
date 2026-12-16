// The nineteen model-facing tools.
//
// Every tool returns a canonical `{ summary, state }` value: `summary` is the
// text the model reads, `state` is the whole panel view after the call (null
// when the call only reads). `output.presentationMeta` copies that view onto
// the persisted tool result, which is what the `waveInsight` projection folds —
// so the panel follows the tools without a second channel.
import path from 'node:path'
import { WaveInsightError, cancellationOf, waveError } from './errors.js'
import { META_KEY, META_VERSION, emptyView } from './projection.js'

/** Hard row cap for the panel; also the cap `add_signals` reports. */
export const ROW_LIMIT = 64
/** Signals shown automatically after a load, so the panel is never empty. */
const ROWS_ON_LOAD = 20
/** Value pairs rendered to the model per signal. */
const MODEL_CHANGES = 24
/** Upper bound on decoded changes per signal for one `get_changes` call. */
const CHANGE_CAP = 64
const FIND_LIMIT_DEFAULT = 50
const FIND_LIMIT_MAX = 200
const FIND_RENDER_MAX = 30
/** Bounds of the shared data queries (the MCP server's limits). */
const DATA_SIGNAL_LIMIT = 32
const DATA_TIME_LIMIT = 256
const EXTRACT_SIGNAL_LIMIT = 64
/** Value rows printed in one tool answer (the rest are summarised). */
const MODEL_VALUES = 64
const FORMATS = ['hex', 'uint', 'sint', 'oct', 'bin', 'ascii']
/** The only extensions the source-facing tools and the viewer may read. */
const SOURCE_EXTENSIONS = new Set(['.v', '.sv', '.vh', '.svh'])
/** Display formats `set_signal_style` can set on a wave row. */
const STYLE_FORMATS = new Set(['hex', 'dec', 'signed', 'oct', 'bin', 'ascii'])
const STYLE_FORMAT_ALIASES = { uint: 'dec', unsigned: 'dec', sint: 'signed', asc: 'ascii' }

/**
 * A display format name from a tool argument, normalized to the style names
 * shared with the viewer's `set_signal_style` command.
 * @param {unknown} value
 * @returns {string}
 */
function styleFormat(value) {
  if (typeof value !== 'string') {
    throw waveError('INVALID_ARGS', '"format" must be hex, dec, signed, oct, bin or ascii')
  }
  const raw = value.trim().toLowerCase()
  const normalized = STYLE_FORMAT_ALIASES[raw] ?? raw
  if (!STYLE_FORMATS.has(normalized)) {
    throw waveError('INVALID_ARGS', '"format" must be hex, dec, signed, oct, bin or ascii')
  }
  return normalized
}

/**
 * Parse `#RRGGBB`, `RRGGBB` or `#RGB` into the RGB triple the viewer uses.
 * @param {unknown} value
 * @returns {[number, number, number]}
 */
function styleColor(value) {
  if (typeof value !== 'string') {
    throw waveError('INVALID_ARGS', '"color" must be a hex colour like #ff6b8a')
  }
  const text = value.trim().replace(/^#/, '')
  const short = /^[0-9a-f]{3}$/i.test(text)
  const long = /^[0-9a-f]{6}$/i.test(text)
  if (!short && !long) {
    throw waveError('INVALID_ARGS', '"color" must be #RRGGBB (or #RGB)')
  }
  const full = short
    ? text
        .split('')
        .map((character) => character + character)
        .join('')
    : text
  return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16))
}

/** @param {number[]} color @returns {string} */
function formatColor(color) {
  return `#${color.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}
/** How long a load waits for the viewer backend before answering anyway. */
const VIEWER_WAIT_MS = 5_000
/** Hard cap on the modules one design answer lists. */
export const DESIGN_MODULE_LIMIT = 400

const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['summary', 'state'],
  properties: {
    summary: { type: 'string' },
    state: {},
    values: { type: 'array' },
  },
}

/**
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function requiredString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw waveError('INVALID_ARGS', `"${label}" must be a non-empty string`)
  }
  return value
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function requiredInt(value, label) {
  const number = typeof value === 'string' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    throw waveError('INVALID_ARGS', `"${label}" must be a finite number`)
  }
  return Math.trunc(number)
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {{ fallback: number, min: number, max: number }} limit
 * @returns {number}
 */
function boundedInt(value, label, limit) {
  if (value === undefined || value === null) return limit.fallback
  const number = requiredInt(value, label)
  if (number < limit.min || number > limit.max) {
    throw waveError('INVALID_ARGS', `"${label}" must be between ${limit.min} and ${limit.max}`)
  }
  return number
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string[]}
 */
function stringList(value, label) {
  if (!Array.isArray(value)) throw waveError('INVALID_ARGS', `"${label}" must be an array of paths`)
  /** @type {string[]} */
  const list = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw waveError('INVALID_ARGS', `"${label}" must contain non-empty strings`)
    }
    const trimmed = item.trim()
    if (!list.includes(trimmed)) list.push(trimmed)
  }
  if (list.length === 0) throw waveError('INVALID_ARGS', `"${label}" must contain at least one path`)
  return list
}

/**
 * A non-empty list of Verilog/SystemVerilog source files.
 * @param {unknown} value
 * @param {string} label
 * @returns {string[]}
 */
function sourceList(value, label) {
  const list = stringList(value, label)
  for (const item of list) {
    if (!SOURCE_EXTENSIONS.has(path.extname(item).toLowerCase())) {
      throw waveError('INVALID_ARGS', `"${label}" must contain Verilog/SystemVerilog files (.v, .sv, .vh, .svh)`)
    }
  }
  return list
}

/**
 * Resolve a model-supplied path against the session's working directory when it
 * is relative. An explicit absolute path is kept as given.
 * @param {string} value
 * @param {{ agent?: { session?: unknown } }} exec
 * @param {{ get?: (session: unknown) => string | undefined } | undefined} workingDirectory
 * @returns {string}
 */
function resolveInputPath(value, exec, workingDirectory) {
  const raw = value.trim()
  if (path.isAbsolute(raw)) return raw
  const session = exec?.agent?.session
  let base
  if (session && typeof workingDirectory?.get === 'function') {
    try {
      base = workingDirectory.get(session)
    } catch {
      base = undefined
    }
  }
  return base ? path.resolve(base, raw) : path.resolve(raw)
}

/**
 * Validate one display format, or leave it unset for the helper's default.
 * @param {unknown} value
 * @returns {string|undefined}
 */
function formatArg(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw waveError('INVALID_ARGS', `"format" must be one of ${FORMATS.join(', ')}`)
  }
  const format = value.trim().toLowerCase()
  if (!FORMATS.includes(format)) {
    throw waveError('INVALID_ARGS', `"format" must be one of ${FORMATS.join(', ')}`)
  }
  return format
}

/**
 * Resolve the dump a data tool reads: an explicit path, else the loaded dump.
 * @param {{ path?: unknown }} args
 * @param {ReturnType<typeof emptyView>} view
 * @param {any} exec
 * @param {{ get?: (session: unknown) => string | undefined } | undefined} workingDirectory
 * @returns {{ path: string, name: string }}
 */
function dataDump(args, view, exec, workingDirectory) {
  if (typeof args?.path === 'string' && args.path.trim().length > 0) {
    const resolved = resolveInputPath(args.path, exec, workingDirectory)
    return { path: resolved, name: path.basename(resolved) }
  }
  const dump = requireDump(view)
  return { path: dump.path, name: dump.name }
}

/**
 * A non-empty signal list within one query's cap.
 * @param {unknown} value
 * @param {string} label
 * @param {number} max
 * @returns {string[]}
 */
function boundedSignals(value, label, max) {
  const list = stringList(value, label)
  if (list.length > max) {
    throw waveError('INVALID_ARGS', `too many signals in one call: ${list.length} (limit ${max})`)
  }
  return list
}

/**
 * A non-empty list of time steps.
 * @param {unknown} value
 * @param {string} label
 * @returns {number[]}
 */
function timeList(value, label) {
  if (!Array.isArray(value)) throw waveError('INVALID_ARGS', `"${label}" must be an array of time steps`)
  if (value.length === 0) throw waveError('INVALID_ARGS', `"${label}" must contain at least one time step`)
  if (value.length > DATA_TIME_LIMIT) {
    throw waveError('INVALID_ARGS', `too many times in one call: ${value.length} (limit ${DATA_TIME_LIMIT})`)
  }
  return value.map((time) => requiredInt(time, label))
}

/**
 * The companion RTL next to a dump, never throwing.
 *
 * A load must not fail because a scan failed: no helper, a verbose filesystem,
 * or a canceled call all just mean "no sources".
 * @param {import('./bridge.js').Bridge} bridge
 * @param {string} path the dump
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<string[]>}
 */
async function companionSources(bridge, path, signal) {
  try {
    return await bridge.sources(path, { signal })
  } catch (error) {
    // Cancellation must stay a cancellation: swallowing it would let the load
    // finish in the per-session cache while the failed tool result is dropped
    // by the projection, leaving the panel and the tools on different dumps.
    if (signal?.aborted) throw cancellationOf(signal)
    if (error instanceof Error && error.name === 'AbortError') throw error
    return []
  }
}

/**
 * Turn the helper's "no companion RTL" answer into a NO_SOURCES error.
 *
 * Every other helper failure is a real failure and keeps its own code; this one
 * is an empty scan, which a model should read as "give me paths".
 * @template T
 * @param {() => Promise<T>} call
 * @returns {Promise<T>}
 */
async function requireSources(call) {
  try {
    return await call()
  } catch (error) {
    const text = String(error?.detail ?? error?.message ?? '')
    if (/no companion RTL next to/.test(text)) {
      throw waveError('NO_SOURCES', text, { cause: error instanceof Error ? error : undefined })
    }
    throw error
  }
}

/**
 * The sources a design tool should parse: an explicit `paths` list, the `dump`
 * argument, or the dump the panel already shows. The helper refuses an empty
 * request, so the error says which of the three to give.
 * @param {{ paths?: unknown, dump?: unknown }} args
 * @param {ReturnType<typeof emptyView>} view
 * @returns {{ paths?: string[], dump?: string }}
 */
function sourceRequest(args, view, exec, workingDirectory) {
  if (args?.paths !== undefined && args?.paths !== null) {
    return {
      paths: sourceList(args.paths, 'paths').map((item) => resolveInputPath(item, exec, workingDirectory)),
    }
  }
  if (typeof args?.dump === 'string' && args.dump.trim().length > 0) {
    return { dump: resolveInputPath(args.dump, exec, workingDirectory) }
  }
  const loaded = view?.dump?.path
  // A loaded dump with nothing beside it is still the right default: the helper
  // scans it and answers "no companion RTL" with the directories it tried, which
  // requireSources() turns into a NO_SOURCES error the model can act on.
  if (loaded) return { dump: loaded }
  throw waveError(
    'NO_SOURCES',
    'pass "paths" (.v/.sv files) or "dump" (a waveform to find its companion RTL next to), or load a waveform first',
  )
}
/** @param {ReturnType<typeof emptyView>} view */
function requireDump(view) {
  if (!view?.dump?.path) {
    throw waveError('NO_WAVEFORM', 'no waveform is loaded yet; call load_waveform with a .vcd, .fst, .ghw or .fsdb path first')
  }
  return view.dump
}

/** @param {number} value @param {{start:number,end:number}|null} range */
function clampTime(value, range) {
  if (!range) return value
  return Math.min(Math.max(value, range.start), range.end)
}

/** @param {Array<any>} values */
function renderValues(values) {
  // A plain path list (find_sources) is rendered one path per line; the change
  // values of get_changes carry the object shape.
  if (values.every((item) => typeof item === 'string')) return values.join('\n')
  return values
    .map((item) => {
      const pairs = item.changes.map((change) => `${change.time}=${change.value}`).join(' ')
      const head = item.before ? ` from ${item.before}` : ''
      const tail = item.capped
        ? ` … capped at ${item.returned}${item.nextStart != null ? `, continue at ${item.nextStart}` : ''}`
        : item.truncated
          ? ` … showing ${item.changes.length} of ${item.returned}`
          : ''
      return `${item.signal}:${head} ${pairs || '(no changes in range)'}${tail}`
    })
    .join('\n')
}

/**
 * Register one tool definition.
 * @param {{ name: string, description: string, parameters: object, run: (args: any, exec: any) => Promise<any> }} definition
 */
function defineTool({ name, description, parameters, run }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: String(value?.summary ?? '') }]
        if (typeof value?.text === 'string' && value.text.length > 0) {
          blocks.push({ type: 'text', text: value.text })
        } else if (Array.isArray(value?.values) && value.values.length > 0) {
          blocks.push({ type: 'text', text: renderValues(value.values) })
        }
        return blocks
      },
      presentationMeta: (_args, value) => ({
        // The viewer URL is Host-process local: it carries a per-process token
        // and a port that dies with this process, so it is never persisted. The
        // projection stamps the live URL when it folds or serves this event.
        [META_KEY]: {
          version: META_VERSION,
          state: value?.state ? { ...value.state, ui: { url: null, error: null } } : null,
        },
      }),
    },
    async execute(args, exec) {
      try {
        return await run(args ?? {}, exec)
      } catch (error) {
        // Cancellation keeps its own identity so the executor still records
        // ABORTED instead of a failed tool.
        if (exec?.signal?.aborted) throw cancellationOf(exec.signal)
        if (error instanceof Error && error.name === 'AbortError') throw error
        if (error instanceof WaveInsightError) throw error
        throw waveError('TOOL_FAILED', error instanceof Error ? error.message : String(error), { cause: error })
      }
    },
  }
}

/**
 * @param {{
 *   bridge: import('./bridge.js').Bridge,
 *   sessions: import('./sessions.js').SessionViews,
 *   daemon: import('./daemon.js').WebBackend,
 *   workingDirectory?: { get?: (session: unknown) => string | undefined },
 * }} deps
 */
export function createTools({ bridge, sessions, daemon, workingDirectory }) {
  return [
    defineTool({
      name: 'load_waveform',
      description:
        'Open a VCD, FST, GHW or FSDB dump with the native memory-mapped reader and show it in the Wave Insight side panel. Call this before any other waveform tool. Replaces any previously loaded dump and resets the shown rows and cursors. The companion RTL next to the dump (the SpinalHDL rtl/ layout) is opened in the source pane at the same time. A relative path resolves against the session working directory.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path of the waveform file (.vcd, .fst, .ghw or .fsdb). An FSDB trace is converted once and cached by the native reader.',
          },
        },
        required: ['path'],
      },
      run: async (args, exec) => {
        const target = resolveInputPath(requiredString(args.path, 'path'), exec, workingDirectory)
        const info = await bridge.open(target, { limit: ROWS_ON_LOAD, signal: exec.signal })
        // A loaded dump is the only signal that opens the panel, so give the
        // viewer a short chance to report its port before answering.
        await daemon.ready(VIEWER_WAIT_MS)
        const rows = info.signals.slice(0, ROWS_ON_LOAD)
        const range = info.timeRange
        const dump = {
          name: info.name || path.basename(target),
          path: info.path || target,
          format: info.format,
          timescale: info.timescale,
          timeRange: range ? { ...range } : null,
          signalCount: info.signalCount,
        }
        // The desktop build opens the RTL next to a dump automatically (the
        // SpinalHDL layout); without this the panel would show the wave and an
        // empty source pane while the design tools answer about a design the
        // user cannot see. Best effort: a scan that finds nothing, or fails,
        // must never fail the load.
        // The viewer's design database keeps the sources of earlier dumps: the
        // desktop build never clears them when a new dump is adopted, so the
        // durable list has to be a union rather than a reset. Otherwise a later
        // replay would forget files the viewer still shows.
        const previous = sessions.get(exec)
        const scanned = await companionSources(bridge, dump.path, exec.signal)
        const openSources = previous.sources ?? []
        const opened = scanned.filter((source) => !openSources.includes(source))
        const sources = [...openSources, ...opened]
        const state = sessions.update(exec, {
          dump,
          rows,
          styles: previous.styles ?? {},
          visible: range ? { ...range } : null,
          cursors: { one: null, two: null },
          sources,
          status: `loaded ${dump.name} (${info.format})`,
        })
        const count = `${info.signalCount} signal${info.signalCount === 1 ? '' : 's'}`
        const span = range ? `, range ${range.start}..${range.end}` : ', no time range reported'
        const cap = info.signalCount > rows.length ? `, showing the first ${rows.length}` : ''
        const rtl = opened.length > 0 ? ` ${opened.length} companion RTL source${opened.length === 1 ? '' : 's'} opened in the panel.` : ''
        return {
          summary: `${state.dump.name}: ${count}${cap}${span}. ${rows.length} row${rows.length === 1 ? '' : 's'} shown in the Wave Insight panel.${rtl}`,
          state,
        }
      },
    }),

    defineTool({
      name: 'find_signals',
      description: 'Search the loaded dump by signal name (case-insensitive) and return full hierarchical paths usable by add_signals and get_changes. `mode` is contains (the default), prefix or exact; `scope` restricts the search to one subtree, e.g. top.u_cpu.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'Part of the signal name, e.g. pc.' },
          mode: { type: 'string', enum: ['contains', 'prefix', 'exact'] },
          scope: { type: 'string', description: "Only signals under this scope path, e.g. 'top.u_cpu'." },
          limit: { type: 'number', description: `Maximum matches to return (default ${FIND_LIMIT_DEFAULT}, max ${FIND_LIMIT_MAX}).` },
        },
        required: ['query'],
      },
      run: async (args, exec) => {
        const dump = requireDump(sessions.get(exec))
        const query = requiredString(args.query, 'query')
        const limit = boundedInt(args.limit, 'limit', { fallback: FIND_LIMIT_DEFAULT, min: 1, max: FIND_LIMIT_MAX })
        const mode = typeof args.mode === 'string' && args.mode.length > 0 ? args.mode : 'contains'
        if (!['contains', 'prefix', 'exact'].includes(mode)) {
          throw waveError('INVALID_ARGS', '"mode" must be contains, prefix or exact')
        }
        const scope = typeof args.scope === 'string' && args.scope.trim().length > 0 ? args.scope.trim() : undefined
        const found = await bridge.find(dump.path, query, { limit, mode, scope, signal: exec.signal })
        if (found.total === 0) return { summary: `no signal name matches "${query}"`, state: null }
        const shown = found.matches.slice(0, FIND_RENDER_MAX)
        const list = shown
          .map((match) => (match.width === null ? match.path : `${match.path} (${match.width} bit)`))
          .join(', ')
        const more = found.total > shown.length ? ` … ${found.total - shown.length} more` : ''
        const capped = found.truncated ? ' (limit reached)' : ''
        return {
          summary: `${found.total} signal${found.total === 1 ? '' : 's'} match "${query}"${capped}: ${list}${more}`,
          state: null,
        }
      },
    }),

    defineTool({
      name: 'add_signals',
      description: `Add signal paths to the wave shown in the side panel. Deduplicates, validates every path, and keeps at most ${ROW_LIMIT} rows.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: {
            type: 'array',
            description: 'Full signal paths, e.g. top.pc.',
            items: { type: 'string' },
          },
        },
        required: ['signals'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const dump = requireDump(view)
        const wanted = stringList(args.signals, 'signals')
        const { known, unknown } = await bridge.validate(dump.path, wanted, { signal: exec.signal })
        const already = known.filter((name) => view.rows.includes(name))
        const fresh = known.filter((name) => !view.rows.includes(name))
        const room = Math.max(0, ROW_LIMIT - view.rows.length)
        const placed = fresh.slice(0, room)
        const dropped = fresh.length - placed.length
        const state = sessions.update(exec, {
          ...view,
          rows: [...view.rows, ...placed],
          status: placed.length > 0 ? `added ${placed.length} signal(s)` : view.status,
        })
        const parts = [`added ${placed.length} row${placed.length === 1 ? '' : 's'}`]
        if (already.length > 0) parts.push(`${already.length} already shown`)
        if (unknown.length > 0) parts.push(`unknown ${unknown.length}: ${unknown.slice(0, 10).join(', ')}${unknown.length > 10 ? ' …' : ''}`)
        if (dropped > 0) parts.push(`${dropped} dropped (${ROW_LIMIT}-row limit)`)
        return { summary: parts.join(', '), state }
      },
    }),

    defineTool({
      name: 'remove_signals',
      description: 'Remove rows from the wave shown in the side panel. Paths that are not shown are reported, not treated as errors.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: { type: 'array', items: { type: 'string' }, description: 'Signal paths to remove.' },
        },
        required: ['signals'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        requireDump(view)
        const wanted = stringList(args.signals, 'signals')
        const remove = new Set(wanted)
        const removed = view.rows.filter((row) => remove.has(row))
        const absent = wanted.filter((name) => !view.rows.includes(name))
        const state = sessions.update(exec, {
          ...view,
          rows: view.rows.filter((row) => !remove.has(row)),
          status: `removed ${removed.length} row(s)`,
        })
        const parts = [`removed ${removed.length} row${removed.length === 1 ? '' : 's'}`]
        if (absent.length > 0) parts.push(`not shown: ${absent.slice(0, 10).join(', ')}${absent.length > 10 ? ' …' : ''}`)
        return { summary: parts.join(', '), state }
      },
    }),

    defineTool({
      name: 'set_time_range',
      description: 'Zoom the side panel to a time window: the viewer redraws so [start, end] fills the waveform. Values are integers in dump time steps, swapped when reversed, and clamped to the dump range. This and zoom_to_cursors are the only tools that change the visible time window; set_cursors never zooms.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          start: { type: 'number', description: 'First time step to show.' },
          end: { type: 'number', description: 'Last time step to show.' },
        },
        required: ['start', 'end'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const dump = requireDump(view)
        let start = requiredInt(args.start, 'start')
        let end = requiredInt(args.end, 'end')
        if (start > end) [start, end] = [end, start]
        let clamped = false
        const full = dump.timeRange
        if (full) {
          const nextStart = clampTime(start, full)
          const nextEnd = Math.max(nextStart, clampTime(end, full))
          clamped = nextStart !== start || nextEnd !== end
          start = nextStart
          end = nextEnd
        }
        const state = sessions.update(exec, { ...view, visible: { start, end }, status: `range ${start}..${end}` })
        const span = full ? `; dump range ${full.start}..${full.end}` : '; the dump reports no range'
        return { summary: `showing ${start}..${end}${clamped ? ' (clamped)' : ''}${span}`, state }
      },
    }),

    defineTool({
      name: 'set_cursors',
      description: 'Place or clear the two time cursors in the side panel. Cursors are markers, not a zoom: each row shows its value at each cursor and the delta between them, but the visible window does not change. To zoom, call set_time_range, or zoom_to_cursors to fill the panel with the region between the cursors. Values are integer time steps and are clamped to the dump range.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          one: { type: 'number', description: 'Time step for cursor 1; omit to leave it unchanged.' },
          two: { type: 'number', description: 'Time step for cursor 2; omit to leave it unchanged.' },
          clear: { type: 'boolean', description: 'Clear both cursors when true.' },
        },
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const dump = requireDump(view)
        /** @type {{one:number|null,two:number|null}} */
        let cursors
        if (args.clear === true) {
          cursors = { one: null, two: null }
        } else {
          const one = args.one === undefined ? view.cursors.one : clampTime(requiredInt(args.one, 'one'), dump.timeRange)
          const two = args.two === undefined ? view.cursors.two : clampTime(requiredInt(args.two, 'two'), dump.timeRange)
          cursors = { one, two }
        }
        const state = sessions.update(exec, { ...view, cursors, status: `cursors ${cursors.one ?? '-'} / ${cursors.two ?? '-'}` })
        return { summary: `cursors ${cursors.one ?? '-'} / ${cursors.two ?? '-'}`, state }
      },
    }),

    defineTool({
      name: 'set_signal_style',
      description: 'Change how rows currently shown on the wave are displayed: their colour and/or number format. `signals` are full signal paths already on the wave; paths that are not on the wave are reported, not errors. `color` is a hex colour like #ff6b8a (or #f68). `format` is hex, dec (also uint), signed (also sint), oct, bin or ascii. Give color, format or both; an omitted field keeps its current value. Only the displayed wave is affected.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: {
            type: 'array',
            items: { type: 'string' },
            description: 'Signal paths already on the wave.',
          },
          color: { type: 'string', description: 'Hex colour: #RRGGBB, RRGGBB or #RGB.' },
          format: {
            type: 'string',
            enum: ['hex', 'dec', 'signed', 'oct', 'bin', 'ascii', 'uint', 'sint'],
            description: 'Display format for the listed rows.',
          },
        },
        required: ['signals'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        requireDump(view)
        const wanted = stringList(args.signals, 'signals')
        if (wanted.length > 200) {
          throw waveError('INVALID_ARGS', '"signals" may list at most 200 paths')
        }
        const hasColor = args.color !== undefined && args.color !== null
        const hasFormat = args.format !== undefined && args.format !== null
        if (!hasColor && !hasFormat) {
          throw waveError('INVALID_ARGS', 'give "color", "format", or both')
        }
        const color = hasColor ? styleColor(args.color) : undefined
        const format = hasFormat ? styleFormat(args.format) : undefined
        const shown = new Set(view.rows)
        const updated = wanted.filter((name) => shown.has(name))
        const notFound = wanted.filter((name) => !shown.has(name))
        /** @type {Record<string, any>} */
        const styles = { ...(view.styles ?? {}) }
        for (const name of updated) {
          styles[name] = {
            ...(styles[name] ?? {}),
            ...(color ? { color } : {}),
            ...(format ? { format } : {}),
          }
        }
        const state =
          updated.length > 0
            ? sessions.update(exec, {
                ...view,
                styles,
                status: `styled ${updated.length} signal(s)`,
              })
            : view
        const parts = []
        if (updated.length > 0) {
          const what = []
          if (color) what.push(`colour ${formatColor(color)}`)
          if (format) what.push(`format ${format}`)
          parts.push(`set ${what.join(' and ')} on ${updated.length} row${updated.length === 1 ? '' : 's'}`)
        } else {
          parts.push('no rows changed')
        }
        if (notFound.length > 0) {
          parts.push(`not shown: ${notFound.slice(0, 10).join(', ')}${notFound.length > 10 ? ' …' : ''}`)
        }
        return { summary: parts.join('; '), state }
      },
    }),

    defineTool({
      name: 'zoom_to_cursors',
      description: 'Zoom the side panel to the region between the two time cursors: the same visible-window change set_time_range makes, with the two cursor times as the bounds. Both cursors must already be set with set_cursors; a reversed pair is swapped. Cursors themselves never zoom.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      run: async (_args, exec) => {
        const view = sessions.get(exec)
        const dump = requireDump(view)
        const { one, two } = view.cursors
        if (one === null || two === null) {
          throw waveError('CURSORS_NOT_SET', 'both cursors must be set before zooming; call set_cursors with one and two first')
        }
        if (one === two) {
          throw waveError('EMPTY_CURSOR_RANGE', `both cursors are at ${one}; set two different times to define a region`)
        }
        const low = clampTime(Math.min(one, two), dump.timeRange)
        const high = clampTime(Math.max(one, two), dump.timeRange)
        if (low === high) {
          throw waveError('EMPTY_CURSOR_RANGE', `the cursor region is empty in this dump: both bounds clamp to ${low}`)
        }
        const state = sessions.update(exec, {
          ...view,
          visible: { start: low, end: high },
          status: `zoomed to ${low}..${high} (cursors)`,
        })
        return { summary: `zoomed to ${low}..${high} between the cursors`, state }
      },
    }),

    defineTool({
      name: 'get_changes',
      description: `Read value changes for signals in a time window. A reversed start/end pair is swapped. Returns up to ${MODEL_CHANGES} time/value pairs per signal to the model and adds the signals to the side panel. \"before\" is the value in effect at the window start; when a signal is capped, \"nextStart\" is where a follow-up range can continue.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: { type: 'array', items: { type: 'string' }, description: 'Signal paths to read.' },
          start: { type: 'number', description: 'First time step; defaults to the visible window start.' },
          end: { type: 'number', description: 'Last time step; defaults to the visible window end.' },
          max: { type: 'number', description: `Changes decoded per signal before the cap (default 32, max ${CHANGE_CAP}).` },
        },
        required: ['signals'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const dump = requireDump(view)
        const names = stringList(args.signals, 'signals')
        const window = view.visible ?? dump.timeRange
        let start = args.start === undefined ? (window?.start ?? 0) : requiredInt(args.start, 'start')
        let end = args.end === undefined ? (window?.end ?? start) : requiredInt(args.end, 'end')
        if (start > end) [start, end] = [end, start]
        const max = boundedInt(args.max, 'max', { fallback: 32, min: 1, max: CHANGE_CAP })
        const waves = await bridge.waves(dump.path, names, { start, end, max, signal: exec.signal })
        const values = names.map((name, index) => {
          const wave = waves[index]
          return {
            signal: name,
            before: wave.before,
            capped: wave.capped,
            nextStart: wave.nextStart,
            returned: wave.changes.length,
            truncated: wave.changes.length > MODEL_CHANGES,
            changes: wave.changes.slice(0, MODEL_CHANGES),
          }
        })
        const rows = [...view.rows]
        for (const name of names) {
          if (rows.length >= ROW_LIMIT) break
          if (!rows.includes(name)) rows.push(name)
        }
        const state = sessions.update(exec, { ...view, rows, status: `read ${start}..${end}` })
        const preview = values
          .map((item) => {
            const head = item.before ? ` from ${item.before}` : ''
            const next = item.nextStart != null ? `, continue at ${item.nextStart}` : ''
            return `${item.signal} ${item.returned}${item.capped ? '+' : ''} change(s)${head}${next}`
          })
          .join(', ')
        return { summary: `read ${start}..${end}: ${preview}`, state, values }
      },
    }),

    defineTool({
      name: 'get_values',
      description: 'Read the value of up to 32 signals at up to 256 times in one batch. Times are dump ticks; format is hex (default), uint, sint, oct, bin or ascii. Each answer reports the change time the value comes from and found: false when the signal had not changed yet. path defaults to the loaded dump; pass a waveform path to read another file. This is a read-only query and does not change the panel.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: { type: 'array', items: { type: 'string' }, description: 'Full signal paths from find_signals.' },
          times: { type: 'array', items: { type: 'number' }, description: 'Time steps (dump ticks) to read, up to 256.' },
          format: { type: 'string', enum: FORMATS },
          path: { type: 'string', description: 'Waveform file to read; defaults to the loaded dump. A relative path resolves against the session working directory.' },
        },
        required: ['signals', 'times'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const target = dataDump(args, view, exec, workingDirectory)
        const signals = boundedSignals(args.signals, 'signals', DATA_SIGNAL_LIMIT)
        const times = timeList(args.times, 'times')
        const format = formatArg(args.format)
        const result = await bridge.values(target.path, signals, times, { show: format, signal: exec.signal })
        const shown = result.values.slice(0, MODEL_VALUES)
        const lines = shown.map((entry) => {
          if (!entry.found) return `${entry.signal} @${entry.requestedTime}: not found`
          const since = entry.valueTime === entry.requestedTime ? '' : ` (from ${entry.valueTime})`
          return `${entry.signal} @${entry.requestedTime} = ${entry.value}${since}`
        })
        const more = result.values.length > shown.length ? `\n… ${result.values.length - shown.length} more value(s)` : ''
        const found = result.values.filter((entry) => entry.found).length
        return {
          summary: `${target.name}: ${found}/${result.values.length} value(s) found${format ? ` (${format})` : ''}`,
          text: `${lines.join('\n')}${more}`,
          state: null,
        }
      },
    }),

    defineTool({
      name: 'search_value',
      description: 'Walk one signal for a rendered value (plain text, or a 0x/0b/0o radix form). from is where the search starts (default 0); backwards searches the last matching change before it. The worst case is a full trace scan, so narrow it with a large from when possible. path defaults to the loaded dump.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signal: { type: 'string', description: 'Full signal path from find_signals.' },
          query: { type: 'string', description: "Value text, e.g. '1', '0xa', '0b1010'." },
          from: { type: 'number', description: 'Time step to start from (default 0).' },
          backwards: { type: 'boolean', description: 'Search the last match before from instead of the first after it.' },
          format: { type: 'string', enum: FORMATS },
          path: { type: 'string', description: 'Waveform file to read; defaults to the loaded dump. A relative path resolves against the session working directory.' },
        },
        required: ['signal', 'query'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const target = dataDump(args, view, exec, workingDirectory)
        const signal = requiredString(args.signal, 'signal')
        const query = requiredString(args.query, 'query')
        const from = args.from === undefined ? 0 : requiredInt(args.from, 'from')
        const result = await bridge.search(target.path, signal, query, {
          from,
          backwards: args.backwards === true,
          show: formatArg(args.format),
          signal: exec.signal,
        })
        const summary = result.found
          ? `${target.name}: ${result.signal} = ${result.value} at ${result.time}${result.backwards ? ' (last before)' : ''}`
          : `${target.name}: no value "${query}" ${result.backwards ? `before ${from}` : `from ${from}`} in ${signal}`
        return { summary, state: null }
      },
    }),

    defineTool({
      name: 'summarize_signals',
      description: 'One streaming pass over up to 32 signals: how many changes fall in the range, the first and last change times, and the values at the range start and end. Use it to decide whether reading or extracting the range is worth it. path defaults to the loaded dump.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: { type: 'array', items: { type: 'string' }, description: 'Full signal paths from find_signals.' },
          start: { type: 'number', description: 'First time step; defaults to the dump start.' },
          end: { type: 'number', description: 'Last time step; defaults to the dump end.' },
          format: { type: 'string', enum: FORMATS },
          path: { type: 'string', description: 'Waveform file to read; defaults to the loaded dump. A relative path resolves against the session working directory.' },
        },
        required: ['signals'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const target = dataDump(args, view, exec, workingDirectory)
        const signals = boundedSignals(args.signals, 'signals', DATA_SIGNAL_LIMIT)
        const result = await bridge.summarize(target.path, signals, {
          start: args.start === undefined ? undefined : requiredInt(args.start, 'start'),
          end: args.end === undefined ? undefined : requiredInt(args.end, 'end'),
          show: formatArg(args.format),
          signal: exec.signal,
        })
        const lines = result.signals.map((entry) => {
          const first = entry.firstValue == null ? '-' : entry.firstValue
          const last = entry.lastValue == null ? '-' : entry.lastValue
          return `${entry.signal}: ${entry.changes} change(s), ${first}@${entry.firstTime ?? '-'} .. ${last}@${entry.lastTime ?? '-'}`
        })
        const total = result.signals.reduce((sum, entry) => sum + entry.changes, 0)
        return {
          summary: `${target.name}: ${result.signals.length} signal(s) over ${result.start}..${result.end}, ${total} change(s)`,
          text: lines.join('\n'),
          state: null,
        }
      },
    }),

    defineTool({
      name: 'extract_changes',
      description: 'Stream a time range of up to 64 signals into a CSV file (long format: time,signal,value) and return its path, row/byte counts, a per-signal breakdown and a short preview. Row and byte budgets stop the extraction instead of materialising a history. path defaults to the loaded dump.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signals: { type: 'array', items: { type: 'string' }, description: 'Full signal paths from find_signals.' },
          start: { type: 'number', description: 'First time step; defaults to the dump start.' },
          end: { type: 'number', description: 'Last time step; defaults to the dump end.' },
          format: { type: 'string', enum: FORMATS },
          max_rows: { type: 'number', description: 'Stop after this many rows (default and cap in the helper).' },
          max_bytes: { type: 'number', description: 'Stop after this many bytes (default and cap in the helper).' },
          path: { type: 'string', description: 'Waveform file to read; defaults to the loaded dump. A relative path resolves against the session working directory.' },
        },
        required: ['signals'],
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        const target = dataDump(args, view, exec, workingDirectory)
        const signals = boundedSignals(args.signals, 'signals', EXTRACT_SIGNAL_LIMIT)
        const result = await bridge.extract(target.path, signals, {
          start: args.start === undefined ? undefined : requiredInt(args.start, 'start'),
          end: args.end === undefined ? undefined : requiredInt(args.end, 'end'),
          show: formatArg(args.format),
          maxRows: args.max_rows === undefined ? undefined : requiredInt(args.max_rows, 'max_rows'),
          maxBytes: args.max_bytes === undefined ? undefined : requiredInt(args.max_bytes, 'max_bytes'),
          signal: exec.signal,
        })
        const breakdown = result.signals.map((entry) => `${entry.signal} ${entry.rows} row(s)`).join(', ')
        const preview = result.preview.length > 0 ? `\nfirst rows:\n${result.preview.join('\n')}` : ''
        return {
          summary: `${target.name}: wrote ${result.rows} row(s) (${result.bytes} bytes) to ${result.outputPath}${result.truncated ? ' (truncated by a budget)' : ''}`,
          text: `range ${result.start}..${result.end}, format ${result.format}\n${breakdown}${preview}`,
          state: null,
        }
      },
    }),

    defineTool({
      name: 'list_waveform',
      description: 'Report the waveform shown in the side panel: dump, rows, visible range (the current zoom), the dump\'s full range, cursors and whether the embedded viewer is available.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      run: async (_args, exec) => {
        const view = sessions.get(exec)
        if (!view.dump) return { summary: emptyView().status, state: view }
        const range = view.visible ? `${view.visible.start}..${view.visible.end}` : 'not set'
        const full = view.dump.timeRange
          ? ` (dump ${view.dump.timeRange.start}..${view.dump.timeRange.end})`
          : ''
        const viewer = daemon.clientUrl ? 'viewer ready' : `viewer unavailable${daemon.error ? `: ${daemon.error}` : ''}`
        return {
          summary: `${view.dump.name} (${view.dump.format}), ${view.rows.length} row(s), range ${range}${full}, cursors ${view.cursors.one ?? '-'}/${view.cursors.two ?? '-'}, ${viewer}`,
          state: view,
        }
      },
    }),

    defineTool({
      name: 'find_sources',
      description:
        'List the Verilog/SystemVerilog sources a simulator wrote next to the loaded dump (the SpinalHDL rtl/ layout, plus generated/ and verilog/ aliases, looked for in the dump directory and the two above it). Returns absolute paths you can pass to the design tools.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            description:
              'Waveform file to look next to. Defaults to the dump the panel is showing. A relative path resolves against the session working directory.',
          },
        },
      },
      run: async (args, exec) => {
        let target
        if (typeof args.path === 'string' && args.path.trim().length > 0) {
          const resolved = resolveInputPath(args.path, exec, workingDirectory)
          target = { name: path.basename(resolved), path: resolved }
        } else {
          target = requireDump(sessions.get(exec))
        }
        const paths = await bridge.sources(target.path, { signal: exec.signal })
        if (paths.length === 0) {
          return {
            summary: `no companion RTL next to ${target.name}: looked for rtl/, generated/ or verilog/ beside it and in the two directories above`,
            state: null,
          }
        }
        const shown = paths.slice(0, 20)
        const more = paths.length > shown.length ? ` … ${paths.length - shown.length} more` : ''
        return {
          summary: `${paths.length} source${paths.length === 1 ? '' : 's'} next to ${target.name}: ${shown.join(', ')}${more}`.replace(/\s+/g, ' '),
          state: null,
          text: shown.join('\n'),
          values: paths,
        }
      },
    }),

    defineTool({
      name: 'list_modules',
      description:
        'Parse Verilog/SystemVerilog sources and report the module definitions: name, file and line, ports with their direction/kind/width, and the child instances. Use it to learn the design behind a waveform. Give `dump` to read the companion RTL next to the loaded dump, or `paths` for explicit files.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute or session-relative .v/.sv/.vh/.svh paths to parse. Omit to use `dump`.',
          },
          dump: {
            type: 'string',
            description: 'Waveform path whose companion RTL should be parsed. Defaults to the loaded dump.',
          },
          limit: { type: 'number', description: `Maximum modules to list (default ${DESIGN_MODULE_LIMIT}).` },
        },
      },
      run: async (args, exec) => {
        const request = sourceRequest(args, sessions.get(exec), exec, workingDirectory)
        const limit = boundedInt(args.limit, 'limit', { fallback: DESIGN_MODULE_LIMIT, min: 1, max: DESIGN_MODULE_LIMIT })
        const found = await requireSources(() => bridge.modules({ ...request, limit }, { signal: exec.signal }))
        if (found.modules.length === 0) {
          return { summary: `no modules in ${found.files.length} source file(s)`, state: null }
        }
        const shown = found.modules.slice(0, 20)
        const lines = shown.map((module) => {
          const ports = module.ports
            .map((port) => `${port.direction} ${port.kind}${port.width && port.width > 1 ? ` [${port.width - 1}:0]` : ''} ${port.name}`)
            .join(', ')
          const instances = module.instances.map((instance) => `${instance.module} ${instance.name}`).join(', ')
          return `${module.name} (${path.basename(module.file)}:${module.line})${ports ? ` — ports: ${ports}` : ''}${instances ? ` — instances: ${instances}` : ''}`
        })
        const more = found.modules.length > shown.length ? ` … ${found.modules.length - shown.length} more` : ''
        const cap = found.truncated ? ` (capped at ${limit})` : ''
        return {
          summary: `${found.moduleCount} module${found.moduleCount === 1 ? '' : 's'} in ${found.files.length} file(s)${cap}: ${lines.join(' | ')}${more}`,
          state: null,
        }
      },
    }),

    defineTool({
      name: 'find_declaration',
      description:
        'Locate a hierarchical signal in the parsed sources: the file and line of its declaration, its module/instance, its kind and width, and every place that drives or reads it. Give `dump` to parse the companion RTL next to the loaded dump, or `paths` for explicit files; `top` names the module to elaborate.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          signal: { type: 'string', description: 'Hierarchical signal path, e.g. top.u_cpu.pc.' },
          top: { type: 'string', description: 'Module to elaborate as the design root. Omit when the sources define exactly one module.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Absolute or session-relative .v/.sv/.vh/.svh paths to parse. Omit to use `dump`.' },
          dump: { type: 'string', description: 'Waveform path whose companion RTL should be parsed. Defaults to the loaded dump.' },
        },
        required: ['signal'],
      },
      run: async (args, exec) => {
        const signal = requiredString(args.signal, 'signal')
        const request = sourceRequest(args, sessions.get(exec), exec, workingDirectory)
        const top = typeof args.top === 'string' && args.top.trim().length > 0 ? args.top.trim() : undefined
        const found = await requireSources(() => bridge.declare({ ...request, ...(top ? { top } : {}), signal }, { signal: exec.signal }))
        if (!found.declared) {
          return {
            summary: `${signal} is not in the design elaborated as ${found.top || '(no top)'}${found.diagnostics.length > 0 ? `; ${found.diagnostics.length} diagnostic(s) explain what could not be resolved` : ''}`,
            state: null,
          }
        }
        const parts = [`${signal} is declared at ${found.location}`]
        const shape = [found.direction, found.kind].filter(Boolean).join(' ')
        parts.push(`${shape}${found.width && found.width > 1 ? ` [${found.width - 1}:0]` : ''} in ${found.module} (${found.instance})`)
        if (found.drivers.length > 0) parts.push(`driven at ${found.drivers.slice(0, 5).map((ref) => ref.location).join(', ')}`)
        if (found.loads.length > 0) parts.push(`loaded at ${found.loads.slice(0, 5).map((ref) => ref.location).join(', ')}`)
        return { summary: parts.join('; '), state: null }
      },
    }),

    defineTool({
      name: 'get_diagnostics',
      description:
        'Report what the parser and the elaborator could not resolve for a set of Verilog/SystemVerilog sources: syntax problems, unsupported constructs, unresolved modules and names. Give `dump` to read the companion RTL next to the loaded dump, or `paths` for explicit files.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paths: { type: 'array', items: { type: 'string' }, description: 'Absolute or session-relative .v/.sv/.vh/.svh paths to parse. Omit to use `dump`.' },
          dump: { type: 'string', description: 'Waveform path whose companion RTL should be parsed. Defaults to the loaded dump.' },
          top: { type: 'string', description: 'Module to elaborate, whose unresolved names are reported too.' },
        },
      },
      run: async (args, exec) => {
        const request = sourceRequest(args, sessions.get(exec), exec, workingDirectory)
        const top = typeof args.top === 'string' && args.top.trim().length > 0 ? args.top.trim() : undefined
        const found = await requireSources(() => bridge.diagnostics({ ...request, ...(top ? { top } : {}) }, { signal: exec.signal }))
        if (found.count === 0) {
          return { summary: `no diagnostics: ${found.modules} module(s) parsed cleanly${found.top ? ` and ${found.top} elaborated` : ''}`, state: null }
        }
        const shown = found.diagnostics.slice(0, 10)
        const lines = shown.map((entry) => `${entry.location ? `${entry.location} ` : ''}${entry.severity} ${entry.kind}: ${entry.message}`)
        const more = found.count > shown.length ? ` … ${found.count - shown.length} more` : ''
        return {
          summary: `${found.count} diagnostic${found.count === 1 ? '' : 's'}${found.truncated ? ' (capped)' : ''}: ${lines.join(' | ')}${more}`,
          state: null,
        }
      },
    }),
    defineTool({
      name: 'load_sources',
      description:
        'Open Verilog/SystemVerilog files in the side panel\'s source pane, so the panel shows the same design the design tools read. Give `paths` for explicit files, or nothing to open the companion RTL next to the loaded dump. Files already open are kept; the panel re-reads them on every replay.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Absolute or session-relative .v/.sv/.vh/.svh paths to open. Omit to use the companion RTL next to the loaded dump.',
          },
        },
      },
      run: async (args, exec) => {
        const view = sessions.get(exec)
        /** @type {string[]} */
        let wanted
        if (args.paths !== undefined && args.paths !== null) {
          wanted = sourceList(args.paths, 'paths').map((item) => resolveInputPath(item, exec, workingDirectory))
        } else {
          const dump = requireDump(view)
          wanted = await bridge.sources(dump.path, { signal: exec.signal })
          if (wanted.length === 0) {
            return {
              summary: `no companion RTL next to ${dump.name}: looked for rtl/, generated/ or verilog/ beside it and in the two directories above`,
              state: null,
            }
          }
        }
        // Opening a source is the panel's job: the view carries the list and
        // the client replays it into the iframe, which reads the text through
        // the backend. Re-opening a file is harmless.
        const already = view.sources ?? []
        const added = wanted.filter((source) => !already.includes(source))
        const state = sessions.update(exec, { ...view, sources: [...already, ...added] })
        const parts = [`opened ${added.length} source${added.length === 1 ? '' : 's'}`]
        if (wanted.length > added.length) parts.push(`${wanted.length - added.length} already open`)
        const shown = added.slice(0, 5)
        if (shown.length > 0) parts.push(shown.map((source) => path.basename(source)).join(', '))
        return { summary: parts.join(', '), state }
      },
    }),  ]
}
