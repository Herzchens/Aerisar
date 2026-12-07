// The isolated preload adapter must expose only dispatch(action). It is not installed
// by this fixture. Without that bridge, the UI remains disabled.
const byId = (id) => document.getElementById(id);
const bridge = window.aerisarSettings;
const detents = byId('preset-detents');
let snapshot = null;
let drag = null;
let queue = Promise.resolve();
const controls = ['workload', 'startup', 'privacy', 'experimental', 'typing-privacy', 'safe-mode'];
const modeControls = {
  workload: 'workloadProfile', startup: 'startupMode', privacy: 'privacyMode',
  experimental: 'allowExperimental', 'typing-privacy': 'typingPrivacy', 'safe-mode': 'safeMode',
};

function message(text) {
  byId('notice').textContent = text;
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function drawInspector(groups) {
  const root = byId('inspector');
  const open = new Set([...root.querySelectorAll('details[open]')].map((item) => item.dataset.category));
  root.replaceChildren();
  const query = byId('search').value.trim().toLowerCase();
  for (const group of groups) {
    const rows = group.rows.filter((row) =>
      (row.id + ' ' + row.title + ' ' + row.description + ' ' + (row.historicalModuleId ?? '')).toLowerCase().includes(query),
    );
    if (!rows.length) continue;
    const section = document.createElement('details');
    section.dataset.category = group.category;
    section.open = open.has(group.category) || query !== '';
    section.append(element('summary', group.category + ' · ' + rows.length));
    for (const row of rows) {
      const item = document.createElement('article');
      item.className = 'tweak';
      item.append(element('h3', row.title + ' · ' + row.id));
      item.append(element('p', row.description));
      item.append(element('p', row.effectiveState + ' — ' + row.reason));
      if (row.historicalModuleId !== null) item.append(element('p', 'Historical module: ' + row.historicalModuleId));
      item.append(element('p', 'Evidence: ' + row.maturity + (row.restartRequired ? ' · restart required' : '')));
      const select = document.createElement('select');
      select.setAttribute('aria-label', 'Override ' + row.title);
      for (const value of ['inherit', 'enabled', 'disabled']) {
        const option = element('option', value);
        option.value = value;
        if (value === 'enabled' && !row.canRequestEnable) option.disabled = true;
        select.append(option);
      }
      select.value = row.requested;
      select.addEventListener('change', () => send({ action: 'override', id: row.id, value: select.value }));
      item.append(select);
      section.append(item);
    }
    root.append(section);
  }
}

function render(next) {
  snapshot = next;
  byId('preset-label').textContent = next.presetLabel;
  if (!detents.children.length) {
    for (const detent of next.detents) {
      const button = element('button', detent.label);
      button.type = 'button';
      button.dataset.mode = detent.mode;
      button.dataset.tone = detent.tone;
      button.title = detent.summary;
      // Keyboard activation does not count as a sweep.
      button.addEventListener('click', (event) => {
        if (event.detail === 0) send({ action: 'select', value: detent.mode });
      });
      detents.append(button);
    }
  }
  for (const button of detents.children) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === next.draft.selectedPreset));
  }
  byId('hidden-preset').hidden = !next.ramAltmanVisible;
  byId('hidden-description').hidden = !next.ramAltmanVisible;
  byId('reset-ram-altman').hidden = !next.ramAltmanVisible;
  for (const id of controls) {
    const control = byId(id);
    const value = next.draft[modeControls[id]];
    if (control.type === 'checkbox') control.checked = value;
    else control.value = value;
  }
  byId('apply').disabled = !next.hasPendingDraft;
  byId('cancel').disabled = !next.hasPendingDraft;
  drawInspector(next.inspector);
  message(next.hasPendingDraft ? 'Pending changes. Apply or cancel.' : 'Local configuration. No live runtime changes applied.');
}

function send(action) {
  queue = queue.then(async () => {
    if (!bridge || typeof bridge.dispatch !== 'function') return;
    const result = await bridge.dispatch(action);
    if (!result.ok) {
      message('Settings action rejected: ' + result.error.message);
      return;
    }
    render(result.value);
  }).catch(() => message('Local bridge unavailable. No additional action applied.'));
  return queue;
}

function modeAt(event) {
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-mode]');
  return target && detents.contains(target) ? target.dataset.mode : null;
}
detents.addEventListener('pointerdown', (event) => {
  const mode = modeAt(event);
  if (event.button !== 0 || !mode || drag !== null) return;
  drag = { id: event.pointerId, mode };
  detents.setPointerCapture(event.pointerId);
  send({ action: 'begin-drag', value: mode });
});
detents.addEventListener('pointermove', (event) => {
  if (!drag || event.pointerId !== drag.id) return;
  const mode = modeAt(event);
  if (mode && mode !== drag.mode) {
    drag.mode = mode;
    send({ action: 'move-drag', value: mode });
  }
});
detents.addEventListener('pointerup', (event) => {
  if (!drag || event.pointerId !== drag.id) return;
  const mode = modeAt(event);
  drag = null;
  send(mode ? { action: 'end-drag', value: mode } : { action: 'cancel-drag' });
});
function cancelDrag() {
  if (drag !== null) {
    drag = null;
    send({ action: 'cancel-drag' });
  }
}
detents.addEventListener('pointercancel', cancelDrag);
detents.addEventListener('lostpointercapture', cancelDrag);
detents.addEventListener('focusout', (event) => {
  if (!detents.contains(event.relatedTarget)) send({ action: 'leave-selector' });
});
for (const id of controls) {
  const control = byId(id);
  control.addEventListener('change', () => send({ action: id, value: control.type === 'checkbox' ? control.checked : control.value }));
}
for (const id of ['apply', 'cancel', 'reset-preset', 'reset-ram-altman']) {
  byId(id).addEventListener('click', () => send({ action: id }));
}
byId('hidden-preset').addEventListener('click', () => send({ action: 'select', value: 'ram-altman' }));
byId('search').addEventListener('input', () => {
  if (snapshot) drawInspector(snapshot.inspector);
});

if (!bridge || typeof bridge.dispatch !== 'function') {
  for (const control of document.querySelectorAll('button, input, select')) control.disabled = true;
  message('Local adapter unavailable. This fixture cannot change Discord.');
} else {
  send({ action: 'snapshot' });
}
