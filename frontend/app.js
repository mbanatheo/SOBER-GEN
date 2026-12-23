const state = {
  token: localStorage.getItem('safedrive_token') || null,
  user: null,
  vehicles: [],
  drivers: [],
  alerts: [],
  logs: [],
  eventSource: null,
  simTimer: null
};

// ==================== API HELPER ====================
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token && !headers['x-device-key']) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  if (options.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !headers['x-device-key']) {
      logout();
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function pad16(text) {
  const s = String(text ?? '');
  return s.length >= 16 ? s.slice(0, 16) : s.padEnd(16, ' ');
}

function estimateBac(adc) {
  if (adc <= 450) return 0;
  return Number((((adc - 450) / 3645) * 0.25).toFixed(3));
}

function formatTime(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString();
}

function statusBadge(status) {
  switch (status) {
    case 'on_duty':
      return '<span class="badge badge-blue">On Duty</span>';
    case 'active':
      return '<span class="badge badge-green">Active</span>';
    case 'suspended':
      return '<span class="badge badge-amber">Suspended</span>';
    case 'blocked_alcohol':
      return '<span class="badge badge-red">Blocked (Alcohol)</span>';
    default:
      return `<span class="badge">${escapeHtml(status)}</span>`;
  }
}

// ==================== AUTH & INIT ====================
async function init() {
  bindEvents();
  if (state.token) {
    try {
      const me = await api('/api/auth/me');
      state.user = me.user;
      enterApp();
      return;
    } catch {
      state.token = null;
      localStorage.removeItem('safedrive_token');
    }
  }
  showAuth();
}

function showAuth() {
  document.getElementById('authScreen').classList.remove('hidden');
  document.getElementById('appShell').classList.add('hidden');
}

async function enterApp() {
  document.getElementById('authScreen').classList.add('hidden');
  document.getElementById('appShell').classList.remove('hidden');
  document.getElementById('userLabel').textContent = state.user?.name || 'Fleet Manager';
  await refreshAll();
  connectSse();
}

function logout() {
  state.token = null;
  state.user = null;
  localStorage.removeItem('safedrive_token');
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  stopSimulatorStream();
  showAuth();
}

async function refreshAll() {
  const [dash, logsRes] = await Promise.all([
    api('/api/dashboard'),
    api(`/api/logs?limit=80&alertsOnly=${document.getElementById('logsAlertsOnly').checked}`)
  ]);
  state.vehicles = dash.vehicles;
  state.drivers = dash.drivers;
  state.alerts = dash.alerts;
  state.logs = logsRes.logs;
  renderAll();
}

function connectSse() {
  if (state.eventSource) state.eventSource.close();
  const pill = document.getElementById('sseStatus');
  const es = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
  state.eventSource = es;

  es.addEventListener('connected', () => {
    pill.textContent = 'Wi-Fi Stream Live';
    pill.className = 'conn-pill online';
  });

  es.onerror = () => {
    pill.textContent = 'Reconnecting...';
    pill.className = 'conn-pill offline';
  };

  es.addEventListener('telemetry', (e) => {
    const { vehicle } = JSON.parse(e.data);
    upsertVehicle(vehicle);
    refreshLogsAndKpis();
  });

  es.addEventListener('vehicle_updated', () => refreshAll());
  es.addEventListener('driver_updated', () => refreshAll());
  es.addEventListener('alert', () => refreshAll());
  es.addEventListener('alert_acknowledged', () => refreshAll());
}

async function refreshLogsAndKpis() {
  const logsRes = await api(
    `/api/logs?limit=80&alertsOnly=${document.getElementById('logsAlertsOnly').checked}`
  );
  state.logs = logsRes.logs;
  renderKpis();
  renderFleet();
  renderLogs();
}

function upsertVehicle(vehicle) {
  const idx = state.vehicles.findIndex((v) => v.id === vehicle.id);
  if (idx >= 0) state.vehicles[idx] = vehicle;
  else state.vehicles.push(vehicle);
}

// ==================== RENDERERS ====================
function renderAll() {
  renderKpis();
  renderFleet();
  renderDrivers();
  renderVehicles();
  renderAlerts();
  renderLogs();
  populateDriverDropdowns();
  populateSimulatorSelect();
}

function renderKpis() {
  const total = state.vehicles.length;
  const online = state.vehicles.filter((v) => v.online).length;
  const running = state.vehicles.filter((v) => v.ignitionState === 'RUNNING').length;
  const locked = state.vehicles.filter(
    (v) => v.ignitionState === 'STOPPED_ALCOHOL' || v.ignitionState === 'LOCKED_REMOTE'
  ).length;
  const activeAlerts = state.alerts.filter((a) => !a.acknowledged).length;

  document.getElementById('kpiTotalVehicles').textContent = total;
  document.getElementById('kpiOnlineUnits').textContent = `${online} online via Wi-Fi`;
  document.getElementById('kpiRunning').textContent = running;
  document.getElementById('kpiLocked').textContent = locked;
  document.getElementById('kpiAlerts').textContent = activeAlerts;

  const badge = document.getElementById('alertBadge');
  if (activeAlerts > 0) {
    badge.textContent = activeAlerts;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderFleet() {
  const grid = document.getElementById('fleetGrid');
  if (!state.vehicles.length) {
    grid.innerHTML = '<div class="card">No vehicles registered yet. Go to Vehicles &amp; ESP32 to add one.</div>';
    return;
  }

  grid.innerHTML = state.vehicles
    .map((v) => {
      const isAlcohol = v.ignitionState === 'STOPPED_ALCOHOL';
      const isRunning = v.ignitionState === 'RUNNING';
      const isRemoteLock = v.ignitionState === 'LOCKED_REMOTE';
      const cardClass = isAlcohol ? 'state-alcohol' : isRunning ? 'state-running' : '';
      const pct = Math.min(100, Math.round((v.currentRawAdc / 4095) * 100));
      const threshPct = Math.min(100, Math.round((v.alcoholThreshold / 4095) * 100));

      const driverOpts = [
        `<option value="">-- Unassigned --</option>`,
        ...state.drivers.map(
          (d) =>
            `<option value="${d.id}" ${d.id === v.driverId ? 'selected' : ''}>${escapeHtml(
              d.name
            )} (${escapeHtml(d.status)})</option>`
        )
      ].join('');

      const motorLabel = isRunning
        ? 'Motor: MOVING'
        : isAlcohol
          ? 'Motor: STOPPED (Alcohol)'
          : isRemoteLock
            ? 'Motor: LOCKED (Fleet)'
            : 'Motor: STOPPED';

      return `
        <article class="vehicle-card ${cardClass}" data-vehicle-id="${v.id}">
          <div class="row-between">
            <div>
              <div class="plate-title">${escapeHtml(v.plateNumber)}</div>
              <div class="muted">${escapeHtml(v.model)}</div>
            </div>
            <div class="row-gap">
              <span class="device-tag">${escapeHtml(v.deviceId)}</span>
              <span class="badge ${v.online ? 'badge-green' : 'badge-amber'}">
                ${v.online ? `Wi-Fi ${v.wifiRssi ?? '-55'} dBm` : 'Offline'}
              </span>
            </div>
          </div>

          <div class="lcd-screen" title="Live I2C 16x2 LCD Mirror">
<div>${escapeHtml(pad16(v.lcdLine1))}</div><div>${escapeHtml(pad16(v.lcdLine2))}</div></div>

          <div class="hw-indicators">
            <div class="hw-chip">
              <span class="led led-green ${v.ledState === 'GREEN' ? 'on' : ''}"></span>
              <span>Green LED: ${v.ledState === 'GREEN' ? 'ON' : 'OFF'}</span>
            </div>
            <div class="hw-chip">
              <span class="led led-red ${v.ledState === 'RED' ? 'on' : ''}"></span>
              <span>Red LED: ${v.ledState === 'RED' ? 'ON' : 'OFF'}</span>
            </div>
            <div class="hw-chip">
              <span class="buzzer-dot ${v.buzzerActive ? 'ringing' : ''}"></span>
              <span>Buzzer: ${v.buzzerActive ? 'RINGING' : 'SILENT'}</span>
            </div>
            <div class="hw-chip">
              <span class="motor-gear ${isRunning ? 'spinning' : ''}">⚙</span>
              <span>${motorLabel}</span>
            </div>
          </div>

          <div>
            <div class="row-between" style="font-size:0.82rem;margin-bottom:0.35rem;">
              <span>MQ-3 Sensor: <strong>${v.currentRawAdc} ADC</strong> (${Number(
        v.currentBac
      ).toFixed(3)}% BAC)</span>
              <span class="muted">Threshold: ${v.alcoholThreshold}</span>
            </div>
            <div class="adc-meter">
              <div class="adc-fill ${v.currentRawAdc >= v.alcoholThreshold ? 'drunk' : 'sober'}" style="width:${pct}%"></div>
              <div class="adc-threshold-mark" style="left:${threshPct}%"></div>
            </div>
          </div>

          <div class="row-between">
            <label class="field" style="flex:1">
              <span>Assigned Driver</span>
              <select class="quick-assign-select" data-vehicle-id="${v.id}">
                ${driverOpts}
              </select>
            </label>
            <div style="align-self:flex-end;">
              <button class="btn btn-sm ${v.remoteLock ? 'btn-success' : 'btn-danger'} toggle-lock-btn"
                      data-vehicle-id="${v.id}"
                      data-locked="${v.remoteLock ? '1' : '0'}">
                ${v.remoteLock ? 'Unlock Ignition' : 'Remote Stop'}
              </button>
            </div>
          </div>
          <div class="muted" style="font-size:0.76rem">Last telemetry: ${formatTime(v.lastSeenAt)}</div>
        </article>
      `;
    })
    .join('');
}

function renderDrivers() {
  const tbody = document.getElementById('driversTableBody');
  tbody.innerHTML = state.drivers
    .map(
      (d) => `
      <tr>
        <td>
          <strong>${escapeHtml(d.name)}</strong>
          <div class="muted" style="font-size:0.78rem">${escapeHtml(d.notes || '')}</div>
        </td>
        <td><code>${escapeHtml(d.licenseNumber)}</code></td>
        <td>${escapeHtml(d.phone)}</td>
        <td>${statusBadge(d.status)}</td>
        <td>${d.assignedPlate ? `${escapeHtml(d.assignedPlate)} (${escapeHtml(d.assignedDeviceId)})` : '<span class="muted">Unassigned</span>'}</td>
        <td>${d.incidentCount > 0 ? `<span class="badge badge-red">${d.incidentCount}</span>` : '0'}</td>
        <td>
          <div class="row-gap">
            ${
              d.status === 'blocked_alcohol' || d.status === 'suspended'
                ? `<button class="btn btn-sm btn-success reinstate-driver-btn" data-id="${d.id}">Reinstate</button>`
                : `<button class="btn btn-sm btn-secondary suspend-driver-btn" data-id="${d.id}">Suspend</button>`
            }
            <button class="btn btn-sm btn-ghost edit-driver-btn" data-id="${d.id}">Edit</button>
            <button class="btn btn-sm btn-danger delete-driver-btn" data-id="${d.id}">Delete</button>
          </div>
        </td>
      </tr>
    `
    )
    .join('');
}

function renderVehicles() {
  const tbody = document.getElementById('vehiclesTableBody');
  tbody.innerHTML = state.vehicles
    .map(
      (v) => `
      <tr>
        <td>
          <strong>${escapeHtml(v.plateNumber)}</strong>
          <div class="muted" style="font-size:0.78rem">${escapeHtml(v.model)}</div>
        </td>
        <td><code>${escapeHtml(v.deviceId)}</code></td>
        <td><code>${escapeHtml(v.deviceApiKey)}</code></td>
        <td>${escapeHtml(v.driverName)}</td>
        <td>
          <input type="number" class="threshold-input" data-id="${v.id}" value="${v.alcoholThreshold}" min="400" max="4095" style="width:92px" />
        </td>
        <td>
          <button class="btn btn-sm ${v.remoteLock ? 'btn-success' : 'btn-danger'} toggle-lock-btn"
                  data-vehicle-id="${v.id}" data-locked="${v.remoteLock ? '1' : '0'}">
            ${v.remoteLock ? 'Locked (Unlock)' : 'Unlocked (Lock)'}
          </button>
        </td>
        <td>
          <button class="btn btn-sm btn-danger delete-vehicle-btn" data-id="${v.id}">Delete</button>
        </td>
      </tr>
    `
    )
    .join('');
}

function renderAlerts() {
  const list = document.getElementById('alertsList');
  if (!state.alerts.length) {
    list.innerHTML = '<div class="muted">No alcohol alerts recorded yet.</div>';
    return;
  }
  list.innerHTML = state.alerts
    .map(
      (a) => `
      <div class="alert-item ${a.acknowledged ? 'ack' : ''}">
        <div class="row-between">
          <strong>${escapeHtml(a.plate_number)} • ${escapeHtml(a.device_id)}</strong>
          <span class="badge ${a.acknowledged ? 'badge-green' : 'badge-red'}">
            ${a.acknowledged ? 'Acknowledged' : 'CRITICAL'}
          </span>
        </div>
        <p style="margin:0.4rem 0;font-size:0.88rem">${escapeHtml(a.message)}</p>
        <div class="row-between muted" style="font-size:0.78rem">
          <span>ADC: ${a.raw_adc} (${Number(a.bac_estimate).toFixed(3)}% BAC) • ${formatTime(a.created_at)}</span>
          ${
            !a.acknowledged
              ? `<button class="btn btn-sm btn-primary ack-alert-btn" data-id="${a.id}">Acknowledge</button>`
              : `<span>By ${escapeHtml(a.acknowledged_by || 'Manager')}</span>`
          }
        </div>
      </div>
    `
    )
    .join('');
}

function renderLogs() {
  const tbody = document.getElementById('logsTableBody');
  tbody.innerHTML = state.logs
    .map(
      (l) => `
      <tr>
        <td>${formatTime(l.created_at)}</td>
        <td>${escapeHtml(l.plate_number)}</td>
        <td>${escapeHtml(l.driver_name)}</td>
        <td>${l.raw_adc} / ${Number(l.bac_estimate).toFixed(3)}%</td>
        <td>
          <span class="badge ${l.alcohol_detected ? 'badge-red' : 'badge-green'}">
            ${escapeHtml(l.event_type)}
          </span>
        </td>
        <td>${l.motor_running ? 'MOTOR ON' : 'STOPPED'} • ${escapeHtml(l.led_state)}</td>
      </tr>
    `
    )
    .join('');
}

function populateDriverDropdowns() {
  const select = document.getElementById('vehicleDriverSelect');
  select.innerHTML = [
    '<option value="">-- Unassigned --</option>',
    ...state.drivers.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`)
  ].join('');
}

function populateSimulatorSelect() {
  const select = document.getElementById('simVehicleSelect');
  const prev = select.value;
  select.innerHTML = state.vehicles
    .map(
      (v) =>
        `<option value="${v.id}">${escapeHtml(v.plateNumber)} (${escapeHtml(v.deviceId)}) — Driver: ${escapeHtml(v.driverName)}</option>`
    )
    .join('');
  if (prev && state.vehicles.some((v) => String(v.id) === prev)) {
    select.value = prev;
  }
  updateSimulatorPreview();
}

// ==================== SIMULATOR ====================
let audioCtx = null;
function playBuzzerBeep() {
  if (!document.getElementById('simAudioToggle').checked) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.value = 1850;
    gain.gain.value = 0.05;
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.18);
  } catch {
    // Ignore audio context restrictions
  }
}

function updateSimulatorPreview() {
  const adc = Number(document.getElementById('simAdcSlider').value);
  const bac = estimateBac(adc);
  document.getElementById('simAdcLabel').textContent = `${adc} ADC (${bac.toFixed(3)}% BAC)`;

  const vehicleId = Number(document.getElementById('simVehicleSelect').value);
  const v = state.vehicles.find((item) => item.id === vehicleId);
  if (!v) return;

  const alcohol = adc >= v.alcoholThreshold;
  const locked = v.remoteLock;

  let l1 = `SOBER:${(v.driverName || 'Ready').slice(0, 10)}`;
  let l2 = `GO! ADC:${adc}`;
  if (locked) {
    l1 = 'VEHICLE LOCKED';
    l2 = 'BY FLEET MANAGER';
  } else if (alcohol) {
    l1 = 'ALCOHOL DETECTED';
    l2 = `STOP! ADC:${adc}`;
  }

  document.getElementById('simLcd1').textContent = pad16(l1);
  document.getElementById('simLcd2').textContent = pad16(l2);

  const green = document.getElementById('simGreenLed');
  const red = document.getElementById('simRedLed');
  const buzzer = document.getElementById('simBuzzerLed');
  const buzzerText = document.getElementById('simBuzzerText');
  const motorIcon = document.getElementById('simMotorIcon');
  const motorText = document.getElementById('simMotorText');

  if (!alcohol && !locked) {
    green.classList.add('on');
    red.classList.remove('on');
    buzzer.classList.remove('ringing');
    buzzerText.textContent = 'Buzzer: OFF';
    motorIcon.classList.add('spinning');
    motorText.textContent = 'Motor Driver: RUNNING';
  } else {
    green.classList.remove('on');
    red.classList.add('on');
    motorIcon.classList.remove('spinning');
    motorText.textContent = locked ? 'Motor Driver: FLEET LOCKED' : 'Motor Driver: STOPPED';
    if (alcohol) {
      buzzer.classList.add('ringing');
      buzzerText.textContent = 'Buzzer: RINGING ALERT';
    } else {
      buzzer.classList.remove('ringing');
      buzzerText.textContent = 'Buzzer: OFF';
    }
  }
}

async function sendSimulatedTelemetry() {
  const vehicleId = Number(document.getElementById('simVehicleSelect').value);
  const v = state.vehicles.find((item) => item.id === vehicleId);
  if (!v) return;

  const rawAdc = Number(document.getElementById('simAdcSlider').value);
  const cfg = await api(`/api/devices/${encodeURIComponent(v.deviceId)}/config`, {
    headers: { 'x-device-key': v.deviceApiKey }
  });

  const alcoholDetected = rawAdc >= cfg.alcoholThreshold;
  const remoteLocked = cfg.remoteLock;
  const motorRunning = !alcoholDetected && !remoteLocked;
  const buzzerActive = alcoholDetected;
  const ledState = motorRunning ? 'GREEN' : 'RED';
  const lcdLine1 = remoteLocked
    ? 'VEHICLE LOCKED'
    : alcoholDetected
      ? 'ALCOHOL DETECTED'
      : `SOBER:${String(cfg.driverName || 'Ready').slice(0, 10)}`;
  const lcdLine2 = remoteLocked
    ? 'BY FLEET MANAGER'
    : alcoholDetected
      ? `STOP! ADC:${rawAdc}`
      : `GO! ADC:${rawAdc}`;

  const result = await api('/api/telemetry', {
    method: 'POST',
    headers: { 'x-device-key': v.deviceApiKey },
    body: JSON.stringify({
      deviceId: v.deviceId,
      rawAdc,
      bacEstimate: estimateBac(rawAdc),
      alcoholDetected,
      ignitionAllowed: motorRunning,
      motorRunning,
      buzzerActive,
      ledState,
      lcdLine1: pad16(lcdLine1),
      lcdLine2: pad16(lcdLine2),
      wifiRssi: -51,
      eventType: alcoholDetected ? 'ALCOHOL_ALERT' : 'TELEMETRY'
    })
  });

  if (alcoholDetected) playBuzzerBeep();
  document.getElementById('simResponseBox').textContent = JSON.stringify(result, null, 2);
}

function stopSimulatorStream() {
  if (state.simTimer) {
    clearInterval(state.simTimer);
    state.simTimer = null;
    document.getElementById('simStreamBtn').textContent = 'Start Auto-Stream (2s)';
  }
}

// ==================== EVENT HANDLERS ====================
function bindEvents() {
  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('loginError');
    errBox.classList.add('hidden');
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('loginEmail').value,
          password: document.getElementById('loginPassword').value
        })
      });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('safedrive_token', data.token);
      await enterApp();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });

  document.getElementById('logoutBtn').addEventListener('click', logout);
  document.getElementById('refreshBtn').addEventListener('click', refreshAll);

  const securityDialog = document.getElementById('securityDialog');
  const securityForm = document.getElementById('securityForm');
  const securityError = document.getElementById('securityError');
  const securitySuccess = document.getElementById('securitySuccess');

  document.getElementById('securitySettingsBtn').addEventListener('click', () => {
    securityForm.reset();
    document.getElementById('securityEmail').value = state.user.email;
    securityError.classList.add('hidden');
    securitySuccess.classList.add('hidden');
    securityDialog.showModal();
  });

  document.getElementById('securityCancelBtn').addEventListener('click', () => {
    securityDialog.close();
  });

  securityForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    securityError.classList.add('hidden');
    securitySuccess.classList.add('hidden');

    const newPassword = document.getElementById('newPassword').value;
    if (newPassword !== document.getElementById('confirmPassword').value) {
      securityError.textContent = 'New passwords do not match';
      securityError.classList.remove('hidden');
      return;
    }

    try {
      const data = await api('/api/auth/change-credentials', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('securityEmail').value,
          currentPassword: document.getElementById('currentPassword').value,
          newPassword
        })
      });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('safedrive_token', data.token);
      document.getElementById('userLabel').textContent = data.user.name;
      securityForm.reset();
      document.getElementById('securityEmail').value = data.user.email;
      securitySuccess.textContent = 'Credentials updated. Other sessions have been signed out.';
      securitySuccess.classList.remove('hidden');
      connectSse();
    } catch (err) {
      securityError.textContent = err.message;
      securityError.classList.remove('hidden');
    }
  });

  // Navigation tabs
  document.getElementById('navTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (!btn) return;
    const tab = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tab}`);
    });
  });

  // Live Fleet quick assign & remote lock
  document.getElementById('fleetGrid').addEventListener('change', async (e) => {
    const sel = e.target.closest('.quick-assign-select');
    if (!sel) return;
    const vehicleId = sel.dataset.vehicleId;
    await api(`/api/vehicles/${vehicleId}`, {
      method: 'PUT',
      body: JSON.stringify({ driverId: sel.value ? Number(sel.value) : null })
    });
    await refreshAll();
  });

  document.body.addEventListener('click', async (e) => {
    const lockBtn = e.target.closest('.toggle-lock-btn');
    if (lockBtn) {
      const id = lockBtn.dataset.vehicleId;
      const locked = lockBtn.dataset.locked === '1';
      await api(`/api/vehicles/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ remoteLock: !locked })
      });
      await refreshAll();
      return;
    }

    const ackBtn = e.target.closest('.ack-alert-btn');
    if (ackBtn) {
      await api(`/api/alerts/${ackBtn.dataset.id}/acknowledge`, { method: 'POST' });
      await refreshAll();
      return;
    }

    const reinstateBtn = e.target.closest('.reinstate-driver-btn');
    if (reinstateBtn) {
      await api(`/api/drivers/${reinstateBtn.dataset.id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'active' })
      });
      await refreshAll();
      return;
    }

    const suspendBtn = e.target.closest('.suspend-driver-btn');
    if (suspendBtn) {
      await api(`/api/drivers/${suspendBtn.dataset.id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'suspended' })
      });
      await refreshAll();
      return;
    }

    const editDriverBtn = e.target.closest('.edit-driver-btn');
    if (editDriverBtn) {
      const d = state.drivers.find((item) => item.id === Number(editDriverBtn.dataset.id));
      if (!d) return;
      document.getElementById('driverEditId').value = d.id;
      document.getElementById('driverName').value = d.name;
      document.getElementById('driverLicense').value = d.licenseNumber;
      document.getElementById('driverPhone').value = d.phone;
      document.getElementById('driverStatus').value = d.status;
      document.getElementById('driverNotes').value = d.notes || '';
      document.getElementById('driverForm').classList.remove('hidden');
      return;
    }

    const delDriverBtn = e.target.closest('.delete-driver-btn');
    if (delDriverBtn) {
      await api(`/api/drivers/${delDriverBtn.dataset.id}`, { method: 'DELETE' });
      await refreshAll();
      return;
    }

    const delVehicleBtn = e.target.closest('.delete-vehicle-btn');
    if (delVehicleBtn) {
      await api(`/api/vehicles/${delVehicleBtn.dataset.id}`, { method: 'DELETE' });
      await refreshAll();
    }
  });

  // Threshold inline edit on vehicles table
  document.getElementById('vehiclesTableBody').addEventListener('change', async (e) => {
    const inp = e.target.closest('.threshold-input');
    if (!inp) return;
    await api(`/api/vehicles/${inp.dataset.id}`, {
      method: 'PUT',
      body: JSON.stringify({ alcoholThreshold: Number(inp.value) })
    });
    await refreshAll();
  });

  // Driver form
  document.getElementById('newDriverToggleBtn').addEventListener('click', () => {
    document.getElementById('driverForm').reset();
    document.getElementById('driverEditId').value = '';
    document.getElementById('driverForm').classList.toggle('hidden');
  });
  document.getElementById('driverCancelBtn').addEventListener('click', () => {
    document.getElementById('driverForm').classList.add('hidden');
  });
  document.getElementById('driverForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('driverEditId').value;
    const payload = {
      name: document.getElementById('driverName').value,
      licenseNumber: document.getElementById('driverLicense').value,
      phone: document.getElementById('driverPhone').value,
      status: document.getElementById('driverStatus').value,
      notes: document.getElementById('driverNotes').value
    };
    if (editId) {
      await api(`/api/drivers/${editId}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await api('/api/drivers', { method: 'POST', body: JSON.stringify(payload) });
    }
    document.getElementById('driverForm').classList.add('hidden');
    await refreshAll();
  });

  // Vehicle form
  document.getElementById('newVehicleToggleBtn').addEventListener('click', () => {
    document.getElementById('vehicleForm').reset();
    document.getElementById('vehicleForm').classList.toggle('hidden');
  });
  document.getElementById('vehicleCancelBtn').addEventListener('click', () => {
    document.getElementById('vehicleForm').classList.add('hidden');
  });
  document.getElementById('vehicleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        plateNumber: document.getElementById('vehiclePlate').value,
        model: document.getElementById('vehicleModel').value,
        deviceId: document.getElementById('vehicleDeviceId').value,
        driverId: document.getElementById('vehicleDriverSelect').value || null,
        alcoholThreshold: Number(document.getElementById('vehicleThreshold').value)
      })
    });
    document.getElementById('vehicleForm').classList.add('hidden');
    await refreshAll();
  });

  // Logs filters & CSV export
  document.getElementById('logsAlertsOnly').addEventListener('change', refreshLogsAndKpis);
  document.getElementById('exportLogsBtn').addEventListener('click', () => {
    const header = ['Time', 'DeviceId', 'Plate', 'Driver', 'RawADC', 'BAC', 'AlcoholDetected', 'MotorRunning', 'LED', 'Event'];
    const rows = state.logs.map((l) => [
      l.created_at,
      l.device_id,
      l.plate_number,
      l.driver_name,
      l.raw_adc,
      l.bac_estimate,
      l.alcohol_detected,
      l.motor_running,
      l.led_state,
      l.event_type
    ]);
    const csv = [header, ...rows].map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sober-ignition-logs-${Date.now()}.csv`;
    a.click();
  });

  // Simulator controls
  document.getElementById('simAdcSlider').addEventListener('input', updateSimulatorPreview);
  document.getElementById('simVehicleSelect').addEventListener('change', updateSimulatorPreview);
  document.querySelectorAll('[data-adc]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('simAdcSlider').value = btn.dataset.adc;
      updateSimulatorPreview();
    });
  });
  document.getElementById('simSendOnceBtn').addEventListener('click', () => {
    sendSimulatedTelemetry().catch((err) => {
      document.getElementById('simResponseBox').textContent = `Error: ${err.message}`;
    });
  });
  document.getElementById('simStreamBtn').addEventListener('click', () => {
    if (state.simTimer) {
      stopSimulatorStream();
    } else {
      sendSimulatedTelemetry().catch(() => {});
      state.simTimer = setInterval(() => {
        sendSimulatedTelemetry().catch(() => {});
      }, 2000);
      document.getElementById('simStreamBtn').textContent = 'Stop Auto-Stream';
    }
  });
}

init();
