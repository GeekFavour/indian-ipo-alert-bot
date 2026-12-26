(function () {
  'use strict';

  const state = {
    dashboard: null,
    history: null,
    activeTab: 'today',
    sortBy: 'closingDate',
    sortDir: 'asc',
    selectedIpoId: '',
  };

  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMultiple(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return value.toFixed(2).replace(/\.00$/, '') + 'x';
  }

  function setError(message) {
    const el = document.getElementById('errorBanner');
    if (!message) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function renderControlsAndSummary(data) {
    const threshold = data.threshold || 100;
    document.getElementById('ctrlThreshold').textContent = `Threshold: ${threshold}x QIB`;
    document.getElementById('ctrlNextRun').textContent = `Next Run: ${data.nextScheduledIst || '—'}`;

    const waEl = document.getElementById('ctrlWhatsapp');
    waEl.textContent = `WhatsApp: ${data.whatsappStatus}`;
    waEl.className =
      'pill ' +
      (data.whatsappStatus === 'Configured'
        ? 'pill-ok'
        : data.whatsappStatus === 'Dry Run'
          ? 'pill-warn'
          : '');

    const tgEl = document.getElementById('ctrlTelegram');
    if (tgEl) {
      const tgStatus = data.telegramStatus || 'Disabled';
      tgEl.textContent = `Telegram: ${tgStatus}`;
      tgEl.className =
        'pill ' +
        (tgStatus === 'Configured'
          ? 'pill-ok'
          : tgStatus === 'Dry Run'
            ? 'pill-warn'
            : '');
    }

    const lastRetrievalIst = data.summary.lastDataRetrievalIst;
    document.getElementById('freshnessText').textContent = lastRetrievalIst
      ? `Latest available data — last updated at ${lastRetrievalIst}`
      : 'Latest available data — awaiting first scheduled snapshot (1:00 PM / 3:00 PM IST)';

    document.getElementById('kpiActive').textContent = String(
      data.summary.activeMainboardCount,
    );
    document.getElementById('kpiClosingToday').textContent = String(
      data.summary.closingTodayCount,
    );
    document.getElementById('kpiTodayDate').textContent = `IST Date: ${data.todayIst}`;

    const crossedCount = data.summary.qibThresholdCrossedCount;
    document.getElementById('kpiCrossed').textContent = String(crossedCount);
    const crossedCard = document.getElementById('kpiCrossedCard');
    crossedCard.classList.toggle('kpi-highlight', crossedCount > 0);

    document.getElementById('kpiLastRetrieval').textContent = lastRetrievalIst || 'No data yet';

    const lastSuccess = data.summary.lastSuccessfulExecution;
    document.getElementById('kpiLastExec').textContent = lastSuccess
      ? lastSuccess.executionTimestampIst
      : 'None yet';
    document.getElementById('kpiLastExecType').textContent = lastSuccess
      ? `Type: ${formatExecutionType(lastSuccess.executionType)}`
      : 'Scheduled 1 PM & 3 PM IST';

    document.getElementById('kpiSystemStatus').textContent = data.summary.systemStatus;
  }

  function formatExecutionType(type) {
    if (type === '1PM_IST') return '1:00 PM IST';
    if (type === '3PM_IST') return '3:00 PM IST';
    if (type === 'MANUAL') return 'Manual Admin';
    return 'Scheduled';
  }

  function renderThresholdBadge(row, threshold) {
    if (row.qibMultiple === null) {
      return '<span class="badge badge-amber">QIB Pending</span>';
    }
    if (row.thresholdCrossed) {
      const suffix = row.notificationStatus === 'SENT'
        ? ' (Sent)'
        : row.notificationStatus === 'DRY_RUN'
          ? ' (Dry Run)'
          : '';
      return `<span class="badge badge-green">&ge; ${threshold}x Crossed${escapeHtml(suffix)}</span>`;
    }
    return '<span class="badge badge-neutral">Below Threshold</span>';
  }

  function renderTodayTable(data) {
    const container = document.getElementById('todayContainer');
    const rows = data.todaysClosingIpos || [];
    document.getElementById('todayCountBadge').textContent =
      rows.length === 1 ? '1 issue' : `${rows.length} issues`;

    if (rows.length === 0) {
      container.innerHTML =
        '<div class="state-box">No Indian Mainboard IPOs are closing today (' +
        escapeHtml(data.todayIst) +
        '). Check the Active IPOs tab for open issues closing on upcoming dates.</div>';
      return;
    }

    const htmlRows = rows
      .map((row) => {
        const crossedClass = row.thresholdCrossed ? 'row-crossed' : '';
        const qibClass = row.thresholdCrossed ? 'num qib-crossed' : 'num';
        return `<tr class="${crossedClass}">
          <td class="company-cell">${escapeHtml(row.companyName)}${
            row.symbol ? `<span class="symbol-sub">${escapeHtml(row.symbol)}</span>` : ''
          }</td>
          <td>${escapeHtml(row.openingDate || '—')}</td>
          <td>${escapeHtml(row.closingDate)}</td>
          <td>${escapeHtml(row.priceBand || '—')}</td>
          <td class="${qibClass}">${escapeHtml(formatMultiple(row.qibMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(row.niiMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(row.retailMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(row.overallMultiple))}</td>
          <td>${escapeHtml(row.dataSource || '—')}</td>
          <td>${escapeHtml(row.lastUpdatedIst || '—')}</td>
          <td>${renderThresholdBadge(row, data.threshold)}</td>
        </tr>`;
      })
      .join('');

    container.innerHTML = `<table>
      <thead>
        <tr>
          <th>Company</th>
          <th>Opening</th>
          <th>Closing</th>
          <th>Price Band</th>
          <th class="num">QIB</th>
          <th class="num">NII</th>
          <th class="num">Retail</th>
          <th class="num">Overall</th>
          <th>Source</th>
          <th>Last Updated (IST)</th>
          <th>Threshold Status</th>
        </tr>
      </thead>
      <tbody>${htmlRows}</tbody>
    </table>`;
  }

  function sortRows(rows, sortBy, sortDir) {
    const dir = sortDir === 'asc' ? 1 : -1;
    return rows.slice().sort((a, b) => {
      if (sortBy === 'qibMultiple' || sortBy === 'overallMultiple') {
        const valA = typeof a[sortBy] === 'number' ? a[sortBy] : -1;
        const valB = typeof b[sortBy] === 'number' ? b[sortBy] : -1;
        return (valA - valB) * dir;
      }
      const strA = String(a[sortBy] || '');
      const strB = String(b[sortBy] || '');
      return strA.localeCompare(strB) * dir;
    });
  }

  function renderActiveTable(data) {
    const container = document.getElementById('activeContainer');
    const rows = sortRows(data.activeIpos || [], state.sortBy, state.sortDir);

    if (rows.length === 0) {
      container.innerHTML =
        '<div class="state-box">No currently open Mainboard IPOs recorded in D1 yet. Data updates automatically at 1:00 PM &amp; 3:00 PM IST.</div>';
      return;
    }

    const htmlRows = rows
      .map((row) => {
        const crossedClass = row.thresholdCrossed ? 'row-crossed' : '';
        const qibClass = row.thresholdCrossed ? 'num qib-crossed' : 'num';
        return `<tr class="${crossedClass}">
          <td class="company-cell">${escapeHtml(row.companyName)}${
            row.symbol ? `<span class="symbol-sub">${escapeHtml(row.symbol)}</span>` : ''
          }</td>
          <td>${escapeHtml(row.openingDate || '—')}</td>
          <td>${escapeHtml(row.closingDate)}</td>
          <td>${escapeHtml(row.priceBand || '—')}</td>
          <td class="${qibClass}">${escapeHtml(formatMultiple(row.qibMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(row.niiMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(row.retailMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(row.overallMultiple))}</td>
          <td>${escapeHtml(row.lastUpdatedIst || '—')}</td>
        </tr>`;
      })
      .join('');

    container.innerHTML = `<table>
      <thead>
        <tr>
          <th>Company</th>
          <th>Opening</th>
          <th>Closing</th>
          <th>Price Band</th>
          <th class="num">QIB</th>
          <th class="num">NII</th>
          <th class="num">Retail</th>
          <th class="num">Overall</th>
          <th>Last Updated (IST)</th>
        </tr>
      </thead>
      <tbody>${htmlRows}</tbody>
    </table>`;
  }

  function renderQibChart(series, threshold) {
    const card = document.getElementById('historyChartCard');
    if (!series) {
      card.innerHTML =
        '<div class="state-box">No Mainboard IPO records found in the last 7 days.</div>';
      return;
    }

    const points = series.snapshots || [];
    if (points.length === 0) {
      card.innerHTML =
        `<div class="state-box">No subscription snapshots stored for <strong>${escapeHtml(
          series.companyName,
        )}</strong> in the last 7 days. No synthetic points are displayed.</div>`;
      return;
    }

    const width = 760;
    const height = 220;
    const padLeft = 56;
    const padRight = 24;
    const padTop = 20;
    const padBottom = 38;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const maxQib = Math.max(
      threshold,
      ...points.map((p) => p.qibMultiple),
      1,
    );
    const yMax = Math.ceil(maxQib * 1.15);

    const xFor = (idx) => {
      if (points.length === 1) return padLeft + plotW / 2;
      return padLeft + (idx / (points.length - 1)) * plotW;
    };
    const yFor = (val) => padTop + plotH - (val / yMax) * plotH;

    const thresholdY = yFor(threshold);
    const polyline = points
      .map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.qibMultiple).toFixed(1)}`)
      .join(' ');

    const circles = points
      .map((p, i) => {
        const cx = xFor(i).toFixed(1);
        const cy = yFor(p.qibMultiple).toFixed(1);
        const fill = p.qibMultiple >= threshold ? '#047857' : '#1d4ed8';
        return `<g>
          <circle cx="${cx}" cy="${cy}" r="4.5" fill="${fill}" stroke="#ffffff" stroke-width="1.5">
            <title>${escapeHtml(p.retrievedAtIst)}: ${escapeHtml(formatMultiple(p.qibMultiple))} QIB</title>
          </circle>
          <text x="${cx}" y="${(yFor(p.qibMultiple) - 9).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="${fill}">${escapeHtml(formatMultiple(p.qibMultiple))}</text>
        </g>`;
      })
      .join('');

    const formatShortIstAxis = (istStr) => {
      const m = /^(\d{1,2}\s+[A-Za-z]{3})\s+\d{4},\s+(\d{1,2}:\d{2}):\d{2}\s*(am|pm)/i.exec(
        String(istStr || '').trim(),
      );
      if (m) return `${m[1]} ${m[2]} ${m[3].toLowerCase()}`;
      return String(istStr || '').slice(0, 16);
    };

    const xLabels = points
      .map((p, i) => {
        const x = xFor(i).toFixed(1);
        const shortLabel = formatShortIstAxis(p.retrievedAtIst);
        const show = points.length <= 6 || i === 0 || i === points.length - 1 || i % 2 === 0;
        if (!show) return '';
        return `<text x="${x}" y="${height - 10}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(shortLabel)}</text>`;
      })
      .join('');

    card.innerHTML = `
      <div class="chart-header">
        <strong>${escapeHtml(series.companyName)} — QIB Multiple (${points.length} snapshot${points.length === 1 ? '' : 's'})</strong>
        <span>Closing: ${escapeHtml(series.closingDate)} &middot; Dashed line: ${threshold}x Threshold</span>
      </div>
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="QIB subscription progression chart">
        <line x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${padTop + plotH}" stroke="#cbd5e1" stroke-width="1" />
        <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="#cbd5e1" stroke-width="1" />
        <line x1="${padLeft}" y1="${thresholdY.toFixed(1)}" x2="${width - padRight}" y2="${thresholdY.toFixed(1)}" stroke="#047857" stroke-width="1.2" stroke-dasharray="5 4" />
        <text x="${padLeft - 6}" y="${(thresholdY + 4).toFixed(1)}" text-anchor="end" font-size="10" font-weight="600" fill="#047857">${threshold}x</text>
        <text x="${padLeft - 6}" y="${padTop + 4}" text-anchor="end" font-size="10" fill="#64748b">${yMax}x</text>
        <text x="${padLeft - 6}" y="${padTop + plotH}" text-anchor="end" font-size="10" fill="#64748b">0x</text>
        ${points.length > 1 ? `<polyline fill="none" stroke="#1d4ed8" stroke-width="2.2" points="${polyline}" />` : ''}
        ${circles}
        ${xLabels}
      </svg>`;
  }

  function renderHistorySection(historyData) {
    const selectEl = document.getElementById('historyIpoSelect');
    const tableContainer = document.getElementById('historyTableContainer');
    const ipos = historyData.ipos || [];

    if (ipos.length === 0) {
      selectEl.innerHTML = '<option value="">No IPOs in last 7 days</option>';
      renderQibChart(null, historyData.threshold || 100);
      tableContainer.innerHTML =
        '<div class="state-box">No Mainboard IPO snapshots recorded in the last 7 days yet.</div>';
      return;
    }

    if (!state.selectedIpoId || !ipos.some((i) => i.ipoId === state.selectedIpoId)) {
      const withSnapshots = ipos.find((i) => i.snapshots.length > 0);
      state.selectedIpoId = (withSnapshots || ipos[0]).ipoId;
    }

    selectEl.innerHTML = ipos
      .map(
        (i) =>
          `<option value="${escapeHtml(i.ipoId)}"${
            i.ipoId === state.selectedIpoId ? ' selected' : ''
          }>${escapeHtml(i.companyName)} (Closes ${escapeHtml(i.closingDate)})</option>`,
      )
      .join('');

    const selected = ipos.find((i) => i.ipoId === state.selectedIpoId) || ipos[0];
    renderQibChart(selected, historyData.threshold || 100);

    const rows = selected.snapshots || [];
    if (rows.length === 0) {
      tableContainer.innerHTML =
        '<div class="state-box">No snapshots recorded yet for this IPO within the 7-day window.</div>';
      return;
    }

    const htmlRows = rows
      .slice()
      .reverse()
      .map((snap) => {
        const crossed = snap.qibMultiple >= (historyData.threshold || 100);
        return `<tr class="${crossed ? 'row-crossed' : ''}">
          <td>${escapeHtml(snap.retrievedAtIst)}</td>
          <td class="${crossed ? 'num qib-crossed' : 'num'}">${escapeHtml(
            formatMultiple(snap.qibMultiple),
          )}</td>
          <td class="num">${escapeHtml(formatMultiple(snap.niiMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(snap.retailMultiple))}</td>
          <td class="num">${escapeHtml(formatMultiple(snap.overallMultiple))}</td>
          <td>${escapeHtml(snap.dataSource)}</td>
        </tr>`;
      })
      .join('');

    tableContainer.innerHTML = `<table>
      <thead>
        <tr>
          <th>Snapshot Timestamp (IST)</th>
          <th class="num">QIB</th>
          <th class="num">NII</th>
          <th class="num">Retail</th>
          <th class="num">Overall</th>
          <th>Data Source</th>
        </tr>
      </thead>
      <tbody>${htmlRows}</tbody>
    </table>`;
  }

  function renderExecutionsTable(data) {
    const container = document.getElementById('executionsContainer');
    const rows = data.executionHistory || [];
    document.getElementById('execCountBadge').textContent =
      rows.length === 1 ? '1 run' : `${rows.length} runs`;

    if (rows.length === 0) {
      container.innerHTML =
        '<div class="state-box">No execution history recorded yet. Scheduled checks run at 1:00 PM &amp; 3:00 PM IST.</div>';
      return;
    }

    const htmlRows = rows
      .map((row) => {
        const statusBadge =
          row.executionStatus === 'SUCCESS'
            ? '<span class="badge badge-green">SUCCESS</span>'
            : row.executionStatus === 'PARTIAL_FAILURE'
              ? '<span class="badge badge-amber">PARTIAL</span>'
              : '<span class="badge badge-red">FAILED</span>';

        return `<tr>
          <td>${escapeHtml(row.executionTimestampIst)}</td>
          <td>${escapeHtml(formatExecutionType(row.executionType))}</td>
          <td class="num">${escapeHtml(String(row.iposEvaluated))}</td>
          <td class="num">${escapeHtml(String(row.alertsSent))}</td>
          <td>${statusBadge}</td>
          <td>${escapeHtml(row.errorSummary || '—')}</td>
        </tr>`;
      })
      .join('');

    container.innerHTML = `<table>
      <thead>
        <tr>
          <th>Execution Time (IST)</th>
          <th>Schedule Type</th>
          <th class="num">IPOs Evaluated</th>
          <th class="num">Alerts Triggered</th>
          <th>Status</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>${htmlRows}</tbody>
    </table>`;
  }

  function renderAll() {
    if (state.dashboard) {
      renderControlsAndSummary(state.dashboard);
      renderTodayTable(state.dashboard);
      renderActiveTable(state.dashboard);
      renderExecutionsTable(state.dashboard);
    }
    if (state.history) {
      renderHistorySection(state.history);
    }
  }

  async function loadDashboardData() {
    const btn = document.getElementById('refreshBtn');
    btn.disabled = true;
    setError('');

    try {
      const [dashRes, histRes] = await Promise.all([
        fetch('/api/dashboard', { cache: 'no-store' }),
        fetch('/api/history?days=7', { cache: 'no-store' }),
      ]);

      if (!dashRes.ok) {
        throw new Error(`Dashboard request failed (HTTP ${dashRes.status})`);
      }
      if (!histRes.ok) {
        throw new Error(`History request failed (HTTP ${histRes.status})`);
      }

      state.dashboard = await dashRes.json();
      state.history = await histRes.json();
      renderAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load dashboard data from D1.');
    } finally {
      btn.disabled = false;
    }
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab').forEach((btn) => {
      const isSelected = btn.getAttribute('data-tab') === tabName;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
    document.querySelectorAll('.panel').forEach((panel) => {
      const isTarget = panel.id === `panel-${tabName}`;
      panel.classList.toggle('active', isTarget);
      panel.classList.toggle('hidden', !isTarget);
    });
  }

  function init() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-tab');
        if (target) switchTab(target);
      });
    });

    document.getElementById('refreshBtn').addEventListener('click', () => {
      void loadDashboardData();
    });

    document.getElementById('activeSortBy').addEventListener('change', (ev) => {
      state.sortBy = ev.target.value;
      if (state.dashboard) renderActiveTable(state.dashboard);
    });

    document.getElementById('activeSortDir').addEventListener('click', (ev) => {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      ev.target.textContent = state.sortDir === 'asc' ? 'Asc' : 'Desc';
      if (state.dashboard) renderActiveTable(state.dashboard);
    });

    document.getElementById('historyIpoSelect').addEventListener('change', (ev) => {
      state.selectedIpoId = ev.target.value;
      if (state.history) renderHistorySection(state.history);
    });

    void loadDashboardData();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
