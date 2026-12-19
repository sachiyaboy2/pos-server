# VALYZA POS v1.1 verification

Final automated checks: 22 November 2026, Windows, Node.js 22.22.0. Each package has its own package.json and lockfile; no root workspace is required.

## Automated results

- Backend `npm test`: **27 passed, 0 failed** using temporary real MongoDB replica sets. Business databases are not used.
- Frontend `npm test`: **4 passed, 0 failed**.
- Frontend `npm run build`: **passed**. ZXing is loaded on demand when the camera dialog opens; the main JavaScript bundle is about 375 kB before gzip. No build warnings on the final run.
- Coverage includes tenant isolation, owner/cashier/admin permissions, transactional checkout, prevention of concurrent overselling, idempotent sale retries, cash validation, receipt snapshots, report aggregation, expiry and plan limits, session revocation and safe image handling.
- Added checks cover per-kg prices at 250/500/750/1250 g, preserved legacy per-gram prices, immutable product units, whole pieces/packs, tenant-scoped concurrent barcode generation, exact Code 128 decoding including leading zeroes, invalid quantity input, contact validation/access/rate limits, renewal snapshots, expired/suspended shops, concurrent renewal requests/approvals and calendar month/leap-year boundaries.
- The image upload test converts a real PNG to WebP and validates tenant ownership. The remote Supabase client is mocked; this is not a live Supabase integration test.

## Browser checks and their limits

On 21 November, the built v1.1 app was served against seeded temporary MongoDB. Observed the public home page, owner login, checkout, barcode 0001001 opening explicit weight entry, rejection of `1e3`, and 250 g of Samba Rice at LKR 240/kg showing LKR 60. Cash received LKR 100 showed LKR 40 change. Screenshots of Home and weight entry are included in the frontend docs.

The session was interrupted after submitting the sale, before observing its final receipt screen. After resuming on 22 November the browser service was unavailable. Consequently, final v1.1 browser checks of receipt printing, label layout, camera handling, contact submission and renewal/admin screens were not completed. The final source was rebuilt successfully and backend workflows passed automated tests; do not interpret these as completed end-to-end visual or physical printing tests.

## External services and devices not tested

- Customer MongoDB Atlas deployment, production hosting, backup/restore, load or independent security assessment.
- Live Supabase upload and bucket policies using customer credentials.
- A physical USB scanner, camera decoding, label/receipt printer, paper cutting, cash drawer or weighing scale. Keyboard barcode input was simulated. No physical print job was sent.
- Payment collection: renewal approval is manual and no payment gateway is implemented.

See README.md, RELEASE-v1.1.md and LIMITATIONS.md for setup and scope. Passing the covered tests is not a guarantee that all possible errors are absent.
