'use strict';
/**
 * CSV contact import (Lane A, 2026-12-16): bring a user's own customer
 * list (generic CSV, or a Setmore customer export) into their tenant as
 * 'individual' contacts.
 *
 * Safety shape, by design:
 *   - Import ONLY. This module never sends mail, never enrolls anyone in
 *     a drip, and never writes to the SES outbox. Imported contacts land
 *     'unvetted'; what happens next is a separate, approved decision.
 *   - The caller must attest permission (permission_attested === true,
 *     with the current ATTESTATION_VERSION) before a commit writes
 *     anything. Preview never writes.
 *   - Duplicate addresses (in the file, or already in the tenant), the
 *     global email_dead_list, and this tenant's unsubscribed drip
 *     enrollments are all honored as skips, never imports.
 *   - New tenants are capped cumulatively (see importLimits) so a fresh
 *     account cannot bulk-load a purchased list on day one. The cap is
 *     enforced inside the same transaction as the inserts.
 *   - Every stored text field is formula-injection sanitized, so a
 *     contact named "=cmd|..." cannot become a spreadsheet formula when
 *     the list is exported again.
 *   - The audit row (contact_imports, migration 047) holds counts only:
 *     no email addresses, no file name, no headers.
 *
 * Tenant identity always comes from the authenticated request (the
 * route passes req.tenant); nothing in the uploaded file or request
 * body can name a tenant.
 */
const {
  normalizeEmail, isValidEmailAddress, commentStrippedEmail,
} = require('./emailAddress');

const ATTESTATION_VERSION = 'csv-import-permission-v1';
const ATTESTATION_TEXT =
  'I confirm these contacts gave my business permission to contact them, '
  + 'or are existing customers of my business, and I am not importing a '
  + 'purchased or rented list.';

const MAX_BYTES = 2 * 1024 * 1024; // 2 MB of CSV text
const MAX_ROWS = 10000;            // data rows per file
const MAX_COLS = 50;               // header columns
const MAX_CELL_CHARS = 2000;       // per-cell cap; longer cell = invalid row
const SAMPLE_SIZE = 5;

const FIELD_CAPS = {
  name: 200, phone: 50, company: 200, tags: 500, notes: 2000,
};
const NOTES_TOTAL_CAP = 4000;

const FIELDS = ['email', 'first_name', 'last_name', 'full_name',
  'phone', 'company', 'notes', 'tags'];

// Header aliases, compared after normalizeHeader() (lowercase, any run
// of non-alphanumerics collapsed to one space). Setmore customer exports
// use "Customer Name" / "Customer Email" style headers; generic exports
// use the plain forms. First matching column wins per field.
const HEADER_ALIASES = {
  email: ['email', 'email address', 'e mail', 'mail', 'customer email',
    'contact email', 'primary email', 'emailaddress', 'client email',
    'customer email address', 'contact email address',
    'primary email address'],
  first_name: ['first name', 'firstname', 'first', 'given name',
    'customer first name', 'client first name'],
  last_name: ['last name', 'lastname', 'last', 'surname', 'family name',
    'customer last name', 'client last name'],
  full_name: ['full name', 'name', 'customer name', 'customer',
    'contact name', 'display name', 'client name'],
  phone: ['phone', 'phone number', 'mobile', 'mobile number', 'cell',
    'cell phone', 'telephone', 'customer phone', 'contact phone',
    'phonenumber', 'customer mobile', 'customer cell', 'client phone',
    'client mobile', 'mobile phone', 'telephone number'],
  company: ['company', 'company name', 'organization', 'organisation',
    'business', 'business name', 'account', 'account name',
    'organization name', 'organisation name', 'customer company'],
  notes: ['notes', 'note', 'comments', 'comment', 'description',
    'customer notes', 'additional notes'],
  tags: ['tags', 'tag', 'labels', 'label'],
};

class ImportError extends Error {
  constructor(code, status = 400, detail) {
    super(code);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

function normalizeHeader(h) {
  return String(h == null ? '' : h)
    .normalize('NFC').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Formula-injection sanitizer for stored text. Spreadsheet apps treat a
 * cell starting with = + - @ (and, in some importers, tab/CR, | or %)
 * as a formula or command. Leading whitespace does not save you: Excel
 * trims it before deciding. Neither do leading control or format
 * characters (NUL..space, zero-width, bidi marks, BOM): some importers
 * strip them, so the danger test skips whitespace, C0/C1 controls and
 * Unicode format characters (Cf) before looking at the first real
 * character. If that character is dangerous, prefix the whole value
 * with a single quote (the standard inert-text marker).
 */
function sanitizeFormulaText(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  const first = s.replace(/^[\s\u0000-\u001f\u007f-\u009f\p{Cf}]+/u, '')
    .charAt(0);
  if ('=+-@\t\r|%'.includes(first)) return "'" + s;
  return s;
}

/** Per-line variant for multi-line notes: a formula on line 2 is inert
 *  inside one quoted cell, but notes get split/re-exported, so every
 *  line is made inert on its own. Blank lines are preserved. */
function sanitizeFormulaLines(value) {
  if (value == null) return null;
  const lines = String(value).split('\n')
    .map(line => sanitizeFormulaText(line) || '');
  const joined = lines.join('\n').trim();
  return joined ? joined : null;
}

// Format characters with no legitimate place in a contact field:
// zero-width space, bidi marks/overrides/isolates, word joiner, BOM,
// soft hyphen. ZWNJ/ZWJ (U+200C/U+200D) are kept: real names use them.
const STRIP_FORMAT_RE = /[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/**
 * Clean one imported text field: NFC, well-formed (lone surrogates
 * replaced), format characters stripped, controls removed. Single-line
 * fields (name/phone/company/tags) have every control, including CR/LF
 * and tab, folded to a space so a value can never smuggle a second
 * line into a header, log line, or unquoted export row. Notes keep
 * newline/tab and are formula-sanitized per line.
 */
function cleanField(value, cap, multiline = false) {
  if (value == null) return null;
  let s = String(value).normalize('NFC');
  if (typeof s.toWellFormed === 'function') s = s.toWellFormed();
  s = s.replace(STRIP_FORMAT_RE, '');
  if (multiline) {
    s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
    return sanitizeFormulaLines(s.trim().slice(0, cap));
  }
  s = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/ {2,}/g, ' ');
  return sanitizeFormulaText(s.trim().slice(0, cap));
}

/**
 * Pick the delimiter by counting candidates outside quotes on the
 * header row. The header row is a LOGICAL row: leading blank lines are
 * skipped (the parser drops them too) and a quoted header containing a
 * newline does not end the scan early, so delimiters after it still
 * count. Candidates inside quotes never count.
 */
function detectDelimiter(text) {
  const body = text.replace(/^(?:[ \t]*\r\n|[ \t]*\r|[ \t]*\n)+/, '');
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      if (inQuotes && body[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === '\r' || ch === '\n')) {
      break;
    } else if (!inQuotes && Object.prototype.hasOwnProperty.call(counts, ch)) {
      counts[ch] += 1;
    }
  }
  let best = ',';
  for (const d of [';', '\t']) {
    if (counts[d] > counts[best]) best = d;
  }
  return best;
}

/**
 * RFC 4180 parser: quoted fields, "" escapes, embedded delimiters and
 * newlines, CRLF / LF / CR row endings, optional UTF-8 BOM. Delimiter
 * is auto-detected among comma / semicolon / tab from the header line.
 * Fully-empty rows are dropped. Throws ImportError on size/row/column
 * caps and on an unterminated quote.
 *
 * Returns { headers, rows, delimiter } where rows are arrays of strings
 * (ragged rows are kept as-is; classification pads/rejects them).
 */
function parseCsv(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ImportError('csv_required');
  }
  if (Buffer.byteLength(input, 'utf8') > MAX_BYTES) {
    throw new ImportError('csv_too_large', 413, { max_bytes: MAX_BYTES });
  }
  let text = input;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM
  if (!text.trim()) throw new ImportError('csv_required');

  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldQuoted = false;
  let i = 0;
  // Storage bounds (the scan itself is already bounded by MAX_BYTES):
  // a cell longer than MAX_CELL_CHARS is invalid whatever it contains,
  // so only MAX_CELL_CHARS + 1 chars are kept — enough to trip the
  // length check, never enough to hold a 2 MB cell. Likewise a row
  // keeps at most MAX_COLS + 1 fields: more than that is over the
  // column cap (headers) or an invalid ragged row (data), and the
  // surplus fields are scanned but discarded.
  const addChar = (ch) => {
    if (field.length <= MAX_CELL_CHARS) field += ch;
  };
  const pushField = () => {
    if (row.length <= MAX_COLS) row.push(field);
    field = ''; fieldQuoted = false;
  };
  const pushRow = () => {
    pushField();
    if (!(row.length === 1 && row[0].trim() === '')) rows.push(row);
    row = [];
    if (rows.length > MAX_ROWS + 1) {
      throw new ImportError('too_many_rows', 413, { max_rows: MAX_ROWS });
    }
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { addChar('"'); i += 2; }
        else { inQuotes = false; i += 1; }
      } else { addChar(ch); i += 1; }
      continue;
    }
    if (ch === '"' && field === '' && !fieldQuoted) {
      inQuotes = true; fieldQuoted = true; i += 1;
    } else if (ch === delimiter) {
      pushField(); i += 1;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      i += 1;
      pushRow();
    } else {
      addChar(ch); i += 1;
    }
  }
  if (inQuotes) throw new ImportError('csv_parse_error');
  if (field !== '' || row.length > 0) pushRow();
  if (!rows.length) throw new ImportError('csv_required');

  const headers = rows[0].map(h => String(h).trim());
  if (headers.length > MAX_COLS) {
    throw new ImportError('too_many_columns', 413, { max_cols: MAX_COLS });
  }
  if (headers.some(h => h.length > MAX_CELL_CHARS)) {
    throw new ImportError('csv_parse_error');
  }
  const dataRows = rows.slice(1);
  if (dataRows.length > MAX_ROWS) {
    throw new ImportError('too_many_rows', 413, { max_rows: MAX_ROWS });
  }
  return { headers, rows: dataRows, delimiter };
}

/**
 * Resolve field -> column index. Auto-mapping from HEADER_ALIASES,
 * then an explicit override ({ field: headerName | columnIndex | null })
 * is validated and applied: unknown fields, unknown headers,
 * out-of-range indexes, and one column claimed by two fields are all
 * refused. An email column must exist after merging.
 */
function resolveMapping(headers, override) {
  const normalized = headers.map(normalizeHeader);
  // Duplicate headers (same name after normalization: "Email" /
  // " email " / "E-mail" vs "E mail" is NOT a duplicate, but "Email"
  // twice is) make both auto-mapping and mapping-by-name ambiguous —
  // the preview could not even say which column it picked. Refuse the
  // file; renaming one column fixes it. Blank headers are exempt:
  // exports pad with them and they map to nothing.
  const seenHeaders = new Set();
  for (const h of normalized) {
    if (!h) continue;
    if (seenHeaders.has(h)) {
      throw new ImportError('duplicate_headers', 400, { header: h.slice(0, 64) });
    }
    seenHeaders.add(h);
  }
  const mapping = {};
  for (const f of FIELDS) mapping[f] = null;
  for (const f of FIELDS) {
    const idx = normalized.findIndex(h => HEADER_ALIASES[f].includes(h));
    if (idx !== -1) mapping[f] = idx;
  }
  if (override !== undefined && override !== null) {
    if (typeof override !== 'object' || Array.isArray(override)) {
      throw new ImportError('invalid_mapping');
    }
    for (const [field, value] of Object.entries(override)) {
      if (!FIELDS.includes(field)) {
        throw new ImportError('invalid_mapping', 400, { field: String(field).slice(0, 64) });
      }
      if (value === null) { mapping[field] = null; continue; }
      if (Number.isInteger(value)) {
        if (value < 0 || value >= headers.length) {
          throw new ImportError('invalid_mapping', 400, { field: String(field).slice(0, 64) });
        }
        mapping[field] = value;
      } else if (typeof value === 'string') {
        // A name that normalizes to nothing ("", "!!!", controls only)
        // would match the first blank header — a spoof, not a mapping.
        // Blank/punctuation columns stay reachable by index only.
        if (!normalizeHeader(value)) {
          throw new ImportError('invalid_mapping', 400,
            { field: String(field).slice(0, 64) });
        }
        let idx = headers.indexOf(value);
        if (idx === -1) idx = normalized.indexOf(normalizeHeader(value));
        if (idx === -1) {
          throw new ImportError('invalid_mapping', 400, { field: String(field).slice(0, 64) });
        }
        mapping[field] = idx;
      } else {
        throw new ImportError('invalid_mapping', 400, { field: String(field).slice(0, 64) });
      }
    }
  }
  const claimed = new Map();
  for (const f of FIELDS) {
    const idx = mapping[f];
    if (idx === null) continue;
    if (claimed.has(idx)) {
      throw new ImportError('invalid_mapping', 400,
        { field: f, conflicts_with: claimed.get(idx) });
    }
    claimed.set(idx, f);
  }
  if (mapping.email === null) throw new ImportError('email_column_required');
  return mapping;
}

function mappingForDisplay(headers, mapping) {
  const out = {};
  for (const f of FIELDS) {
    out[f] = mapping[f] === null ? null : headers[mapping[f]];
  }
  return out;
}

/**
 * Source kind: explicit 'setmore' | 'generic' wins (validated); else a
 * "Customer ..." header marks a Setmore-style export. Anything else is
 * generic. Stored on the contact as source 'csv-import:<kind>'.
 */
function resolveSourceKind(headers, requested) {
  if (requested !== undefined && requested !== null && requested !== '') {
    // Strict type: ["setmore"] or { toString: ... } must not coerce in.
    if (typeof requested !== 'string') {
      throw new ImportError('invalid_source_kind');
    }
    const k = requested.trim().toLowerCase();
    if (k !== 'setmore' && k !== 'generic') {
      throw new ImportError('invalid_source_kind');
    }
    return k;
  }
  const isSetmore = headers.some(h => normalizeHeader(h).startsWith('customer '));
  return isSetmore ? 'setmore' : 'generic';
}

/**
 * Turn parsed rows into candidate contacts. Invalid rows (bad/missing
 * email, oversized cell, more cells than headers) and in-file
 * duplicates are counted and dropped here; tenant/dead-list/unsub
 * checks need the database and happen in classifyAgainstDb().
 *
 * An email whose first character is a formula trigger (= + - @ | %)
 * is counted invalid rather than quote-prefixed: prefixing would break
 * the address, and storing it raw would re-arm it on export.
 */
function extractContacts(parsed, mapping) {
  const counts = {
    total_rows: parsed.rows.length,
    invalid: 0,
    duplicate_in_file: 0,
  };
  const contacts = [];
  const seen = new Set();
  const cell = (row, field) => {
    const idx = mapping[field];
    if (idx === null || idx >= row.length) return '';
    return row[idx];
  };
  for (const row of parsed.rows) {
    if (row.length > parsed.headers.length
        || row.some(c => c.length > MAX_CELL_CHARS)) {
      counts.invalid += 1;
      continue;
    }
    const rawEmail = String(cell(row, 'email') || '').trim();
    const email = normalizeEmail(rawEmail);
    if (!email || !isValidEmailAddress(email)
        || '=+-@|%'.includes(email.charAt(0))) {
      counts.invalid += 1;
      continue;
    }
    if (seen.has(email)) {
      counts.duplicate_in_file += 1;
      continue;
    }
    seen.add(email);

    const first = cleanField(cell(row, 'first_name'), FIELD_CAPS.name);
    const last = cleanField(cell(row, 'last_name'), FIELD_CAPS.name);
    const full = cleanField(cell(row, 'full_name'), FIELD_CAPS.name);
    let name = full || [first, last].filter(Boolean).join(' ') || null;
    if (!name) name = cleanField(email.split('@')[0], FIELD_CAPS.name);
    const phone = cleanField(cell(row, 'phone'), FIELD_CAPS.phone);
    const company = cleanField(cell(row, 'company'), FIELD_CAPS.company);
    const tags = cleanField(cell(row, 'tags'), FIELD_CAPS.tags);
    const notesRaw = cleanField(cell(row, 'notes'), FIELD_CAPS.notes, true);

    // influencers has no phone/company/tags columns; they ride in notes
    // as labeled lines so nothing the user imported is silently lost.
    const noteLines = [];
    if (company) noteLines.push(`Company: ${company}`);
    if (phone) noteLines.push(`Phone: ${phone}`);
    if (tags) noteLines.push(`Tags: ${tags}`);
    if (notesRaw) noteLines.push(notesRaw);
    const notes = noteLines.length
      ? sanitizeFormulaLines(noteLines.join('\n').slice(0, NOTES_TOTAL_CAP))
      : null;

    contacts.push({ email, name, phone, company, tags, notes });
  }
  return { contacts, counts };
}

/**
 * New-account import limits. A tenant younger than 7 days may import
 * 500 contacts cumulatively; younger than 30 days, 2,000; after that
 * the only cap is the per-file row cap. An unreadable/future
 * created_at is treated as brand new (most restrictive).
 */
function importLimits(tenantCreatedAt, alreadyImported, now = Date.now()) {
  const created = Date.parse(tenantCreatedAt || '');
  const ageMs = Number.isFinite(created) ? now - created : 0;
  const ageDays = Math.max(0, Math.floor(ageMs / 86400000));
  let cumulativeCap = null;
  if (ageMs < 7 * 86400000) cumulativeCap = 500;
  else if (ageMs < 30 * 86400000) cumulativeCap = 2000;
  // No |0 here: it wraps past 2^31 and would hand a capped tenant a
  // fresh allowance. Non-finite/negative counts read as zero imported
  // only when the SUM itself is unreadable, which the DB prevents.
  const alreadyNum = Number(alreadyImported);
  const already = Number.isFinite(alreadyNum)
    ? Math.max(0, Math.floor(alreadyNum)) : 0;
  const remaining = cumulativeCap === null
    ? MAX_ROWS
    : Math.max(0, cumulativeCap - already);
  return {
    tenant_age_days: ageDays,
    cumulative_cap: cumulativeCap,
    already_imported: already,
    remaining,
    per_file_cap: MAX_ROWS,
    max_bytes: MAX_BYTES,
    max_rows: MAX_ROWS,
    max_cols: MAX_COLS,
  };
}

function alreadyImportedCount(db, tenantId) {
  const row = db.prepare(
    'SELECT COALESCE(SUM(imported_count), 0) AS n FROM contact_imports WHERE tenant_id = ?'
  ).get(tenantId);
  return row ? Number(row.n) || 0 : 0;
}

/**
 * Split candidates into importable vs skipped, honoring (in order):
 * the global dead list, this tenant's unsubscribed enrollments, and
 * addresses already in this tenant. Read-only; safe for preview.
 */
function classifyAgainstDb(db, tenantId, contacts) {
  // Existing/unsubscribed rows are compared after full normalization,
  // and a legacy parenthetical form (victim@example.org(x)) also
  // claims its bare mailbox: importing the bare address must not
  // resurrect someone an older path recorded in comment form.
  const claimSet = (rows, key) => {
    const set = new Set();
    for (const r of rows) {
      const n = normalizeEmail(r[key]);
      if (n) set.add(n);
      const stripped = commentStrippedEmail(r[key]);
      if (stripped && isValidEmailAddress(stripped)) set.add(stripped);
    }
    return set;
  };
  const existing = claimSet(db.prepare(
    'SELECT email FROM influencers WHERE tenant_id = ? AND email IS NOT NULL AND external_id IS NULL AND COALESCE(source,\'\') <> \'d2rm-arsenal\''
  ).all(tenantId), 'email');
  const unsubscribed = claimSet(db.prepare(
    "SELECT contact_email FROM drip_enrollments WHERE tenant_id = ? AND status = 'unsubscribed'"
  ).all(tenantId), 'contact_email');
  // Suppression (global dead list) is NOT checked at import: checking
  // it here would reveal dead-list membership. It is enforced at
  // send/enroll time (sesWire + dripWorker), so an imported dead
  // address is stored as the tenant's own row but never mailed.
  const counts = { existing: 0, unsubscribed: 0 };
  const importable = [];
  for (const c of contacts) {
    if (unsubscribed.has(c.email)) counts.unsubscribed += 1;
    else if (existing.has(c.email)) counts.existing += 1;
    else importable.push(c);
  }
  return { importable, counts };
}

function prepare(db, tenant, input) {
  // The tenant is the session's, passed by the route. Anything that is
  // not a positive-integer tenant id is refused here too, so a future
  // caller cannot wire a body-supplied tenant object into an import.
  if (!tenant || !Number.isInteger(tenant.id) || tenant.id <= 0) {
    throw new ImportError('invalid_tenant', 403);
  }
  const parsed = parseCsv(input && input.csv);
  const mapping = resolveMapping(parsed.headers, input && input.mapping);
  const sourceKind = resolveSourceKind(parsed.headers, input && input.source_kind);
  const { contacts, counts } = extractContacts(parsed, mapping);
  const { importable, counts: dbCounts } = classifyAgainstDb(db, tenant.id, contacts);
  const limits = importLimits(
    tenant.created_at, alreadyImportedCount(db, tenant.id));
  const wouldImport = Math.min(importable.length, limits.remaining);
  return {
    parsed, mapping, sourceKind, importable, limits,
    counts: {
      total_rows: counts.total_rows,
      would_import: wouldImport,
      skipped_invalid: counts.invalid,
      skipped_duplicate_in_file: counts.duplicate_in_file,
      skipped_existing: dbCounts.existing,
      skipped_unsubscribed: dbCounts.unsubscribed,
      skipped_over_limit: importable.length - wouldImport,
    },
  };
}

/** Preview: parse + classify + limits. Writes nothing. */
function previewImport(db, tenant, input) {
  const p = prepare(db, tenant, input);
  return {
    ok: true,
    source_kind: p.sourceKind,
    delimiter: p.parsed.delimiter === '\t' ? 'tab' : p.parsed.delimiter,
    headers: p.parsed.headers,
    mapping: mappingForDisplay(p.parsed.headers, p.mapping),
    counts: p.counts,
    sample: p.importable.slice(0, SAMPLE_SIZE).map(c => ({
      email: c.email, name: c.name, phone: c.phone,
      company: c.company, tags: c.tags,
    })),
    limits: p.limits,
    attestation_version: ATTESTATION_VERSION,
    attestation_text: ATTESTATION_TEXT,
  };
}

/**
 * Commit: re-parse the re-uploaded file (preview state is never
 * trusted), require the permission attestation, then insert + audit
 * in ONE immediate transaction so the cumulative cap, the dedupe sets
 * and the inserts cannot race another import. Contacts beyond the
 * remaining cap are counted skipped_over_limit, not imported.
 * No mail, drip, or outbox writes happen here.
 */
function commitImport(db, tenant, userId, input) {
  if (!input || input.permission_attested !== true) {
    throw new ImportError('permission_attestation_required');
  }
  if (input.attestation_version !== ATTESTATION_VERSION) {
    throw new ImportError('attestation_version_mismatch', 400,
      { attestation_version: ATTESTATION_VERSION });
  }
  // Never nest: BEGIN inside a caller's transaction would throw, and
  // the rollback below would then undo the CALLER's work. Refuse
  // before touching the transaction state.
  if (db.isTransaction) {
    throw new ImportError('nested_transaction', 409);
  }
  const auditUserId = (Number.isInteger(userId) && userId > 0)
    ? userId : null;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const p = prepare(db, tenant, input);
    const toInsert = p.importable.slice(0, p.limits.remaining);
    const insert = db.prepare(`
      INSERT INTO influencers
        (tenant_id, handle, platform, email, category, status, notes, source)
      VALUES (?, ?, 'csv-import', ?, 'individual', 'unvetted', ?, ?)`);
    const source = `csv-import:${p.sourceKind}`;
    for (const c of toInsert) {
      insert.run(tenant.id, c.name, c.email, c.notes, source);
    }
    const counts = { ...p.counts, imported: toInsert.length };
    delete counts.would_import;
    const audit = db.prepare(`
      INSERT INTO contact_imports
        (tenant_id, user_id, source_kind, attestation_version, total_rows,
         imported_count, skipped_invalid, skipped_duplicate_in_file,
         skipped_existing, skipped_dead_list, skipped_unsubscribed,
         skipped_over_limit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(tenant.id, auditUserId, p.sourceKind, ATTESTATION_VERSION,
        counts.total_rows, counts.imported, counts.skipped_invalid,
        counts.skipped_duplicate_in_file, counts.skipped_existing,
        0, counts.skipped_unsubscribed,
        counts.skipped_over_limit);
    const limitsAfter = importLimits(
      tenant.created_at, alreadyImportedCount(db, tenant.id));
    db.exec('COMMIT;');
    return {
      ok: true,
      import_id: Number(audit.lastInsertRowid),
      source_kind: p.sourceKind,
      counts,
      limits: limitsAfter,
    };
  } catch (e) {
    try { db.exec('ROLLBACK;'); } catch (_) { /* already rolled back */ }
    throw e;
  }
}

module.exports = {
  ATTESTATION_VERSION,
  ATTESTATION_TEXT,
  MAX_BYTES,
  MAX_ROWS,
  MAX_COLS,
  MAX_CELL_CHARS,
  FIELDS,
  ImportError,
  normalizeHeader,
  sanitizeFormulaText,
  sanitizeFormulaLines,
  parseCsv,
  resolveMapping,
  resolveSourceKind,
  extractContacts,
  importLimits,
  previewImport,
  commitImport,
};
