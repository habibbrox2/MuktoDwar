/**
 * Local AI Gateway — admin console.
 *
 * Plain ES modules, no framework, no build step. The administrator token is
 * exchanged for an httpOnly session cookie at sign-in, so no secret is ever
 * written to browser storage.
 */

const state = {
  config: null,
  catalog: null,
  status: null,
  editing: null,
};

/* ------------------------------------------------------------------ *
 * API helpers
 * ------------------------------------------------------------------ */

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...options,
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: { message: 'The server returned an unreadable response.' } };
    }
  }

  if (!response.ok) {
    const message = payload?.error?.message ?? `Request failed with status ${response.status}.`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
}

/* ------------------------------------------------------------------ *
 * Small DOM helpers
 * ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id);

function trapFocus(dialog) {
  if (!dialog) return;
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const focusable = [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value !== undefined && value !== null) {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.append(child);
  }
  return node;
}

let toastTimer = null;

function applyMotionPreference() {
  const stored = localStorage.getItem('muktodwar-reduced-motion');
  const reduced = stored === 'true' || (stored === null && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  document.body.dataset.reducedMotion = String(reduced);
  const btn = $('btn-motion');
  if (btn) btn.setAttribute('aria-pressed', String(reduced));
}

applyMotionPreference();

$('btn-motion')?.addEventListener('click', () => {
  const next = document.body.dataset.reducedMotion !== 'true';
  document.body.dataset.reducedMotion = String(next);
  localStorage.setItem('muktodwar-reduced-motion', String(next));
  const btn = $('btn-motion');
  if (btn) btn.setAttribute('aria-pressed', String(next));
  toast(next ? 'Reduced motion enabled.' : 'Reduced motion disabled.', 'ok');
});

/* ------------------------------------------------------------------ *
 * Theme
 * ------------------------------------------------------------------ */

function applyTheme() {
  const stored = localStorage.getItem('muktodwar-theme');
  const prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;
  const theme = stored ?? (prefersLight ? 'light' : 'dark');
  document.documentElement.dataset.theme = theme;
  const btn = $('btn-theme');
  if (btn) btn.setAttribute('aria-pressed', String(theme === 'light'));
}

applyTheme();

$('btn-theme')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('muktodwar-theme', next);
  applyTheme();
  toast(next === 'light' ? 'Light theme.' : 'Dark theme.', 'ok');
});

function confirmDialog(message, title = 'Confirm') {
  return new Promise((resolve) => {
    const dialog = $('confirm-dialog');
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    const ok = $('confirm-ok');
    const cancel = $('confirm-cancel');
    const cleanup = () => {
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      dialog.removeEventListener('close', onClose);
    };
    const onOk = () => { cleanup(); dialog.close(); resolve(true); };
    const onCancel = () => { cleanup(); dialog.close(); resolve(false); };
    const onClose = () => { cleanup(); resolve(false); };
    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}
function toast(message, tone = 'info') {
  const node = $('toast');
  node.textContent = message;
  node.dataset.tone = tone;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 4200);
}

/* ------------------------------------------------------------------ *
 * Sign-in
 * ------------------------------------------------------------------ */

trapFocus($('provider-dialog'));
trapFocus($('confirm-dialog'));

$('gate-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorNode = $('gate-error');
  errorNode.hidden = true;
  const token = $('token').value;
  try {
    await api('/admin/session', { method: 'POST', body: JSON.stringify({ token }) });
    $('token').value = '';
    await enterConsole();
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.hidden = false;
  }
});

async function enterConsole() {
  $('gate').hidden = true;
  $('console').hidden = false;
  await refreshAll();
  if (!$('console').hidden) await checkUpdate();
}

async function lockConsole() {
  try {
    await api('/admin/session', { method: 'DELETE' });
  } catch {
    // The session may already be gone; the local state is cleared anyway.
  }
  state.config = null;
  state.catalog = null;
  state.status = null;
  // The revealed gateway token lives in memory only; drop it with the session
  // so a second operator at the same browser has to reveal it again.
  revealedGatewayToken = null;
  for (const id of ['usage-token']) {
    const input = $(id);
    if (input) input.value = TOKEN_PLACEHOLDER;
  }
  updateSnippets();
  renderHarnesses();
  $('console').hidden = true;
  $('gate').hidden = false;
  $('token').focus();
}

/* ------------------------------------------------------------------ *
 * Tabs
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * Analytics and diagnostics
 * ------------------------------------------------------------------ */

function formatNumber(value) {
  return new Intl.NumberFormat().format(Math.round(Number(value) || 0));
}

function formatMs(value) {
  const ms = Number(value) || 0;
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

function statCard(label, value, hint = '') {
  return el('div', { class: 'stat' }, [
    el('span', { class: 'stat__label', text: label }),
    el('strong', { class: 'stat__value', text: String(value) }),
    ...(hint ? [el('span', { class: 'stat__hint', text: hint })] : []),
  ]);
}

function emptyState(message) {
  return el('p', { class: 'muted', text: message });
}

function seriesTable(rows, firstColumn) {
  if (rows.length === 0) return emptyState('Nothing recorded yet.');
  const head = el('tr', {}, [
    el('th', { text: firstColumn }),
    el('th', { text: 'Requests' }),
    el('th', { text: 'OK' }),
    el('th', { text: 'Failed' }),
    el('th', { text: 'Avg latency' }),
  ]);
  const body = rows.map((row) =>
    el('tr', {}, [
      el('td', { text: row.label }),
      el('td', { text: formatNumber(row.requests) }),
      el('td', { text: formatNumber(row.successes) }),
      el('td', { text: formatNumber(row.failures) }),
      el('td', { text: formatMs(row.latencyCount ? row.latencySumMs / row.latencyCount : 0) }),
    ]),
  );
  return el('table', { class: 'data-table' }, [el('thead', {}, [head]), el('tbody', {}, body)]);
}

function counterTable(counters, label) {
  const entries = Object.entries(counters ?? {}).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return emptyState('Nothing recorded yet.');
  return el(
    'table',
    { class: 'data-table' },
    [
      el('thead', {}, [el('tr', {}, [el('th', { text: label }), el('th', { text: 'Count' })])]),
      el(
        'tbody',
        {},
        entries.map(([key, value]) =>
          el('tr', {}, [el('td', { text: key }), el('td', { text: formatNumber(value) })]),
        ),
      ),
    ],
  );
}

function routingTable(records) {
  if (!records || records.length === 0) return emptyState('No routing decisions recorded yet.');
  return el(
    'table',
    { class: 'data-table' },
    [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: 'When' }),
          el('th', { text: 'Requested' }),
          el('th', { text: 'Served by' }),
          el('th', { text: 'Outcome' }),
          el('th', { text: 'Latency' }),
          el('th', { text: 'Why' }),
        ]),
      ]),
      el(
        'tbody',
        {},
        records.map((record) =>
          el('tr', {}, [
            el('td', { text: new Date(record.at).toLocaleTimeString() }),
            el('td', { text: record.requestedModel || '(default)' }),
            el('td', { text: `${record.providerId}/${record.model}` }),
            el('td', { text: record.outcome }),
            el('td', { text: formatMs(record.latencyMs) }),
            el('td', { class: 'muted', text: record.decision || '—' }),
          ]),
        ),
      ),
    ],
  );
}

async function loadAnalytics() {
  const summary = $('an-summary');
  if (!summary) return;
  summary.replaceChildren(el('div', { class: 'skeleton', style: 'height:64px' }));
  try {
    const data = await api('/admin/analytics');
    const totals = data.totals ?? {};
    summary.replaceChildren(
      statCard('Requests', formatNumber(totals.requests)),
      statCard('Success ratio', `${Math.round((totals.successRatio ?? 0) * 100)}%`),
      statCard('Average latency', formatMs(totals.averageLatencyMs)),
      statCard('Streamed', formatNumber(totals.streamedRequests)),
      statCard('Auto-routed', formatNumber(totals.autoRoutedRequests)),
      statCard('Reported tokens', formatNumber(data.tokens?.reported?.total ?? 0), 'from provider usage'),
      statCard('Estimated tokens', formatNumber(data.tokens?.estimated?.total ?? 0), 'from character counts'),
      statCard(
        'Measured turns',
        `${formatNumber(data.tokens?.reportedRequests ?? 0)} / ${formatNumber(
          (data.tokens?.reportedRequests ?? 0) + (data.tokens?.estimatedRequests ?? 0),
        )}`,
        `${formatNumber(data.tokens?.estimatedRequests ?? 0)} had to be estimated`,
      ),
      statCard(
        'Cached prompt tokens',
        formatNumber(data.tokens?.cached?.read ?? 0),
        (data.tokens?.cached?.write ?? 0) > 0
          ? `${formatNumber(data.tokens.cached.write)} written to cache`
          : 'provider-reported cache reads',
      ),
      statCard(
        'Dropped cache markers',
        formatNumber(data.tokens?.droppedCacheMarkers ?? 0),
        'breakpoints the serving provider cannot honour',
      ),
    );

    $('an-providers')?.replaceChildren(
      seriesTable(
        (data.providers ?? []).map((row) => ({ ...row, label: row.providerLabel || row.providerId })),
        'Provider',
      ),
    );
    $('an-models')?.replaceChildren(
      seriesTable((data.models ?? []).map((row) => ({ ...row, label: row.model })), 'Model'),
    );
    $('an-outcomes')?.replaceChildren(
      el('div', { class: 'grid-2' }, [
        el('div', {}, [el('h4', { text: 'Outcomes' }), counterTable(data.outcomes, 'Outcome')]),
        el('div', {}, [el('h4', { text: 'Error classes' }), counterTable(data.errorCategories, 'Class')]),
      ]),
    );
    $('an-routing')?.replaceChildren(routingTable(data.routing));
  } catch (error) {
    summary.replaceChildren(emptyState(`Analytics unavailable: ${error.message}`));
  }
}

async function runDiagnostics() {
  const summary = $('dg-summary');
  const list = $('dg-list');
  if (!summary || !list) return;
  const button = $('dg-run');
  if (button) button.disabled = true;
  summary.replaceChildren(el('div', { class: 'skeleton', style: 'height:64px' }));
  list.replaceChildren(emptyState('Running checks…'));
  try {
    const report = await api('/admin/diagnostics');
    summary.replaceChildren(
      statCard('Healthy', formatNumber(report.summary?.ok)),
      statCard('Degraded', formatNumber(report.summary?.degraded)),
      statCard('Failed', formatNumber(report.summary?.failed)),
      statCard('Disabled', formatNumber(report.summary?.disabled)),
      statCard('Run took', formatMs(report.durationMs)),
    );
    if (!report.providers || report.providers.length === 0) {
      list.replaceChildren(emptyState('No providers configured yet.'));
      return;
    }
    list.replaceChildren(
      ...report.providers.map((provider) =>
        el('article', { class: 'card diag' }, [
          el('div', { class: 'diag__head' }, [
            el('strong', { text: provider.providerLabel }),
            el('span', { class: `badge badge--${provider.status}`, text: provider.status }),
            el('span', { class: 'muted', text: provider.kind }),
            provider.latencyMs === null ? null : el('span', { class: 'muted', text: formatMs(provider.latencyMs) }),
          ].filter(Boolean)),
          el('ul', { class: 'diag__checks' }, [
            el('li', {}, [el('code', { text: 'url' }), el('span', { text: provider.checks?.urlPolicy?.detail ?? 'ok' })]),
            el('li', {}, [el('code', { text: 'auth' }), el('span', { text: provider.checks?.credential?.detail ?? 'ok' })]),
            el('li', {}, [el('code', { text: 'connect' }), el('span', { text: provider.checks?.connectivity?.detail ?? '—' })]),
            el('li', {}, [el('code', { text: 'models' }), el('span', { text: provider.checks?.models?.detail ?? '—' })]),
          ]),
          provider.detail ? el('p', { class: 'muted', text: provider.detail }) : null,
          el('p', { class: 'muted', text: [
            provider.lastSuccessAt ? `Last success ${new Date(provider.lastSuccessAt).toLocaleString()}.` : 'No success recorded yet.',
            provider.circuitOpen ? ' Circuit breaker open.' : '',
            provider.cooldownRemainingMs > 0 ? ` Cooldown ${Math.ceil(provider.cooldownRemainingMs / 1000)}s.` : '',
          ].join('') }),
        ].filter(Boolean)),
      ),
    );
  } catch (error) {
    summary.replaceChildren(emptyState('Diagnostics failed.'));
    list.replaceChildren(emptyState(error.message));
  } finally {
    if (button) button.disabled = false;
  }
}

$('an-refresh')?.addEventListener('click', () => void loadAnalytics());
$('an-reset')?.addEventListener('click', async () => {
  if (!(await confirmDialog('Clear all local analytics counters?', 'Reset analytics'))) return;
  try {
    await api('/admin/analytics/reset', { method: 'POST' });
    await loadAnalytics();
    toast('Analytics reset.', 'ok');
  } catch (error) {
    toast(error.message, 'bad');
  }
});
$('dg-run')?.addEventListener('click', () => void runDiagnostics());

const tabs = [...document.querySelectorAll('.tab')];
for (const tab of tabs) {
  tab.addEventListener('click', () => {
    const name = tab.dataset.tab;
    for (const other of tabs) {
      other.setAttribute('aria-selected', String(other === tab));
    }
    for (const panel of document.querySelectorAll('.panel')) {
      panel.hidden = panel.id !== `panel-${name}`;
    }
    if (name === 'playground') {
      loadPlaygroundModels().then(updateSnippets);
    }
    if (name === 'settings') {
      loadSettings();
    }
    if (name === 'tokens') {
      loadUsageInfo();
    }
    if (name === 'analytics') {
      loadAnalytics();
    }
    if (name === 'diagnostics') {
      runDiagnostics();
    }
    if (name === 'harnesses') {
      renderHarnesses();
    }
  });
  tab.addEventListener('keydown', (event) => {
    const idx = tabs.indexOf(tab);
    let next = idx;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  });
}

$('btn-refresh').addEventListener('click', () => void refreshAll());
$('btn-lock').addEventListener('click', () => void lockConsole());
$('model-search')?.addEventListener('input', () => renderModels());

/* ------------------------------------------------------------------ *
 * Data loading
 * ------------------------------------------------------------------ */

function renderLoading() {
  const list = $('provider-list');
  if (list) {
    list.replaceChildren();
    for (let i = 0; i < 3; i++) {
      const row = el('div', { class: 'row' }, [
        el('div', { class: 'skeleton', style: 'width:30px;height:30px;border-radius:8px' }),
        el('div', { class: 'row__main' }, [
          el('div', { class: 'skeleton', style: 'width:40%;margin-bottom:6px' }),
          el('div', { class: 'skeleton', style: 'width:60%' }),
        ]),
      ]);
      list.append(row);
    }
  }
}

async function refreshAll() {
  const overlay = $('loading-overlay');
  if (overlay) overlay.hidden = false;
  renderLoading();
  try {
    const [config, catalog, status] = await Promise.all([
      api('/admin/config'),
      api('/admin/catalog'),
      api('/admin/status'),
    ]);
    state.config = config;
    state.catalog = catalog;
    state.status = status;
    if ($('btn-add-provider')) $('btn-add-provider').disabled = false;
    render();
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      await lockConsole();
      return;
    }
    toast(error.message, 'bad');
  } finally {
    const overlay = $('loading-overlay');
    if (overlay) overlay.hidden = true;
  }
}

let pgAbort = null;

/**
 * The gateway token is never fetched automatically.
 *
 * The playground runs server-side through the admin session, so it needs no
 * token at all. The copyable client snippets use a placeholder; an explicit
 * "Reveal" action fetches the real value once, for the operator to paste into
 * their own client. Nothing is cached in browser storage.
 */
const TOKEN_PLACEHOLDER = '<your-gateway-token>';
let revealedGatewayToken = null;

async function revealGatewayToken() {
  if (revealedGatewayToken) return revealedGatewayToken;
  const data = await api('/admin/tokens/gateway/reveal');
  revealedGatewayToken = data?.token ?? null;
  return revealedGatewayToken;
}

async function checkUpdate() {
  try {
    const res = await fetch('/admin/update-check', { credentials: 'same-origin' });
    if (!res.ok) return;
    const data = await res.json();
    const latest = data.latest;
    if (!latest?.tag || latest.tag === 'v' + data.current) return;

    if (latest.automaticInstallationAllowed === true && latest.installer?.sha256) {
      toast('Update ' + latest.tag + ' is signed and ready for secure verification. Installer flow is not enabled yet.', 'ok');
    } else {
      toast('Update ' + latest.tag + ' is available, but automatic installation is disabled because publisher signing is not verified.', 'bad');
    }
  } catch { /* update checks must never interrupt gateway use */ }
}

async function loadSettings() {
  try {
    const data = await api('/admin/settings');
    if ($('settings-host')) $('settings-host').textContent = data.bindHost ?? '127.0.0.1';
    if ($('settings-port')) $('settings-port').textContent = String(data.port ?? 8787);
    if ($('settings-dpapi')) $('settings-dpapi').textContent = data.dpapi === 'ok' ? 'OK' : 'Unknown';
    if ($('settings-secrets')) $('settings-secrets').textContent = String(data.secretCount ?? 0);
  } catch (error) {
    toast(error.message, 'bad');
  }
}

$('settings-motion')?.addEventListener('click', () => {
  const btn = $('btn-motion');
  if (btn) btn.click();
});

async function loadUsageInfo() {
  const endpointInput = $('usage-endpoint');
  if (endpointInput) endpointInput.value = `${window.location.origin}/v1/chat/completions`;
  const modelSelect = $('usage-model');
  const tokenInput = $('usage-token');
  if (tokenInput) tokenInput.value = revealedGatewayToken ?? TOKEN_PLACEHOLDER;
  try {
    // The model list comes from the admin status route, which is
    // authenticated by the session cookie. No gateway token is involved.
    const status = await api('/admin/status');
    if (modelSelect) {
      modelSelect.replaceChildren();
      const ids = [...new Set(status.models.map((entry) => entry.model))].sort();
      for (const id of ids) modelSelect.append(el('option', { value: id, text: id }));
      const preferred = [...modelSelect.options].find((option) => /\/free$|^kilo-auto/.test(option.value));
      if (preferred) modelSelect.value = preferred.value;
    }
  } catch {
    if (modelSelect) modelSelect.replaceChildren(el('option', { value: '', text: 'No models allowlisted yet' }));
  }
}

$('usage-reveal-token')?.addEventListener('click', async () => {
  try {
    const token = await revealGatewayToken();
    const input = $('usage-token');
    if (input) input.value = token ?? TOKEN_PLACEHOLDER;
    updateSnippets();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('usage-copy-curl')?.addEventListener('click', async () => {
  const endpoint = $('usage-endpoint')?.value ?? '';
  const model = $('usage-model')?.value ?? '';
  const token = $('usage-token')?.value ?? '';
  const curl = `curl ${endpoint} \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer ${token}" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello!"}]}'`;
  if (await copyToClipboard(curl)) toast('cURL copied.', 'ok');
  else toast('Copy failed.', 'bad');
});

/**
 * Build the client configuration for the format that is selected.
 *
 * The alias is the model in every format: it means "any free model you have
 * allowlisted", so the configuration keeps working when the allowlist
 * changes.
 */
function buildClientConfig(format) {
  const base = `${window.location.origin}/v1`;
  const token = $('usage-token')?.value ?? '';
  const model = $('usage-model')?.value ?? 'mukto-auto/free';

  if (format === 'opencode') {
    return JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        provider: {
          muktodwar: {
            npm: '@ai-sdk/openai-compatible',
            name: 'MuktoDwar (local free gateway)',
            options: { baseURL: base, apiKey: token },
            models: { [model]: { name: 'MuktoDwar auto (free)' } },
          },
        },
        model: `muktodwar/${model}`,
      },
      null,
      2,
    );
  }

  if (format === 'continue') {
    return [
      'name: MuktoDwar',
      'version: 1.0.0',
      'schema: v1',
      'models:',
      '  - name: MuktoDwar',
      '    provider: openai',
      `    model: ${model}`,
      `    apiBase: ${base}`,
      `    apiKey: ${token}`,
      '    capabilities:',
      '      - tool_use',
      '    roles:',
      '      - chat',
      '      - edit',
      '      - apply',
      '',
    ].join('\n');
  }

  if (format === 'env') {
    return [
      '# PowerShell',
      `$env:GATEWAY_TOKEN = '${token}'`,
      '',
      '# macOS / Linux',
      `export GATEWAY_TOKEN='${token}'`,
      '',
      '# Python .env',
      `GATEWAY_TOKEN=${token}`,
      '',
    ].join('\n');
  }

  return JSON.stringify(
    {
      base_url: base,
      api_key: token,
      model,
      note: 'mukto-auto/free means any free model you have allowlisted',
    },
    null,
    2,
  );
}

$('usage-copy-config')?.addEventListener('click', async () => {
  const format = $('usage-config-format')?.value ?? 'json';
  const config = buildClientConfig(format);
  if (await copyToClipboard(config)) {
    const label = $('usage-config-format')?.selectedOptions?.[0]?.textContent ?? format;
    toast(`${label} copied.`, 'ok');
  } else {
    toast('Copy failed.', 'bad');
  }
});

async function loadPlaygroundModels() {
  const select = $('pg-model');
  if (!select) return;
  try {
    const status = await api('/admin/status');
    const ids = [...new Set(status.models.map((entry) => entry.model))].sort();
    // The gateway's own alias is offered first: it always resolves to the
    // best free model for the moment, so a demo keeps working after an
    // allowlist change.
    select.replaceChildren(el('option', { value: 'mukto-auto/free', text: 'mukto-auto/free' }));
    for (const id of ids) {
      select.append(el('option', { value: id, text: id }));
    }
    // The curated auto model is the friendlier default than whichever id
    // happens to sort first.
    const preferred = [...select.options].find((option) => /\/free$|^kilo-auto/.test(option.value));
    if (preferred) select.value = preferred.value;
    updateSnippets();
  } catch (error) {
    toast(error.message, 'bad');
  }
}

function updateSnippets() {
  const model = $('pg-model')?.value || 'gpt-4o-mini';
  const base = window.location.origin;
  const token = revealedGatewayToken || TOKEN_PLACEHOLDER;
  const curl = `curl ${base}/v1/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer ${token}" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello!"}]}'`;
  const js = `const res = await fetch('${base}/v1/chat/completions', {\n  method: 'POST',\n  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ${token}' },\n  body: JSON.stringify({ model: '${model}', messages: [{ role: 'user', content: 'Hello!' }] }),\n});\nconst data = await res.json();\nconsole.log(data.choices[0].message.content);`;
  const php = `<?php\n$ch = curl_init('${base}/v1/chat/completions');\ncurl_setopt($ch, CURLOPT_HTTPHEADER, ['Content-Type: application/json', 'Authorization: Bearer ${token}']);\ncurl_setopt($ch, CURLOPT_POSTFIELDS, json_encode(['model'=>'${model}','messages'=>[['role'=>'user','content'=>'Hello!']]]));\ncurl_setopt($ch, CURLOPT_RETURNTRANSFER, true);\n$res = curl_exec($ch);\necho $res;`;
  const opencode = `{\n  "provider": "openai-compatible",\n  "baseURL": "${base}/v1",\n  "apiKey": "${token}",\n  "model": "${model}"\n}`;
  const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
  set('pg-snippet-curl', curl);
  set('pg-snippet-js', js);
  set('pg-snippet-php', php);
  set('pg-snippet-opencode', opencode);
}

$('pg-model')?.addEventListener('change', updateSnippets);

$('pg-send')?.addEventListener('click', async () => {
  const model = $('pg-model').value;
  const message = $('pg-message').value.trim();
  if (!message) { toast('Enter a message.', 'bad'); return; }
  const output = $('pg-output');
  output.textContent = '';
  const served = $('pg-served');
  if (served) { served.textContent = ''; served.hidden = true; }
  const controller = new AbortController();
  pgAbort = controller;
  $('pg-cancel').hidden = false;
  $('pg-send').disabled = true;
  const usage = $('pg-usage');
  if (usage) { usage.textContent = ''; usage.hidden = true; }
  const startedAt = performance.now();
  try {
    const system = $('pg-system')?.value?.trim() ?? '';
    const temperatureRaw = Number($('pg-temperature')?.value ?? 0.7);
    const temperature = Number.isFinite(temperatureRaw) ? Math.min(2, Math.max(0, temperatureRaw)) : 0.7;
    // No Authorization header: the server resolves the router with the admin
    // session, so the gateway token never enters this page.
    const res = await fetch('/admin/playground/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, system, temperature, messages: [{ role: 'user', content: message }], stream: true }),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text();
      output.textContent = `Error ${res.status}: ${text}`;
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          // The gateway answers with the model that actually served the
          // request, which is not the alias the client asked for.
          if (json.model && served && served.hidden) {
            served.replaceChildren(
              el('span', { class: 'playground__served-label', text: 'Served by' }),
              el('code', { text: json.model }),
            );
            served.hidden = false;
          }
          const delta = json.choices?.[0]?.delta?.content ?? json.choices?.[0]?.message?.content ?? '';
          if (delta) output.textContent += delta;
        } catch {
          // ignore non-JSON chunks
        }
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') output.textContent += `\nError: ${error.message}`;
  } finally {
    if (usage) {
      const elapsed = Math.round(performance.now() - startedAt);
      usage.textContent = `Round trip ${elapsed} ms. Token usage is reported only when the provider returns a usage block.`;
      usage.hidden = false;
    }
    const prompt = $('pg-message').value.trim();
    if (prompt && !pgHistory.includes(prompt)) {
      pgHistory.push(prompt);
      if (pgHistory.length > 8) pgHistory.shift();
      refreshPgHistory();
    }
    pgAbort = null;
    $('pg-cancel').hidden = true;
    $('pg-send').disabled = false;
    updateSnippets();
  }
});

$('pg-cancel')?.addEventListener('click', () => {
  if (pgAbort) pgAbort.abort();
});

$('pg-clear')?.addEventListener('click', () => {
  $('pg-message').value = '';
  $('pg-output').textContent = '';
});

/* ------------------------------------------------------------------ *
 * Harnesses
 * ------------------------------------------------------------------ */

/**
 * Build the harness setup blocks.
 *
 * The base URL and the token are the only moving parts, so every block is
 * generated rather than hand-written in the HTML: a copy button can never
 * hand out a stale port, and the token stays a placeholder until the operator
 * reveals it.
 */
function renderHarnesses() {
  const origin = window.location.origin || 'http://127.0.0.1:8787';
  const host = origin.replace(/^https?:\/\//, '').replace(/\/v1$/, '');
  const token = revealedGatewayToken || TOKEN_PLACEHOLDER;
  const set = (id, text) => {
    const node = $(id);
    if (node) node.textContent = text;
  };

  set(
    'hn-claude-ps',
    [
      `$env:ANTHROPIC_BASE_URL = "http://${host}"`,
      `$env:ANTHROPIC_AUTH_TOKEN = "${token}"`,
      '# optional: pin one allowlisted model instead of letting the router choose',
      '# $env:ANTHROPIC_MODEL = "mukto-auto/free"',
      'claude',
    ].join('\n'),
  );

  set(
    'hn-claude-sh',
    [
      `export ANTHROPIC_BASE_URL="http://${host}"`,
      `export ANTHROPIC_AUTH_TOKEN="${token}"`,
      'claude',
    ].join('\n'),
  );

  set(
    'hn-codex',
    [
      'model = "mukto-auto/free"',
      'model_provider = "muktodwar"',
      '',
      '[model_providers.muktodwar]',
      'name = "MuktoDwar"',
      `base_url = "${origin}/v1"`,
      'env_key = "MUKTODWAR_TOKEN"',
      'wire_api = "chat"',
      '',
      '# then, in the shell that launches Codex:',
      `#   $env:MUKTODWAR_TOKEN = "${token}"`,
      '#   codex',
    ].join('\n'),
  );

  set(
    'hn-openai',
    [
      `OPENAI_BASE_URL="${origin}/v1"`,
      `OPENAI_API_KEY="${token}"`,
      'OPENAI_MODEL="mukto-auto/free"',
    ].join('\n'),
  );
}

$('hn-reveal')?.addEventListener('click', async () => {
  try {
    const token = await revealGatewayToken();
    if (!token) {
      toast('No gateway token is configured yet.', 'bad');
      return;
    }
    // `renderHarnesses` reads `revealedGatewayToken`, which the call above has
    // just populated, so every block is rebuilt with the real value.
    renderHarnesses();
    toast('Token revealed for this page.', 'ok');
  } catch (error) {
    toast(error.message, 'bad');
  }
});

document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const id = btn.getAttribute('data-copy');
    const text = $(id)?.textContent ?? '';
    if (await copyToClipboard(text)) toast('Copied.', 'ok');
    else toast('Copy failed.', 'bad');
  });
});

// Load playground models after entering console
const _origEnterConsole = enterConsole;
// hook not needed; call in refreshAll? Instead load on first tab click.

// Playground prompt history (in-memory, lightweight).
const pgHistory = [];
const pgHistorySelect = $('pg-history');
function refreshPgHistory() {
  if (!pgHistorySelect) return;
  pgHistorySelect.replaceChildren(el('option', { value: '', text: '— select a previous prompt —' }));
  for (const prompt of pgHistory.slice().reverse()) {
    pgHistorySelect.append(el('option', { value: prompt, text: prompt.slice(0, 60) }));
  }
}
pgHistorySelect?.addEventListener('change', () => {
  const value = pgHistorySelect.value;
  if (value) $('pg-message').value = value;
});

// push to history on send (wrap pg-send handler already defined; add push in finally)
const _origPgSend = null;

function render() {
  renderStatusBar();
  renderProviders();
  renderModels();
  renderRouting();
  renderHealth();
}

function renderStatusBar() {
  const enabled = state.config.providers.filter((p) => p.enabled).length;
  $('pill-providers-text').textContent = String(enabled);
  $('pill-models-text').textContent = String(state.status.models.length);

  const server = $('pill-server');
  server.dataset.state = 'ok';
  $('pill-server-text').textContent = 'online';
}

function renderProviders() {
  const list = $('provider-list');
  list.replaceChildren();
  const providers = state.config.providers;
  const empty = $('providers-empty');
  empty.hidden = providers.length > 0;
  if (providers.length === 0) {
    empty.replaceChildren();
    empty.append(
      el('span', { class: 'sym', style: 'font-size:24px;display:block;margin-bottom:6px', 'aria-hidden': 'true', text: '⬢' }),
      el('strong', { text: 'No providers yet' }),
      el('span', { text: 'Add your first provider to start routing requests.' }),
    );
  }

  for (const provider of providers) {
    const keys = provider.keys.length;
    const models = provider.models.length;
    const catalog = (state.catalog?.providers ?? []).find(
      (entry) => entry.kind === provider.kind,
    );

    const icon = el('span', {
      class: 'row__icon',
      'data-state': provider.enabled ? 'on' : 'off',
      'aria-hidden': 'true',
      text: provider.enabled ? '◉' : '○',
    });

    const title = el('div', { class: 'row__title' }, [
      el('span', { text: provider.label }),
      el('span', { class: 'tag', text: provider.kind }),
      provider.anonymous ? el('span', { class: 'tag', text: 'anonymous' }) : null,
      el('span', {
        class: `tag ${provider.enabled ? 'tag--ok' : ''}`,
        text: provider.enabled ? 'enabled' : 'disabled',
      }),
      catalog
        ? el('span', {
            class: `tag ${catalog.shipStatus === 'VERIFIED' ? 'tag--ok' : 'tag--warn'}`,
            title:
              catalog.shipStatus === 'VERIFIED'
                ? 'The free tier, the payment-method rule and the model ids were confirmed.'
                : catalog.shipStatus === 'BLOCKED'
                  ? 'The free tier refuses calls from outside the provider.'
                  : 'The free status could not be confirmed in full.',
            text: catalog.shipStatus.toLowerCase(),
          })
        : null,
    ]);

    const meta = el('div', { class: 'row__meta' }, [
      el('span', { text: `${models} model${models === 1 ? '' : 's'}` }),
      el('span', { text: `${keys} key${keys === 1 ? '' : 's'}` }),
      el('span', { text: `priority ${provider.priority}` }),
    ]);

    const actions = el('div', { class: 'row__actions' }, [
      el('button', {
        type: 'button',
        class: 'icon-btn',
        title: 'Edit',
        'aria-label': `Edit ${provider.label}`,
        onclick: () => openProviderDialog(provider),
      }, [el('span', { class: 'sym', 'aria-hidden': 'true', text: '✎' })]),
      el('button', {
        type: 'button',
        class: 'icon-btn',
        title: 'Delete',
        'aria-label': `Delete ${provider.label}`,
        onclick: () => void deleteProvider(provider),
      }, [el('span', { class: 'sym', 'aria-hidden': 'true', text: '✕' })]),
    ]);

    list.append(el('li', { class: 'row' }, [icon, el('div', { class: 'row__main' }, [title, meta]), actions]));
  }
}

function renderModels() {
  const list = $('model-list');
  list.replaceChildren();
  const entries = state.status.models;
  const modelsEmpty = $('models-empty');
  const query = ($('model-search')?.value ?? '').trim().toLowerCase();
  const visible = query
    ? entries.filter(
        (entry) =>
          entry.model.toLowerCase().includes(query) ||
          entry.providerLabel.toLowerCase().includes(query),
      )
    : entries;

  const search = $('model-search-count');
  if (search) {
    search.textContent = query
      ? `${visible.length} of ${entries.length} model(s)`
      : `${entries.length} model(s)`;
  }

  modelsEmpty.hidden = visible.length > 0;
  if (visible.length === 0) {
    modelsEmpty.replaceChildren();
    modelsEmpty.append(
      el('span', { class: 'sym', style: 'font-size:24px;display:block;margin-bottom:6px', 'aria-hidden': 'true', text: '❖' }),
      el('strong', { text: query ? 'No model matches the filter' : 'No free models allowlisted' }),
      el('span', {
        text: query
          ? 'Clear the filter to see every allowlisted model.'
          : 'Allowlist models from the Providers tab to enable routing.',
      }),
    );
  }

  for (const entry of visible) {
    const status = entry.verified
      ? el('span', { class: 'tag tag--ok', text: 'verified' })
      : el('span', { class: 'tag tag--warn', text: 'unverified' });

    list.append(
      el('tr', {}, [
        el('td', { class: 'table__model' }, [
          el('code', { title: entry.model, text: entry.model }),
        ]),
        el('td', { text: entry.providerLabel }),
        el('td', {}, [status]),
      ]),
    );
  }
}

function renderRouting() {
  const routing = state.config.routing;
  $('routing-mode').value = routing.mode;
  $('routing-default').value = routing.defaultModel;
  $('routing-attempts').value = String(routing.maxAttempts);
  $('routing-cooldown').value = String(routing.cooldownMs);
  $('weight-priority').value = String(routing.weights.priority);
  $('weight-latency').value = String(routing.weights.latency);
  $('weight-health').value = String(routing.weights.health);
}

function renderHealth() {
  const body = $('status-body');
  body.replaceChildren();
  const rows = state.status.health ?? [];
  const statusEmpty = $('status-empty');
  statusEmpty.hidden = rows.length > 0;
  if (rows.length === 0) {
    statusEmpty.replaceChildren();
    statusEmpty.append(
      el('span', { class: 'sym', style: 'font-size:24px;display:block;margin-bottom:6px', 'aria-hidden': 'true', text: '◴' }),
      el('strong', { text: 'No provider contacted yet' }),
      el('span', { text: 'Send a request through the gateway to see health data.' }),
    );
  }

  for (const row of rows) {
    const cooling = row.cooldownUntil > Date.now();
    const broken = row.breakerOpenUntil > Date.now();
    const stateText = broken ? 'breaker open' : cooling ? 'cooldown' : row.consecutiveFailures > 0 ? 'degraded' : 'healthy';
    const tone = broken || cooling ? 'bad' : row.consecutiveFailures > 0 ? 'warn' : 'ok';

    body.append(
      el('tr', {}, [
        el('td', { text: row.providerId }),
        el('td', { text: row.keyId }),
        el('td', {}, [el('span', { class: `tag tag--${tone}`, text: stateText })]),
        el('td', { text: row.latencyMs === null ? '—' : `${Math.round(row.latencyMs)} ms` }),
        el('td', { text: String(row.successes) }),
        el('td', { text: String(row.failures) }),
      ]),
    );
  }
}

/* ------------------------------------------------------------------ *
 * Routing save
 * ------------------------------------------------------------------ */

$('btn-save-routing').addEventListener('click', async () => {
  const body = {
    mode: $('routing-mode').value,
    defaultModel: $('routing-default').value.trim(),
    maxAttempts: Number($('routing-attempts').value),
    cooldownMs: Number($('routing-cooldown').value),
    weights: {
      priority: Number($('weight-priority').value),
      latency: Number($('weight-latency').value),
      health: Number($('weight-health').value),
    },
  };
  try {
    state.config = await api('/admin/routing', { method: 'PUT', body: JSON.stringify(body) });
    toast('Routing settings saved.', 'ok');
    await refreshAll();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* ------------------------------------------------------------------ *
 * Provider editor
 * ------------------------------------------------------------------ */

$('btn-add-provider').addEventListener('click', () => openProviderDialog(null));
$('provider-cancel').addEventListener('click', async () => {
  if (providerDirty) {
    const ok = await confirmDialog('Discard unsaved changes?', 'Unsaved changes');
    if (!ok) return;
  }
  $('provider-dialog').close();
});

$('provider-dialog').addEventListener('input', markProviderDirty);
$('provider-dialog').addEventListener('change', markProviderDirty);

let providerDirty = false;

function markProviderDirty() {
  providerDirty = true;
}

/**
 * Show the keys a provider already has.
 *
 * A key can only be replaced or removed here; its value is never sent to
 * the browser, so the chips carry the label and the state only.
 */
function renderProviderKeys(provider) {
  const container = $('provider-keys');
  if (!container) return;
  container.replaceChildren();
  if (!provider?.keys?.length) return;

  for (const key of provider.keys) {
    const chip = el('span', { class: 'chip', 'data-key-id': key.id }, [
      el('span', { text: `${key.label ?? key.id} (${key.enabled ? 'enabled' : 'disabled'})` }),
      el('button', {
        type: 'button',
        class: 'btn btn--danger',
        text: 'Remove',
        'data-remove-key': key.id,
      }),
    ]);
    const button = chip.querySelector('[data-remove-key]');
    button?.addEventListener('click', async () => {
      const ok = await confirmDialog(`Remove key "${key.label ?? key.id}"?`, 'Remove key');
      if (!ok) return;
      try {
        state.config = await api(
          `/admin/providers/${encodeURIComponent(provider.id)}/keys/${encodeURIComponent(key.id)}`,
          { method: 'DELETE' },
        );
        toast('Key removed.', 'ok');
        const updated = state.config.providers.find((entry) => entry.id === provider.id);
        renderProviderKeys(updated);
      } catch (error) {
        toast(error.message, 'bad');
      }
    });
    container.append(chip);
  }
}

function openProviderDialog(provider) {
  if (!state.catalog) {
    toast('Still loading providers. Please wait.', 'bad');
    return;
  }
  state.editing = provider ?? null;
  providerDirty = false;
  const kindSelect = $('provider-kind');
  kindSelect.replaceChildren();

  for (const entry of state.catalog.providers) {
    kindSelect.append(el('option', { value: entry.kind, text: entry.label }));
  }

  $('provider-dialog-title').textContent = provider ? 'Edit provider' : 'Add provider';
  $('provider-kind').value = provider?.kind ?? 'gemini';
  $('provider-label').value = provider?.label ?? '';
  $('provider-id').value = provider?.id ?? '';
  $('provider-id').disabled = Boolean(provider);
  $('provider-key').value = '';
  $('provider-base-url').value = provider?.baseUrl ?? '';
  $('provider-priority').value = String(provider?.priority ?? 100);
  $('provider-enabled').checked = provider?.enabled ?? false;
  $('provider-anonymous').checked = provider?.anonymous ?? false;

  renderModelChips(provider);
  renderProviderKeys(provider);
  $('provider-dialog').showModal();
  syncKindBehaviour();
  // The allowlist only knows whether it overflows once the dialog is open
  // and the list has been laid out.
  updateModelListState();
}

$('provider-kind').addEventListener('change', () => {
  renderModelChips(state.editing);
  renderProviderKeys(state.editing);
  syncKindBehaviour();
});

async function testConnection() {
  const kind = $('provider-kind').value;
  const baseUrl = $('provider-base-url').value.trim();
  const apiKey = $('provider-key').value.trim();
  try {
    const result = await api('/admin/providers/test-connection', {
      method: 'POST',
      body: JSON.stringify({ kind, baseUrl: baseUrl || undefined, apiKey: apiKey || undefined }),
    });
    if (result.ok) toast(`Connected. ${result.modelCount} model(s) available.`, 'ok');
    else toast(result.detail ? `Connection failed. ${result.detail}` : `Connection returned status ${result.status}.`, 'bad');
  } catch (error) {
    toast(error.message, 'bad');
  }
}

/**
 * Build one model chip for the allowlist.
 *
 * The second child always holds the model id: the save handler and the
 * filter read the id from there.
 */
function modelChip(id, options = {}) {
  const selected = options.selected === true;
  const verified = options.verified === true;
  const tags = [];
  if (!verified) tags.push(el('span', { class: 'tag tag--warn', text: 'unverified' }));
  if (options.tag) tags.push(el('span', { class: 'tag', text: options.tag }));
  const chip = el('span', {
    class: 'chip',
    role: 'checkbox',
    tabindex: '0',
    'data-model-id': id,
    'aria-checked': String(selected),
    'data-selected': String(selected),
    // Only catalogue models are known to be free. A fetched model is not,
    // so it is never selected by "Select all free".
    'data-free': String(options.free === true),
    'data-unverified': String(!verified),
    title: options.title ?? '',
  }, [
    el('span', { 'aria-hidden': 'true', text: selected ? '\u2713' : '\u25CB' }),
    el('span', { text: id }),
    ...tags,
  ]);

  const toggle = () => {
    const next = chip.dataset.selected !== 'true';
    chip.dataset.selected = String(next);
    chip.setAttribute('aria-checked', String(next));
    chip.firstChild.textContent = next ? '\u2713' : '\u25CB';
  };
  chip.addEventListener('click', toggle);
  chip.addEventListener('keydown', (event) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      toggle();
    }
  });

  return chip;
}

/**
 * Fetch the provider's own model list and add it to the allowlist.
 *
 * The fetched models are added next to the catalogue ones instead of
 * replacing them, and they arrive unselected: the gateway only serves a
 * model once the administrator has confirmed it is free.
 */
async function fetchRemoteModels() {
  const kind = $('provider-kind').value;
  const baseUrl = $('provider-base-url').value.trim();
  const apiKey = $('provider-key').value.trim();
  const button = $('provider-fetch-models');
  if (button) button.disabled = true;
  try {
    const result = await api('/admin/providers/test-connection', {
      method: 'POST',
      body: JSON.stringify({ kind, baseUrl: baseUrl || undefined, apiKey: apiKey || undefined }),
    });
    if (!result.ok) {
      toast(
        result.detail
          ? `The provider did not return a model list. ${result.detail}`
          : `The provider did not return a model list (HTTP ${result.status}).`,
        'bad',
      );
      return;
    }
    const ids = Array.isArray(result.models) ? result.models : [];
    if (ids.length === 0) {
      toast('The provider returned an empty model list.', 'bad');
      return;
    }

    const container = $('provider-models');
    const known = new Set(
      [...container.querySelectorAll('.chip')].map((chip) => chip.dataset.modelId),
    );
    const manual = container.querySelector('#manual-model');
    let added = 0;
    for (const id of ids) {
      if (known.has(id)) continue;
      known.add(id);
      const chip = modelChip(id, {
        selected: false,
        free: false,
        verified: false,
        tag: 'remote',
        title:
          'Fetched from the provider. The free status is not verified here, so confirm it with the provider before selecting it.',
      });
      if (manual) container.insertBefore(chip, manual);
      else container.append(chip);
      added += 1;
    }

    const total = Number.isFinite(result.total) ? result.total : ids.length;
    updateModelListState();
    toast(
      added > 0
        ? `Fetched ${total} model(s); ${added} added, unselected.`
        : `Fetched ${total} model(s); all of them were already listed.`,
      'ok',
    );
  } catch (error) {
    toast(error.message, 'bad');
  } finally {
    if (button) button.disabled = false;
  }
}

$('provider-test-connection')?.addEventListener('click', testConnection);
$('provider-fetch-models')?.addEventListener('click', fetchRemoteModels);

function syncKindBehaviour() {
  const kind = $('provider-kind').value;
  const catalog = state.catalog.providers.find((entry) => entry.kind === kind);
  if (!catalog) return;

  const keyField = $('provider-key').closest('.field');
  const anonymousBox = $('provider-anonymous').closest('.checkbox');

  if (catalog.requiresKey) {
    keyField.hidden = false;
    anonymousBox.hidden = false;
  } else {
    keyField.hidden = true;
    anonymousBox.hidden = false;
  }

  renderProviderNotes(catalog);

  // Preselect the label and id for a new provider.
  const isCustom = kind === 'custom';
  if (!state.editing) {
    if (!$('provider-label').value) $('provider-label').value = catalog.label;
    if (!$('provider-id').value) $('provider-id').value = kind;
    // For built-in providers, auto-select all catalog models.
    if (!isCustom) {
      for (const chip of document.querySelectorAll('#provider-models .chip')) {
        chip.dataset.selected = 'true';
        chip.setAttribute('aria-checked', 'true');
        if (chip.firstChild) chip.firstChild.textContent = '✓';
      }
    }
  }

  // Custom providers need manual name/id/model; built-ins are auto-filled.
  $('provider-label').disabled = !isCustom && !state.editing;
  $('provider-id').disabled = Boolean(state.editing) || !isCustom;
}

/**
 * Show what the catalogue knows about the selected provider.
 *
 * The free terms and the caveats are the difference between "this provider
 * is free" and "this provider is free, for now, with these limits".
 */
function renderProviderNotes(catalog) {
  const container = $('provider-caveats');
  if (!container) return;
  container.replaceChildren();

  const lines = [];
  if (catalog.freeTerms) lines.push(catalog.freeTerms);
  for (const caveat of catalog.caveats ?? []) lines.push(caveat);

  const status = {
    VERIFIED:
      'Ship status: VERIFIED. The free tier, the payment-method rule and the model ids were confirmed against the source recorded on each model.',
    UNVERIFIED:
      'Ship status: UNVERIFIED. One of the three could not be confirmed, so this provider ships disabled.',
    BLOCKED:
      'Ship status: BLOCKED. The free tier exists but refuses calls from outside the provider\'s own client, so it cannot be served from this gateway.',
  }[catalog.shipStatus] ?? '';

  const statusNode = $('provider-note-status');
  if (statusNode) {
    statusNode.textContent = status;
    statusNode.dataset.shipStatus = catalog.shipStatus ?? 'UNVERIFIED';
  }

  const details = $('provider-notes-details');
  if (details) details.hidden = lines.length === 0;

  for (const line of lines) container.append(el('li', { text: line }));
}

/**
 * Report how many models the allowlist holds and whether it overflows.
 *
 * The list is a bounded scroll area, so the count and the overflow state
 * are what tell the administrator that there is more below the fold.
 */
function updateModelListState() {
  const container = $('provider-models');
  if (!container) return;
  const chips = [...container.querySelectorAll('.chip')];
  const shown = chips.filter((chip) => !chip.hidden).length;
  const count = $('provider-model-count');
  if (count) {
    count.textContent = shown === chips.length ? `${chips.length} model(s)` : `${shown} of ${chips.length}`;
  }
  container.dataset.overflow = container.scrollHeight > container.clientHeight + 1 ? 'true' : 'false';
  container.dataset.empty = chips.length === 0 ? 'true' : 'false';
}

function renderModelChips(provider) {
  const container = $('provider-models');
  container.replaceChildren();

  const kind = $('provider-kind').value;
  const catalog = state.catalog.providers.find((entry) => entry.kind === kind);
  const selected = new Set((provider?.models ?? []).map((model) => model.id));

  const search = $('provider-model-search');
  if (search) {
    search.value = '';
    search.oninput = () => {
      const q = search.value.trim().toLowerCase();
      for (const chip of container.querySelectorAll('.chip')) {
        const id = chip.dataset.modelId ?? '';
        chip.hidden = q !== '' && !id.toLowerCase().includes(q);
      }
      updateModelListState();
    };
  }

  for (const model of catalog.models) {
    const meta = [
      model.contextWindow ? `context ${model.contextWindow}` : null,
      model.maxOutputTokens ? `max out ${model.maxOutputTokens}` : null,
      model.source,
    ].filter(Boolean).join(' · ');
    const chip = modelChip(model.id, {
      selected: selected.has(model.id),
      free: true,
      verified: model.verified === true,
      tag: model.contextWindow ? `${Math.round(model.contextWindow / 1000)}k` : null,
      title: meta,
    });

    container.append(chip);
  }

  if (catalog.models.length === 0) {
    container.append(
      el('p', {
        class: 'field__hint',
        text:
          kind === 'openrouter'
            ? 'OpenRouter free models are catalogue entries ending in ":free". Add one by hand below.'
            : 'No model list was confirmed for this provider at the verification date. Add one by hand below.',
      }),
    );
    const input = el('input', {
      class: 'field__input',
      id: 'manual-model',
      placeholder: 'model id',
      spellcheck: 'false',
    });
    container.append(input);
  }

  updateModelListState();
}

const selectAllBtn = $('provider-select-all');
const clearModelsBtn = $('provider-clear-models');
if (selectAllBtn) {
  selectAllBtn.addEventListener('click', () => {
    // Only the catalogue models are known to be free. A model fetched from
    // the provider has to be confirmed by the administrator first, so it is
    // never selected in bulk.
    for (const chip of document.querySelectorAll('#provider-models .chip')) {
      if (chip.hidden) continue;
      if (chip.dataset.free !== 'true') continue;
      chip.dataset.selected = 'true';
      chip.setAttribute('aria-checked', 'true');
      chip.firstChild.textContent = '\u2713';
    }
  });
}
if (clearModelsBtn) {
  clearModelsBtn.addEventListener('click', () => {
    for (const chip of document.querySelectorAll('#provider-models .chip')) {
      chip.dataset.selected = 'false';
      chip.setAttribute('aria-checked', 'false');
      chip.firstChild.textContent = '\u25CB';
    }
  });
}

$('provider-form').addEventListener('submit', async (event) => {
  event.preventDefault();

  const kind = $('provider-kind').value;
  const catalog = state.catalog.providers.find((entry) => entry.kind === kind);
  const selected = [...document.querySelectorAll('#provider-models .chip')]
    .filter((chip) => chip.dataset.selected === 'true')
    .map((chip) => chip.querySelector('span:nth-child(2)')?.textContent ?? '');

  const models = selected.map((id) => {
    const known = catalog.models.find((model) => model.id === id);
    return {
      id,
      free: true,
      verified: known?.verified ?? false,
      ...(known?.contextWindow ? { contextWindow: known.contextWindow } : {}),
      ...(known?.maxOutputTokens ? { maxOutputTokens: known.maxOutputTokens } : {}),
      ...(known?.source ? { source: known.source } : {}),
    };
  });

  const manual = $('manual-model');
  if (manual && manual.value.trim()) {
    models.push({ id: manual.value.trim(), free: true, verified: false });
  }

  const payload = {
    id: $('provider-id').value.trim(),
    kind,
    label: $('provider-label').value.trim(),
    enabled: $('provider-enabled').checked,
    anonymous: $('provider-anonymous').checked,
    priority: Number($('provider-priority').value),
    baseUrl: $('provider-base-url').value.trim() || undefined,
    models,
  };

  const key = $('provider-key').value;
  if (key) payload.apiKey = key;

  try {
    state.config = await api('/admin/providers', { method: 'POST', body: JSON.stringify(payload) });
    providerDirty = false;
    $('provider-dialog').close();
    toast('Provider saved.', 'ok');
    await refreshAll();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

async function deleteProvider(provider) {
  const confirmed = await confirmDialog(
    `Delete "${provider.label}"? Its stored API keys will be removed as well. This cannot be undone.`,
    'Delete provider',
  );
  if (!confirmed) return;
  try {
    state.config = await api(`/admin/providers/${encodeURIComponent(provider.id)}`, { method: 'DELETE' });
    toast('Provider deleted.', 'ok');
    await refreshAll();
  } catch (error) {
    toast(error.message, 'bad');
  }
}

/* ------------------------------------------------------------------ *
 * Token rotation
 * ------------------------------------------------------------------ */

$('btn-rotate-gateway').addEventListener('click', async () => {
  if (!window.confirm('Rotate the gateway token?\n\nEvery client using the old token will stop working.')) return;
  try {
    const result = await api('/admin/tokens/gateway/rotate', { method: 'POST' });
    showToken(result.token);
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('btn-rotate-admin').addEventListener('click', async () => {
  if (!(await confirmDialog('Rotate the administrator token? Every active admin session will end immediately.', 'Rotate token'))) return;
  try {
    const result = await api('/admin/tokens/admin/rotate', { method: 'POST' });
    showToken(result.token);
    await lockConsole();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function showToken(token) {
  $('token-output-value').textContent = token;
  $('token-output').hidden = false;
  toast('New token generated. Copy it now.', 'ok');
}

$('token-output-copy')?.addEventListener('click', async () => {
  const text = $('token-output-value').textContent || '';
  if (await copyToClipboard(text)) toast('Token copied.', 'ok');
  else toast('Copy failed. Select the token manually.', 'bad');
});
