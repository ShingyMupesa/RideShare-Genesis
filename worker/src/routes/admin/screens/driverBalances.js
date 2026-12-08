// Driver Balances screen: read-only list of every driver's prepaid balance
// (see routes/driverBalance.js) plus a manual credit/debit form for comps,
// corrections and dispute settlements. Follows the exact markup()/script()
// shape of the other screens/*.js files.

export function markup() {
  return `
  <div class="screen" id="screen-driverBalances">
    <h2 style="font-size:1rem;">Driver balances</h2>
    <p class="muted" style="margin-bottom:10px;">
      Cash rides debit the driver's balance here for commission owed (cash never touches the platform, so there's
      nothing to take a cut from the way a real Stripe/M-Pesa capture would be). Drivers top up themselves from the
      app. A driver below the <strong>driver_balance_block_threshold</strong> Config setting can't post new trips
      until they top up.
    </p>
    <div class="grid" id="driverBalancesStatGrid"></div>

    <div id="balanceAdjustFormWrap" style="border:1px solid #2c2940; border-radius:10px; padding:14px 16px; margin:12px 0;">
      <div class="toggle-row" style="margin:0 0 8px;">
        <input type="text" id="balanceAdjustUserId" class="reviewer-input" placeholder="Driver user ID" style="width:220px;">
        <input type="number" step="0.01" id="balanceAdjustAmount" class="reviewer-input" placeholder="Amount (+credit / -debit)" style="width:180px;">
        <input type="text" id="balanceAdjustCurrency" class="reviewer-input" placeholder="Currency (e.g. KES)" style="width:110px;">
      </div>
      <div class="toggle-row" style="margin:0;">
        <input type="text" id="balanceAdjustNote" class="reviewer-input" placeholder="Note (optional)" style="width:320px;">
        <button class="btn-tiny btn-primary" id="balanceAdjustBtn">Apply adjustment</button>
        <span class="muted" id="balanceAdjustStatus" style="font-size:0.78rem;"></span>
      </div>
    </div>

    <p class="muted" id="driverBalancesNote" style="margin:10px 0;">Loading…</p>
    <div class="table-wrap">
    <table id="driverBalancesTable">
      <thead><tr><th>Driver</th><th>Balance</th><th>Updated</th></tr></thead>
      <tbody></tbody>
    </table>
    </div>
  </div>`;
}

export function script() {
  return `
  async function loadDriverBalances(token) {
    try {
      const res = await fetch('/api/admin/driver-balances', { headers: { 'x-admin-token': token } });
      if (!res.ok) { document.getElementById('driverBalancesNote').textContent = 'Could not load driver balances.'; return; }
      const data = await res.json();
      renderDriverBalancesStats(data.balances || []);
      renderDriverBalancesTable(data.balances || []);
    } catch {
      document.getElementById('driverBalancesNote').textContent = 'Could not reach the API.';
    }
  }

  function renderDriverBalancesStats(balances) {
    const negative = balances.filter(function (b) { return b.balance < 0; }).length;
    document.getElementById('driverBalancesStatGrid').innerHTML =
      '<div class="stat"><div class="val">' + balances.length + '</div><div class="lbl">Driver balances on file</div></div>' +
      '<div class="stat"><div class="val">' + negative + '</div><div class="lbl">Currently negative</div></div>';
  }

  function renderDriverBalancesTable(balances) {
    document.getElementById('driverBalancesNote').textContent = balances.length ? balances.length + ' balance(s) on file.' : 'No driver has a balance yet.';
    const body = document.querySelector('#driverBalancesTable tbody');
    body.innerHTML = balances.map(function (b) {
      return '<tr>' +
        '<td>' + escapeHtml(b.fullName || b.userId.slice(0, 12) + '…') + '<br><span class="muted">' + escapeHtml(b.email || '') + '</span></td>' +
        '<td' + (b.balance < 0 ? ' style="color:#e05a5a;font-weight:600;"' : '') + '>' + formatMoney(b.currency, b.balance) + '</td>' +
        '<td>' + new Date(b.updatedAt).toLocaleString() + '</td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="3" style="color:#9490ab;">No driver balances yet.</td></tr>';
  }

  document.getElementById('balanceAdjustBtn').addEventListener('click', async function () {
    const token = getToken();
    if (!token) return;
    const userId = document.getElementById('balanceAdjustUserId').value.trim();
    const amount = Number(document.getElementById('balanceAdjustAmount').value);
    const currency = document.getElementById('balanceAdjustCurrency').value.trim() || 'KES';
    const note = document.getElementById('balanceAdjustNote').value.trim() || undefined;
    if (!userId || !amount) { document.getElementById('balanceAdjustStatus').textContent = 'User ID and a non-zero amount are required.'; return; }
    const btn = document.getElementById('balanceAdjustBtn');
    btn.disabled = true;
    document.getElementById('balanceAdjustStatus').textContent = 'Applying…';
    try {
      const res = await fetch('/api/admin/driver-balances/' + userId + '/adjust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': token },
        body: JSON.stringify({ amount: amount, currency: currency, note: note }),
      });
      if (!res.ok) { document.getElementById('balanceAdjustStatus').textContent = 'Could not apply this adjustment.'; btn.disabled = false; return; }
      document.getElementById('balanceAdjustUserId').value = '';
      document.getElementById('balanceAdjustAmount').value = '';
      document.getElementById('balanceAdjustNote').value = '';
      document.getElementById('balanceAdjustStatus').textContent = '';
      loadDriverBalances(token);
    } catch {
      document.getElementById('balanceAdjustStatus').textContent = 'Could not reach the API.';
    } finally {
      btn.disabled = false;
    }
  });
`;
}
