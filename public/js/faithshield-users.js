'use strict';
/* FaithShield Users (Download Emails): the emails we have from
   FaithShield downloads/users, live from Neon. House tenant
   owner/admin only: the tab button stays hidden unless the
   /api/agents/faithshield-users probe answers as house admin (200,
   or the plain 503 not-configured / 502 feed-down states, which only
   a house admin can reach), and the route is house + admin gated
   server-side besides. The average Manna user never sees this tab.
   Every value from Neon is escaped before it touches innerHTML.
   Entitlement plan/status is an entitlement flag, never receipt-paid.
   Consent reads "not recorded" until Neon records it; reminders is a
   separate flag. No export: the list stays on this gated tab. */
(function () {
  var API = '/api/agents/faithshield-users';
  var PAGE_SIZE = 50;

  var state = { q: '', offset: 0, total: 0, loaded: false, loading: false };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function num(n) {
    return n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US');
  }

  function day(iso) {
    if (!iso) return '—';
    var s = String(iso).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '—';
  }

  function yesNo(v) {
    return v === true ? 'Yes' : v === false ? 'No' : 'unknown';
  }

  function followUpCell(f) {
    if (!f || f.state === 'none') return 'none';
    if (f.state === 'dead-listed') {
      return 'dead-listed' + (f.dead_reason ? ' (' + esc(f.dead_reason) + ')' : '');
    }
    if (f.state === 'queued') return 'queued (' + num(f.queued_count) + ')';
    if (f.state === 'sent') {
      return 'sent (' + num(f.sent_count) + ')'
        + (f.last_sent_at ? '<br>last ' + esc(day(f.last_sent_at)) : '');
    }
    return esc(f.state);
  }

  function rowHtml(u) {
    var ent = u.entitlement || {};
    return '<tr>'
      + '<td class="subj">' + esc(u.name || '—') + '</td>'
      + '<td class="subj">' + esc(u.email || '—') + '</td>'
      + '<td>' + esc(day(u.signup_at)) + '</td>'
      + '<td>' + esc(u.source || 'unknown') + ' / ' + esc(u.platform || 'unknown') + '</td>'
      + '<td>' + (u.talked ? 'Yes' : 'No') + '</td>'
      + '<td>' + esc(day(u.first_talk_at)) + '</td>'
      + '<td>' + esc(day(u.last_seen_at)) + (u.returned ? '<br>returned' : '') + '</td>'
      + '<td>' + esc(String(u.consent || 'not_recorded').replace(/_/g, ' ')) + '</td>'
      + '<td>' + esc(yesNo(u.reminders_enabled)) + '</td>'
      + '<td>' + esc(ent.label || 'none recorded') + '</td>'
      + '<td>' + (u.direct_emailable ? 'Yes' : 'No') + '</td>'
      + '<td>' + followUpCell(u.follow_up) + '</td>'
      + '</tr>';
  }

  function render(root) {
    root.innerHTML =
      '<div class="card">'
      + '<div class="card-header"><div>'
      + '<div class="card-title">&#128229; FaithShield Users</div>'
      + '<div class="card-sub">Download emails: the people who signed up for FaithShield, live from Neon. '
      + 'Entitlement is a plan flag, not receipt-paid. Marketing consent is not recorded in Neon yet; '
      + 'reminders is a separate flag. Source and platform read unknown until Neon records them.</div>'
      + '</div></div>'
      + '<div id="fsu-counts" style="font-size:13px;color:var(--text2);margin-bottom:0.75rem">Loading&hellip;</div>'
      + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:0.75rem">'
      + '<input type="text" id="fsu-q" class="filter-input" placeholder="Search name or email" '
      + 'style="min-width:240px" value="' + esc(state.q) + '">'
      + '<button class="btn gold" id="fsu-search" type="button">Search</button>'
      + '<span id="fsu-page" style="font-size:12px;color:var(--text3);margin-left:auto"></span>'
      + '<button class="btn" id="fsu-prev" type="button">Previous</button>'
      + '<button class="btn" id="fsu-next" type="button">Next</button>'
      + '</div>'
      + '<div class="table-wrap"><table>'
      + '<tr><th>Name</th><th>Email</th><th>Signed up</th><th>Source / Platform</th>'
      + '<th>Talked</th><th>First talk</th><th>Last seen</th><th>Consent</th>'
      + '<th>Reminders</th><th>Entitlement</th><th>Direct emailable</th><th>Follow-up</th></tr>'
      + '<tbody id="fsu-rows"><tr><td colspan="12" class="empty">Loading&hellip;</td></tr></tbody>'
      + '</table></div>'
      + '</div>';

    function doSearch() {
      state.q = document.getElementById('fsu-q').value.trim();
      state.offset = 0;
      load();
    }
    document.getElementById('fsu-search').addEventListener('click', doSearch);
    document.getElementById('fsu-q').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') doSearch();
    });
    document.getElementById('fsu-prev').addEventListener('click', function () {
      if (state.offset > 0) { state.offset = Math.max(0, state.offset - PAGE_SIZE); load(); }
    });
    document.getElementById('fsu-next').addEventListener('click', function () {
      if (state.offset + PAGE_SIZE < state.total) { state.offset += PAGE_SIZE; load(); }
    });
  }

  function setRows(html) {
    var tb = document.getElementById('fsu-rows');
    if (tb) tb.innerHTML = html;
  }

  function setCounts(text) {
    var el = document.getElementById('fsu-counts');
    if (el) el.textContent = text;
  }

  function setPage() {
    var el = document.getElementById('fsu-page');
    if (!el) return;
    if (!state.total) { el.textContent = ''; return; }
    var from = state.offset + 1;
    var to = Math.min(state.offset + PAGE_SIZE, state.total);
    el.textContent = 'Showing ' + num(from) + '–' + num(to) + ' of ' + num(state.total);
  }

  function load() {
    if (state.loading) return;
    state.loading = true;
    setRows('<tr><td colspan="12" class="empty">Loading&hellip;</td></tr>');
    var qs = '?limit=' + PAGE_SIZE + '&offset=' + state.offset
      + (state.q ? '&q=' + encodeURIComponent(state.q) : '');
    fetch(API + qs, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
    }).then(function (r) {
      return r.json().then(function (d) { return { status: r.status, d: d }; });
    }).then(function (out) {
      state.loading = false;
      var d = out.d || {};
      if (out.status === 503) {
        state.total = 0; setPage();
        setCounts('Unknown: the Neon pipe is not configured yet, so the FaithShield user list is unknown (not zero).');
        setRows('<tr><td colspan="12" class="empty">Not configured yet. Once NEON_READONLY_DATABASE_URL is set on the host, the download emails land here.</td></tr>');
        return;
      }
      if (out.status === 502 || d.feed_down) {
        state.total = 0; setPage();
        setCounts('Feed down: FaithShield users. Neon could not be read, so no list is shown rather than a wrong one.');
        setRows('<tr><td colspan="12" class="empty">Feed down. Try again in a minute.</td></tr>');
        return;
      }
      if (!d.ok) {
        state.total = 0; setPage();
        setCounts('Could not load the FaithShield user list.');
        setRows('<tr><td colspan="12" class="empty">Could not load the FaithShield user list.</td></tr>');
        return;
      }
      state.total = d.total || 0;
      setCounts(num(state.total) + ' FaithShield users'
        + (state.q ? ' matching that search' : '')
        + ' · ' + num(d.direct_emailable_matching) + ' direct emailable'
        + (d.fetched_at ? ' · read live ' + String(d.fetched_at).slice(0, 16).replace('T', ' ') + ' UTC' : ''));
      setPage();
      if (!d.users || !d.users.length) {
        setRows('<tr><td colspan="12" class="empty">'
          + (state.q ? 'No FaithShield users match that search.' : 'No FaithShield users yet.')
          + '</td></tr>');
        return;
      }
      setRows(d.users.map(rowHtml).join(''));
    }).catch(function () {
      state.loading = false;
      state.total = 0; setPage();
      setCounts('Feed down: FaithShield users. The list could not be loaded.');
      setRows('<tr><td colspan="12" class="empty">Feed down. Try again in a minute.</td></tr>');
    });
  }

  window.FaithShieldUsersUI = {
    init: function (containerId) {
      var root = document.getElementById(containerId);
      if (!root) return;
      if (!state.loaded) {
        state.loaded = true;
        render(root);
      }
      load();
    },
  };
})();
