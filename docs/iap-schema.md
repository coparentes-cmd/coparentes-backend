# IAP schema (F3) — runtime off

Schema for Apple / Google In-App Purchases is ready in Prisma (`StorePurchase`).
**Runtime purchases are disabled in F3.**

## Flag

```
IAP_ENABLED=false
```

Default: `false`. When `false`:

- `src/services/iap.service.js` stubs reject verify/restore.
- No App Store Server Notifications / Play RTDN handlers are mounted.
- Mobile paywall uses **Stripe Checkout** (Test) only.

Turn on only in **F5** after App Store / Play products (29,99 PLN/mies.) exist.

## Model

| Field | Purpose |
|-------|---------|
| `platform` | `apple` \| `google` |
| `productId` | Store SKU (same catalog price as Stripe) |
| `transactionId` | Unique store transaction |
| `originalTransactionId` | Subscription lineage (Apple) |
| `status` | `pending` \| `active` \| `expired` \| `refunded` \| `revoked` |
| `expiresAt` | Period end from store |
| `rawPayload` | ASN / RTDN JSON for audit |

## Conflict with Stripe

One active entitlement source per user. Rule for F5: if both Stripe and IAP claim access, prefer the source with the later `currentPeriodEnd` / `expiresAt`, and record `billingSource` accordingly (`stripe` \| `apple` \| `google`).
