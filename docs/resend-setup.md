# Resend delivery setup

The owner selected Resend's Free plan: 100 emails per day, up to 3,000 per month.
No paid upgrade, pay-as-you-go, or Resend automation service is needed. Launchpad
retains subscriber data, automation, queueing, retries, and unsubscribe suppression;
Resend is the final delivery transport.

## Account and sender setup

1. Sign up or sign in to Resend and remain on the Free plan. The owner handles
   account credentials and acceptance of provider terms. Do not put API keys in chat.
2. Add the sending domain `updates.bellaneuvo.com`. The root domain's existing
   Google MX records must remain unchanged. Add only the exact public verification
   records Resend supplies for the subdomain; no domain purchase or transfer.
3. Verify the domain in Resend. Create a sending-only API key restricted to that
   domain. The owner enters it directly into the Launchpad project's Vercel
   environment as the server-only Secret `RESEND_API_KEY`.
4. Configure the reviewed production environment with `EMAIL_PROVIDER=resend`,
   `EMAIL_DEFAULT_FROM=updates@updates.bellaneuvo.com`, and
   `EMAIL_DEFAULT_FROM_NAME=Bellaneuvo Studios`. The key and sender must be ready
   before switching the provider. Keep the membership integration and automation
   inactive until the hosted check and release review are complete.
5. Verify a controlled test email, its unsubscribe link, duplicate protection,
   cancellation, and queued delivery before allowing customer messages.

## Delivery guarantees and limits

The transport uses the HTTPS email API with a timeout and no redirects. It sends
stable, bounded idempotency keys; Resend retains them for 24 hours. The queue
persists the unsubscribe URL before delivery so retries preserve the same email
body and do not conflict with provider idempotency checks. In-memory development
jobs preserve their link and key as well.

Network failures, transient server failures, and throttling use the existing
bounded retry policy. Daily/monthly free-plan quota responses defer jobs until the
next UTC day/month without exhausting delivery attempts. No code calls billing
or upgrade APIs. Invalid credentials, unverified senders, and malformed messages
require operator correction. Error records contain safe status summaries rather
than provider bodies or credential-bearing request headers.

This work does not claim hosted inbox delivery: the account, verified sending
domain, key, and application release are still required. The deployment preview
must not receive production credentials merely to shortcut testing.

## Verification

The web suite passes 159 tests, with 7 existing TODOs and 2 skipped integration
files. Resend-specific cases cover payloads, unsubscribe headers, stable keys,
network/status failures, daily/monthly reset times, stable retry bodies, and
queue retention across more than five quota resets. The real local membership
bridge still passes with database-backed subscriber/automation/queue processing.

Official references:
- https://resend.com/pricing
- https://resend.com/docs/api-reference/emails/send-email
- https://resend.com/docs/api-reference/errors
- https://resend.com/docs/dashboard/emails/idempotency-keys
