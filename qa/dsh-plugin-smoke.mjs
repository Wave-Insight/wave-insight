// Host-half test suite. Runs without DSH: it supplies a fake Cordis context and
// a real in-memory projection, then drives the registered tools against the
// repository fixtures and the bundled native helper.
//
//   node qa/dsh-plugin-smoke.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as plugin from '../dsh-plugin/index.js'
import { PLATFORMS, bundledNames, resolveAssets } from '../dsh-plugin/host/assets.js'
import { viewSchema } from '../dsh-plugin/host/projection.js'
import { WebBackend, scanListening } from '../dsh-plugin/host/daemon.js'
import { createTools } from '../dsh-plugin/host/tools.js'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const dump = path.join(root, 'qa', 'fixtures', 'wave.vcd')

test('manifests are BOM-free and parse', () => {
  // A UTF-8 BOM makes the plugin manager report `Unexpected token` and drop the
  // bundle from the composition, so guard the files an editor or PowerShell
  // rewrite is most likely to save with one.
  for (const file of ['package.json', 'locale/en.json', 'locale/zh.json', 'cordis.patch.yml']) {
    const bytes = fs.readFileSync(path.join(root, 'dsh-plugin', file))
    assert.notEqual(bytes[0], 0xef, `${file} must not start with a UTF-8 BOM`)
    if (file.endsWith('.json')) JSON.parse(bytes.toString('utf8'))
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dsh-plugin', 'package.json'), 'utf8'))
  assert.ok(manifest.dsh?.bundle?.patch, 'the bundle patch is declared')
  assert.ok(manifest.dsh?.client, 'the client half is declared')
  assert.equal(manifest.exports['./client'], './client.js')
  assert.ok(manifest.files.includes('host/**/*'), 'the host modules ship')
  assert.match(
    fs.readFileSync(path.join(root, 'dsh-plugin', 'cordis.patch.yml'), 'utf8'),
    /id:\s*wave-insight-dsh/,
    'the row inserts the plugin',
  )

  // The package name is load-bearing: the loader resolves the row by it and the
  // browser half registers under it, so a rename that misses one of the two
  // installs a bundle whose row never resolves.
  const quoted = manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(
    fs.readFileSync(path.join(root, 'dsh-plugin', 'cordis.patch.yml'), 'utf8'),
    new RegExp(`name:\\s*'${quoted}'`),
    'the row is named after the package',
  )
  assert.ok(
    fs.readFileSync(path.join(root, 'dsh-plugin', 'client.js'), 'utf8').includes(`id: '${manifest.name}'`),
    'the client half registers under the package name',
  )
  const index = fs.readFileSync(path.join(root, 'dsh-plugin', 'ui', 'index.html'))
  assert.notEqual(index[0], 0xef, 'ui/index.html must not start with a BOM')
  assert.match(index.toString('utf8', 0, 40), /^<!DOCTYPE html>/i)
})

test('the packaged binaries and the platform matrix are the same list', () => {
  // Nothing under bin/ is committed, so the only thing keeping a released
  // tarball whole is that package.json "files" names exactly the rows of
  // PLATFORMS — a row nobody lists ships no binary, and a listed file nobody
  // builds ships nothing at all.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dsh-plugin', 'package.json'), 'utf8'))
  const declared = manifest.files
    .filter((entry) => entry.startsWith('bin/'))
    .map((entry) => entry.slice('bin/'.length))
  assert.deepEqual([...declared].sort(), [...bundledNames()].sort(), 'files lists every bundled binary, and only those')

  // A released Linux pair is static musl, not a glibc build tied to whichever
  // distribution released it; the matrix and the workflow row have to agree.
  assert.equal(PLATFORMS['linux/x64'].triple, 'x86_64-unknown-linux-musl', 'linux/x64 builds the static musl target')
  assert.match(
    fs.readFileSync(path.join(root, '.github', 'workflows', 'dsh-plugin-binaries.yml'), 'utf8'),
    /target: x86_64-unknown-linux-musl/,
    'the binaries workflow builds the musl target the matrix names',
  )

  const rustArch = { x64: 'x86_64', arm64: 'aarch64' }
  const rustOs = { win32: 'windows', linux: 'linux', darwin: 'darwin' }
  for (const [key, row] of Object.entries(PLATFORMS)) {
    const [platform, arch] = key.split('/')
    assert.ok(row.triple.includes(rustOs[platform]), `${key} builds a ${platform} target (got ${row.triple})`)
    assert.ok(row.triple.startsWith(rustArch[arch]), `${key} builds its own architecture (got ${row.triple})`)
    const stem = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform
    assert.match(row.helper, new RegExp(`^dsh-bridge-${stem}-${arch}(\\.exe)?$`), `${key} helper carries its platform`)
    assert.match(row.backend, new RegExp(`^wave-insight-web-backend-${stem}-${arch}(\\.exe)?$`), `${key} backend carries its platform`)
  }
})

/**
 * A Cordis-shaped context with one real `waveInsight` projection that can be
 * folded directly, so the tests cover the fold, the restore and the tool
 * results together.
 *
 * `legacyRegister` models the 0.2.1 desktop, whose `register()` returns the
 * Cordis effect disposer instead of an awaitable handle: the only reader there
 * is `registry.stateOf(session, key)`, and reading `stateOf` off the returned
 * value throws. Both shapes have to restore a resumed session.
 */
function createHarness({ legacyRegister = false } = {}) {
  const tools = []
  const effects = []
  const promptSections = []
  const disposed = []
  /** Every `(session, key)` the registry was asked for. */
  const registryReads = []
  /** @type {Map<string, { definition: any, states: Map<string, any> }>} */
  const units = new Map()

  /** Read a unit's current state, materializing it like the registry's cellFor. */
  function readUnit(key, session) {
    const unit = units.get(key)
    if (!unit) return undefined
    const id = String(session?.id ?? 'unknown')
    if (!unit.states.has(id)) unit.states.set(id, unit.definition.init(session?.header ?? {}, 0))
    return unit.states.get(id)
  }

  const handle = {
    stateOf(session) {
      return readUnit('waveInsight', session)
    },
    /** The client-facing projection view (where the live viewer URL lives). */
    viewOf(session) {
      const unit = units.get('waveInsight')
      return unit.definition.wire.view(readUnit('waveInsight', session))
    },
    fold(id, event) {
      const unit = units.get('waveInsight')
      const current = unit.states.get(id) ?? unit.definition.init({}, 0)
      const next = unit.definition.apply(current, event)
      unit.states.set(id, next)
      return next
    },
  }

  const ctx = {
    effect(execute, label) {
      const dispose = execute()
      effects.push({ label, dispose })
      return () => {}
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    sessionProjections: {
      async register(definition) {
        units.set(definition.key, { definition, states: new Map() })
        if (legacyRegister) {
          // 0.2.1: the effect disposer. Awaiting it yields a plain function —
          // Cordis's own wrapper resolves to the registered cleanup — so the
          // awaited value has no stateOf and the keyed read is the only way in.
          const settle = () => {}
          const dispose = () => settle
          dispose.then = (onFulfilled, onRejected) => Promise.resolve(settle).then(onFulfilled, onRejected)
          return dispose
        }
        return handle
      },
      stateOf(session, key) {
        registryReads.push([session, key])
        return readUnit(key, session)
      },
    },
    systemPrompt: {
      section(definition) {
        promptSections.push(definition)
        return () => {}
      },
    },
    on(name, handler) {
      if (name === 'session/disposed') disposed.push(handler)
      return () => {}
    },
    workingDirectory: {
      get() {
        return root
      },
    },
    logger: { warn() {} },
  }

  return { ctx, handle, tools, effects, promptSections, disposed, registryReads }
}

/** @param {string} [sessionId] */
function makeExec(sessionId = 'smoke') {
  const controller = new AbortController()
  return { agent: { session: { id: sessionId } }, signal: controller.signal, controller }
}

const harness = createHarness()

/**
 * Run one tool and return its canonical value plus the persisted meta payload.
 * @param {string} name
 * @param {object} args
 * @param {ReturnType<typeof makeExec>} [exec]
 */
async function call(name, args, exec = makeExec()) {
  const tool = harness.tools.find((definition) => definition.name === name)
  assert.ok(tool, `tool ${name} is registered`)
  const value = await tool.execute(args, exec)
  return { tool, value, meta: tool.output.presentationMeta(args, value) }
}

/** Fold one tool result into the session projection, native or PTC. */
function fold(meta, id = 'smoke', type = 'tool/result', isError = false) {
  const data =
    type === 'tool/result' ? { message: { isError }, meta } : { isError, meta }
  return harness.handle.fold(id, { type, data })
}

test('config accepts an omitted row config', () => {  // The Loader validates `undefined` when a row declares no `config`; an
  // undefaulted object schema would fail activation for the shipped patch row.
  const omitted = plugin.Config['~standard'].validate(undefined)
  assert.equal(omitted.issues, undefined, 'config-less activation is valid')
  assert.deepEqual(omitted.value, {})
  const given = plugin.Config['~standard'].validate({ helperPath: 'F:/bin/helper.exe' })
  assert.equal(given.issues, undefined)
  assert.equal(given.value.helperPath, 'F:/bin/helper.exe')
  assert.ok(plugin.Config['~standard'].validate({ helperPath: 7 }).issues, 'a non-string path is rejected')
})

test('wave-insight host half', async (t) => {
  await plugin.apply(harness.ctx, {})

  await t.test('registers the waveform and design tools, one projection and one prompt section', () => {
    assert.deepEqual(
      harness.tools.map((definition) => definition.name).sort(),
      [
        'add_signals',
        'extract_changes',
        'find_declaration',
        'find_signals',
        'find_sources',
        'get_changes',
        'get_diagnostics',
        'get_values',
        'list_modules',
        'list_waveform',
        'load_sources',
        'load_waveform',
        'remove_signals',
        'search_value',
        'set_cursors',
        'set_signal_style',
        'set_time_range',
        'summarize_signals',
        'zoom_to_cursors',
      ],
    )
    for (const definition of harness.tools) {
      assert.equal(typeof definition.execute, 'function')
      assert.equal(definition.output.schema.type, 'object')
      assert.equal(typeof definition.output.render, 'function')
      assert.equal(typeof definition.output.presentationMeta, 'function')
    }
    assert.equal(harness.promptSections.length, 1)
    assert.equal(harness.promptSections[0].name, 'wave-insight')
    // The prompt has to keep the zoom/cursor distinction the model needs: a
    // request to "zoom" must not send it to the marker-only cursor tool.
    assert.match(harness.promptSections[0].text, /set_time_range and zoom_to_cursors change the visible window/)
    assert.match(harness.promptSections[0].text, /set_cursors only marks two times/)
    assert.match(harness.promptSections[0].text, /get_values reads signals at times/)
    assert.match(harness.promptSections[0].text, /set_signal_style changes the colour/)
  })

  await t.test('a tool that needs a dump fails with a code instead of a fake success', async () => {
    await assert.rejects(
      () => call('add_signals', { signals: ['top.clk'] }),
      (error) => error.code === 'NO_WAVEFORM',
    )
  })

  await t.test('load_waveform publishes the dump, rows and the live viewer URL', async () => {
    const loaded = await call('load_waveform', { path: dump })
    assert.match(loaded.value.summary, /wave\.vcd/)
    assert.equal(loaded.value.state.dump.name, 'wave.vcd')
    assert.equal(loaded.value.state.dump.format, 'VCD')
    assert.equal(loaded.value.state.dump.signalCount, 21)
    assert.deepEqual(loaded.value.state.visible, { start: 5, end: 1600 })
    assert.equal(loaded.value.state.rows.length, 20)
    // The tool value goes to the model (and to PTC programs), so it must not
    // carry the Host's per-process viewer token. Only the client projection
    // view has the live URL.
    assert.equal(loaded.value.state.ui.url, null, 'a tool value never carries the viewer token')
    assert.equal(loaded.meta.waveInsight.state.ui.url, null, 'the viewer URL is not persisted to the log')
    const clientView = harness.handle.viewOf({ id: 'smoke' })
    assert.ok(clientView.ui.url || clientView.ui.error, 'the client view reports a live URL or a reason')

    const state = fold(loaded.meta)
    assert.equal(state.dump.name, 'wave.vcd')
    assert.deepEqual(state.rows, loaded.value.state.rows)
    assert.equal(state.ui.url, null, 'the durable projection state never carries the viewer URL')
    assert.ok(harness.handle.viewOf({ id: 'smoke' }).ui.url || harness.handle.viewOf({ id: 'smoke' }).ui.error, 'the client view stamps the current URL')
  })

  await t.test('a stale viewer URL in the log never reaches the panel', () => {
    const stale = {
      waveInsight: {
        version: 1,
        state: {
          ...harness.handle.stateOf({ id: 'smoke' }),
          ui: { url: 'http://127.0.0.1:1/', error: null },
        },
      },
    }
    const state = fold(stale)
    assert.equal(state.ui.url, null, 'a stale URL in the log never reaches durable state')
    const view = harness.handle.viewOf({ id: 'smoke' })
    assert.notEqual(view.ui.url, 'http://127.0.0.1:1/')
    assert.ok(view.ui.url || view.ui.error, 'the client view uses the current viewer instead of the stale log value')
  })

  await t.test('the projection ignores failed results', async () => {
    const before = harness.handle.stateOf({ id: 'smoke' })
    const after = fold({ waveInsight: { version: 1, state: { ...before, status: 'should be ignored' } } }, 'smoke', 'tool/ptc-dispatch', true)
    assert.equal(after, before, 'a failed PTC dispatch leaves the state reference untouched')
  })

  await t.test('find_signals resolves hierarchical paths', async () => {
    const found = await call('find_signals', { query: 'clk' })
    assert.match(found.value.summary, /top\.clk/)
    assert.equal(found.value.state, null, 'a pure lookup does not rewrite the view')
  })

  await t.test('find_signals supports the MCP modes and scope', async () => {
    const exact = await call('find_signals', { query: 'clk', mode: 'exact' })
    assert.match(exact.value.summary, /top\.clk/)
    const scoped = await call('find_signals', { query: 'active', scope: 'top.u_cpu16' })
    assert.match(scoped.value.summary, /top\.u_cpu16\.active/)
    const outside = await call('find_signals', { query: 'nope', scope: 'top.u_cpu16' })
    assert.match(outside.value.summary, /no signal name matches/)
    await assert.rejects(
      () => call('find_signals', { query: 'clk', mode: 'fuzzy' }),
      (error) => error.code === 'INVALID_ARGS',
    )
  })

  await t.test('add_signals validates, deduplicates and reports unknown paths', async () => {
    const added = await call('add_signals', { signals: ['top.u_cpu16.active', 'top.u_cpu16.active', 'no.such.signal'] })
    assert.match(added.value.summary, /added 1 row/)
    assert.match(added.value.summary, /unknown 1: no\.such\.signal/)
    assert.ok(added.value.state.rows.includes('top.u_cpu16.active'))
    assert.equal(added.value.state.rows.filter((row) => row === 'top.u_cpu16.active').length, 1)
  })

  await t.test('add_signals reports paths that are already shown', async () => {
    const again = await call('add_signals', { signals: ['top.u_cpu16.active'] })
    assert.match(again.value.summary, /added 0 rows, 1 already shown/)
  })

  await t.test('set_time_range swaps and clamps to the dump', async () => {
    const swapped = await call('set_time_range', { start: 200, end: 100 })
    assert.deepEqual(swapped.value.state.visible, { start: 100, end: 200 })
    const clamped = await call('set_time_range', { start: 0, end: 999_999 })
    assert.deepEqual(clamped.value.state.visible, { start: 5, end: 1600 })
    assert.match(clamped.value.summary, /clamped/)
  })

  await t.test('set_cursors clamps and clears', async () => {
    const set = await call('set_cursors', { one: 1200, two: 9_999_999 })
    assert.deepEqual(set.value.state.cursors, { one: 1200, two: 1600 })
    const cleared = await call('set_cursors', { clear: true })
    assert.deepEqual(cleared.value.state.cursors, { one: null, two: null })
    await assert.rejects(() => call('set_cursors', { one: 'later' }), (error) => error.code === 'INVALID_ARGS')
  })

  await t.test('zoom_to_cursors zooms the region between the cursors', async () => {
    await call('set_cursors', { one: 1200, two: 300 })
    const zoomed = await call('zoom_to_cursors', {})
    assert.deepEqual(zoomed.value.state.visible, { start: 300, end: 1200 }, 'a reversed pair is swapped')
    assert.deepEqual(zoomed.value.state.cursors, { one: 1200, two: 300 }, 'zooming moves the window, not the cursors')
    assert.match(zoomed.value.summary, /zoomed to 300\.\.1200/)

    // One cursor is not a region; an empty pair is not one either.
    await call('set_cursors', { clear: true })
    await assert.rejects(() => call('zoom_to_cursors', {}), (error) => error.code === 'CURSORS_NOT_SET')
    await call('set_cursors', { one: 800, two: 800 })
    await assert.rejects(() => call('zoom_to_cursors', {}), (error) => error.code === 'EMPTY_CURSOR_RANGE')
    await call('set_cursors', { clear: true })
  })

  await t.test('set_signal_style changes colour and format and keeps the rest', async () => {
    const styleExec = makeExec('style')
    const loaded = await call('load_waveform', { path: dump }, styleExec)
    const signal = loaded.value.state.rows[0]
    assert.ok(signal, 'the dump has a row to style')
    const changed = await call(
      'set_signal_style',
      { signals: [signal, 'top.nope'], color: '#f68', format: 'dec' },
      styleExec,
    )
    assert.match(changed.value.summary, /set colour #ff6688 and format dec on 1 row/)
    assert.match(changed.value.summary, /not shown: top\.nope/)
    assert.deepEqual(changed.value.state.styles[signal], { color: [255, 102, 136], format: 'dec' })
    const formatOnly = await call('set_signal_style', { signals: [signal], format: 'signed' }, styleExec)
    assert.deepEqual(formatOnly.value.state.styles[signal], { color: [255, 102, 136], format: 'signed' })
    const folded = harness.handle.fold('style', {
      type: 'tool/result',
      data: { message: { isError: false }, meta: changed.meta },
    })
    assert.deepEqual(folded.styles[signal], { color: [255, 102, 136], format: 'dec' })
    viewSchema.parse({ ...folded, rows: [signal] })
    for (const invalid of [
      { signals: [signal] },
      { signals: [signal], color: 'nope' },
      { signals: [signal], format: 'bogus' },
    ]) {
      await assert.rejects(
        () => call('set_signal_style', invalid, styleExec),
        (error) => error.code === 'INVALID_ARGS',
      )
    }
  })

  await t.test('get_changes returns bounded time/value pairs and deduplicates signals', async () => {
    const changes = await call('get_changes', { signals: ['top.clk', 'top.clk'], start: 5, end: 1600, max: 1 })
    assert.equal(changes.value.values.length, 1, 'duplicate paths collapse to one signal')
    assert.ok(changes.value.values[0].changes.length > 0)
    assert.ok(changes.value.values[0].changes.length <= 24)
    assert.equal(typeof changes.value.values[0].changes[0].time, 'number')
    assert.equal(typeof changes.value.values[0].changes[0].value, 'string')
    // The window's starting value and the paging hint match the MCP answer:
    // without them a capped signal has no continuation point.
    assert.ok(changes.value.values[0].before === null || typeof changes.value.values[0].before === 'string')
    assert.equal(changes.value.values[0].capped, true, 'max 1 caps a clock that toggles in the window')
    assert.equal(typeof changes.value.values[0].nextStart, 'number')
    assert.match(changes.value.summary, /continue at \d+/)
    const rendered = changes.tool.output.render({}, changes.value)
    assert.ok(rendered.length >= 2, 'the model sees the value pairs as text')
    assert.match(rendered[1].text, /top\.clk: \d+=/)
  })

  await t.test('get_values reads a batch of times in the requested format', async () => {
    const values = await call('get_values', { signals: ['top.clk'], times: [100, 1600], format: 'uint' })
    assert.match(values.value.summary, /2 value\(s\)/)
    assert.match(values.value.text, /top\.clk @100 = [01]/)
    assert.match(values.value.text, /top\.clk @1600 = [01]/)
    assert.equal(values.value.state, null, 'a data read does not change the panel')

    // An explicit path reads a file in a session that never loaded a dump.
    const fresh = await call(
      'get_values',
      { path: dump, signals: ['top.clk'], times: [100], format: 'uint' },
      makeExec('fresh-data-session'),
    )
    assert.match(fresh.value.summary, /1\/1 value\(s\) found/)
    assert.equal(fresh.value.state, null)
  })

  await t.test('relative paths resolve against the session working directory', async () => {
    const relativeDump = path.relative(root, dump)
    const values = await call(
      'get_values',
      { path: relativeDump, signals: ['top.clk'], times: [100], format: 'uint' },
      makeExec('relative-data'),
    )
    assert.match(values.value.summary, /1\/1 value\(s\) found/)
    const loaded = await call('load_waveform', { path: relativeDump }, makeExec('relative-load'))
    assert.equal(loaded.value.state.dump.path, dump, 'the loaded dump keeps its absolute path')
  })

  await t.test('search_value walks a signal for a rendered value', async () => {
    const found = await call('search_value', { signal: 'top.clk', query: '1', format: 'uint' })
    assert.match(found.value.summary, /top\.clk = 1 at \d+/)
    const miss = await call('search_value', { signal: 'top.clk', query: 'x', format: 'uint' })
    assert.match(miss.value.summary, /no value/)
    await assert.rejects(
      () => call('search_value', { signal: 'top.nope', query: '1' }),
      (error) => error.code === 'HELPER_ERROR',
    )
  })

  await t.test('summarize_signals counts a range in one pass', async () => {
    const summary = await call('summarize_signals', { signals: ['top.clk'], start: 5, end: 1600, format: 'uint' })
    assert.match(summary.value.summary, /1 signal\(s\) over 5\.\.1600/)
    assert.match(summary.value.text, /top\.clk: \d+ change\(s\)/)
    assert.equal(summary.value.state, null)
  })

  await t.test('extract_changes writes a bounded CSV with a sidecar', async () => {
    const extracted = await call('extract_changes', {
      signals: ['top.clk'],
      start: 5,
      end: 1600,
      max_rows: 3,
      format: 'uint',
    })
    assert.match(extracted.value.summary, /wrote 3 row\(s\)/)
    assert.match(extracted.value.summary, /truncated by a budget/)
    assert.match(extracted.value.text, /first rows:/)
    const output = / to (.+?)(?: \(truncated|$)/.exec(extracted.value.summary)?.[1]
    assert.ok(output, extracted.value.summary)
    const rows = fs.readFileSync(output, 'utf8').trimEnd().split('\n')
    assert.equal(rows[0], 'time,signal,value')
    assert.equal(rows.length, 4, 'header plus the three budgeted rows')
    fs.rmSync(output)
    const meta = output.slice(0, -4) + '.meta.json'
    assert.ok(fs.existsSync(meta), meta)
    fs.rmSync(meta)
  })

  await t.test('remove_signals reports rows that were not shown', async () => {
    const removed = await call('remove_signals', { signals: ['top.u_cpu16.active', 'not.shown'] })
    assert.match(removed.value.summary, /removed 1 row/)
    assert.match(removed.value.summary, /not shown: not\.shown/)
    assert.ok(!removed.value.state.rows.includes('top.u_cpu16.active'))
  })

  await t.test('list_waveform reports the current view', async () => {
    const listed = await call('list_waveform', {})
    assert.match(listed.value.summary, /wave\.vcd \(VCD\)/)
    assert.match(listed.value.summary, /range/)
    assert.match(listed.value.summary, /dump 5\.\.1600/)
  })

  await t.test('malformed arguments fail with INVALID_ARGS, not a broken view', async () => {
    await assert.rejects(
      () => call('set_time_range', { start: 'abc', end: 1 }),
      (error) => error.code === 'INVALID_ARGS',
    )
    await assert.rejects(
      () => call('get_changes', { signals: [] }),
      (error) => error.code === 'INVALID_ARGS',
    )
    // Another session has no dump of its own; the view is per session.
    await assert.rejects(
      () => call('set_time_range', { start: 0, end: 10 }, makeExec('fresh-session')),
      (error) => error.code === 'NO_WAVEFORM',
    )
  })

  await t.test('a missing dump is a helper failure with a code', async () => {
    await assert.rejects(
      () => call('load_waveform', { path: path.join(root, 'qa', 'fixtures', 'does-not-exist.vcd') }),
      (error) => error.code === 'HELPER_ERROR' && /does-not-exist\.vcd/.test(error.message),
    )
  })

  await t.test('cancellation keeps the caller reason instead of becoming a failure', async () => {
    const exec = makeExec()
    const reason = new Error('user cancelled')
    exec.controller.abort(reason)
    await assert.rejects(
      () => call('load_waveform', { path: dump }, exec),
      (error) => error === reason,
    )
  })

  await t.test('session disposal drops the cache and the next call restores from the projection', async () => {
    assert.equal(harness.disposed.length, 1)
    harness.disposed[0]({ id: 'smoke' })
    const listed = await call('list_waveform', {})
    // The durable projection still owns the dump, so a disposed session is
    // rebuilt instead of claiming that nothing is loaded.
    assert.equal(listed.value.state.dump.name, 'wave.vcd')
    assert.equal(listed.value.state.rows.length, 20)
  })

  await t.test('disposal stops the viewer backend', async () => {
    for (const effect of harness.effects) {
      if (typeof effect.dispose === 'function') await effect.dispose()
    }
  })
})

test('a cancelled companion-RTL scan aborts the load', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled while scanning companion RTL')
  const bridge = {
    async open() {
      return {
        name: 'wave.vcd',
        path: '/dumps/wave.vcd',
        format: 'VCD',
        timescale: '1ns',
        timeRange: { start: 0, end: 10 },
        signalCount: 1,
        signals: ['top.clk'],
      }
    },
    async sources(_path, options) {
      controller.abort(reason)
      throw options.signal.reason
    },
  }
  let updated = false
  const sessions = {
    get() {
      return { dump: null, rows: [], visible: null, cursors: { one: null, two: null }, sources: [], status: '' }
    },
    update() {
      updated = true
      return {}
    },
  }
  const tools = createTools({
    bridge,
    sessions,
    daemon: { ready: async () => null, clientUrl: null, error: null },
  })
  const load = tools.find((definition) => definition.name === 'load_waveform')
  await assert.rejects(
    () => load.execute({ path: '/dumps/wave.vcd' }, { agent: { session: { id: 'cancel' } }, signal: controller.signal }),
    (error) => error === reason,
  )
  assert.equal(updated, false, 'a cancelled load must not update the session view')
})

test('the viewer handshake survives a LISTENING line split across chunks', () => {
  const first = scanListening('', 'starting\nLISTEN')
  assert.equal(first.port, null)
  const second = scanListening(first.tail, 'ING 4321 abcdef0123456789\n')
  assert.equal(second.port, 4321)
  assert.equal(second.token, 'abcdef0123456789')
})

test('the design tools explain the sources behind a waveform', async (t) => {
  // The design half reads Verilog/SystemVerilog through the same library the
  // source pane uses, so a model and the viewer cannot disagree about where a
  // signal is declared. These tools never touch the panel state: they only
  // answer, so `state` stays null and the projection is untouched.
  const local = createHarness()
  await plugin.apply(local.ctx, {})
  const exec = makeExec('design')
  const call = async (name, args, runExec = exec) => {
    const tool = local.tools.find((definition) => definition.name === name)
    assert.ok(tool, `tool ${name} is registered`)
    return tool.execute(args, runExec)
  }
  const sources = [path.join(root, 'qa', 'fixtures', 'top.sv'), path.join(root, 'qa', 'fixtures', 'cpu.sv')]

  await t.test('list_modules reports definitions, ports and instances', async () => {
    const listed = await call('list_modules', { paths: sources })
    assert.match(listed.summary, /2 modules in 2 file\(s\)/)
    assert.match(listed.summary, /top \(top\.sv:3\)/)
    assert.match(listed.summary, /output logic \[15:0\] result/)
    assert.match(listed.summary, /instances: cpu u_cpu, cpu u_cpu16/)
    assert.equal(listed.state, null, 'a pure lookup does not rewrite the panel view')

    // A relative path resolves against the session working directory, not the
    // Host process cwd.
    const relative = await call('list_modules', { paths: ['qa/fixtures/top.sv', 'qa/fixtures/cpu.sv'] })
    assert.match(relative.summary, /2 modules in 2 file\(s\)/)
  })

  await t.test('find_declaration locates a hierarchical signal and its references', async () => {
    const found = await call('find_declaration', { paths: sources, top: 'top', signal: 'top.u_cpu.pc' })
    assert.match(found.summary, /top\.u_cpu\.pc is declared at .*cpu\.sv:9:30/)
    assert.match(found.summary, /output logic \[7:0\] in cpu \(top\.u_cpu\)/)
    assert.match(found.summary, /driven at .*cpu\.sv:20:12/)
    assert.match(found.summary, /loaded at .*top\.sv:17:10/)
  })

  await t.test('a path the design does not know is an answer, not a failure', async () => {
    const missing = await call('find_declaration', { paths: sources, top: 'top', signal: 'top.nope' })
    assert.match(missing.summary, /top\.nope is not in the design elaborated as top/)
  })

  await t.test('get_diagnostics reports unresolved names and clears on a clean design', async () => {
    const broken = await call('get_diagnostics', { paths: [path.join(root, 'qa', 'fixtures', 'link_errors.sv')], top: 'link_top' })
    assert.match(broken.summary, /2 diagnostics/)
    assert.match(broken.summary, /missing_driver/)
    assert.match(broken.summary, /unresolved-name/)
    const clean = await call('get_diagnostics', { paths: sources, top: 'top' })
    assert.match(clean.summary, /no diagnostics/)
  })

  await t.test('find_sources answers the companion scan, empty or not', async () => {
    const found = await call('find_sources', { path: path.join(root, 'qa', 'fixtures', 'wave.vcd') })
    assert.match(found.summary, /no companion RTL next to wave\.vcd/)

    // Regression: a non-empty path list used to reach renderValues as
    // strings and threw `item.changes is undefined`, failing the tool call.
    const companion = path.join(root, 'qa', 'fixtures', 'companion', 'simWorkspace', 'run', 'wave.vcd')
    const tool = local.tools.find((definition) => definition.name === 'find_sources')
    const value = await tool.execute({ path: companion }, exec)
    assert.match(value.summary, /2 sources next to wave\.vcd/)
    assert.equal(value.values.length, 2)
    const rendered = tool.output.render({}, value)
    assert.match(rendered[1].text, /cpu\.sv/)
    assert.match(rendered[1].text, /top\.v/)
    assert.match(rendered[1].text, /rtl/)
  })

  await t.test('load_waveform opens the companion RTL next to the dump', async () => {
    // The desktop build calls this the SpinalHDL rule: the generated sources
    // live in an `rtl` directory beside the waveform. A DSH load has to do the
    // same, or the panel shows the wave and an empty source pane while the
    // design tools answer about a design the user cannot see.
    const companion = path.join(root, 'qa', 'fixtures', 'companion', 'simWorkspace', 'run', 'wave.vcd')
    assert.ok(fs.existsSync(companion), 'the companion fixture exists')
    const loaded = await call('load_waveform', { path: companion })
    assert.match(loaded.summary, /2 companion RTL sources opened in the panel/)
    assert.equal(loaded.state.sources.length, 2)
    assert.ok(loaded.state.sources.every((source) => source.includes(`rtl${path.sep}`) || source.includes('rtl/')))

    // A dump with nothing beside it still loads, with no sources (fresh session).
    const plain = await call(
      'load_waveform',
      { path: path.join(root, 'qa', 'fixtures', 'wave.vcd') },
      makeExec('design-plain'),
    )
    assert.deepEqual(plain.state.sources, [], 'a dump without companion RTL opens no sources')
    assert.doesNotMatch(plain.summary, /companion RTL/)

    // Loading another dump in the same session keeps the viewer's already-open
    // sources in the durable list: the desktop design database never clears
    // them, so the panel and the tools have to agree.
    const replaced = await call('load_waveform', { path: path.join(root, 'qa', 'fixtures', 'wave.vcd') })
    assert.equal(replaced.state.sources.length, 2, 'sources already open in the viewer stay in the view')
    assert.doesNotMatch(replaced.summary, /companion RTL/)
  })
  await t.test('load_sources opens the sources the design tools read', async () => {
    const sourcesExec = makeExec('sources')
    const opened = await call('load_sources', {
      paths: [path.join(root, 'qa', 'fixtures', 'top.sv'), path.join(root, 'qa', 'fixtures', 'cpu.sv')],
    }, sourcesExec)
    assert.match(opened.summary, /opened 2 sources/)
    assert.equal(opened.state.sources.length, 2)
    assert.ok(opened.state.sources.every((source) => source.endsWith('.sv')))

    const again = await call('load_sources', { paths: [path.join(root, 'qa', 'fixtures', 'top.sv')] }, sourcesExec)
    assert.match(again.summary, /opened 0 sources, 1 already open/)
    assert.equal(again.state.sources.length, 2, 're-opening a file does not duplicate it')

    await assert.rejects(
      () => call('load_sources', { paths: ['README.md'] }, sourcesExec),
      (error) => error.code === 'INVALID_ARGS',
      'only Verilog/SystemVerilog sources may be opened',
    )
  })

  await t.test('the projection carries the source list across a restart', async () => {
    const meta = { waveInsight: { version: 1, state: { ...harness.handle.stateOf({ id: 'design' }), sources: ['C:/rtl/top.sv'] } } }
    const folded = fold(meta, 'design')
    assert.deepEqual(folded.sources, ['C:/rtl/top.sv'], 'the sources survive the fold')
    // The fold itself does not validate; the registry validates the folded value
    // against `stateSchema` before it can reach the panel, so check that contract.
    assert.throws(
      () => viewSchema.parse({ ...folded, sources: 'top.sv' }),
      /sources/,
      'a malformed source list is rejected by the schema',
    )
    assert.equal(viewSchema.parse({ ...folded, sources: ['C:/rtl/top.sv'] }).sources.length, 1)
  })
  await t.test('a design tool without sources says what to pass', async () => {
    await assert.rejects(
      () => call('list_modules', {}),
      (error) => error.code === 'NO_SOURCES' || error.code === 'NO_WAVEFORM',
    )
    await assert.rejects(
      () => call('list_modules', { paths: [] }),
      (error) => error.code === 'INVALID_ARGS',
    )
    await assert.rejects(
      () => call('list_modules', { paths: ['README.md'] }),
      (error) => error.code === 'INVALID_ARGS',
      'the design tools only accept Verilog/SystemVerilog sources',
    )
  })

  for (const effect of local.effects) {
    if (typeof effect.dispose === 'function') await effect.dispose()
  }
})
test('a resumed session restores its dump on every registry shape', async (t) => {
  // The 0.2.1 desktop's register() resolves to the Cordis effect disposer, so a
  // reader built from "whatever register() returned" is a function with no
  // stateOf. The tools then answer NO_WAVEFORM for a session whose panel is
  // showing the dump, and no amount of retrying fixes it: the session cache
  // restores from the durable projection on its first call after the restart.
  //
  // The seeded state is a real fixture: the tools go on to drive that dump
  // through the helper.
  const stale = {
    dump: {
      name: 'wave.vcd',
      path: dump,
      format: 'VCD',
      timescale: '1ns',
      signalCount: 21,
      timeRange: { start: 5, end: 1600 },
    },
    rows: ['top.clk', 'top.rst'],
    // AI-set styles are part of the durable view just like rows and cursors.
    styles: { 'top.clk': { color: [255, 107, 138], format: 'dec' } },
    visible: { start: 100, end: 200 },
    cursors: { one: 10, two: 20 },
    status: 'wave.vcd is loaded',
    ui: { url: 'http://127.0.0.1:1/?t=stale', error: null },
  }

  for (const [shape, options] of [
    ['handle registry (0.2.2+)', {}],
    ['disposer registry (0.2.1)', { legacyRegister: true }],
  ]) {
    await t.test(shape, async () => {
      const local = createHarness(options)
      // Seed the log before the plugin mounts: the load happened in the
      // previous Host process, so no tool call in this one ever sees it.
      await plugin.apply(local.ctx, {})
      local.handle.fold('resumed', {
        type: 'tool/result',
        seq: 0,
        data: { message: { isError: false }, meta: { waveInsight: { version: 1, state: stale } } },
      })

      const exec = makeExec('resumed')
      const listed = await (async () => {
        const tool = local.tools.find((definition) => definition.name === 'list_waveform')
        return tool.execute({}, exec)
      })()
      assert.equal(listed.state.dump?.name, 'wave.vcd', 'the resumed session starts from the durable dump')
      assert.deepEqual(listed.state.rows, stale.rows, 'the restored rows come from the log')
      assert.deepEqual(listed.state.styles, stale.styles, 'the restored AI styles come from the log')
      assert.deepEqual(listed.state.visible, stale.visible, 'the restored window comes from the log')
      assert.equal(listed.state.ui?.url, null, 'the restored state never carries the stale viewer URL')
      const clientView = local.handle.viewOf({ id: 'resumed' })
      assert.notEqual(clientView.ui.url, stale.ui.url, 'the client view stamps the current viewer URL')

      const added = await (async () => {
        const tool = local.tools.find((definition) => definition.name === 'add_signals')
        return tool.execute({ signals: ['top.u_cpu16.active'] }, exec)
      })()
      assert.ok(added.state.rows.includes('top.u_cpu16.active'), 'a tool can drive the restored dump')

      if (options.legacyRegister) {
        assert.ok(local.registryReads.length > 0, 'the legacy registry is read through stateOf(session, key)')
        for (const [, key] of local.registryReads) assert.equal(key, 'waveInsight', 'the read names the unit key')
      }
      for (const effect of local.effects) {
        if (typeof effect.dispose === 'function') await effect.dispose()
      }
    })
  }
})

test('a wiring that cannot read the projection says so instead of pretending', async (t) => {
  const local = createHarness()
  await plugin.apply(local.ctx, {})
  local.handle.fold('resumed', {
    type: 'tool/result',
    seq: 0,
    data: {
      message: { isError: false },
      meta: {
        waveInsight: {
          version: 1,
          state: {
            dump: { name: 'des.fst', path: 'F:/dumps/des.fst', format: 'FST', timescale: null, signalCount: 1, timeRange: { start: 0, end: 1 } },
            rows: [],
            visible: null,
            cursors: { one: null, two: null },
            status: 'loaded',
            ui: { url: null, error: null },
          },
        },
      },
    },
  })

  const { SessionViews } = await import('../dsh-plugin/host/sessions.js')
  const warnings = []
  const original = console.warn
  console.warn = (message) => warnings.push(String(message))
  try {
    // A projection that is missing, or one that is not a reader at all (the
    // regression: the raw effect disposer), must not fail silently.
    for (const projection of [null, () => {}]) {
      const sessions = new SessionViews({ projection })
      const view = sessions.get({ agent: { session: { id: 'resumed' } } })
      assert.equal(view.dump, null, 'no reader means an empty view')
    }
  } finally {
    console.warn = original
  }
  assert.ok(warnings.length > 0, 'the tool path warns about the missing reader at least once')
  for (const effect of local.effects) {
    if (typeof effect.dispose === 'function') await effect.dispose()
  }
})

test('the panel transport: tokenized URL, health probe, shim token', async (t) => {
  const assets = resolveAssets()
  if (!assets.backend.path) {
    t.skip(`no viewer backend for ${assets.platform}/${assets.arch}`)
    return
  }
  const backend = new WebBackend({ asset: assets.backend, uiDir: assets.uiDir, platform: assets.platform })
  try {
    const url = await backend.ready(15_000)
    assert.ok(url, backend.error ?? 'the viewer backend did not start')
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{32}$/, 'the URL carries the process token')
    const token = new URL(url).searchParams.get('t')

    const health = await fetch(new URL('health', url))
    assert.equal(health.status, 200, 'the panel probes /health before showing the iframe')

    const body = JSON.stringify({ cmd: 'ping', args: {} })
    const headers = { 'content-type': 'application/json' }
    const denied = await fetch(new URL('invoke', url), { method: 'POST', headers, body })
    assert.equal(denied.status, 403, 'a request without the token is refused')

    const allowed = await fetch(new URL('invoke', url), {
      method: 'POST',
      headers: { ...headers, 'x-wave-token': token },
      body,
    })
    assert.equal(allowed.status, 200)
    assert.equal((await allowed.json()).ok, true)

    const shim = await (await fetch(new URL('dsh-invoke.js', url))).text()
    assert.match(shim, /x-wave-token/, 'the served shim sends the token on /invoke')
    assert.match(shim, /wave-dsh-ready/, 'the served shim announces readiness to the panel')
  } finally {
    await backend.close()
  }
})
