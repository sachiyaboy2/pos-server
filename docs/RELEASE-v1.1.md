# VALYZA POS 1.1 — update guide

Install both the v1.1 backend and frontend together. These are separate standalone projects; each has its own package.json and lockfile. Your existing F: drive files have not been changed.

## Upgrade safely

1. Back up your current source and persistent MongoDB database. Stop the old frontend/backend processes.
2. Extract each new ZIP to a fresh folder. Copy your existing private backend `.env` into the new `server` folder. Do not overwrite it with `.env.example`.
3. In each folder run `npm ci`. The frontend now includes JsBarcode and ZXing camera scanning; old dependencies alone are insufficient.
4. Backend: `npm run dev`. Frontend: `npm run dev`. Open http://localhost:5173.
5. For a temporary demonstration instead, use `npm run demo` in the backend, then `npm run dev` in the frontend. Demo accounts use `ValyzaDemo!2026`; data disappears on exit. Never use demo mode for real sales.
6. Run backend `npm test`, frontend `npm test`, and frontend `npm run build` when validating your installation. For production use HTTPS and the same public origin for frontend/API, as described in each README.

No destructive database migration is required. New renewal/contact collections and indexes are initialized by the backend. Existing product and receipt records remain readable. Do not reseed a real shop merely to upgrade.

## New and corrected workflows

### Weighed products

Create new weighed products using **kg** and set the price/cost **per 1 kg**. Opening stock and low-stock thresholds are also kg. At checkout select the product by name, product card or barcode. Enter customer quantity with g or kg selected; the preview calculates the amount before tax/discount. Confirming sets that product's total quantity in the bill. A 250 g sale at LKR 400/kg is LKR 100 and deducts 0.250 kg.

Kg products support whole grams / three decimal kg. Sub-gram input is rejected. Zero, negative, incompatible units, excessive precision and insufficient stock show errors. Piece/pack quantities must be whole numbers. Liquid items support litres/ml. Products with less than 1 kg in stock can be sold by entering the actual remaining weight.

Existing product units are locked: changing kg to g without conversion would corrupt price/stock meaning. Legacy g products retain their original per-gram semantics and display a warning. Reconcile and archive a legacy item before creating a new kg item; do not silently change stored units. Direct weighing-scale integration and encoded-weight scale labels are not implemented; enter the measured weight manually.

### Barcodes and labels

Products without a barcode show **Generate barcode**. The server assigns an internal shop-unique code and returns the same code on retry. Existing manufacturer barcodes are preserved. These are internal identifiers, not newly issued GS1 GTINs. Loose products do not require barcodes.

Use **Print barcode labels**, choose copies, optional price, dimensions and A4 or single-label roll layout. A4 uses 7 mm outer margins and 3 mm gaps: buy a sheet matching this layout or use cut-to-size label paper. It is not a universal commercial sticker-template catalog. Print at actual size/100%, with headers/footers disabled. Long barcodes that would create unreadably thin bars are rejected for small labels. Test one label on your physical printer/scanner first.

### Scanning

USB keyboard-mode scanners continue to use the checkout input and Enter suffix. **Scan with camera** uses ZXing, requests camera access and stops after one detection or closing the dialog. HTTPS or localhost is required. No camera or denied permission produces a visible fallback message. Unknown codes are not added. The scanner identifies a product; it does not measure weight or collect payments.

### Renewal requests

Owner → Subscription → select plan and monthly/annual period → enter payment/request reference → submit. Expired shops can request renewal; suspended shops need administrator intervention. Only one pending request per shop is allowed. History keeps the chosen plan and price snapshot. A zero plan price means a quote is required, not automatic free access.

Super admin → Requests → review renewal → verify payment outside VALYZA → Approve or Reject. Approval preserves remaining subscription time and adds one calendar month/year with month-end clamping in Asia/Colombo time. Repeating the same approval does not add another period. The application does not charge a card, validate bank references or connect to a payment gateway. References and contact messages are untrusted submissions, not payment proof.

### Public website and contact

Signed-out visitors see Home, Features, Pricing and Contact. Pricing comes from admin-configured plans. Contact submissions are saved in MongoDB and appear in Super admin → Requests → Messages; they are not emailed. No phone number/address has been invented for VEXA Studio. Plan prices remain configurable.

### Receipts

58/80 mm paper selection is available on receipt preview; the receipt height grows with its content. Optional **Fit PDF page height to bill** requests a matching custom page height. Browser/printer drivers can override page sizes; roll feeding and cutter control remain hardware/driver behavior. Select matching paper in the driver, 100% scale and no browser headers/footers. Weighted lines explicitly show weight and the saved per-unit price. Old receipts retain their original sale data.

## Still outside this release

No live payment gateway, refunds/returns, shift/cash reconciliation, supplier/purchase workflow, email password reset/MFA, offline selling, scale connection, embedded-weight barcode parser, direct/silent printing or automated backups. Held bills remain page-memory only. Record lists retain MVP limits; dashboard still summarizes latest 500 loaded sales. Deployments need real credentials, backup/restore setup, hardware testing and operational/security review. Live Supabase, physical scanner/printer and actual camera decoding require verification on your equipment; automated tests do not certify those devices.
