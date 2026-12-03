import { api, authStore, startGoogleLogin, handleAuthCallback, logout } from './api.js';
import { t, getLang, setLang } from './i18n.js';

const {
  $,
  $$,
  esc,
  icons,
  fmt,
  toast,
  theme,
  preset,
  select,
  openDialog,
  closeDialog,
  Chart,
  DataTable,
  columnMenu,
  bulk,
  toCSV,
  download,
  Combobox,
  upgradeSelects,
  upgradePickers,
} = window.DS;

const appEl = $('#app');
const authEl = $('#auth-view');
const pageContent = $('#page-content');

const DEFAULT_SETTINGS = { units: 'metric', preferredCurrency: 'USD', dateFormat: 'YYYY-MM-DD', notifications: true };

function readJsonCache(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

const state = {
  vehicles: readJsonCache('fuelsync_vehicles_cache', []),
  activeVehicleId: localStorage.getItem('activeVehicleId') || '',
  settings: { ...DEFAULT_SETTINGS, ...readJsonCache('fuelsync_settings_cache', {}) },
  brands: [],
  categories: [],
};

let activeTable = null;
let bulkExportHandler = null;
let renderSeq = 0;

function getRoute() {
  let p = window.location.pathname.replace(/^\/app/, '') || '/';
  if (p !== '/' && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

function navigate(path) {
  const full = path.startsWith('/app') ? path : `/app${path === '/' ? '' : path}`;
  window.history.pushState({}, '', full);
  if (appEl) appEl.dataset.mnav = '';
  render();
}

window.addEventListener('popstate', render);
window.addEventListener('fuelsync:unauthorized', () => navigate('/login'));

function formatDate(tsOrIso) {
  if (!tsOrIso) return '—';
  const d = new Date(tsOrIso);
  if (Number.isNaN(d.getTime())) return '—';
  return fmt.date(d.getTime());
}

function formatMoney(amount, currency) {
  const n = Number(amount || 0);
  return `${n.toFixed(2)} ${currency || state.settings.preferredCurrency || 'USD'}`;
}

function unitLabels() {
  const imp = state.settings.units === 'imperial';
  return { dist: imp ? 'mi' : 'km', vol: imp ? 'gal' : 'L', eff: imp ? 'MPG' : 'km/L' };
}

function buildSuggestionList(entries) {
  const map = new Map();
  for (const entry of entries) {
    const raw = typeof entry === 'string' ? entry : entry?.text;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) continue;
    const ts = typeof entry === 'object' && entry !== null ? Number(entry.ts || 0) : 0;
    const key = text.toLowerCase();
    const cur = map.get(key);
    if (!cur) {
      map.set(key, { text, count: 1, lastTs: ts });
    } else {
      cur.count += 1;
      if (ts >= cur.lastTs) {
        cur.text = text;
        cur.lastTs = ts;
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => (b.count - a.count) || (b.lastTs - a.lastTs) || a.text.localeCompare(b.text))
    .map((x) => x.text);
}

function formatReminderThreshold(r) {
  const parts = [];
  if (r.distanceInterval > 0) parts.push(`${fmt.int(r.distanceInterval)} ${r.unit || unitLabels().dist}`);
  if (r.monthsInterval > 0) parts.push(`${fmt.int(r.monthsInterval)} mo`);
  if (parts.length) return parts.join(' / ');
  if (r.threshold != null) return `${r.threshold}${r.unit ? ` ${r.unit}` : ''}`;
  return '—';
}

function computeReminderStatus(r, currentOdo, todayMs = Date.now()) {
  const checks = [];
  const uDist = r.unit || unitLabels().dist;

  if (r.distanceInterval > 0 && r.lastOdometer != null && currentOdo != null) {
    const remDist = (Number(r.lastOdometer) + Number(r.distanceInterval)) - Number(currentOdo);
    const sev = remDist <= 0 ? 2 : remDist <= Number(r.distanceInterval) * 0.1 ? 1 : 0;
    const txt = remDist <= 0 ? `${fmt.int(Math.abs(remDist))} ${uDist} over` : `${fmt.int(remDist)} ${uDist} left`;
    checks.push({ sev, txt });
  }

  if (r.monthsInterval > 0) {
    const baseStr = r.lastDate || r.createdAt;
    const baseDate = baseStr ? new Date(baseStr) : null;
    if (baseDate && !Number.isNaN(baseDate.getTime())) {
      const dueDate = new Date(baseDate.getTime());
      dueDate.setMonth(dueDate.getMonth() + Number(r.monthsInterval));
      const remDays = Math.ceil((dueDate.getTime() - todayMs) / 86400000);
      const sev = remDays <= 0 ? 2 : remDays <= 14 ? 1 : 0;
      const txt = remDays <= 0 ? `${Math.abs(remDays)}d over` : `${remDays}d left`;
      checks.push({ sev, txt });
    }
  }

  if (!checks.length) {
    return {
      label: r.distanceInterval || r.monthsInterval ? 'Pending' : 'Legacy',
      cls: 'b-mu',
      detail: '',
      rank: 3,
    };
  }

  const maxSev = Math.max(...checks.map((c) => c.sev));
  const detail = checks.map((c) => c.txt).join(' · ');
  if (maxSev === 2) return { label: 'Overdue', cls: 'b-er', detail, rank: 0 };
  if (maxSev === 1) return { label: 'Due soon', cls: 'b-wn', detail, rank: 1 };
  return { label: 'OK', cls: 'b-ok', detail, rank: 2 };
}

function cleanupView() {
  if (activeTable) {
    activeTable.hideStyle?.remove();
    activeTable = null;
  }
  bulkExportHandler = null;
  bulk($('#bulk-bar'), 0);
  const q = $('#global-q');
  if (q) q.value = '';
}

function syncI18nLabels() {
  for (const el of $$('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
}

function syncShellMeta(activeRoute, crumbLabel) {
  appEl.hidden = false;
  authEl.hidden = true;
  authEl.innerHTML = '';

  const normalized = activeRoute === '/' ? '/refills' : activeRoute;
  pageContent.classList.toggle('content-fit', normalized !== '/analytics' && normalized !== '/settings');
  for (const btn of $$('.rail [data-nav]')) {
    const isCur = btn.dataset.nav === normalized;
    if (isCur) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  const crumb = $('#crumb-page');
  if (crumb) crumb.textContent = crumbLabel;

  const cnt = $('#nav-vehicles-cnt');
  if (cnt) cnt.textContent = String(state.vehicles.length);

  const email = authStore.email || 'Account';
  const emailBtn = $('#user-email-btn');
  const emailMenu = $('#user-menu-email');
  if (emailBtn) emailBtn.textContent = email;
  if (emailMenu) emailMenu.textContent = email;

  const activeVeh = state.vehicles.find((v) => v.vehicleId === state.activeVehicleId);
  const sbVeh = $('#sb-vehicle');
  if (sbVeh) {
    sbVeh.textContent = activeVeh
      ? `${activeVeh.make} ${activeVeh.model} (${activeVeh.year || ''})`
      : t('common.noVehicle');
  }

  const wrap = $('#vehicle-sel-wrap');
  if (wrap) {
    wrap.innerHTML = `
      <select id="vehicle-select" class="inp" aria-label="Active vehicle">
        ${state.vehicles.length === 0
          ? `<option value="">${esc(t('common.noVehicle'))}</option>`
          : state.vehicles.map((v) => `<option value="${esc(v.vehicleId)}" ${v.vehicleId === state.activeVehicleId ? 'selected' : ''}>${esc(v.make)} ${esc(v.model)} (${esc(v.year || '')})</option>`).join('')}
      </select>
    `;
    const sel = $('#vehicle-select', wrap);
    if (sel) {
      select(sel, {
        onChange: (val) => {
          if (val === state.activeVehicleId) return;
          state.activeVehicleId = val;
          if (val) localStorage.setItem('activeVehicleId', val);
          else localStorage.removeItem('activeVehicleId');
          if (appEl) appEl.dataset.mnav = '';
          render();
        },
      });
    }
  }

  syncI18nLabels();
}

function bindShellOnce() {
  for (const btn of $$('.rail [data-nav]')) {
    btn.addEventListener('click', () => navigate(btn.dataset.nav));
  }
  $('#rail-logout-btn')?.addEventListener('click', () => logout());
  $('#user-menu-logout')?.addEventListener('click', () => logout());
  $('#user-menu-settings')?.addEventListener('click', () => navigate('/settings'));

  $('#global-q')?.addEventListener('input', (e) => {
    activeTable?.search(e.target.value);
  });

  $('#bulk-export')?.addEventListener('click', () => {
    if (bulkExportHandler) bulkExportHandler();
  });
  $('#bulk-clear')?.addEventListener('click', () => {
    activeTable?.clearSel();
  });
}

function openDrawerForm(title, bodyHtml, onSubmit, afterRender) {
  const dlg = $('#app-dlg');
  const titleEl = $('#app-dlg-title');
  const form = $('#app-dlg-form');
  const saveBtn = $('#app-dlg-save');
  const cancelBtn = $('#app-dlg-cancel');

  titleEl.textContent = title;
  cancelBtn.textContent = t('common.cancel');
  saveBtn.textContent = t('common.save');
  saveBtn.disabled = false;

  form.innerHTML = bodyHtml;
  icons(form);
  upgradeSelects(form);
  upgradePickers(form);
  if (afterRender) afterRender(form);

  form.onsubmit = async (e) => {
    e.preventDefault();
    saveBtn.disabled = true;
    try {
      await onSubmit(new FormData(form), form);
      closeDialog(dlg);
    } catch (err) {
      toast(err.message || 'Operation failed', 'er');
      saveBtn.disabled = false;
    }
  };

  openDialog(dlg);
}

function confirmAction(title, message, confirmLabel = t('common.delete')) {
  return new Promise((resolve) => {
    const dlg = $('#confirm-dlg');
    $('#confirm-dlg-title').textContent = title;
    $('#confirm-dlg-msg').textContent = message;
    const okBtn = $('#confirm-dlg-ok');
    okBtn.textContent = confirmLabel;

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener('click', onOk);
      dlg.removeEventListener('close', onClose);
      resolve(val);
    };
    const onOk = () => {
      closeDialog(dlg, 'confirm');
      finish(true);
    };
    const onClose = () => finish(dlg.returnValue === 'confirm');

    okBtn.addEventListener('click', onOk);
    dlg.addEventListener('close', onClose);
    openDialog(dlg);
  });
}

async function ensureBootstrapData(includeRefills = false) {
  if (!authStore.isAuthenticated()) return null;
  try {
    let res;
    try {
      res = await api.bootstrap.get(state.activeVehicleId, includeRefills);
    } catch (err) {
      if (!String(err.message || '').includes('(404)')) throw err;
      const [vRes, sRes] = await Promise.all([api.vehicles.list(), api.settings.get()]);
      res = { vehicles: vRes.vehicles || [], settings: sRes.settings };
    }
    state.vehicles = res.vehicles || [];
    if (res.settings) state.settings = { ...DEFAULT_SETTINGS, ...res.settings };
    if (res.activeVehicleId) {
      state.activeVehicleId = res.activeVehicleId;
    } else if (!state.activeVehicleId || !state.vehicles.some((v) => v.vehicleId === state.activeVehicleId)) {
      state.activeVehicleId = state.vehicles[0]?.vehicleId || '';
    }
    try {
      localStorage.setItem('fuelsync_vehicles_cache', JSON.stringify(state.vehicles));
      localStorage.setItem('fuelsync_settings_cache', JSON.stringify(state.settings));
      if (state.activeVehicleId) localStorage.setItem('activeVehicleId', state.activeVehicleId);
      else localStorage.removeItem('activeVehicleId');
    } catch { /* ignore storage quota errors */ }
    return res;
  } catch (err) {
    console.error('Bootstrap error:', err);
    return null;
  }
}

// --- AUTH PAGES ---
function renderLogin(errorMsg = '') {
  cleanupView();
  appEl.hidden = true;
  authEl.hidden = false;
  authEl.innerHTML = `
    <section class="panel auth-panel">
      <div class="panel-h">
        <div class="auth-brand">
          <div class="rail-logo"><i data-lucide="fuel"></i></div>
          <div class="rail-name">FUEL<span>//SYNC</span></div>
        </div>
        <div class="spacer"></div>
        <button type="button" class="btn btn-ghost btn-ic btn-sm" data-action="theme" aria-label="Toggle color theme">
          <i data-lucide="sun" class="when-dark"></i>
          <i data-lucide="moon" class="when-light"></i>
        </button>
      </div>
      <div class="panel-b auth-body">
        <div>
          <h1 class="t-h1">Sign in to FuelSync</h1>
          <p class="t-mid auth-copy">Track your vehicles, refills, and expenses.</p>
        </div>
        ${errorMsg ? `<span class="badge b-er auth-err">${esc(errorMsg)}</span>` : ''}
        <button type="button" id="google-login-btn" class="btn btn-pri auth-submit">
          <i data-lucide="log-in"></i>
          Continue with Google
        </button>
      </div>
      <div class="panel-f">
        <a href="/" class="link">&larr; Back to home</a>
        <div class="spacer"></div>
        <span class="t-meta mono">OAUTH2 // PKCE</span>
      </div>
    </section>
  `;
  icons(authEl);
  $('#google-login-btn', authEl).addEventListener('click', (e) => {
    e.currentTarget.disabled = true;
    startGoogleLogin();
  });
}

async function renderAuthCallback() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const err = params.get('error_description') || params.get('error');

  if (err) return renderLogin(err);
  if (!code) return navigate('/login');

  cleanupView();
  appEl.hidden = true;
  authEl.hidden = false;
  authEl.innerHTML = `
    <section class="panel auth-panel">
      <div class="panel-h">
        <div class="panel-t"><i data-lucide="loader"></i> Authenticating</div>
      </div>
      <div class="panel-b auth-body">
        <h1 class="t-h1">Signing you in…</h1>
        <p class="t-mid auth-copy">Completing Google authentication.</p>
      </div>
    </section>
  `;
  icons(authEl);

  try {
    await handleAuthCallback(code);
    await ensureBootstrapData();
    navigate('/refills');
  } catch (e) {
    renderLogin(e.message || 'Authentication failed');
  }
}

// --- VEHICLES ---
async function renderVehicles() {
  cleanupView();
  syncShellMeta('/vehicles', t('vehicles.title'));

  pageContent.innerHTML = `
    <div class="tbl-shell" id="vehicles-tbl">
      <div class="toolbar">
        <div class="panel-t"><i data-lucide="car"></i> ${esc(t('vehicles.title'))}</div>
        <div class="spacer"></div>
        <div class="seg seg-sm hide-sm" data-seg id="veh-den-seg" role="group" aria-label="Row density">
          <button type="button" value="ultra" aria-pressed="false">Ultra</button>
          <button type="button" value="compact" aria-pressed="true">Compact</button>
          <button type="button" value="standard" aria-pressed="false">Std</button>
        </div>
        <button type="button" class="btn btn-sm" popovertarget="cols-menu">
          <i data-lucide="columns-3"></i> Columns
        </button>
        <button type="button" class="btn btn-sm" id="export-veh-btn">
          <i data-lucide="download"></i> CSV
        </button>
        <button type="button" class="btn btn-pri btn-sm" id="add-vehicle-btn">
          <i data-lucide="plus"></i> ${esc(t('vehicles.add'))}
        </button>
      </div>
      <div class="tbl-wrap" data-density="compact">
        <table class="dt"></table>
      </div>
      <div class="tbl-foot">
        <span data-tf="range"></span>
        <div class="spacer"></div>
        <select class="inp inp-sm" data-tf="size" aria-label="Rows per page">
          <option value="25" selected>25 / pg</option>
          <option value="50">50 / pg</option>
        </select>
        <div class="pg" data-tf="pager"></div>
      </div>
    </div>
  `;
  icons(pageContent);
  upgradeSelects(pageContent);

  const cols = [
    {
      key: 'name',
      label: 'Vehicle',
      head: true,
      filter: 'text',
      sv: (v) => `${v.make} ${v.model}`,
      render: (v) => `<strong>${esc(v.make)} ${esc(v.model)}</strong>`,
    },
    { key: 'year', label: 'Year', align: 'r', type: 'num', mono: true },
    {
      key: 'fuelType',
      label: 'Fuel',
      card: 'badge',
      filter: 'select',
      fv: (v) => v.fuelType || 'Gasoline',
      render: (v) => `<span class="badge b-in">${esc(v.fuelType || 'Gasoline')}</span>`,
    },
    {
      key: 'licensePlate',
      label: 'Plate',
      mono: true,
      filter: 'text',
      fv: (v) => v.licensePlate || '',
      render: (v) => esc(v.licensePlate || '—'),
    },
    {
      key: 'odometer',
      label: 'Odometer',
      align: 'r',
      type: 'num',
      mono: true,
      render: (v) => (v.odometer ? `${fmt.int(v.odometer)} ${unitLabels().dist}` : '—'),
    },
    {
      key: 'act',
      label: 'Actions',
      act: true,
      sort: false,
      render: (v) => `
        <div class="btn-grp">
          <button type="button" class="btn btn-xs" data-edit="${esc(v.vehicleId)}">${esc(t('common.edit'))}</button>
          <button type="button" class="btn btn-xs btn-dng" data-del="${esc(v.vehicleId)}">${esc(t('common.delete'))}</button>
        </div>
      `,
    },
  ];

  const tbl = new DataTable('#vehicles-tbl', {
    key: 'vehicleId',
    data: state.vehicles,
    pageSize: 25,
    filterRow: true,
    sort: { key: 'name', dir: 'ascending' },
    cols,
  });
  activeTable = tbl;
  columnMenu($('#cols-menu'), tbl);

  const openVehicleDrawer = (v = null) => {
    openDrawerForm(
      v ? 'Edit Vehicle' : t('vehicles.add'),
      `
        <div class="form-grid">
          <div class="field"><label for="v-make">Make</label><input id="v-make" class="inp" name="make" value="${esc(v?.make || '')}" required></div>
          <div class="field"><label for="v-model">Model</label><input id="v-model" class="inp" name="model" value="${esc(v?.model || '')}" required></div>
          <div class="field"><label for="v-year">Year</label><input id="v-year" class="inp mono" name="year" type="number" value="${esc(v?.year || '')}" required></div>
          <div class="field"><label for="v-fuel">Fuel Type</label>
            <select id="v-fuel" class="inp" name="fuelType">
              ${['Gasoline', 'Diesel', 'Electric', 'Hybrid', 'LPG'].map((ft) => `<option value="${ft}" ${v?.fuelType === ft ? 'selected' : ''}>${ft}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label for="v-plate">License Plate</label><input id="v-plate" class="inp mono" name="licensePlate" value="${esc(v?.licensePlate || '')}"></div>
          <div class="field"><label for="v-tank">Tank Capacity</label><input id="v-tank" class="inp mono" name="tankCapacity" type="number" step="0.1" value="${esc(v?.tankCapacity || '')}"></div>
        </div>
        <div class="field"><label for="v-vin">VIN</label><input id="v-vin" class="inp mono" name="vin" value="${esc(v?.vin || '')}"></div>
      `,
      async (fd) => {
        const payload = {
          make: fd.get('make').trim(),
          model: fd.get('model').trim(),
          year: Number(fd.get('year')),
          fuelType: fd.get('fuelType'),
          licensePlate: fd.get('licensePlate').trim(),
          tankCapacity: fd.get('tankCapacity') ? Number(fd.get('tankCapacity')) : undefined,
          vin: fd.get('vin').trim(),
        };
        if (v) await api.vehicles.update(v.vehicleId, payload);
        else await api.vehicles.create(payload);
        await ensureBootstrapData();
        toast(v ? 'Vehicle updated' : 'Vehicle added', 'ok');
        renderVehicles();
      }
    );
  };

  $('#add-vehicle-btn', pageContent).addEventListener('click', () => openVehicleDrawer());
  $('#veh-den-seg', pageContent).addEventListener('seg', (e) => tbl.density(e.detail));
  $('#export-veh-btn', pageContent).addEventListener('click', () => {
    download('vehicles.csv', toCSV(tbl.rows, cols.filter((c) => !c.act)), 'text/csv');
  });

  tbl.tbody.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      const v = state.vehicles.find((x) => x.vehicleId === editBtn.dataset.edit);
      if (v) openVehicleDrawer(v);
      return;
    }
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      const ok = await confirmAction('Delete Vehicle', 'Delete this vehicle and all its refills/expenses?');
      if (!ok) return;
      try {
        await api.vehicles.delete(delBtn.dataset.del);
        await ensureBootstrapData();
        toast('Vehicle deleted', 'ok');
        renderVehicles();
      } catch (err) {
        toast(err.message || 'Delete failed', 'er');
      }
    }
  });
}

// --- REFILLS ---
async function renderRefills(bootPromise = null, seq = renderSeq) {
  cleanupView();
  syncShellMeta('/refills', t('refills.title'));

  let bootRes = null;
  if (!state.activeVehicleId) {
    if (bootPromise) {
      pageContent.innerHTML = `
        <section class="panel">
          <div class="panel-b"><div class="empty"><i data-lucide="loader"></i><span>${esc(t('common.loading'))}</span></div></div>
        </section>
      `;
      icons(pageContent);
      bootRes = await bootPromise;
      if (seq !== renderSeq) return;
      syncShellMeta('/refills', t('refills.title'));
    }
    if (!state.activeVehicleId) {
      pageContent.innerHTML = `
        <section class="panel">
          <div class="panel-b"><div class="empty"><i data-lucide="car"></i><span>${esc(t('common.noVehicle'))}</span></div></div>
        </section>
      `;
      icons(pageContent);
      return;
    }
  }

  pageContent.innerHTML = `
    <div class="tbl-shell" id="refills-tbl">
      <div class="toolbar">
        <div class="panel-t"><i data-lucide="fuel"></i> ${esc(t('refills.title'))}</div>
        <div class="spacer"></div>
        <div class="seg seg-sm hide-sm" data-seg id="ref-den-seg" role="group" aria-label="Row density">
          <button type="button" value="ultra" aria-pressed="false">Ultra</button>
          <button type="button" value="compact" aria-pressed="true">Compact</button>
          <button type="button" value="standard" aria-pressed="false">Std</button>
        </div>
        <button type="button" class="btn btn-sm" id="more-refills" hidden>
          <i data-lucide="chevrons-down"></i> ${esc(t('common.loadMore'))}
        </button>
        <button type="button" class="btn btn-sm" popovertarget="cols-menu">
          <i data-lucide="columns-3"></i> Columns
        </button>
        <button type="button" class="btn btn-sm" id="export-refills-btn">
          <i data-lucide="download"></i> CSV
        </button>
        <button type="button" class="btn btn-pri btn-sm" id="add-refill-btn">
          <i data-lucide="plus"></i> ${esc(t('refills.add'))}
        </button>
      </div>
      <div class="tbl-wrap" data-density="compact">
        <table class="dt"></table>
      </div>
      <div class="tbl-foot">
        <span data-tf="range"></span>
        <div class="spacer"></div>
        <select class="inp inp-sm" data-tf="size" aria-label="Rows per page">
          <option value="25">25 / pg</option>
          <option value="50" selected>50 / pg</option>
          <option value="100">100 / pg</option>
        </select>
        <div class="pg" data-tf="pager"></div>
      </div>
    </div>
  `;
  icons(pageContent);
  upgradeSelects(pageContent);

  if (state.brands.length === 0) {
    api.brands.list().then((r) => { state.brands = r.brands || []; }).catch(() => {});
  }

  let items = [];
  let nextToken = null;
  const moreBtn = $('#more-refills', pageContent);

  const cols = [
    {
      key: 'timestamp',
      label: 'Date',
      head: true,
      type: 'date',
      mono: true,
      sv: (r) => r.timestamp || r.createdAt || 0,
      render: (r) => formatDate(r.timestamp || r.createdAt),
    },
    {
      key: 'odometer',
      label: 'Odometer',
      align: 'r',
      type: 'num',
      mono: true,
      filter: 'min',
      render: (r) => `${fmt.int(r.odometer || 0)} ${unitLabels().dist}`,
    },
    {
      key: 'volume',
      label: 'Volume',
      align: 'r',
      type: 'num',
      mono: true,
      render: (r) => `${fmt.n(r.volume || 0, 2)} ${unitLabels().vol}`,
    },
    {
      key: 'pricePerUnit',
      label: 'Price',
      align: 'r',
      type: 'num',
      mono: true,
      render: (r) => `${fmt.n(r.pricePerUnit || 0, 2)} ${esc(r.currency || 'USD')}`,
    },
    {
      key: 'totalCost',
      label: 'Total',
      align: 'r',
      type: 'num',
      mono: true,
      render: (r) => `<strong>${esc(formatMoney(r.totalCost, r.currency))}</strong>`,
    },
    {
      key: 'station',
      label: 'Station',
      filter: 'text',
      fv: (r) => r.station || '',
      render: (r) => esc(r.station || '—'),
    },
    {
      key: 'fuelType',
      label: 'Fuel',
      card: 'badge',
      filter: 'select',
      fv: (r) => r.fuelType || 'Gasoline',
      render: (r) => `<span class="badge b-ac">${esc(r.fuelType || 'Gasoline')}</span>`,
    },
    {
      key: 'act',
      label: 'Actions',
      act: true,
      sort: false,
      render: (r) => `
        <div class="btn-grp">
          <button type="button" class="btn btn-xs" data-edit="${esc(r.refillId)}">${esc(t('common.edit'))}</button>
          <button type="button" class="btn btn-xs btn-dng" data-del="${esc(r.refillId)}">${esc(t('common.delete'))}</button>
        </div>
      `,
    },
  ];

  const tbl = new DataTable('#refills-tbl', {
    key: 'refillId',
    data: items,
    select: true,
    filterRow: true,
    sort: { key: 'timestamp', dir: 'descending' },
    cols,
    onSelect: (sel) => bulk($('#bulk-bar'), sel.length),
  });
  activeTable = tbl;
  columnMenu($('#cols-menu'), tbl);

  const exportCols = cols.filter((c) => !c.act);
  bulkExportHandler = () => download('refills-selected.csv', toCSV(tbl.selected(), exportCols), 'text/csv');

  const load = async (append = false) => {
    const vid = state.activeVehicleId;
    const res = await api.refills.list(vid, append ? nextToken : undefined);
    if (seq !== renderSeq) return;
    items = append ? [...items, ...(res.refills || [])] : (res.refills || []);
    nextToken = res.nextToken || null;
    moreBtn.hidden = !nextToken;
    tbl.cache.clear();
    tbl.setData(items);
  };

  const openRefillDrawer = (r = null) => {
    const u = unitLabels();
    const cur = r?.currency || state.settings.preferredCurrency || 'USD';
    const dt = r?.timestamp ? new Date(r.timestamp).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

    openDrawerForm(
      r ? 'Edit Refill' : t('refills.add'),
      `
        <div class="form-grid">
          <div class="field"><label for="r-date">Date</label><input id="r-date" class="inp mono" name="date" type="date" value="${dt}" required></div>
          <div class="field"><label for="r-odo">Odometer (${u.dist})</label><input id="r-odo" class="inp mono" name="odometer" type="number" step="1" value="${esc(r?.odometer || '')}" required></div>
          <div class="field"><label for="r-vol">Volume (${u.vol})</label><input id="r-vol" class="inp mono" name="volume" type="number" step="0.01" value="${esc(r?.volume || '')}" required></div>
          <div class="field"><label for="r-ppu">Price / ${u.vol}</label><input id="r-ppu" class="inp mono" name="pricePerUnit" type="number" step="0.01" value="${esc(r?.pricePerUnit || '')}" required></div>
          <div class="field"><label for="r-tot">Total Cost</label><input id="r-tot" class="inp mono" name="totalCost" type="number" step="0.01" value="${esc(r?.totalCost || '')}" required></div>
          <div class="field"><label for="r-cur">Currency</label>
            <select id="r-cur" class="inp" name="currency">
              ${['USD', 'EUR', 'UAH', 'GBP', 'PLN'].map((c) => `<option value="${c}" ${cur === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label for="r-fuel">Fuel Type</label>
            <select id="r-fuel" class="inp" name="fuelType">
              ${['Gasoline', 'Diesel', 'LPG', 'Electric'].map((f) => `<option value="${f}" ${r?.fuelType === f ? 'selected' : ''}>${f}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label>Station</label><div id="r-station-cb"></div></div>
          <div class="field"><label for="r-drv">Driving Type</label>
            <select id="r-drv" class="inp" name="drivingType">
              <option value="mixed" ${r?.drivingType === 'mixed' ? 'selected' : ''}>Mixed</option>
              <option value="city" ${r?.drivingType === 'city' ? 'selected' : ''}>City</option>
              <option value="highway" ${r?.drivingType === 'highway' ? 'selected' : ''}>Highway</option>
            </select>
          </div>
        </div>
        <label class="check"><input type="checkbox" class="cb" name="isFull" ${r?.isFull !== false ? 'checked' : ''}> Full tank</label>
      `,
      async (fd, form) => {
        const stationInput = form.querySelector('.combobox-inp');
        const station = (stationInput ? stationInput.value : fd.get('station') || '').trim();
        const payload = {
          timestamp: new Date(fd.get('date')).getTime(),
          odometer: Number(fd.get('odometer')),
          volume: Number(fd.get('volume')),
          pricePerUnit: Number(fd.get('pricePerUnit')),
          totalCost: Number(fd.get('totalCost')),
          currency: fd.get('currency'),
          fuelType: fd.get('fuelType'),
          station: station || undefined,
          drivingType: fd.get('drivingType'),
          isFull: fd.get('isFull') === 'on',
        };
        if (r) await api.refills.update(state.activeVehicleId, r.refillId, payload);
        else await api.refills.create(state.activeVehicleId, payload);
        toast(r ? 'Refill updated' : 'Refill added', 'ok');
        await load(false);
      },
      (form) => {
        const cbHost = $('#r-station-cb', form);
        const options = state.brands.map((b) => {
          const name = String(b.name || b);
          return { value: name, label: name };
        });
        new Combobox(cbHost, {
          name: 'station',
          placeholder: 'Select or type station…',
          options,
          value: r?.station || '',
        });
        const inp = $('.combobox-inp', form);
        if (inp && r?.station) inp.value = r.station;
      }
    );
  };

  $('#add-refill-btn', pageContent).addEventListener('click', () => openRefillDrawer());
  $('#ref-den-seg', pageContent).addEventListener('seg', (e) => tbl.density(e.detail));
  $('#export-refills-btn', pageContent).addEventListener('click', () => {
    download('refills.csv', toCSV(tbl.rows, exportCols), 'text/csv');
  });
  moreBtn.addEventListener('click', () => load(true));

  tbl.tbody.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      const r = items.find((x) => x.refillId === editBtn.dataset.edit);
      if (r) openRefillDrawer(r);
      return;
    }
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      const ok = await confirmAction('Delete Refill', 'Delete this refill record?');
      if (!ok) return;
      try {
        await api.refills.delete(state.activeVehicleId, delBtn.dataset.del);
        toast('Refill deleted', 'ok');
        await load(false);
      } catch (err) {
        toast(err.message || 'Delete failed', 'er');
      }
    }
  });

  if (bootPromise && !bootRes) {
    bootRes = await bootPromise;
    if (seq !== renderSeq) return;
    syncShellMeta('/refills', t('refills.title'));
    if (!state.activeVehicleId) {
      pageContent.innerHTML = `
        <section class="panel">
          <div class="panel-b"><div class="empty"><i data-lucide="car"></i><span>${esc(t('common.noVehicle'))}</span></div></div>
        </section>
      `;
      icons(pageContent);
      return;
    }
  }

  if (bootRes && Array.isArray(bootRes.refills) && bootRes.activeVehicleId === state.activeVehicleId) {
    items = bootRes.refills;
    nextToken = bootRes.nextToken || null;
    moreBtn.hidden = !nextToken;
    tbl.cache.clear();
    tbl.setData(items);
  } else {
    await load(false);
  }
}

// --- EXPENSES ---
async function renderExpenses(seq = renderSeq) {
  cleanupView();
  syncShellMeta('/expenses', t('expenses.title'));

  if (!state.activeVehicleId) {
    pageContent.innerHTML = `
      <section class="panel">
        <div class="panel-b"><div class="empty"><i data-lucide="car"></i><span>${esc(t('common.noVehicle'))}</span></div></div>
      </section>
    `;
    icons(pageContent);
    return;
  }

  pageContent.innerHTML = `
    <div class="tbl-shell" id="expenses-tbl">
      <div class="toolbar">
        <div class="panel-t"><i data-lucide="receipt"></i> ${esc(t('expenses.title'))}</div>
        <div class="spacer"></div>
        <div class="seg seg-sm hide-sm" data-seg id="exp-den-seg" role="group" aria-label="Row density">
          <button type="button" value="ultra" aria-pressed="false">Ultra</button>
          <button type="button" value="compact" aria-pressed="true">Compact</button>
          <button type="button" value="standard" aria-pressed="false">Std</button>
        </div>
        <button type="button" class="btn btn-sm" id="more-exp" hidden>
          <i data-lucide="chevrons-down"></i> ${esc(t('common.loadMore'))}
        </button>
        <button type="button" class="btn btn-sm" popovertarget="cols-menu">
          <i data-lucide="columns-3"></i> Columns
        </button>
        <button type="button" class="btn btn-sm" id="export-exp-btn">
          <i data-lucide="download"></i> CSV
        </button>
        <button type="button" class="btn btn-pri btn-sm" id="add-exp-btn">
          <i data-lucide="plus"></i> ${esc(t('expenses.add'))}
        </button>
      </div>
      <div class="tbl-wrap" data-density="compact">
        <table class="dt"></table>
      </div>
      <div class="tbl-foot">
        <span data-tf="range"></span>
        <div class="spacer"></div>
        <select class="inp inp-sm" data-tf="size" aria-label="Rows per page">
          <option value="25">25 / pg</option>
          <option value="50" selected>50 / pg</option>
          <option value="100">100 / pg</option>
        </select>
        <div class="pg" data-tf="pager"></div>
      </div>
    </div>
  `;
  icons(pageContent);
  upgradeSelects(pageContent);

  if (state.categories.length === 0) {
    api.categories.list()
      .then((cRes) => { state.categories = cRes.categories || []; })
      .catch(() => { state.categories = ['Service', 'Insurance', 'Maintenance', 'Other']; });
  }

  let items = [];
  let nextToken = null;
  const moreBtn = $('#more-exp', pageContent);

  const cols = [
    {
      key: 'timestamp',
      label: 'Date',
      head: true,
      type: 'date',
      mono: true,
      sv: (x) => x.timestamp || x.createdAt || 0,
      render: (x) => formatDate(x.timestamp || x.createdAt),
    },
    {
      key: 'category',
      label: 'Category',
      card: 'badge',
      filter: 'select',
      render: (x) => `<span class="badge b-vi">${esc(x.category)}</span>`,
    },
    {
      key: 'amount',
      label: 'Amount',
      align: 'r',
      type: 'num',
      mono: true,
      filter: 'min',
      render: (x) => `<strong>${esc(formatMoney(x.amount, x.currency))}</strong>`,
    },
    {
      key: 'odometer',
      label: 'Odometer',
      align: 'r',
      type: 'num',
      mono: true,
      render: (x) => (x.odometer ? `${fmt.int(x.odometer)} ${unitLabels().dist}` : '—'),
    },
    {
      key: 'description',
      label: 'Description',
      filter: 'text',
      fv: (x) => x.description || '',
      render: (x) => esc(x.description || '—'),
    },
    {
      key: 'act',
      label: 'Actions',
      act: true,
      sort: false,
      render: (x) => `
        <div class="btn-grp">
          <button type="button" class="btn btn-xs" data-edit="${esc(x.expenseId)}">${esc(t('common.edit'))}</button>
          <button type="button" class="btn btn-xs btn-dng" data-del="${esc(x.expenseId)}">${esc(t('common.delete'))}</button>
        </div>
      `,
    },
  ];

  const tbl = new DataTable('#expenses-tbl', {
    key: 'expenseId',
    data: items,
    select: true,
    filterRow: true,
    sort: { key: 'timestamp', dir: 'descending' },
    cols,
    onSelect: (sel) => bulk($('#bulk-bar'), sel.length),
  });
  activeTable = tbl;
  columnMenu($('#cols-menu'), tbl);

  const exportCols = cols.filter((c) => !c.act);
  bulkExportHandler = () => download('expenses-selected.csv', toCSV(tbl.selected(), exportCols), 'text/csv');

  const load = async (append = false) => {
    const vid = state.activeVehicleId;
    const res = await api.expenses.list(vid, append ? nextToken : undefined);
    if (seq !== renderSeq) return;
    items = append ? [...items, ...(res.expenses || [])] : (res.expenses || []);
    nextToken = res.nextToken || null;
    moreBtn.hidden = !nextToken;
    tbl.cache.clear();
    tbl.setData(items);
  };

  const openExpenseDrawer = (ex = null) => {
    const cur = ex?.currency || state.settings.preferredCurrency || 'USD';
    const dt = ex?.timestamp ? new Date(ex.timestamp).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    const cats = state.categories.length ? state.categories : ['Service', 'Insurance', 'Maintenance', 'Other'];
    const suggestions = buildSuggestionList(items.map((x) => ({
      text: x.description,
      ts: x.timestamp || Date.parse(x.createdAt || '') || 0,
    })));
    openDrawerForm(
      ex ? 'Edit Expense' : t('expenses.add'),
      `
        <div class="form-grid">
          <div class="field"><label for="e-date">Date</label><input id="e-date" class="inp mono" name="date" type="date" value="${dt}" required></div>
          <div class="field"><label for="e-cat">Category</label>
            <select id="e-cat" class="inp" name="category">
              ${cats.map((c) => `<option value="${esc(c)}" ${ex?.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label for="e-amt">Amount</label><input id="e-amt" class="inp mono" name="amount" type="number" step="0.01" value="${esc(ex?.amount || '')}" required></div>
          <div class="field"><label for="e-cur">Currency</label>
            <select id="e-cur" class="inp" name="currency">
              ${['USD', 'EUR', 'UAH', 'GBP', 'PLN'].map((c) => `<option value="${c}" ${cur === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label for="e-odo">Odometer (${unitLabels().dist})</label><input id="e-odo" class="inp mono" name="odometer" type="number" value="${esc(ex?.odometer || '')}" required></div>
        </div>
        <div class="field">
          <label for="e-desc">Description</label>
          <input id="e-desc" class="inp" name="description" list="expense-desc-list" autocomplete="off" value="${esc(ex?.description || '')}">
          <datalist id="expense-desc-list">
            ${suggestions.map((s) => `<option value="${esc(s)}"></option>`).join('')}
          </datalist>
        </div>
        <label class="check"><input type="checkbox" class="cb" name="taxDeductible" ${ex?.taxDeductible ? 'checked' : ''}> Tax deductible</label>
      `,
      async (fd) => {
        const payload = {
          timestamp: new Date(fd.get('date')).getTime(),
          category: fd.get('category'),
          amount: Number(fd.get('amount')),
          currency: fd.get('currency'),
          odometer: Number(fd.get('odometer')),
          description: fd.get('description').trim(),
          taxDeductible: fd.get('taxDeductible') === 'on',
        };
        if (ex) await api.expenses.update(state.activeVehicleId, ex.expenseId, payload);
        else await api.expenses.create(state.activeVehicleId, payload);
        toast(ex ? 'Expense updated' : 'Expense added', 'ok');
        await load(false);
      }
    );
  };

  $('#add-exp-btn', pageContent).addEventListener('click', () => openExpenseDrawer());
  $('#exp-den-seg', pageContent).addEventListener('seg', (e) => tbl.density(e.detail));
  $('#export-exp-btn', pageContent).addEventListener('click', () => {
    download('expenses.csv', toCSV(tbl.rows, exportCols), 'text/csv');
  });
  moreBtn.addEventListener('click', () => load(true));

  tbl.tbody.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      const ex = items.find((x) => x.expenseId === editBtn.dataset.edit);
      if (ex) openExpenseDrawer(ex);
      return;
    }
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      const ok = await confirmAction('Delete Expense', 'Delete this expense record?');
      if (!ok) return;
      try {
        await api.expenses.delete(state.activeVehicleId, delBtn.dataset.del);
        toast('Expense deleted', 'ok');
        await load(false);
      } catch (err) {
        toast(err.message || 'Delete failed', 'er');
      }
    }
  });

  await load(false);
}

// --- ANALYTICS ---
const RANGE_LABELS = { '30d': 'LAST 30 DAYS', '90d': 'LAST 90 DAYS', '1y': 'LAST 12 MONTHS', 'all': 'LIFETIME' };

async function renderAnalytics(seq = renderSeq) {
  cleanupView();
  syncShellMeta('/analytics', t('analytics.title'));

  if (!state.activeVehicleId) {
    pageContent.innerHTML = `
      <section class="panel">
        <div class="panel-b"><div class="empty"><i data-lucide="car"></i><span>${esc(t('common.noVehicle'))}</span></div></div>
      </section>
    `;
    icons(pageContent);
    return;
  }

  let activeRange = 'all';
  let fetchSeq = 0;

  pageContent.innerHTML = `
    <div class="toolbar analytics-bar">
      <div class="panel-t"><i data-lucide="bar-chart-3"></i> ${esc(t('analytics.title'))}</div>
      <div class="spacer"></div>
      <div class="seg seg-sm" data-seg id="analytics-range-seg" role="group" aria-label="Timeframe">
        <button type="button" value="30d" aria-pressed="false">30D</button>
        <button type="button" value="90d" aria-pressed="false">90D</button>
        <button type="button" value="1y" aria-pressed="false">1Y</button>
        <button type="button" value="all" aria-pressed="true">All</button>
      </div>
    </div>
    <div id="analytics-body" class="analytics-body"></div>
  `;
  icons(pageContent);

  const bodyEl = $('#analytics-body', pageContent);

  const loadRange = async (range) => {
    const myFetch = ++fetchSeq;
    bodyEl.innerHTML = `
      <section class="panel">
        <div class="panel-b"><div class="empty"><i data-lucide="loader"></i><span>${esc(t('common.loading'))}</span></div></div>
      </section>
    `;
    icons(bodyEl);

    const res = await api.analytics.get(state.activeVehicleId, range);
    if (seq !== renderSeq || myFetch !== fetchSeq) return;
    const stats = res.statistics || {};
    const charts = res.charts || {};

    const u = unitLabels();
    const effAvg = stats.efficiency?.average ? `${stats.efficiency.average.toFixed(2)}` : '—';
    const effCur = stats.efficiency?.current ? `${stats.efficiency.current.toFixed(2)}` : '—';
    const rangeMeta = RANGE_LABELS[range] || 'LIFETIME';
    const bucketWord = range === '30d' ? 'Daily' : 'Monthly';

    bodyEl.innerHTML = `
      <section class="kpis" aria-label="Vehicle Metrics">
        <div class="tile">
          <div class="tile-k"><i data-lucide="dollar-sign"></i> Total All Costs</div>
          <div class="tile-v">$${fmt.n(stats.totals?.allCosts || 0, 2)}<small>USD</small></div>
          <div class="tile-f"><span class="t-meta mono">${rangeMeta}</span></div>
        </div>
        <div class="tile">
          <div class="tile-k"><i data-lucide="fuel"></i> Total Fuel</div>
          <div class="tile-v">$${fmt.n(stats.refills?.totalCost || 0, 2)}<small>USD</small></div>
          <div class="tile-f"><span class="badge b-ac">${fmt.int(stats.refills?.count || 0)} refills</span></div>
        </div>
        <div class="tile">
          <div class="tile-k"><i data-lucide="receipt"></i> Total Expenses</div>
          <div class="tile-v">$${fmt.n(stats.expenses?.totalCost || 0, 2)}<small>USD</small></div>
          <div class="tile-f"><span class="badge b-vi">${fmt.int(stats.expenses?.count || 0)} entries</span></div>
        </div>
        <div class="tile">
          <div class="tile-k"><i data-lucide="droplet"></i> Total Volume</div>
          <div class="tile-v">${fmt.n(stats.refills?.totalVolume || 0, 1)}<small>${esc(u.vol)}</small></div>
          <div class="tile-f"><span class="t-meta mono">CONSUMED</span></div>
        </div>
        <div class="tile">
          <div class="tile-k"><i data-lucide="gauge"></i> Avg Efficiency</div>
          <div class="tile-v">${effAvg}<small>${esc(u.eff)}</small></div>
          <div class="tile-f"><span class="t-meta mono">MEAN</span></div>
        </div>
        <div class="tile">
          <div class="tile-k"><i data-lucide="activity"></i> Current Efficiency</div>
          <div class="tile-v">${effCur}<small>${esc(u.eff)}</small></div>
          <div class="tile-f"><span class="status"><span class="dot ok"></span>LATEST</span></div>
        </div>
      </section>

      <section class="charts-grid">
        <article class="panel">
          <div class="panel-h">
            <div class="panel-t"><i data-lucide="trending-up"></i> ${bucketWord} Costs (USD)</div>
          </div>
          <div class="panel-b">
            <div id="chart-costs" class="chart-box"></div>
          </div>
        </article>
        <article class="panel">
          <div class="panel-h">
            <div class="panel-t"><i data-lucide="fuel"></i> ${bucketWord} Fuel Volume (${esc(u.vol)})</div>
          </div>
          <div class="panel-b">
            <div id="chart-volume" class="chart-box"></div>
          </div>
        </article>
        <article class="panel">
          <div class="panel-h">
            <div class="panel-t"><i data-lucide="gauge"></i> Efficiency Trend (${esc(u.eff)})</div>
          </div>
          <div class="panel-b">
            <div id="chart-eff" class="chart-box"></div>
          </div>
        </article>
      </section>
    `;
    icons(bodyEl);

    const mountChart = (sel, labels, series, valueFmt) => {
      const host = $(sel, bodyEl);
      const hasData = labels.length > 0 && series.some((s) => s.values && s.values.length > 0);
      if (!hasData) {
        host.innerHTML = '<div class="empty"><i data-lucide="bar-chart-2"></i><span>Not enough data yet.</span></div>';
        icons(host);
        return;
      }
      new Chart(host, {
        series,
        fmt: valueFmt,
        label: (i) => labels[i] || `#${i + 1}`,
      });
    };

    mountChart(
      '#chart-costs',
      charts.costs?.labels || [],
      [
        { name: 'Fuel', color: 'var(--ac)', values: charts.costs?.fuel || [] },
        { name: 'Expenses', color: 'var(--wn)', values: charts.costs?.expenses || [] },
      ],
      (v) => fmt.money(v, 2)
    );

    mountChart(
      '#chart-volume',
      charts.fuelConsumption?.labels || [],
      [{ name: 'Volume', color: 'var(--ok)', values: charts.fuelConsumption?.data || [] }],
      (v) => `${fmt.n(v, 1)} ${u.vol}`
    );

    mountChart(
      '#chart-eff',
      charts.efficiency?.labels || [],
      [{ name: 'Efficiency', color: 'var(--vi)', values: charts.efficiency?.data || [] }],
      (v) => `${fmt.n(v, 2)} ${u.eff}`
    );
  };

  $('#analytics-range-seg', pageContent).addEventListener('seg', (e) => {
    const nextRange = e.detail;
    if (!nextRange || nextRange === activeRange) return;
    activeRange = nextRange;
    loadRange(activeRange);
  });

  await loadRange(activeRange);
}

// --- REMINDERS ---
async function renderReminders(seq = renderSeq) {
  cleanupView();
  syncShellMeta('/reminders', t('reminders.title'));

  if (!state.activeVehicleId) {
    pageContent.innerHTML = `
      <section class="panel">
        <div class="panel-b"><div class="empty"><i data-lucide="car"></i><span>${esc(t('common.noVehicle'))}</span></div></div>
      </section>
    `;
    icons(pageContent);
    return;
  }

  pageContent.innerHTML = `
    <div class="tbl-shell" id="reminders-tbl">
      <div class="toolbar">
        <div class="panel-t"><i data-lucide="bell"></i> ${esc(t('reminders.title'))}</div>
        <div class="spacer"></div>
        <button type="button" class="btn btn-sm" popovertarget="cols-menu">
          <i data-lucide="columns-3"></i> Columns
        </button>
        <button type="button" class="btn btn-pri btn-sm" id="add-rem-btn">
          <i data-lucide="plus"></i> ${esc(t('reminders.add'))}
        </button>
      </div>
      <div class="tbl-wrap" data-density="compact">
        <table class="dt"></table>
      </div>
      <div class="tbl-foot">
        <span data-tf="range"></span>
        <div class="spacer"></div>
        <select class="inp inp-sm" data-tf="size" aria-label="Rows per page">
          <option value="25" selected>25 / pg</option>
          <option value="50">50 / pg</option>
        </select>
        <div class="pg" data-tf="pager"></div>
      </div>
    </div>
  `;
  icons(pageContent);
  upgradeSelects(pageContent);

  let reminders = [];
  let expenseItems = [];
  const activeVeh = () => state.vehicles.find((v) => v.vehicleId === state.activeVehicleId);
  const statusFor = (r) => computeReminderStatus(r, activeVeh()?.odometer ?? null);

  const cols = [
    {
      key: 'title',
      label: 'Title',
      head: true,
      filter: 'text',
      render: (r) => `<strong>${esc(r.title)}</strong>`,
    },
    {
      key: 'type',
      label: 'Type',
      card: 'badge',
      filter: 'select',
      render: (r) => `<span class="badge ${r.type === 'dual' ? 'b-vi' : 'b-wn'}">${esc(r.type)}</span>`,
    },
    {
      key: 'threshold',
      label: 'Interval',
      align: 'r',
      type: 'num',
      mono: true,
      sv: (r) => r.distanceInterval ?? r.monthsInterval ?? r.threshold ?? 0,
      render: (r) => esc(formatReminderThreshold(r)),
    },
    {
      key: 'status',
      label: 'Status',
      card: 'badge',
      filter: 'select',
      options: ['Overdue', 'Due soon', 'OK', 'Pending', 'Legacy'],
      fv: (r) => statusFor(r).label,
      sv: (r) => statusFor(r).rank,
      render: (r) => {
        const st = statusFor(r);
        return `<span class="badge ${st.cls}">${esc(st.label)}</span>${st.detail ? `<span class="t-meta mono" style="margin-left:6px">${esc(st.detail)}</span>` : ''}`;
      },
    },
    {
      key: 'createdAt',
      label: 'Created',
      align: 'r',
      type: 'date',
      mono: true,
      render: (r) => formatDate(r.createdAt),
    },
    {
      key: 'act',
      label: 'Actions',
      act: true,
      sort: false,
      render: (r) => `<button type="button" class="btn btn-xs btn-dng" data-del="${esc(r.reminderId)}">${esc(t('common.delete'))}</button>`,
    },
  ];

  const tbl = new DataTable('#reminders-tbl', {
    key: 'reminderId',
    data: [],
    pageSize: 25,
    filterRow: true,
    sort: { key: 'createdAt', dir: 'descending' },
    cols,
  });
  activeTable = tbl;
  columnMenu($('#cols-menu'), tbl);

  const load = async () => {
    const vid = state.activeVehicleId;
    const [remRes, expRes] = await Promise.all([
      api.reminders.list(),
      api.expenses.list(vid).catch(() => ({ expenses: [] })),
    ]);
    if (seq !== renderSeq) return;
    reminders = (remRes.reminders || []).filter((r) => r.vehicleId === vid);
    expenseItems = expRes.expenses || [];
    tbl.cache.clear();
    tbl.setData(reminders);
  };

  $('#add-rem-btn', pageContent).addEventListener('click', () => {
    const u = unitLabels();
    const vehOdo = activeVeh()?.odometer;
    const today = new Date().toISOString().slice(0, 10);
    const titleSuggestions = buildSuggestionList([
      ...expenseItems.map((x) => ({
        text: x.description,
        ts: x.timestamp || Date.parse(x.createdAt || '') || 0,
      })),
      ...reminders.map((r) => ({
        text: r.title,
        ts: Date.parse(r.createdAt || '') || 0,
      })),
    ]);

    openDrawerForm(
      t('reminders.add'),
      `
        <div class="field"><label for="rem-veh">Vehicle</label>
          <select id="rem-veh" class="inp" name="vehicleId" required>
            ${state.vehicles.map((v) => `<option value="${esc(v.vehicleId)}" ${v.vehicleId === state.activeVehicleId ? 'selected' : ''}>${esc(v.make)} ${esc(v.model)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="rem-title">Title</label>
          <input id="rem-title" class="inp" name="title" list="reminder-title-list" autocomplete="off" placeholder="Oil change" required>
          <datalist id="reminder-title-list">
            ${titleSuggestions.map((s) => `<option value="${esc(s)}"></option>`).join('')}
          </datalist>
        </div>
        <div class="form-grid">
          <div class="field"><label for="rem-dist">Distance interval (${esc(u.dist)})</label><input id="rem-dist" class="inp mono" name="distanceInterval" type="number" min="1" step="1" placeholder="e.g. 5000"></div>
          <div class="field"><label for="rem-mo">Time interval (months)</label><input id="rem-mo" class="inp mono" name="monthsInterval" type="number" min="1" step="1" placeholder="e.g. 6"></div>
          <div class="field"><label for="rem-odo">Last odometer (${esc(u.dist)})</label><input id="rem-odo" class="inp mono" name="lastOdometer" type="number" min="0" step="1" value="${vehOdo != null ? esc(vehOdo) : ''}"></div>
          <div class="field"><label for="rem-date">Last service date</label><input id="rem-date" class="inp mono" name="lastDate" type="date" value="${today}"></div>
        </div>
      `,
      async (fd) => {
        const distRaw = fd.get('distanceInterval')?.trim();
        const moRaw = fd.get('monthsInterval')?.trim();
        const distanceInterval = distRaw ? Number(distRaw) : undefined;
        const monthsInterval = moRaw ? Number(moRaw) : undefined;

        if (!(distanceInterval > 0) && !(monthsInterval > 0)) {
          throw new Error('Enter a positive distance interval or time interval in months');
        }

        const odoRaw = fd.get('lastOdometer')?.trim();
        const dateRaw = fd.get('lastDate')?.trim();
        await api.reminders.create({
          vehicleId: fd.get('vehicleId'),
          title: fd.get('title').trim(),
          ...(distanceInterval > 0 ? { distanceInterval } : {}),
          ...(monthsInterval > 0 ? { monthsInterval } : {}),
          ...(odoRaw !== '' && odoRaw != null ? { lastOdometer: Number(odoRaw) } : {}),
          ...(dateRaw ? { lastDate: dateRaw } : {}),
          unit: u.dist,
        });
        toast('Reminder created', 'ok');
        await load();
      }
    );
  });

  tbl.tbody.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-del]');
    if (!delBtn) return;
    const ok = await confirmAction('Delete Reminder', 'Delete this service reminder?');
    if (!ok) return;
    try {
      await api.reminders.delete(delBtn.dataset.del);
      toast('Reminder deleted', 'ok');
      await load();
    } catch (err) {
      toast(err.message || 'Delete failed', 'er');
    }
  });

  await load();
}

// --- SETTINGS & PROFILE ---
async function renderSettings() {
  cleanupView();
  syncShellMeta('/settings', t('settings.title'));

  pageContent.innerHTML = `
    <section class="panel">
      <div class="panel-b"><div class="empty"><i data-lucide="loader"></i><span>${esc(t('common.loading'))}</span></div></div>
    </section>
  `;
  icons(pageContent);

  const [pRes, sRes] = await Promise.all([api.profile.get(), api.settings.get()]);
  const profile = pRes.profile || {};
  const settings = sRes.settings || state.settings;

  pageContent.innerHTML = `
    <div class="settings-grid">
      <form class="panel" id="settings-form">
        <div class="panel-h">
          <div class="panel-t"><i data-lucide="sliders-horizontal"></i> Preferences</div>
        </div>
        <div class="panel-b dlg-form">
          <div class="field"><label for="s-units">Units</label>
            <select id="s-units" class="inp" name="units">
              <option value="metric" ${settings.units === 'metric' ? 'selected' : ''}>Metric (km, L)</option>
              <option value="imperial" ${settings.units === 'imperial' ? 'selected' : ''}>Imperial (mi, gal)</option>
            </select>
          </div>
          <div class="field"><label for="s-cur">Preferred Currency</label>
            <select id="s-cur" class="inp" name="preferredCurrency">
              ${['USD', 'EUR', 'UAH', 'GBP', 'PLN'].map((c) => `<option value="${c}" ${settings.preferredCurrency === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label for="s-lang">Language</label>
            <select id="s-lang" class="inp" name="language">
              <option value="en" ${getLang() === 'en' ? 'selected' : ''}>English</option>
              <option value="uk" ${getLang() === 'uk' ? 'selected' : ''}>Українська</option>
            </select>
          </div>
        </div>
        <div class="panel-f">
          <div class="spacer"></div>
          <button type="submit" class="btn btn-pri btn-sm">Save Preferences</button>
        </div>
      </form>

      <form class="panel" id="profile-form">
        <div class="panel-h">
          <div class="panel-t"><i data-lucide="user"></i> Profile</div>
        </div>
        <div class="panel-b dlg-form">
          <div class="field"><label for="p-first">First Name</label><input id="p-first" class="inp" name="firstName" value="${esc(profile.firstName || '')}" required></div>
          <div class="field"><label for="p-last">Last Name</label><input id="p-last" class="inp" name="lastName" value="${esc(profile.lastName || '')}" required></div>
          <div class="field"><label for="p-email">Email</label><input id="p-email" class="inp mono" value="${esc(profile.email || authStore.email || '')}" disabled></div>
        </div>
        <div class="panel-f">
          <div class="spacer"></div>
          <button type="submit" class="btn btn-pri btn-sm">Update Profile</button>
        </div>
      </form>

      <section class="panel" id="appearance-panel">
        <div class="panel-h">
          <div class="panel-t"><i data-lucide="palette"></i> Appearance</div>
        </div>
        <div class="panel-b dlg-form">
          <div class="field">
            <label>Color Scheme</label>
            <div class="seg" data-seg id="s-scheme-seg" role="group" aria-label="Color Scheme">
              <button type="button" value="dark" aria-pressed="${theme.get() === 'dark'}"><i data-lucide="moon"></i> Dark</button>
              <button type="button" value="light" aria-pressed="${theme.get() === 'light'}"><i data-lucide="sun"></i> Light</button>
            </div>
          </div>
          <div class="field"><label for="s-preset">Visual Preset</label>
            <select id="s-preset" class="inp" aria-label="Visual Preset">
              ${preset.list.map((p) => `<option value="${esc(p.id)}" ${p.id === preset.get() ? 'selected' : ''}>${esc(p.label)} — ${esc(p.tag)}</option>`).join('')}
            </select>
          </div>
        </div>
      </section>
    </div>
  `;
  icons(pageContent);
  const presetSel = $('#s-preset', pageContent);
  if (presetSel) {
    select(presetSel, {
      onChange: (val) => preset.set(val),
    });
  }
  upgradeSelects(pageContent);

  $('#s-scheme-seg', pageContent)?.addEventListener('seg', (e) => {
    theme.set(e.detail);
  });

  $('#settings-form', pageContent).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const lang = fd.get('language');
    setLang(lang);
    try {
      const updated = await api.settings.update({
        units: fd.get('units'),
        preferredCurrency: fd.get('preferredCurrency'),
        language: lang,
      });
      state.settings = { ...state.settings, ...updated.settings };
      toast('Preferences saved', 'ok');
      renderSettings();
    } catch (err) {
      toast(err.message || 'Save failed', 'er');
    }
  });

  $('#profile-form', pageContent).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api.profile.update({
        firstName: fd.get('firstName').trim(),
        lastName: fd.get('lastName').trim(),
      });
      toast('Profile updated', 'ok');
    } catch (err) {
      toast(err.message || 'Update failed', 'er');
    }
  });
}

// --- ROUTER ---
let bootstrapped = false;
bindShellOnce();

async function render() {
  const seq = ++renderSeq;
  const route = getRoute();
  if (route === '/auth/callback') return renderAuthCallback();

  const publicRoutes = ['/login', '/register'];

  if (!authStore.isAuthenticated() && !publicRoutes.includes(route)) {
    return navigate('/login');
  }
  if (authStore.isAuthenticated() && publicRoutes.includes(route)) {
    return navigate('/refills');
  }

  if (route === '/login' || route === '/register') return renderLogin();

  let bootPromise = null;
  if (!bootstrapped) {
    bootstrapped = true;
    const isRefillsRoute = route === '/' || route === '/refills';
    bootPromise = ensureBootstrapData(isRefillsRoute);
    if (!isRefillsRoute) {
      const prevVehicleId = state.activeVehicleId;
      bootPromise.then((res) => {
        if (!res || seq !== renderSeq) return;
        const labelMap = {
          '/vehicles': t('vehicles.title'),
          '/expenses': t('expenses.title'),
          '/analytics': t('analytics.title'),
          '/reminders': t('reminders.title'),
          '/settings': t('settings.title'),
        };
        syncShellMeta(route, labelMap[route] || t('refills.title'));
        if (route === '/vehicles') activeTable?.setData(state.vehicles);
        else if (!prevVehicleId && state.activeVehicleId) render();
      });
    }
  }

  if (route === '/vehicles') return renderVehicles();
  if (route === '/expenses') return renderExpenses(seq);
  if (route === '/analytics') return renderAnalytics(seq);
  if (route === '/reminders') return renderReminders(seq);
  if (route === '/settings') return renderSettings();
  return renderRefills(bootPromise, seq);
}

render();
