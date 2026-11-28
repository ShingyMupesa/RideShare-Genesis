// Ad slots screen: a CRUD table for admin-defined ad placements. Follows the
// exact markup()/script() shape of the other screens/*.js files.

export function markup() {
  return `
  <div class="screen" id="screen-adSlots">
    <h2 style="font-size:1rem;">Ad slots</h2>
    <p class="muted" style="margin-bottom:6px;">
      Live. An active, in-window slot is served to the app at <code>GET /api/ads/active?placement=...</code> and
      rendered wherever <code>&lt;AdSlot placement="..."/&gt;</code> is embedded (currently: <code>match_results</code>
      and <code>booking_confirmation</code>). Impressions and clicks are logged server-side and rolled into the
      estimated revenue below — there's no self-serve advertiser billing, so use that figure to invoice the
      advertiser manually.
    </p>
    <div class="grid" id="adSlotsStatGrid"></div>

    <div id="adSlotFormWrap" style="border:1px solid #2c2940; border-radius:10px; padding:14px 16px; margin:12px 0;">
      <div class="toggle-row" style="margin:0 0 8px;">
        <input type="text" id="adSlotPlacement" class="reviewer-input" placeholder="Placement (e.g. match_results)" style="width:220px;">
        <input type="text" id="adSlotName" class="reviewer-input" placeholder="Name" style="width:160px;">
      </div>
      <div class="toggle-row" style="margin:0 0 8px;">
        <input type="text" id="adSlotCreativeUrl" class="reviewer-input" placeholder="Creative URL" style="width:220px;">
        <input type="text" id="adSlotTargetUrl" class="reviewer-input" placeholder="Target URL" style="width:220px;">
      </div>
      <div class="toggle-row" style="margin:0 0 8px;">
        <input type="text" id="adSlotAdvertiserName" class="reviewer-input" placeholder="Advertiser name" style="width:160px;">
        <input type="text" id="adSlotAdvertiserEmail" class="reviewer-input" placeholder="Advertiser email" style="width:200px;">
      </div>
      <div class="toggle-row" style="margin:0 0 8px;">
        <select id="adSlotRateType" class="reviewer-input" style="width:160px;">
          <option value="flat">Flat sponsorship</option>
          <option value="cpm">Per 1,000 impressions (CPM)</option>
          <option value="cpc">Per click (CPC)</option>
        </select>
        <input type="number" step="0.01" id="adSlotRateAmount" class="reviewer-input" placeholder="Rate" style="width:100px;">
        <input type="text" id="adSlotCurrency" class="reviewer-input" placeholder="Currency (e.g. KES)" style="width:110px;">
      </div>
      <div class="toggle-row" style="margin:0 0 8px;">
        <label class="muted" style="font-size:0.78rem;">Starts<input type="date" id="adSlotStartsAt" class="reviewer-input" style="margin-left:4px;"></label>
        <label class="muted" style="font-size:0.78rem;">Ends<input type="date" id="adSlotEndsAt" class="reviewer-input" style="margin-left:4px;"></label>
      </div>
      <div class="toggle-row" style="margin:0;">
        <label class="muted" style="font-size:0.8rem;"><input type="checkbox" id="adSlotActive" style="margin-right:4px;">Active</label>
        <button class="btn-tiny btn-primary" id="adSlotSaveBtn">Create ad slot</button>
        <button class="btn-tiny btn-neutral" id="adSlotCancelEditBtn" style="display:none;">Cancel edit</button>
        <span class="muted" id="adSlotFormStatus" style="font-size:0.78rem;"></span>
      </div>
    </div>

    <p class="muted" id="adSlotsNote" style="margin:10px 0;">Loading…</p>
    <div class="table-wrap">
    <table id="adSlotsTable">
      <thead><tr><th>Placement</th><th>Name</th><th>Advertiser</th><th>Rate</th><th>Impressions</th><th>Clicks</th><th>Est. revenue</th><th>Window</th><th>Status</th><th>Action</th></tr></thead>
      <tbody></tbody>
    </table>
    </div>
  </div>`;
}

export function script() {
  return `
  var adSlotEditingId = null;

  function adSlotFormValues() {
    return {
      placement: document.getElementById('adSlotPlacement').value.trim(),
      name: document.getElementById('adSlotName').value.trim(),
      creativeUrl: document.getElementById('adSlotCreativeUrl').value.trim() || null,
      targetUrl: document.getElementById('adSlotTargetUrl').value.trim() || null,
      advertiserName: document.getElementById('adSlotAdvertiserName').value.trim() || null,
      advertiserEmail: document.getElementById('adSlotAdvertiserEmail').value.trim() || null,
      rateType: document.getElementById('adSlotRateType').value,
      rateAmount: Number(document.getElementById('adSlotRateAmount').value || 0),
      currency: document.getElementById('adSlotCurrency').value.trim() || 'KES',
      startsAt: document.getElementById('adSlotStartsAt').value || null,
      endsAt: document.getElementById('adSlotEndsAt').value || null,
      active: document.getElementById('adSlotActive').checked,
    };
  }

  function resetAdSlotForm() {
    adSlotEditingId = null;
    document.getElementById('adSlotPlacement').value = '';
    document.getElementById('adSlotName').value = '';
    document.getElementById('adSlotCreativeUrl').value = '';
    document.getElementById('adSlotTargetUrl').value = '';
    document.getElementById('adSlotAdvertiserName').value = '';
    document.getElementById('adSlotAdvertiserEmail').value = '';
    document.getElementById('adSlotRateType').value = 'flat';
    document.getElementById('adSlotRateAmount').value = '';
    document.getElementById('adSlotCurrency').value = '';
    document.getElementById('adSlotStartsAt').value = '';
    document.getElementById('adSlotEndsAt').value = '';
    document.getElementById('adSlotActive').checked = false;
    document.getElementById('adSlotSaveBtn').textContent = 'Create ad slot';
    document.getElementById('adSlotCancelEditBtn').style.display = 'none';
  }

  function startEditAdSlot(slot) {
    adSlotEditingId = slot.id;
    document.getElementById('adSlotPlacement').value = slot.placement;
    document.getElementById('adSlotName').value = slot.name;
    document.getElementById('adSlotCreativeUrl').value = slot.creativeUrl || '';
    document.getElementById('adSlotTargetUrl').value = slot.targetUrl || '';
    document.getElementById('adSlotAdvertiserName').value = slot.advertiserName || '';
    document.getElementById('adSlotAdvertiserEmail').value = slot.advertiserEmail || '';
    document.getElementById('adSlotRateType').value = slot.rateType || 'flat';
    document.getElementById('adSlotRateAmount').value = slot.rateAmount || '';
    document.getElementById('adSlotCurrency').value = slot.currency || '';
    document.getElementById('adSlotStartsAt').value = slot.startsAt ? slot.startsAt.slice(0, 10) : '';
    document.getElementById('adSlotEndsAt').value = slot.endsAt ? slot.endsAt.slice(0, 10) : '';
    document.getElementById('adSlotActive').checked = !!slot.active;
    document.getElementById('adSlotSaveBtn').textContent = 'Save changes';
    document.getElementById('adSlotCancelEditBtn').style.display = 'inline-block';
  }

  async function loadAdSlots(token) {
    try {
      const res = await fetch('/api/admin/ad-slots', { headers: { 'x-admin-token': token } });
      if (!res.ok) { document.getElementById('adSlotsNote').textContent = 'Could not load ad slots.'; return; }
      const data = await res.json();
      const slots = data.adSlots || [];
      renderAdSlotsStats(slots);
      renderAdSlotsTable(slots, token);
    } catch {
      document.getElementById('adSlotsNote').textContent = 'Could not reach the API.';
    }
  }

  function renderAdSlotsStats(slots) {
    const activeCount = slots.filter(function (s) { return s.active; }).length;
    const impressions = slots.reduce(function (sum, s) { return sum + (s.impressions || 0); }, 0);
    const clicks = slots.reduce(function (sum, s) { return sum + (s.clicks || 0); }, 0);
    document.getElementById('adSlotsStatGrid').innerHTML =
      '<div class="stat"><div class="val">' + slots.length + '</div><div class="lbl">Slots defined</div></div>' +
      '<div class="stat"><div class="val">' + activeCount + '</div><div class="lbl">Marked active</div></div>' +
      '<div class="stat"><div class="val">' + impressions + '</div><div class="lbl">Impressions logged</div></div>' +
      '<div class="stat"><div class="val">' + clicks + '</div><div class="lbl">Clicks logged</div></div>';
  }

  function rateLabel(s) {
    const rate = formatMoney(s.currency || 'KES', s.rateAmount || 0);
    if (s.rateType === 'cpm') return rate + ' / 1,000 impr.';
    if (s.rateType === 'cpc') return rate + ' / click';
    return rate + ' flat';
  }

  function renderAdSlotsTable(slots, token) {
    document.getElementById('adSlotsNote').textContent = slots.length ? slots.length + ' ad slot(s) on file.' : 'No ad slots defined yet.';
    const body = document.querySelector('#adSlotsTable tbody');
    body.innerHTML = slots.map(function (s) {
      const window = (s.startsAt || '—') + ' → ' + (s.endsAt || '—');
      return '<tr data-id="' + s.id + '">' +
        '<td>' + escapeHtml(s.placement) + '</td>' +
        '<td>' + escapeHtml(s.name) + '</td>' +
        '<td>' + escapeHtml(s.advertiserName || '—') + '</td>' +
        '<td>' + escapeHtml(rateLabel(s)) + '</td>' +
        '<td>' + (s.impressions || 0) + '</td>' +
        '<td>' + (s.clicks || 0) + '</td>' +
        '<td>' + formatMoney(s.currency || 'KES', s.estimatedRevenue || 0) + '</td>' +
        '<td>' + escapeHtml(window) + '</td>' +
        '<td>' + (s.active ? '<span class="badge badge-active">Active</span>' : '<span class="badge">Inactive</span>') + '</td>' +
        '<td><button class="btn-tiny btn-neutral" data-action="edit">Edit</button>' +
          (s.active ? '<button class="btn-tiny btn-reject" data-action="deactivate">Deactivate</button>' : '') +
        '</td></tr>';
    }).join('') || '<tr><td colspan="10" style="color:#9490ab;">No ad slots defined yet.</td></tr>';

    body.querySelectorAll('button[data-action="edit"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const id = btn.closest('tr').getAttribute('data-id');
        const slot = slots.find(function (s) { return s.id === id; });
        if (slot) startEditAdSlot(slot);
      });
    });
    body.querySelectorAll('button[data-action="deactivate"]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        const id = btn.closest('tr').getAttribute('data-id');
        if (!confirm('Deactivate this ad slot?')) return;
        btn.disabled = true;
        try {
          const res = await fetch('/api/admin/ad-slots/' + id, { method: 'DELETE', headers: { 'x-admin-token': token } });
          if (!res.ok) { alert('Could not deactivate this ad slot.'); btn.disabled = false; return; }
          loadAdSlots(token);
        } catch {
          alert('Could not reach the API.');
          btn.disabled = false;
        }
      });
    });
  }

  document.getElementById('adSlotSaveBtn').addEventListener('click', async function () {
    const token = getToken();
    if (!token) return;
    const values = adSlotFormValues();
    if (!values.placement || !values.name) { document.getElementById('adSlotFormStatus').textContent = 'Placement and name are required.'; return; }
    const btn = document.getElementById('adSlotSaveBtn');
    btn.disabled = true;
    document.getElementById('adSlotFormStatus').textContent = 'Saving…';
    try {
      const url = adSlotEditingId ? '/api/admin/ad-slots/' + adSlotEditingId : '/api/admin/ad-slots';
      const method = adSlotEditingId ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method: method,
        headers: { 'Content-Type': 'application/json', 'x-admin-token': token },
        body: JSON.stringify(values),
      });
      if (!res.ok) { document.getElementById('adSlotFormStatus').textContent = 'Could not save this ad slot.'; btn.disabled = false; return; }
      resetAdSlotForm();
      loadAdSlots(token);
    } catch {
      document.getElementById('adSlotFormStatus').textContent = 'Could not reach the API.';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('adSlotCancelEditBtn').addEventListener('click', resetAdSlotForm);
`;
}
