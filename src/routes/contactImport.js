'use strict';
/**
 * CSV contact import routes (Lane A, 2026-12-16).
 *
 *   POST /api/contact-import/preview  { csv, mapping?, source_kind? }
 *     Parse + classify only. Writes nothing. Returns the detected
 *     mapping, counts, a small sample, and the tenant's import limits
 *     (including remaining allowance).
 *   POST /api/contact-import/commit
 *     { csv, mapping?, source_kind?, permission_attested: true,
 *       attestation_version }
 *     Re-uploads the file (preview state is never trusted), requires
 *     the permission attestation, inserts 'individual' / 'unvetted'
 *     contacts, and writes a counts-only audit row. Sends no mail,
 *     enrolls nobody in a drip, writes nothing to the SES outbox.
 *
 * Mounted under the authenticated /api router (auth + CSRF + limiter
 * already applied). Owner/admin only. The tenant ALWAYS comes from the
 * session (req.tenant); any tenant id in the body is ignored.
 *
 * The router carries its own JSON parser (3 MB) because a 2 MB CSV
 * does not fit the global 256 KB parser; server.js exempts these two
 * exact paths from the global parser. Auth runs before this parser, so
 * an unauthenticated body is never parsed.
 */
const express = require('express');
const { db } = require('../db');
const { requireRole } = require('../middleware/auth');
const contactImport = require('../lib/contactImport');

const router = express.Router();

router.use(requireRole('admin')); // admin + owner; viewer is refused
router.use(express.json({ limit: '3mb' }));

function handle(fn) {
  return (req, res) => {
    try {
      const body = (req.body && typeof req.body === 'object') ? req.body : {};
      // Deliberately pick only the import fields. tenant_id / tenantId
      // in the body are never read: the tenant is the session's.
      const input = {
        csv: body.csv,
        mapping: body.mapping,
        source_kind: body.source_kind,
        permission_attested: body.permission_attested,
        attestation_version: body.attestation_version,
      };
      res.json(fn(input, req));
    } catch (e) {
      if (e instanceof contactImport.ImportError) {
        return res.status(e.status).json({
          ok: false, error: e.code, ...(e.detail || {}),
        });
      }
      // eslint-disable-next-line no-console
      console.error('[contact-import]', e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  };
}

router.post('/preview', handle((input, req) =>
  contactImport.previewImport(db, req.tenant, input)));

router.post('/commit', handle((input, req) =>
  contactImport.commitImport(db, req.tenant, req.user.id, input)));

module.exports = router;
