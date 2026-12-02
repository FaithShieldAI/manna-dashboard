'use strict';
/**
 * Generate the School Athletics seed file from the collected Christian
 * schools list.
 *
 * Source : ~/workspace/goals/faithshield-and-angel-warriors-marketing-
 *          funnels/files/schools-christian-us.csv (5,571 rows: 554
 *          colleges + 5,017 high schools, collected 2026-12-01 from
 *          IPEDS 2024, NCES CCD 2024-25 and NCES PSS 2023-24; every row
 *          is a Christian school, christian_flag = yes throughout).
 * Target : data/seed/schools-christian.json — committed to the repo so
 *          the School Athletics tab (src/lib/schoolAthletics.js) reads
 *          it identically on every deploy; the production DB is
 *          ephemeral, so the dataset must travel with the code, not
 *          the database (same shape as data/seed/arsenal-seed.json).
 *
 * Mapping: CSV columns are renamed to the tab's field names; empty
 * strings become null; enrollment becomes a number or null. The CSV's
 * christian_flag column is dropped (it is 'yes' on every row by
 * construction of the source file).
 *
 * Usage: node scripts/generate-schools-seed.js [path-to-csv]
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_CSV = path.join(
  __dirname, '..', '..', 'goals',
  'faithshield-and-angel-warriors-marketing-funnels', 'files',
  'schools-christian-us.csv'
);
const OUT = path.join(__dirname, '..', 'data', 'seed', 'schools-christian.json');

/** Minimal CSV reader: the source file has no quoted commas/newlines
 *  beyond standard quoting; handle double-quoted fields properly. */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function main() {
  const csvPath = process.argv[2] || DEFAULT_CSV;
  const text = fs.readFileSync(csvPath, 'utf8');
  const rows = parseCsv(text).filter(r => r.length > 1);
  const header = rows[0];
  const idx = {};
  header.forEach((h, i) => { idx[h] = i; });
  const val = (r, name) => {
    const v = r[idx[name]];
    return v === undefined || v === '' ? null : v;
  };
  const schools = rows.slice(1).map(r => {
    const enrollment = val(r, 'enrollment');
    return {
      name: val(r, 'school_name'),
      level: val(r, 'level'),
      city: val(r, 'city'),
      state: val(r, 'state'),
      enrollment: enrollment === null ? null : Number(enrollment),
      division: val(r, 'athletics_division_or_class'),
      website: val(r, 'school_website'),
      athleticsWebsite: val(r, 'athletics_website'),
      contactEmail: val(r, 'public_contact_email'),
      adName: val(r, 'athletic_director_name'),
      adEmail: val(r, 'athletic_director_email'),
      deptEmail: val(r, 'athletics_department_email'),
      sourceUrl: val(r, 'source_url'),
    };
  });
  schools.sort((a, b) =>
    String(a.state).localeCompare(String(b.state)) ||
    String(a.name).localeCompare(String(b.name)));
  fs.writeFileSync(OUT, JSON.stringify(schools, null, 1) + '\n');
  const colleges = schools.filter(s => s.level === 'college').length;
  const highSchools = schools.filter(s => s.level === 'high_school').length;
  console.log(`wrote ${schools.length} schools (${colleges} colleges, ${highSchools} high schools) -> ${OUT}`);
}

if (require.main === module) main();
module.exports = { parseCsv };
