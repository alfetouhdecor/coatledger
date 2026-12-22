# CoatLedger Dodo prelaunch checklist — December 23, 2026

## Status
- Production API key and recurring $19.99 USD tax-inclusive catalog verified through read-only startup probe.
- Live webhook signing secret verified with seven signed example deliveries. These were deliberately rejected with HTTP 503 without processing because billing was locked.
- Production schema applied; 34 database security checks passed with rollback of fixtures.
- 48 mocked regression checks passed for billing gates, amount and entitlement validation, recovery, and webhook behavior. These are not live integration tests.
- Render frontend and API deployments verified at revision 6a494cc0f2f57671fe52d2d0429a6dcb4dd2cf54. Later legal-page edits saved; verify latest deploy before release.
- Legal pages now describe planned Dodo monthly subscriptions while retaining legacy provider terms.
- Website approval pending at last user confirmation. No real Dodo payments have been tested.

## Non-negotiable prelaunch locks
Keep DODO_RELEASE_APPROVED=false and DODO_LIVE_ENABLED=false; disable the live webhook until controlled QA begins. Never expose or reuse secrets. Keep sandbox and production data separate. Check the Dodo dashboard for website approval before changes that allow actual charges.

## After approval, before opening checkout
1. Verify the public website and all three legal pages in an anonymous desktop and mobile browser; confirm pricing, support mailbox, login and estimate calculator. Verify current provider terms. Confirm dashboard domain and product approval.
2. Add dispute webhook events and confirm all relevant payment, subscription and refund events are selected. Resolve or discard the prelaunch example retries without treating them as purchases.
3. Prepare a restricted, authenticated test-account-only checkout gate on the backend before removing the release lock. Verify Paddle/Ziina provider switches cannot open unintended payment routes. Verify cross-provider access display, account email changes and existing subscription behavior; do not release duplicate-checkout reservations if payment state is uncertain.
4. Enable Dodo live webhook and production integration only for controlled QA, verify signature validation again, and verify the payment provider response format, including currency, service periods, renewal and refund data.
5. With the authorized tester's consent, perform one real $19.99 purchase and check actual checkout redirect, subscription record, owner-bound Pro access, estimate save/edit, no cross-account access, duplicate checkout prevention, billing portal, cancellation and refund. Confirm cancellation timing and access expiry. Use a controlled renewal test or keep renewal as a monitored unresolved risk; do not represent untested live renewal as proven.
6. Review result before public activation; rollback on discrepancy by blocking new checkout while preserving legitimate paid entitlements and reconciliation. Do not enable public checkout until approved by owner and required checks are satisfied.

## Remaining security and recovery caveats
Ambiguous or failed checkouts require manual review. Never release reservations just because a request timed out. Historical disputes are held for review. Validate FX and actual provider reconciliation with live responses. Leaked-password protection was reported disabled; review plan availability. Existing SQL migrations must not be reapplied blindly.

## Public prelaunch outreach
Invite painting contractors to try the free calculator and browser PDF printing or request a demo. Do not promise paid access or ask for payment before live checkout is approved.
