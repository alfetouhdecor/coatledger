# CoatLedger Dodo sandbox

This branch adds a separate test path. Paddle and Ziina remain unchanged. No production Pro grant, real payment or live Dodo API is enabled.

## Render backend environment

On coatledger-api, retain all existing variables. Configure:

- DODO_PAYMENTS_API_KEY: sandbox key, prefix dodo_test_. Never paste into source or chat.
- DODO_PAYMENTS_ENVIRONMENT: test_mode
- DODO_PAYMENTS_PRODUCT_ID: the sandbox $19.99 USD monthly, tax-inclusive product.
- DODO_TEST_EMAIL: exact email of an existing confirmed CoatLedger test account (required).
- DODO_PAYMENTS_WEBHOOK_KEY: signing secret from the sandbox webhook (not the API key).

Use sandbox API permissions: Checkout Sessions Write, Payments Read, Subscriptions Read. Existing Customers Write and Products Read can be retained for subsequent work.

## Webhook

In Dodo Test mode, Developer > Webhooks, create the endpoint:
https://coatledger-api.onrender.com/api/dodo/test-webhook

Choose payment.succeeded, payment.failed and subscription lifecycle events (active, renewed, cancelled, failed, expired, on_hold and other available status changes). Save the signing secret privately in the backend environment. The endpoint validates Standard Webhooks signatures and timestamps and re-fetches actual Dodo state for server-bound test checkouts. Unknown/example IDs do not grant access. Repeated delivery reconciles the same checkout row; event IDs are not separately persisted. The production entitlement tables are untouched.

## QA (after reviewed merge/deploy)

1. Confirm existing billing configuration and normal upgrade flow remain unchanged.
2. Open https://coatledger.onrender.com/?dodo-test=1 and sign in with the configured confirmed test email.
3. Select Start test checkout, use only Dodo sandbox test cards, and verify a $19.99 USD test checkout.
4. Return to the same browser tab and select Verify / refresh test subscription. The backend re-fetches the session, payment and subscription; it validates ownership, amount, product and monthly billing settings. Test Pro is an isolated, persistent preview, not real access. The page automatically verifies a prior signed receipt on return and polls the saved status every 15 seconds while visible.
5. Use Dodo sandbox dashboard to exercise cancellation/renewal and refresh the test subscription. Check webhook delivery and Render diagnostic logs.
6. Confirm another account, modified receipt, invalid webhook signature, expired webhook timestamp and live-mode config are rejected.
7. Confirm that actual production Pro entitlements never change.

Before any live rollout: complete merchant verification, check licensing compliance, design separate live entitlement storage and durable live event processing, verify refunds and portal ownership, add duplicate-charge prevention, and run full end-to-end QA. Never switch the existing production billing route or replace its credentials without a separate reviewed release.

## Sandbox database schema

Applied migration: dodo_test_checkout_entitlements. The server-only public.dodo_test_checkouts table binds each checkout to an auth.users ID, with unique payment and subscription IDs, status, next_billing_at, cancel_at_period_end, and observed_at. RLS enabled; anon/authenticated privileges revoked; service_role has select/insert/update only. No production RLS policies changed. Sandbox refund reconciliation is implemented; live entitlements remain unimplemented.

## Sandbox refund behavior (proposed test policy)
For this single fixed-price USD test product, the backend verifies the latest successful subscription payment through Dodo Payments API. A full refund of that payment marks sandbox access refunded; a partial refund leaves active access intact. A subsequent verified unrefunded payment may restore access if the subscription is active. Refunds of older payments do not by themselves revoke a later paid period. This is a sandbox testing rule, not a finalized customer refund policy. Refund webhooks reconcile only bound subscriptions; sample or unrelated payment IDs cannot grant access. Payments Read permission is sufficient; no automatic refund issuance or live access changes are included. Run end-to-end renewal, full/partial refund, replay and cancellation tests before promoting this design to live mode.

## Adaptive currency sandbox verification
The catalog's fixed tax-inclusive USD 19.99 monthly base price is checked with Products Read before creating checkout and when reconciling converted payments. USD payments still require exactly 1999 cents. Other currencies use Dodo's authoritative hosted checkout, payment, subscription and catalog records, not a browser amount or an independent guessed exchange rate. Converted payments must be successful positive integer minor-unit amounts, have positive settlement amounts, be associated with the bound subscription and customer, and have no discounts. A same-currency subscription amount is checked against its recurring pre-tax amount (one minor unit rounding allowance); USD-denominated subscriptions can have a different payment currency. Localized price overrides, PPP, discounts, add-ons and trial offers are not supported by this fixed-price sandbox policy. Keep those settings off. This deliberately trusts Dodo to calculate conversion on the server-selected product, rather than treating net settlement as the gross purchase price. Existing signature, ownership and refund protections remain. New diagnostics use fixed reason labels only. No production billing or entitlement changes.

QA: replay a previously failed AED payment webhook from the sandbox, or make a fresh AED sandbox checkout if needed; check the exact checkout row, scheduled cancellation, actual renewal and refund in its own currency. Test USD regression and another currency before live rollout. A successful mocked currency test is not a real provider test. Products Read permission is required.
