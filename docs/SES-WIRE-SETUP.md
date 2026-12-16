# Amazon SES sending wire: setup steps owed

Built 2026-12-15 (Michael's order, follow-up chain step 2, migration 045).
The code is in the house: durable outbox, approval gate, dead list,
sender worker (off by default), SNS bounce/complaint webhook with real
signature verification. What remains is AWS-side setup and credentials.
Nothing sends until every step below is done and Michael flips
`SES_SENDER=1`.

## 1. Pick the sending identity and region

- One region for everything (identity, configuration set, SNS topic,
  credentials): `AWS_REGION`, default `us-east-1`. SES identities are
  per-region; a verified identity in another region does not count.
- Verify the sending **domain** (not just one address) in SES:
  SES console -> Verified identities -> Create identity -> Domain.
  `SES_FROM_EMAIL` must sit on that domain.

## 2. DNS records (at the domain's DNS host)

SES gives the exact values; the shape is:

- **DKIM (required):** three CNAME records SES generates, like
  `<token>._domainkey.<domain>` -> `<token>.dkim.amazonses.com`.
  Wait for SES to show DKIM status "Successful".
- **Custom MAIL FROM (recommended):** pick `mail.<domain>`, add the MX
  record SES shows (`10 feedback-smtp.<region>.amazonses.com`) and the
  SPF TXT record SES shows (`v=spf1 include:amazonses.com ~all`) on
  that subdomain. This aligns SPF with the From domain.
- **SPF on the root domain:** if the root has no SPF record yet, add
  `v=spf1 include:amazonses.com ~all`. If one exists, merge
  `include:amazonses.com` into it; never publish two SPF records.
  Careful: the root SPF must keep covering every other legitimate
  sender of the domain (mail host etc.) or their mail starts failing.
- **DMARC:** TXT at `_dmarc.<domain>`, start monitoring-only:
  `v=DMARC1; p=none; rua=mailto:<a mailbox Michael reads>`.
  Tighten to `p=quarantine` then `p=reject` only after reports show
  alignment clean. Do not start at reject.

## 3. Sandbox: request production access

New SES accounts are sandboxed: mail only to verified identities, low
daily cap. SES console -> Account dashboard -> Request production
access. State the use case plainly (follow-up/service mail to our own
signed-up users, bounce/complaint handling via SNS dead list,
unsubscribe honored). Approval is AWS's call and can take a day or
more. Until it lands, test sends go to house addresses only, which is
the plan anyway.

## 4. Configuration set + SNS topic (bounce/complaint intake)

1. SNS console (same region): create a standard topic, e.g.
   `manna-ses-events`. Note its ARN.
2. SES console -> Configuration sets -> Create, e.g. `manna-wire`.
   Add an event destination: SNS topic above, event types at minimum
   **Bounce, Complaint, Reject** (add Delivery/Send if we want the log;
   skip Open/Click unless Michael asks, they add tracking weight).
3. Subscribe the webhook: SNS topic -> Create subscription ->
   Protocol HTTPS -> Endpoint
   `https://<manna-host>/api/webhooks/ses-sns`.
   The endpoint verifies the SNS signature and confirms the
   subscription itself. It refuses everything until
   `SES_SNS_TOPIC_ARN` is set on the host to this topic's ARN, so set
   the env var first, restart, then create the subscription.
4. Also turn OFF SES's default feedback forwarding to the From address
   if the identity has it on (identity -> Notifications), so bounces
   land in the dead list, not a mailbox. The configuration set is the
   one path.

## 5. Least-privilege IAM user for Manna

One IAM user, programmatic access only, this policy and nothing else.
Replace `REGION`, `ACCOUNT_ID`, the identity and the configuration
set name. Sending is the only power this key has: no identity
management, no SNS control, no reading anything.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "MannaSesSendOnly",
      "Effect": "Allow",
      "Action": ["ses:SendEmail", "ses:SendRawEmail"],
      "Resource": [
        "arn:aws:ses:REGION:ACCOUNT_ID:identity/<sending-domain>",
        "arn:aws:ses:REGION:ACCOUNT_ID:configuration-set/manna-wire"
      ],
      "Condition": {
        "StringEquals": {
          "ses:FromAddress": ["<SES_FROM_EMAIL>"]
        }
      }
    }
  ]
}
```

Note: `ses:SendRawEmail` is included only because some SES paths
require it alongside SendEmail; drop it if a test send proves
SendEmail alone works with tags + configuration set.

## 6. Host env vars (set on the Manna host, never committed)

```
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=<from the IAM user above>
AWS_SECRET_ACCESS_KEY=<from the IAM user above>
SES_FROM_EMAIL=<address on the verified domain>
SES_CONFIGURATION_SET=manna-wire
SES_SNS_TOPIC_ARN=arn:aws:sns:us-east-1:ACCOUNT_ID:manna-ses-events
# SES_SENDER stays unset until step 7 passes and Michael says go.
```

## 7. Proof before go-live (house addresses only)

1. Deploy with `SES_SENDER` unset. Confirm boot log shows
   `provider-chain=ses` and the right from-domain.
2. Confirm `GET /api/agents/ses-queue` (house admin) shows
   `ses_configured: true`, `configuration_set_set: true`,
   `sns_topic_pinned: true`, `sender_enabled: false`.
3. Enqueue one approved test email to a house address through
   `sesWire.enqueueApproved` (approval ref recorded), run one
   `processQueue` cycle by hand, confirm the row is `sent` with an SES
   message id and the mail arrived with UTM tags.
4. Send to the SES simulator addresses to prove intake without hurting
   reputation: `bounce@simulator.amazonses.com` (permanent bounce) and
   `complaint@simulator.amazonses.com`. Both must appear in
   `GET /api/agents/ses-dead-list` counts within minutes, and a second
   enqueue to either must be refused `dead_listed`.
5. Only then, on Michael's word: `SES_SENDER=1`, restart, watch the
   first cycles in the log and the morning read.

## Rules the wire enforces (for the record)

- Nothing auto-sends; every row carries approval ref + approver +
  template key + consent basis (`service` | `consented_marketing`).
- Only verification-`Good` addresses queue. Risky is not sendable.
- Permanent bounce / complaint / unsubscribe = dead-listed forever,
  refused at enqueue and again at send time. No un-dead-list path.
- Repeat sends refused by the unique dedupe key.
- Every send tracked (UTM + SES tags + configuration set events) and
  template-logged in `ses_events` (recipient hashed, no bodies).
- SES unconfigured or a send fails: rows stay queued or fail plainly.
  A stub is never recorded as sent.
- One pipe, one cap: `SES_SENDER_BATCH` per
  `SES_SENDER_INTERVAL_MS` is total output across all campaigns.
