/*
 * The cockpit page.
 *
 * Plain ES modules-free script, no bundler and no dependencies, so the page
 * loads nothing but itself. It reads; it never writes.
 *
 * The one rule it must not break: anything the journal could not vouch for is
 * shown as such. An inferred relationship is never drawn like an observed one,
 * a refused segment is never quietly dropped, and a session with gaps is never
 * labelled complete.
 */
'use strict'

const $ = (id) => document.getElementById(id)

/** State kept only in memory. The token lives in an HttpOnly cookie. */
let selectedId = null
let meta = null
let stream = null

// --- helpers --------------------------------------------------------------

function text(el, value) {
  el.textContent = value === null || value === undefined ? '' : String(value)
  return el
}

function el(tag, className, content) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (content !== undefined) node.textContent = String(content)
  return node
}

function clock(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  return d.toLocaleString()
}

function hhmmss(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '--:--:--'
  return new Date(ms).toLocaleTimeString()
}

function bytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 'unknown'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function num(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString() : '—'
}

/** A status pill, with the class that matches how trustworthy it is. */
function statusPill(status, complete) {
  const map = {
    ended: complete ? 'ok' : 'warn',
    'cut-off': 'warn',
    erased: 'bad',
    unreadable: 'bad',
  }
  const label = {
    ended: complete ? 'ended' : 'ended, with gaps',
    'cut-off': 'cut off',
    erased: 'erased',
    unreadable: 'unreadable',
  }
  return el('span', `pill ${map[status] || 'warn'}`, label[status] || status)
}

async function api(path) {
  const res = await fetch(path, {
    // The cookie carries the token. No header, no query parameter, nothing
    // for a log to capture.
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
  if (res.status === 401) {
    showGate('Your session expired. Paste the token again.')
    throw new Error('unauthenticated')
  }
  if (!res.ok) {
    let reason = `request failed (${res.status})`
    try {
      const body = await res.json()
      if (body && typeof body.error === 'string') reason = body.error
    } catch (_) {
      /* keep the generic reason */
    }
    throw new Error(reason)
  }
  return res.json()
}

// --- the gate -------------------------------------------------------------

function showGate(message) {
  $('app').hidden = true
  $('gate').hidden = false
  const err = $('auth-error')
  if (message) {
    text(err, message)
    err.hidden = false
  } else {
    err.hidden = true
  }
  if (stream) {
    stream.close()
    stream = null
  }
}

function showApp() {
  $('gate').hidden = true
  $('app').hidden = false
}

$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const input = $('token')
  const value = input.value.trim()
  if (value === '') return

  const err = $('auth-error')
  err.hidden = true

  try {
    const res = await fetch('/api/auth', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: value }),
    })
    if (!res.ok) {
      text(err, res.status === 401 ? 'That token is not right.' : `Could not sign in (${res.status}).`)
      err.hidden = false
      return
    }
    // Clear it from the DOM straight away: the cookie is the credential now,
    // and there is no reason for the raw token to sit in a form field.
    input.value = ''
    showApp()
    await start()
  } catch (_) {
    text(err, 'The cockpit is not reachable. Is it still running?')
    err.hidden = false
  }
})

// --- the session list -----------------------------------------------------

async function loadSessions() {
  const list = $('session-list')
  let data
  try {
    data = await api('/api/sessions')
  } catch (error) {
    list.replaceChildren(el('li', 'pad error', error.message))
    return
  }

  list.replaceChildren()
  $('sessions-empty').hidden = data.sessions.length > 0

  for (const s of data.sessions) {
    const button = el('button')
    button.type = 'button'
    button.setAttribute('aria-current', String(s.id === selectedId))

    button.appendChild(el('span', 'sid', s.id))
    const line = el('span', 'sline')
    line.appendChild(statusPill(s.status, s.complete))
    line.appendChild(document.createTextNode(` ${s.turns} turn(s) · ${num(s.counts.nodes)} nodes`))
    button.appendChild(line)

    button.addEventListener('click', () => {
      selectedId = s.id
      loadSessions()
      loadDetail(s.id)
    })
    list.appendChild(el('li').appendChild(button).parentNode)
  }

  if (data.skipped && data.skipped.length > 0) {
    const note = el('li', 'pad fine', `${data.skipped.length} entry(ies) skipped — see a session for detail`)
    list.appendChild(note)
  }

  // Nothing selected yet: open the newest, which is first.
  if (selectedId === null && data.sessions.length > 0) {
    selectedId = data.sessions[0].id
    loadSessions()
    loadDetail(selectedId)
  }
}

// --- one session ----------------------------------------------------------

function card(value, label, className) {
  const node = el('div', `card ${className || ''}`)
  node.appendChild(el('div', 'n', value))
  node.appendChild(el('div', 'k', label))
  return node
}

function table(headers, rows, numericFrom) {
  const wrap = el('div', 'scroll')
  const t = el('table')
  const thead = el('thead')
  const hr = el('tr')
  for (const h of headers) hr.appendChild(el('th', null, h))
  thead.appendChild(hr)
  t.appendChild(thead)

  const tbody = el('tbody')
  for (const row of rows) {
    const tr = el('tr')
    row.forEach((cell, i) => {
      const td = el('td', numericFrom !== undefined && i >= numericFrom ? 'num' : null)
      if (cell instanceof Node) td.appendChild(cell)
      else td.textContent = cell === null || cell === undefined ? '—' : String(cell)
      tr.appendChild(td)
    })
    tbody.appendChild(tr)
  }
  t.appendChild(tbody)
  wrap.appendChild(t)
  return wrap
}

function problemsBlock(d) {
  const { warnings, rejected, skipped } = d.problems
  if (warnings.length === 0 && rejected.length === 0 && skipped.length === 0) {
    const ok = el('div', 'problems')
    ok.style.borderLeftColor = 'var(--accent)'
    ok.appendChild(el('strong', null, 'Nothing is known to be missing.'))
    ok.appendChild(
      el(
        'p',
        'fine',
        'Every segment parsed, the session has both a start and an end record, and every edge resolves to nodes that are present.',
      ),
    )
    return ok
  }

  const box = el('div', `problems ${rejected.length > 0 || skipped.length > 0 ? 'bad' : ''}`)
  box.appendChild(el('strong', null, 'This reconstruction is incomplete.'))
  const ul = el('ul')
  for (const w of warnings) ul.appendChild(el('li', null, w))
  for (const r of rejected) ul.appendChild(el('li', null, `segment refused — ${r.name}: ${r.reason}`))
  for (const s of skipped) ul.appendChild(el('li', null, `file not read — ${s.name}: ${s.reason}`))
  box.appendChild(ul)
  box.appendChild(
    el('p', 'fine', 'Nothing has been filled in to cover these gaps. Counts above reflect only what the journal actually contained.'),
  )
  return box
}

async function loadDetail(id) {
  const panel = $('detail')
  let d
  try {
    d = await api(`/api/session/${encodeURIComponent(id)}`)
  } catch (error) {
    panel.replaceChildren(el('p', 'pad error', error.message))
    return
  }

  const frag = document.createDocumentFragment()

  const h = el('h1')
  h.appendChild(el('span', 'mono', d.id))
  frag.appendChild(h)

  const sub = el('p', 'muted')
  sub.appendChild(statusPill(d.status, d.complete))
  sub.appendChild(
    document.createTextNode(
      ` · started ${clock(d.startedAt)} · ${d.endReason ? `ended “${d.endReason}”` : 'no end record'} · ${d.segmentFiles} segment(s), ${bytes(d.bytes)}`,
    ),
  )
  frag.appendChild(sub)

  // --- counts -----------------------------------------------------------
  const cards = el('div', 'cards')
  cards.appendChild(card(num(d.turns), 'turns'))
  cards.appendChild(card(num(d.counts.nodes), 'nodes'))
  cards.appendChild(card(num(d.counts.edges), 'edges'))
  cards.appendChild(card(num(d.counts.observedEdges), 'observed', 'observed'))
  cards.appendChild(card(num(d.counts.inferredEdges), 'inferred', 'inferred'))
  if (d.counts.danglingEdges > 0) cards.appendChild(card(num(d.counts.danglingEdges), 'dangling edges'))
  frag.appendChild(cards)

  frag.appendChild(problemsBlock(d))

  /*
   * Erasure is an overwrite, and the page says so.
   *
   * The mod cannot delete a file — the mods filesystem API has no remove — so
   * `/nexus journal erase` replaces each segment's contents with a tombstone.
   * That removes the text, which is a real guarantee, but it is not secure
   * deletion: the files remain, and nothing here can promise anything about
   * what the underlying storage still holds.
   */
  if (d.status === 'erased') {
    const note = el('div', 'problems bad')
    note.appendChild(el('strong', null, 'This session was erased.'))
    note.appendChild(
      el(
        'p',
        'fine',
        'Its segments were overwritten with tombstones, so their contents are gone from the files. This is a content overwrite, not guaranteed secure deletion: the files themselves remain, and previously written blocks may persist on the underlying storage. Removing the directory is a separate, manual step.',
      ),
    )
    frag.appendChild(note)
  }

  // --- the session record ----------------------------------------------
  frag.appendChild(el('h3', null, 'Session'))
  frag.appendChild(
    table(
      ['field', 'value'],
      [
        ['session model', d.sessionModel],
        ['project root', d.projectRoot],
        ['surface', d.surface],
        ['modules on', d.modules.length ? d.modules.join(', ') : '—'],
        [
          'capture',
          d.capture
            ? `${d.capture.storeContent ? 'prompt and result text included' : 'metadata only'}; redaction ${d.capture.redactSecrets ? 'on' : 'OFF'}; maxNodes ${d.capture.maxNodes}`
            : 'not recorded',
        ],
      ],
    ),
  )

  // --- models -----------------------------------------------------------
  frag.appendChild(el('h3', null, 'Model selection and what actually ran'))
  if (d.models.length === 0) {
    frag.appendChild(el('p', 'fine', 'No routing decision was recorded for this session.'))
  } else {
    frag.appendChild(
      table(
        ['turn', 'step', 'engine resolved', 'NEXUS requested', 'actually answered', 'tier', 'outcome'],
        d.models.map((m) => [
          el('span', 'mono', m.turnId.slice(0, 8)),
          m.stepIndex,
          el('span', 'mono', m.engineResolved),
          el('span', 'mono', m.requested === null ? '— (kept)' : m.requested),
          el('span', 'mono', m.actual === null ? 'not reported' : m.actual),
          m.tier,
          m.outcome,
        ]),
      ),
    )
    frag.appendChild(
      el(
        'p',
        'fine',
        'Requested, resolved and actually-answered are separate columns on purpose: a request is not an outcome.',
      ),
    )
  }

  // --- usage ------------------------------------------------------------
  frag.appendChild(el('h3', null, 'Token usage, as the API reported it'))
  if (d.usage.length === 0) {
    frag.appendChild(el('p', 'fine', 'No usage was recorded for this session.'))
  } else {
    const rows = d.usage.map((u) => [
      el('span', 'mono', u.model),
      num(u.requests),
      num(u.input),
      num(u.output),
      num(u.cacheRead),
      num(u.cacheWrite),
    ])
    rows.push([
      el('strong', null, 'total'),
      num(d.usageTotals.requests),
      num(d.usageTotals.input),
      num(d.usageTotals.output),
      num(d.usageTotals.cacheRead),
      num(d.usageTotals.cacheWrite),
    ])
    frag.appendChild(table(['model', 'requests', 'input', 'output', 'cache read', 'cache write'], rows, 1))
  }

  // --- inferred relationships ------------------------------------------
  frag.appendChild(el('h3', null, 'Inferred relationships, and why'))
  if (d.inferredEdges.length === 0) {
    frag.appendChild(el('p', 'fine', 'Every relationship in this session was stated by an event.'))
  } else {
    frag.appendChild(
      table(
        ['relationship', 'basis'],
        d.inferredEdges.map((e) => {
          const rel = el('span')
          rel.appendChild(el('span', 'prov-inferred', `${e.fromKind} --${e.kind}--> ${e.toKind}`))
          return [rel, el('span', 'basis', e.basis || '(none recorded — not to be trusted)')]
        }),
      ),
    )
    if (d.counts.inferredWithoutBasis > 0) {
      const warn = el('div', 'problems bad')
      warn.appendChild(
        el(
          'strong',
          null,
          `${d.counts.inferredWithoutBasis} inferred relationship(s) carry no basis and should not be read as fact.`,
        ),
      )
      frag.appendChild(warn)
    }
  }

  // --- tools and files --------------------------------------------------
  frag.appendChild(el('h3', null, 'Tools'))
  frag.appendChild(
    d.tools.length === 0
      ? el('p', 'fine', 'No tool call was recorded.')
      : table(['tool', 'calls'], d.tools.map((t) => [el('span', 'mono', t.name), num(t.calls)]), 1),
  )

  frag.appendChild(el('h3', null, 'Files'))
  frag.appendChild(
    d.files.length === 0
      ? el('p', 'fine', 'No file was recorded as read or written.')
      : table(
          ['file', 'relationships'],
          d.files.map((f) => [el('span', 'mono', f.label), num(f.references)]),
          1,
        ),
  )

  // --- latest events ----------------------------------------------------
  frag.appendChild(el('h3', null, 'Latest events'))
  frag.appendChild(
    d.latestEvents.length === 0
      ? el('p', 'fine', 'Nothing recorded.')
      : table(
          ['when', 'kind', 'what'],
          d.latestEvents.map((e) => [hhmmss(e.at), el('span', 'mono', e.kind), e.label]),
        ),
  )

  panel.replaceChildren(frag)
}

// --- the event stream -----------------------------------------------------

function note(line) {
  const list = $('feed-list')
  const li = el('li')
  li.appendChild(el('span', 'when', hhmmss(Date.now())))
  li.appendChild(document.createTextNode(`  ${line}`))
  list.prepend(li)
  while (list.children.length > 200) list.removeChild(list.lastChild)
}

function connTag(state, label) {
  const tag = $('conn-tag')
  tag.className = `tag ${state}`
  text(tag, label)
}

function openStream() {
  if (stream) stream.close()
  // EventSource sends the cookie for a same-origin request, so the stream is
  // authenticated the same way every data request is.
  stream = new EventSource('/api/events', { withCredentials: true })

  stream.addEventListener('open', () => connTag('live', 'watching journal'))

  stream.addEventListener('hello', (event) => {
    try {
      const data = JSON.parse(event.data)
      note(`watching ${data.sessions} session(s) — ${data.note}`)
    } catch (_) {
      note('watching the journal')
    }
  })

  stream.addEventListener('journal-segment', (event) => {
    let data
    try {
      data = JSON.parse(event.data)
    } catch (_) {
      return
    }
    note(`segment written · ${data.sessionId.slice(0, 8)} · ${data.segments.join(', ')}`)
    loadSessions()
    if (data.sessionId === selectedId) loadDetail(selectedId)
  })

  stream.addEventListener('error', () => {
    // EventSource reconnects by itself; say so rather than looking live.
    connTag('down', 'reconnecting…')
  })
}

// --- start ----------------------------------------------------------------

async function start() {
  try {
    meta = await api('/api/meta')
  } catch (_) {
    showGate()
    return
  }

  text($('root-note'), `journal: ${meta.journalRoot}`)
  $('source-banner').innerHTML = ''
  $('source-banner').appendChild(document.createTextNode('Updates arrive when a '))
  $('source-banner').appendChild(el('strong', null, 'journal segment'))
  $('source-banner').appendChild(
    document.createTextNode(
      ` is written, which happens as a turn completes. This is not a token-level live stream. Re-checked every ${Math.round(meta.pollMs / 1000)}s as a backstop.`,
    ),
  )

  await loadSessions()
  openStream()
}

$('refresh').addEventListener('click', () => {
  loadSessions()
  if (selectedId) loadDetail(selectedId)
})

$('feed-clear').addEventListener('click', () => $('feed-list').replaceChildren())

// A cookie may already be set from an earlier page load in this browser
// session; try to go straight in, and fall back to the gate.
;(async () => {
  try {
    await api('/api/meta')
    showApp()
    await start()
  } catch (_) {
    showGate()
  }
})()
