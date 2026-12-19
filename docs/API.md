# API reference

Base path `/api`. JSON responses; errors use `{ "message": "..." }`. All mutations require `x-valyza-client: web`. Browser mutation requests must have the configured exact Origin. Send cookies (`credentials: include`). The server rejects a forged client `shopId` by ignoring it and deriving the tenant from the authenticated user.

| Method | Path | Access / purpose |
| --- | --- | --- |
| GET | /health | Public process/DB readiness flag |
| GET | /plans | Public active plans |
| POST | /contact | Public `{name,email,message,phone?}`; saves contact message; 10 requests/hour/IP |
| POST | /auth/register | Public `{name,email,password,shopName,phone?,address?,city?,district?,businessType?}`; Starter trial |
| POST | /auth/login | Public `{email,password}`; sets HttpOnly cookie |
| GET | /auth/me | Current user, shop, plan |
| POST | /auth/logout | Revokes current session |
| POST | /auth/password | `{current,password}`; revokes all user's sessions |
| PATCH | /shop | Owner; `{name,address,phone,footer,receiptWidth,image}` |
| GET/POST | /categories | Tenant read / owner create `{name}` |
| PUT | /categories/:id | Owner `{name,active}` |
| GET/POST | /products | Tenant read / owner create |
| PUT | /products/:id | Owner full product update; stock is never accepted here |
| POST | /products/:id/stock | Owner `{deltaMilli,reason}` |
| POST | /products/:id/barcode | Owner; returns full product with existing or generated stable internal barcode |
| GET | /stock | Owner, latest 300 movements |
| GET/POST | /staff | Owner list / create cashier `{name,email,password}` |
| PATCH | /staff/:id | Owner `{active}`; disables/revokes cashier sessions |
| POST | /images | Owner multipart `image`; returns `{source:'upload',url,path}` |
| POST | /sales | Owner/cashier; authoritative checkout |
| GET | /sales | Owner all / cashier own, latest 500; optional ISO `from`, `to` (exclusive) |
| GET | /sales/:id | Scoped receipt snapshot |
| GET | /reports | Owner with reports entitlement; optional ISO date range; full matching aggregation |
| GET/POST | /renewals | Owner history / request `{planId,period,reference,note?}`; expired shops allowed |
| GET | /admin/renewals | Superadmin latest 500 requests, shopId populated with name/phone |
| POST | /admin/renewals/:id/approve | Superadmin `{note?}` after external payment verification; idempotent approval |
| POST | /admin/renewals/:id/reject | Superadmin `{note?}`; idempotent rejection |
| GET | /admin/messages | Superadmin latest 200 contact messages |
| PATCH | /admin/messages/:id | Superadmin `{status:'new'|'read'}` |
| GET | /admin/shops | Superadmin latest 500 shops |
| PATCH | /admin/shops/:id | Superadmin `{status,planId,expiresAt}` |
| GET/POST | /admin/plans | Superadmin list / create |
| PUT | /admin/plans/:id | Superadmin full plan update |
| GET | /admin/audit | Superadmin latest 200 events |

Product request:

```json
{"name":"Rice","barcode":"0001001","sku":"RICE-01","brand":"","unit":"kg","categoryId":null,"priceMinor":24000,"costMinor":20000,"taxBps":0,"stockMilli":50000,"minStockMilli":5000,"image":{"source":"default","url":"","path":""},"active":true}
```

`stockMilli` applies only on creation. Use the stock adjustment endpoint afterwards. Image `source` is `default`, `url` (direct HTTPS), or `upload` (server-issued, tenant-owned metadata). New product units: piece, kg, litre, pack. Legacy `g` products remain supported but new `g` products are rejected to prevent per-kg/per-gram price confusion. An existing product's unit is immutable. Pieces and packs require integer quantities and stock. Kg products use integer grams (`qtyMilli:250` means 250 g / 0.250 kg). Legacy g products use thousandths of a gram (`qtyMilli:250000` means 250 g). Barcodes preserve leading zeroes and are unique per tenant, including archived products. Empty barcodes are omitted from the unique partial index. Barcode generation only fills a missing barcode; retries return the same Product document with HTTP 200. It never overwrites an existing barcode.

Sale request (generate a new UUID once per distinct checkout; retry the same body/key on a network error):

```json
{"key":"f47ac10b-58cc-4372-a567-0e02b2c3d479","items":[{"productId":"000000000000000000000001","qtyMilli":1250}],"discountBps":0,"paymentMethod":"cash","receivedMinor":50000}
```

Prices are reloaded by the server. `discountBps` is owner-only. `paymentMethod` is cash or card. Card is an external-terminal record; `receivedMinor` is replaced by total. Repeated identical checkout returns the original sale with HTTP 201; mismatched key reuse returns 409. Reads do not expose product costs or sale cost snapshots to cashiers. No client-generated invoice number is trusted.

Plan request: `{name,code,maxProducts,maxStaff,reports,monthlyMinor,annualMinor,active}`. `maxProducts` range 1–10000, `maxStaff` 0–1000. Status is `trial`, `active`, `suspended`. Expiry is an ISO timestamp, not a relative number of days. Admin changes are audited.

Renewal `period` is `monthly` or `annual`; `reference` is 3–160 characters; `note` is at most 1000. Request responses contain `_id, shopId, requestedBy, planId, planName, period, amountMinor, reference, note, status, createdAt`. Lists populate `shopId` with `{_id,name,phone}`; `planId` remains an ID. Price/name are snapshotted from the selected active plan and cannot be changed by the requester. Zero `amountMinor` means price to be agreed externally, not proof of free service or payment. Statuses: pending, approved, rejected. Reviewed records add `adminNote, reviewedBy, reviewedAt`; approved ones add `previousExpiresAt,newExpiresAt`.

Identical repeated pending request returns the original with HTTP 201; a different pending request returns 409. One pending request per tenant is enforced by a partial unique index and shop transaction lock. Suspended shops cannot request or receive renewal approval until explicitly unsuspended; expired shops can request renewal. Approval atomically changes plan, status and expiry. It applies one calendar month/year to `max(existingExpiry,now)`, preserving remaining days and clamping month-end dates in Asia/Colombo time. Repeating the same decision returns the reviewed record; attempting the opposite decision returns 409. Admin approval does not call a payment gateway or validate a bank reference automatically.

Contact request: name 2–120 characters, valid email up to 254, phone up to 30, message 10–3000. HTTP 201 response: `{ok:true,message}`. Contents are only exposed to superadmin routes; no automatic email is sent. Contact list records include `_id,name,email,phone,message,status,createdAt,updatedAt`.

Errors: 400 invalid input; 401 absent/expired session; 403 role/entitlement/origin; 404 not found within permitted scope; 409 duplicate field, insufficient stock or key conflict; 429 rate limited; 502 storage failure; 503 missing storage/registration setup; 500 unexpected failure. Detailed internal errors are not returned to clients.
