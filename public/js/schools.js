'use strict';
/* School Athletics: the house's Christian schools list (colleges and
   high schools), browsable and searchable. Mounts into #schools-panel
   via SchoolAthleticsUI.init(containerId). House tenant only: the tab
   button stays hidden unless /api/schools/summary answers OK, and
   every /api/schools route is house-tenant gated server-side besides.
   Reuses the dashboard-template CSS (.card, .btn, .table-wrap,
   .empty, .badge) with neutral accents. Style is fixed; do not
   restyle. */
(function () {
  var API = '/api/schools';
  var PAGE_SIZE = 50;

  var state = { q: '', state: '', level: '', offset: 0, total: 0, summary: null };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function num(n) {
    return n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US');
  }

  function call(path) {
    return fetch(API + path, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
    }).then(function (r) { return r.json(); });
  }

  function levelBadge(level) {
    return level === 'college'
      ? '<span class="badge b-blue">College</span>'
      : '<span class="badge b-gold">High School</span>';
  }

  function contactCell(s) {
    var parts = [];
    var email = s.deptEmail || s.adEmail || s.contactEmail;
    if (email) parts.push('<a href="mailto:' + esc(email) + '">' + esc(email) + '</a>');
    if (s.athleticsWebsite) {
      parts.push('<a href="' + esc(s.athleticsWebsite) + '" target="_blank" rel="noopener">Athletics site</a>');
    }
    return parts.length ? parts.join('<br>') : '—';
  }

  function render(root) {
    var stateOptions = '<option value="">All states</option>';
    if (state.summary) {
      state.summary.states.forEach(function (st) {
        stateOptions += '<option value="' + esc(st) + '">' + esc(st) + '</option>';
      });
    }
    root.innerHTML =
      '<div class="card">'
      + '<div class="card-header"><div>'
      + '<div class="card-title">&#127942; School Athletics</div>'
      + '<div class="card-sub">Christian schools with athletics programs &mdash; the house list, for School Athletics outreach</div>'
      + '</div></div>'
      + '<div class="stats-grid" style="grid-template-columns:repeat(3,1fr)">'
      + '<div class="stat-card"><div class="stat-label">Total schools</div><div class="stat-value" id="schools-total">&mdash;</div></div>'
      + '<div class="stat-card"><div class="stat-label">Colleges</div><div class="stat-value" id="schools-colleges" style="color:var(--blue)">&mdash;</div></div>'
      + '<div class="stat-card"><div class="stat-label">High schools</div><div class="stat-value" id="schools-hs" style="color:var(--gold-bright,#f0c876)">&mdash;</div></div>'
      + '</div>'
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:1rem;flex-wrap:wrap">'
      + '<input type="text" id="schools-q" class="filter-input" placeholder="Search by school name or city" style="min-width:220px" value="' + esc(state.q) + '">'
      + '<label style="font-size:12px;color:var(--text3)">State: '
      + '<select id="schools-state" class="filter-select" style="margin-left:4px">' + stateOptions + '</select></label>'
      + '<label style="font-size:12px;color:var(--text3)">Level: '
      + '<select id="schools-level" class="filter-select" style="margin-left:4px">'
      + '<option value="">All levels</option><option value="college">Colleges</option><option value="high_school">High Schools</option>'
      + '</select></label>'
      + '<span id="schools-count" style="font-size:12px;color:var(--text3);margin-left:auto"></span>'
      + '</div>'
      + '<div class="table-wrap" style="margin-top:0.75rem"><table>'
      + '<tr><th>School</th><th>Level</th><th>City</th><th>State</th><th class="n">Enrollment</th><th>Division / Class</th><th>Athletic Director</th><th>Contact</th></tr>'
      + '<tbody id="schools-rows"><tr><td colspan="8" class="empty">Loading schools&hellip;</td></tr></tbody>'
      + '</table></div>'
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:0.75rem">'
      + '<button class="btn" id="schools-prev" type="button">&larr; Prev</button>'
      + '<button class="btn" id="schools-next" type="button">Next &rarr;</button>'
      + '<span id="schools-page" style="font-size:12px;color:var(--text3)"></span>'
      + '</div>'
      + '</div>';

    if (state.summary) fillSummary(root);

    var qInput = root.querySelector('#schools-q');
    var debounce = null;
    qInput.addEventListener('input', function () {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(function () {
        state.q = qInput.value.trim();
        state.offset = 0;
        load(root);
      }, 250);
    });
    root.querySelector('#schools-state').addEventListener('change', function (e) {
      state.state = e.target.value;
      state.offset = 0;
      load(root);
    });
    root.querySelector('#schools-level').addEventListener('change', function (e) {
      state.level = e.target.value;
      state.offset = 0;
      load(root);
    });
    root.querySelector('#schools-prev').addEventListener('click', function () {
      if (state.offset <= 0) return;
      state.offset = Math.max(0, state.offset - PAGE_SIZE);
      load(root);
    });
    root.querySelector('#schools-next').addEventListener('click', function () {
      if (state.offset + PAGE_SIZE >= state.total) return;
      state.offset += PAGE_SIZE;
      load(root);
    });
  }

  function fillSummary(root) {
    if (!state.summary) return;
    var set = function (id, v) { var el = root.querySelector('#' + id); if (el) el.textContent = v; };
    set('schools-total', num(state.summary.total));
    set('schools-colleges', num(state.summary.colleges));
    set('schools-hs', num(state.summary.highSchools));
  }

  function load(root) {
    var params = [];
    if (state.q) params.push('q=' + encodeURIComponent(state.q));
    if (state.state) params.push('state=' + encodeURIComponent(state.state));
    if (state.level) params.push('level=' + encodeURIComponent(state.level));
    params.push('limit=' + PAGE_SIZE);
    params.push('offset=' + state.offset);
    call('?' + params.join('&')).then(function (j) {
      var tb = root.querySelector('#schools-rows');
      if (!tb) return;
      if (!j || !j.ok) {
        tb.innerHTML = '<tr><td colspan="8" class="empty">Could not load the schools list.</td></tr>';
        return;
      }
      state.total = j.total;
      var countEl = root.querySelector('#schools-count');
      if (countEl) countEl.textContent = num(j.total) + ' school' + (j.total === 1 ? '' : 's');
      var pageEl = root.querySelector('#schools-page');
      if (pageEl) {
        var from = j.total ? state.offset + 1 : 0;
        var to = Math.min(state.offset + PAGE_SIZE, j.total);
        pageEl.textContent = j.total ? ('Showing ' + from + '–' + to + ' of ' + num(j.total)) : '';
      }
      var prev = root.querySelector('#schools-prev');
      var next = root.querySelector('#schools-next');
      if (prev) prev.disabled = state.offset <= 0;
      if (next) next.disabled = state.offset + PAGE_SIZE >= j.total;
      if (!j.schools.length) {
        tb.innerHTML = '<tr><td colspan="8" class="empty">No schools match that search.</td></tr>';
        return;
      }
      tb.innerHTML = j.schools.map(function (s) {
        var nameHtml = esc(s.name || '—');
        if (s.website) {
          nameHtml += '<br><a href="' + esc(s.website) + '" target="_blank" rel="noopener" style="font-size:12px">School site</a>';
        }
        return '<tr>'
          + '<td class="subj">' + nameHtml + '</td>'
          + '<td>' + levelBadge(s.level) + '</td>'
          + '<td>' + esc(s.city || '—') + '</td>'
          + '<td>' + esc(s.state || '—') + '</td>'
          + '<td class="n">' + num(s.enrollment) + '</td>'
          + '<td>' + esc(s.division || '—') + '</td>'
          + '<td>' + esc(s.adName || '—') + '</td>'
          + '<td>' + contactCell(s) + '</td></tr>';
      }).join('');
    }).catch(function () {
      var tb = root.querySelector('#schools-rows');
      if (tb) tb.innerHTML = '<tr><td colspan="8" class="empty">Could not load the schools list.</td></tr>';
    });
  }

  function init(containerId) {
    var el = document.getElementById(containerId);
    if (!el) return;
    if (el.getAttribute('data-schools-init') === '1') { load(el); return; }
    el.setAttribute('data-schools-init', '1');
    if (state.summary) {
      render(el);
      load(el);
    } else {
      call('/summary').then(function (j) {
        if (j && j.ok) state.summary = j;
        render(el);
        load(el);
      }).catch(function () {
        render(el);
        load(el);
      });
    }
  }

  window.SchoolAthleticsUI = { init: init };
})();
