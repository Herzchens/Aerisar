'use strict';
// Local settings page. All text goes through textContent; no remote content is loaded.

const bridge = globalThis.aerisar;
const compact = new URLSearchParams(location.search).get('view') === 'compact';
const PAGES = [
  'Overview',
  'Performance',
  'Memory',
  'Graphics',
  'Startup & Updates',
  'Privacy',
  'Compatibility',
  'Diagnostics',
  'Recovery',
  'About',
];
let current = 'Overview';
let data = null;
let sample = null;
let allocations = null;
let query = '';
let queue = Promise.resolve();

const byId = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child !== null));
  return node;
}

function say(text) {
  byId('message').textContent = text;
}

// Actions are serialized so that drag events reach the gesture tracker in order.
function send(action, value, redraw = true) {
  queue = queue
    .then(async () => {
      data = await bridge.call(action, value);
      say('');
      if (redraw) render();
    })
    .catch((error) => {
      say(String(error.message ?? error));
      render();
    });
  return queue;
}

function facts(pairs) {
  const list = el('dl');
  for (const [term, value] of pairs) {
    list.append(el('dt', { textContent: term }), el('dd', { textContent: String(value) }));
  }
  return el('div', { className: 'card' }, list);
}

function note(text) {
  return el('p', { className: 'muted', textContent: text });
}

function button(label, onclick, props = {}) {
  return el('button', { type: 'button', textContent: label, onclick, ...props });
}

function select(label, value, options, action) {
  const input = el(
    'select',
    { onchange: () => send(action, input.value) },
    ...options.map(([id, text]) => el('option', { value: id, textContent: text })),
  );
  input.value = value;
  return el('label', { className: 'row' }, el('span', { textContent: label }), input);
}

function toggle(label, checked, action) {
  const input = el('input', {
    type: 'checkbox',
    checked,
    onchange: () => send(action, input.checked),
  });
  return el('label', { className: 'row' }, el('span', { textContent: label }), input);
}

function modeSelector() {
  const { draft, detents, ramAltmanVisible, presetLabel } = data.settings;
  const index = detents.findIndex((detent) => detent.mode === draft.selectedPreset);
  const slider = el('input', {
    type: 'range',
    min: '0',
    max: String(detents.length - 1),
    step: '1',
    value: String(Math.max(index, 0)),
    id: 'mode',
  });
  slider.setAttribute('aria-label', 'Performance mode');
  const mode = () => detents[Number(slider.value)].mode;
  let dragging = false;
  slider.addEventListener('pointerdown', () => {
    dragging = true;
    send('drag-begin', mode(), false);
  });
  slider.addEventListener('input', () => {
    slider.setAttribute('aria-valuetext', mode());
    if (dragging) send('drag-move', mode(), false);
  });
  slider.addEventListener('pointercancel', () => {
    dragging = false;
    send('drag-cancel');
  });
  slider.addEventListener('pointerup', () => {
    if (dragging) {
      dragging = false;
      send('drag-end', mode());
    }
  });
  slider.addEventListener('change', () => {
    if (!dragging) send('select', mode());
  });
  slider.addEventListener('blur', () => send('leave-selector', undefined, false));

  const box = el(
    'div',
    { className: 'card slider' },
    el('strong', { textContent: `Mode: ${presetLabel}` }),
    slider,
    el('ol', {}, ...detents.map((detent) => el('li', { textContent: detent.label }))),
    note(index >= 0 ? detents[index].summary : 'Memory-first preset'),
    note(
      'No performance tweak is verified yet: presets above Stock currently enable only local diagnostics. Workload profiles have nothing to adjust until one is.',
    ),
  );
  box.dataset.tone = index >= 0 ? detents[index].tone : 'red';
  if (ramAltmanVisible) {
    const vietnamese = navigator.language.startsWith('vi');
    const eligible = data.settings.inspector
      .flatMap((group) => group.rows)
      .filter((row) => row.memoryFirst && row.canRequestEnable);
    box.append(
      button('RAM Altman', () => send('select', 'ram-altman'), {
        ariaPressed: String(draft.selectedPreset === 'ram-altman'),
      }),
      note(
        vietnamese
          ? 'Tối ưu RAM tối đa (phần dư ra sẽ được gửi tới Sam Altman 🐧)'
          : 'Maximum RAM optimization (any spare memory will be sent to Sam Altman 🐧)',
      ),
      note(
        eligible.length
          ? `Eligible memory tweaks: ${eligible.map((row) => row.id).join(', ')}`
          : 'No verified memory tweak exists yet, so this preset saves no additional memory.',
      ),
      button('Hide RAM Altman', () => send('reset-altman')),
    );
  }
  return box;
}

function inspector(filter) {
  const nodes = [];
  for (const group of data.settings.inspector) {
    const rows = group.rows.filter(
      (row) =>
        filter(row) &&
        `${row.id} ${row.title} ${row.description}`.toLowerCase().includes(query.toLowerCase()),
    );
    if (!rows.length) continue;
    nodes.push(el('h3', { textContent: group.category }));
    for (const row of rows) {
      const choice = el(
        'select',
        { onchange: () => send('override', [row.id, choice.value]) },
        el('option', { value: 'inherit', textContent: 'Follow preset' }),
        el('option', { value: 'enabled', textContent: 'Enable', disabled: !row.canRequestEnable }),
        el('option', { value: 'disabled', textContent: 'Disable' }),
      );
      choice.value = row.requested;
      choice.setAttribute('aria-label', `${row.title} control`);
      nodes.push(
        el(
          'details',
          {},
          el('summary', { textContent: `${row.id} · ${row.title} — ${row.effectiveState}` }),
          el('p', { textContent: row.description }),
          choice,
          facts([
            ['Reason', row.reason],
            ['Evidence', row.maturity],
            ['Module (historical)', row.historicalModuleId ?? 'n/a'],
            ['Fingerprint', row.fingerprintNote ?? 'n/a'],
            ['Prerequisites', row.prerequisites.join(', ') || 'none'],
            ['Conflicts', row.conflicts.join(', ') || 'none'],
            ['Expected effect', row.expectedEffect],
            ['Rollback', row.rollback],
            ['Restart required', row.restartRequired ? 'yes' : 'no'],
          ]),
        ),
      );
    }
  }
  return nodes;
}

function processTable() {
  if (!sample) return note('No sample taken. Sampling is on demand only.');
  return el('pre', { className: 'card', textContent: JSON.stringify(sample, null, 2) });
}

function takeSample() {
  queue = queue.then(async () => {
    sample = await bridge.call('sample');
    render();
  });
}

const known = (value) => (value === null ? 'unavailable' : value ? 'yes' : 'no');

const views = {
  Overview: () => [
    facts([
      ['Safe Mode', data.host.safeModeReasons.join('; ') || 'off'],
      ['Mode', data.settings.presetLabel],
      ['Startup', data.host.startup],
      ['Privacy', data.host.privacy],
      ['OPT-001', data.host.opt001],
      ['Activity (observe only)', `${data.governor.state} (${data.governor.reason})`],
    ]),
    button('Sample processes', takeSample),
    processTable(),
  ],
  Performance: () => [
    modeSelector(),
    select(
      'Workload profile',
      data.settings.draft.workloadProfile,
      ['adaptive', 'desktop', 'gaming', 'background', 'always-on', 'battery'].map((id) => [id, id]),
      'workload',
    ),
    toggle('Allow experimental tweaks', data.settings.draft.allowExperimental, 'experimental'),
    el('input', {
      type: 'search',
      placeholder: 'Search tweaks',
      value: query,
      id: 'search',
      oninput: (event) => {
        query = event.target.value;
        render();
      },
    }),
    ...inspector(() => true),
    button('Reset to Stock', () => send('reset')),
  ],
  Memory: () => [
    note(
      'Read-only attribution. Aerisar never forces GC, trims working sets, caps heaps or evicts caches.',
    ),
    button('Sample processes', takeSample),
    processTable(),
    note(
      'Allocation sampling attaches a debugger to the Discord window, records which code allocated memory that is still held, and stops after 2 minutes at most. No object contents are read.',
    ),
    button('Start allocation sampling', () => {
      queue = queue.then(async () => say(`Sampling: ${await bridge.call('alloc-start')}`));
    }),
    button('Stop and show retained allocations', () => {
      queue = queue.then(async () => {
        allocations = await bridge.call('alloc-stop');
        render();
      });
    }),
    allocations
      ? el('pre', { className: 'card', textContent: JSON.stringify(allocations, null, 2) })
      : note('No allocation report.'),
    ...inspector((row) => row.category === 'memory-cache'),
  ],
  Graphics: () => [
    facts([
      ['GPU compositing', known(data.capabilities.gpuHardwareAccelerated)],
      ['WebGL2', known(data.capabilities.webgl2Available)],
      ['Flag overrides by Aerisar', 'none'],
    ]),
  ],
  'Startup & Updates': () => [
    select(
      'Startup mode (applies on restart)',
      data.settings.draft.startupMode,
      [
        ['standard', 'Standard'],
        ['quick-start', 'Quick Start (experimental)'],
      ],
      'startup',
    ),
    note(
      'Quick Start still checks for updates but stops waiting on a failing check after 5 seconds. It does not speed up a healthy start. Skip Updater is unavailable: stock offers no safe way to do it.',
    ),
    facts([['In effect', data.host.startup]]),
    note('After a Discord update, quit Discord and run the Aerisar installer again.'),
  ],
  Privacy: () => [
    select(
      'Privacy mode (applies on restart)',
      data.settings.draft.privacyMode,
      data.settings.draft.privacyMode === 'standard'
        ? [['standard', 'Standard (stock)']]
        : [
            ['standard', 'Standard (stock)'],
            [data.settings.draft.privacyMode, 'Stored choice (unavailable)'],
          ],
      'privacy',
    ),
    note(
      'Aerisar does not filter Discord requests: it cannot safely share the request listener. Aerisar itself sends nothing.',
    ),
    facts([['In effect', data.host.privacy]]),
  ],
  Compatibility: () => [
    facts([
      ['Topology', data.capabilities.topology],
      ['Host', data.capabilities.hostVersion ?? 'unavailable'],
      ['Electron', data.capabilities.electronVersion ?? 'unavailable'],
      ['Vencord', known(data.capabilities.vencordDetected)],
    ]),
  ],
  Diagnostics: () => [
    button('Sample processes', takeSample),
    button('Export redacted report', () => {
      queue = queue.then(async () => say(`Saved ${await bridge.call('export')}`));
    }),
    processTable(),
  ],
  Recovery: () => [
    toggle('Safe Mode (applies on restart)', data.settings.draft.safeMode, 'safe-mode'),
    button('Clear crash-loop Safe Mode', () => {
      queue = queue.then(async () => {
        const cleared = await bridge.call('clear-crash-loop');
        say(
          cleared ? 'Cleared. Restart Discord to leave Safe Mode.' : 'Could not clear the state.',
        );
      });
    }),
    button('Restart Discord', () => {
      if (confirm('Restart Discord now? Unapplied changes are discarded.')) {
        bridge.call('restart');
      }
    }),
    note(
      'If Discord cannot start: launch it with --aerisar-safe-mode, or copy aerisar-stock.asar back over the archive Aerisar replaced.',
    ),
    facts([['State folder', data.stateDir]]),
  ],
  About: () => [
    el('p', {
      textContent: 'Aerisar — lightweight by design, reliable by default. AGPL-3.0-only.',
    }),
    note('Inspired by OpenAsar (GooseMod and contributors). No telemetry.'),
  ],
};

function render() {
  if (!data) return;
  const focused = document.activeElement?.id;
  const page = byId('page');
  const nodes = compact
    ? [
        modeSelector(),
        facts([
          ['Safe Mode', data.host.safeModeReasons.length ? 'on' : 'off'],
          ['OPT-001', data.host.opt001],
          ['Activity', `${data.governor.state} (${data.governor.reason})`],
        ]),
        button('Sample processes', takeSample),
        button('Full settings', () => bridge.call('open', 'full')),
        processTable(),
      ]
    : [el('h2', { textContent: current }), ...views[current]()];
  page.replaceChildren(...nodes);
  if (focused) {
    const target = byId(focused);
    target?.focus();
    if (target?.type === 'search') target.setSelectionRange(query.length, query.length);
  }
  byId('pending').textContent = data.settings.hasPendingDraft ? 'Unapplied changes' : '';
  byId('apply').disabled = !data.settings.hasPendingDraft;
  byId('cancel').disabled = !data.settings.hasPendingDraft;
  for (const item of byId('nav').querySelectorAll('button')) {
    if (item.textContent === current) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
}

document.body.classList.toggle('compact', compact);
for (const name of PAGES) {
  byId('nav').append(
    button(name, () => {
      current = name;
      render();
    }),
  );
}
byId('apply').addEventListener('click', () => send('apply'));
byId('cancel').addEventListener('click', () => send('cancel'));
addEventListener('focus', () => send('snapshot'));
send('snapshot');
