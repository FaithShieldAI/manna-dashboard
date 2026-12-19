'use strict';
/* CSV contact import hook for the leads page (Lane A, 2026-12-16).
 * Standalone on purpose: the dashboard template's serve-time transforms
 * are fragile, so this lives in its own file and only adds a card to
 * leads.html. Flow: pick a CSV (generic or Setmore export) -> Preview
 * (writes nothing) -> tick the permission attestation -> Import.
 * Importing sends no email and enrolls nobody in a drip.
 * All server/file text reaches the page through textContent only
 * (sample names/emails included) — never innerHTML.
 * A generation counter binds Preview to the exact file + source
 * selection previewed: changing either invalidates the preview, and
 * a late file-read or preview response for a superseded selection
 * can never enable Import for a file that was not previewed. */
(function () {
  var fileInput = document.getElementById('ci-file');
  if (!fileInput) return;
  var sourceSel = document.getElementById('ci-source');
  var previewBtn = document.getElementById('ci-preview');
  var commitBtn = document.getElementById('ci-commit');
  var attestBox = document.getElementById('ci-attest');
  var attestText = document.getElementById('ci-attest-text');
  var out = document.getElementById('ci-result');
  var csvText = null;
  var attestationVersion = null;
  var previewed = false;
  var generation = 0;

  function say(text) { out.textContent = text; }
  function refreshCommit() {
    commitBtn.disabled = !(previewed && attestBox.checked && csvText);
  }
  function countsLine(c, importedKey) {
    return 'Rows: ' + c.total_rows
      + ' | ' + (importedKey === 'imported' ? 'Imported: ' : 'Would import: ')
      + c[importedKey]
      + ' | Skipped: invalid ' + c.skipped_invalid
      + ', duplicate in file ' + c.skipped_duplicate_in_file
      + ', already in your list ' + c.skipped_existing
      + ', do-not-email ' + c.skipped_dead_list
      + ', unsubscribed ' + c.skipped_unsubscribed
      + ', over limit ' + c.skipped_over_limit;
  }
  function payload(extra) {
    var body = { csv: csvText };
    if (sourceSel.value) body.source_kind = sourceSel.value;
    if (extra) Object.assign(body, extra);
    return body;
  }

  fileInput.addEventListener('change', function () {
    generation += 1;
    var gen = generation;
    previewed = false;
    csvText = null;
    refreshCommit();
    var file = fileInput.files && fileInput.files[0];
    if (!file) { say(''); return; }
    if (file.size > 2 * 1024 * 1024) {
      say('That file is over the 2 MB limit. Split it and import in parts.');
      return;
    }
    file.text().then(function (text) {
      if (gen !== generation) return; // superseded by a newer pick
      csvText = text;
      say('File ready. Run Preview to check it before importing.');
    }, function () {
      if (gen !== generation) return;
      csvText = null;
      say('Could not read that file.');
    });
  });
  sourceSel.addEventListener('change', function () {
    // The previewed classification was for the old source selection.
    generation += 1;
    previewed = false;
    refreshCommit();
    if (csvText) say('File type changed. Run Preview again before importing.');
  });
  attestBox.addEventListener('change', refreshCommit);

  previewBtn.addEventListener('click', function () {
    if (!csvText) { say('Choose a CSV file first.'); return; }
    var gen = generation;
    var previewCsv = csvText;
    previewBtn.disabled = true;
    D2RM.api('POST', '/api/contact-import/preview', payload()).then(function (r) {
      previewBtn.disabled = false;
      if (gen !== generation || csvText !== previewCsv) {
        // File/source changed while previewing: this verdict is for a
        // selection that is no longer current. Import stays disabled.
        previewed = false; refreshCommit();
        return;
      }
      if (r.status !== 200 || !r.json || !r.json.ok) {
        previewed = false; refreshCommit();
        say('Preview failed: ' + ((r.json && r.json.error) || r.status));
        return;
      }
      previewed = true;
      attestationVersion = r.json.attestation_version;
      if (r.json.attestation_text) attestText.textContent = r.json.attestation_text;
      var sample = (r.json.sample || []).map(function (s) {
        return (s.name || '') + ' <' + s.email + '>';
      }).join('; ');
      say(countsLine(r.json.counts, 'would_import')
        + ' | Remaining allowance: ' + r.json.limits.remaining
        + (sample ? ' | Sample: ' + sample : ''));
      refreshCommit();
    }, function () {
      previewBtn.disabled = false;
      if (gen === generation) say('Preview failed: network error.');
    });
  });

  commitBtn.addEventListener('click', function () {
    if (!previewed || !attestBox.checked || !csvText) return;
    var gen = generation;
    commitBtn.disabled = true;
    D2RM.api('POST', '/api/contact-import/commit', payload({
      permission_attested: true,
      attestation_version: attestationVersion,
    })).then(function (r) {
      if (gen !== generation) { refreshCommit(); return; }
      if (r.status !== 200 || !r.json || !r.json.ok) {
        say('Import failed: ' + ((r.json && r.json.error) || r.status));
        refreshCommit();
        return;
      }
      previewed = false;
      attestBox.checked = false;
      say(countsLine(r.json.counts, 'imported')
        + ' | Remaining allowance: ' + r.json.limits.remaining
        + '. No email was sent.');
      refreshCommit();
    }, function () {
      if (gen === generation) say('Import failed: network error.');
      refreshCommit();
    });
  });
})();
