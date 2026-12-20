# Launchpad and Bellaneuvo database setup

Applied December 20, 2026 after the owner explicitly approved table setup in the
existing hosted databases. No additional project, branch, or paid service was
created. No application merge, production deployment, email, or payment was
performed as part of this database setup.

## Recorded migrations

| Database | Version | Migration |
| --- | --- | --- |
| Launchpad | 20261220060911 | launchpad_autoresponder_foundation |
| Launchpad | 20261220060926 | launchpad_email_delivery_reliability |
| Launchpad | 20261220060940 | launchpad_membership_integrations |
| Bellaneuvo | 20261220060944 | after_dark_player_billing_foundation |
| Bellaneuvo | 20261220060950 | after_dark_launchpad_membership_outbox |

The corresponding SQL is committed under each repository's `supabase/migrations`
with these exact hosted version numbers. Launchpad's legacy `infra/migrations`
sources also include the worker permission correction described below. The
public-tracking migration in Launchpad PR #33 was not applied in this table-only
setup; its prerequisites still require separate release review.

## Verification

- Seven Launchpad tables and four Bellaneuvo tables were created; all 11 have RLS.
- All eight private worker RPCs deny `anon` and `authenticated` execution and allow
  `service_role`. Hosted default privileges explicitly grant function execution to
  browser roles, so Launchpad's three worker RPCs were hardened to revoke those
  direct grants as well as `PUBLIC` before application.
- Bellaneuvo's player-billing table allows authenticated SELECT with the existing
  own-user RLS policy; browser roles cannot write billing state. Its event,
  reconciliation, and outbox tables are server-only.
- Queue claim RPCs ran successfully and returned no jobs. Integration credentials,
  membership events, enrollments, billing rows, and delivery outbox were all empty.
- Both projects' migration histories confirm the five new versions.
- Security/health checks introduced no new critical findings. The pre-existing
  Launchpad `usage_summary` security-definer-view advisory remains a separate
  release item. See the [Supabase advisory](https://supabase.com/docs/guides/database/database-linter?lint=0010_security_definer_view).
- Before application, the local bridge test passed against real email foundation,
  reliability, and membership schemas, real subscriber/automation/queue code, and
  hosted-style default function grants. Stripe retrieval and final email transport
  were intercepted. Duplicate/reordered membership handling, cancellation,
  re-enrollment, delivery retry, and unsubscribe preservation passed.

## Remaining activation work

Database preparation is complete. Membership delivery has not been activated:
there is no provisioned integration credential or membership automation. The app
PRs remain unmerged. Configure the reviewed recipient automation and server-only
connection settings, arrange the retry schedule, complete hosted test delivery,
and approve the application release before enabling the sender. Existing live
Stripe restrictions remain in place.
