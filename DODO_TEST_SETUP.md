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

Choose payment.succeeded, payment.failed and subscription lifecycle events (active, renewed, cancelled, failed, expired, on_hold and other available status changes). Save the signing secret privately in the backend environment. The endpoint validates Standard Webhooks signatures and timestamps and records event types in Render logs; it does not alter any entitlements. It does not yet durably persist or deduplicate events.

## QA (after reviewed merge/deploy)

1. Confirm existing billing configuration and normal upgrade flow remain unchanged.
2. Open https://coatledger.onrender.com/?dodo-test=1 and sign in with the configured confirmed test email.
3. Select Start test checkout, use only Dodo sandbox test cards, and verify a $19.99 USD test checkout.
4. Return to the same browser tab and select Verify / refresh test subscription. The backend re-fetches the session, payment and subscription; it validates ownership, amount, product and monthly billing settings. Test Pro is an isolated preview, not real access.
5. Use Dodo sandbox dashboard to exercise cancellation/renewal and refresh the test subscription. Check webhook delivery and Render diagnostic logs.
6. Confirm another account, modified receipt, invalid webhook signature, expired webhook timestamp and live-mode config are rejected.
7. Confirm that actual production Pro entitlements never change.

Before any live rollout: complete merchant verification, check licensing compliance, design persistent provider-specific entitlement storage and idempotent lifecycle processing, verify refunds and portal ownership, add duplicate-charge prevention, and run full end-to-end QA. Never switch the existing production billing route or replace its credentials without a separate reviewed release.
