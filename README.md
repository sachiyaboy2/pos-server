# VALYZA POS v1.1 — Back-end

Standalone Node.js + Express + MongoDB backend. This ZIP contains only the backend, tests, sample data, optional temporary demo and documentation. Node.js 22.12+ is required. No root workspace is needed.

## What's new in v1.1

- New weighed products use **kg** with prices per 1 kg; the frontend accepts gram/kg entry and the API stores thousandths of the product unit. Existing gram-based records remain readable/sellable with per-gram prices. Units cannot be changed in-place, protecting stock and historical price interpretation. Pieces and packs must use whole quantities, including opening stock and stock adjustments.
- Owner-only internal barcode generation is tenant-scoped, stable on retry and audited. Generated codes begin `VZ` and can be rendered as Code 128 labels in the frontend. These are internal shop identifiers, not assigned GS1/EAN identifiers.
- Owners can request a monthly/yearly renewal and see its history even after expiry. One pending request per shop is allowed. Admins review requests after checking payment externally; approval adds one calendar period from the later of now or existing expiry. Month-end dates are clamped in Asia/Colombo time. Concurrent/repeated approval adds only one period. Rejection leaves access unchanged. Suspended shops must contact an administrator and be explicitly unsuspended first.
- Public Contact messages are validated, rate-limited and saved in MongoDB. Superadmins can read and mark them read. No email/SMS is sent by the contact form.

For an existing installation, back up the database and files, replace application source, keep your private `.env`, run `npm ci`, rebuild the frontend and restart. Startup creates the added contact/renewal collections and indexes. No destructive migration or automatic unit conversion runs. Existing `g` products continue using their original unit; create a new kg product if changing the pricing basis. Do not rerun the seed expecting a password reset or replacement of existing plans.

## Quick demo

Extract the `server` folder into a new location. In PowerShell inside that folder:

```powershell
npm ci
npm run demo
```

Run the separately supplied frontend in another terminal and open http://localhost:5173. The demo starts a temporary local MongoDB replica set and the API on port 5000. The first run needs internet to download MongoDB. Data disappears when stopped. Do not use demo mode for real business records.

Demo accounts (password for all: `ValyzaDemo!2026`):

- Owner: `owner@demo.valyza.local`
- Cashier: `cashier@demo.valyza.local`
- Super admin: `admin@valyza.local`

## Persistent database

```powershell
npm ci
Copy-Item .env.example .env
node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"
```

Edit `.env`: set your MongoDB Atlas connection string in `MONGODB_URI`, use the generated random value for `JWT_SECRET`, set a private `SEED_PASSWORD` of 10–72 characters and your `ADMIN_EMAIL`. MongoDB must be Atlas or a replica set, not standalone, because billing uses transactions.

```powershell
npm run seed
npm run dev
```

Seeded accounts use your chosen SEED_PASSWORD. New registrations get a 14-day Starter trial. Do not run the persistent server and demo simultaneously on port 5000. `npm start` runs the persistent API without watch mode; `npm test` runs the isolated test suite. Tests may download a MongoDB binary and never use your business database.

## Supabase images

Create a public Storage bucket `valyza-images`. Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_BUCKET` in this backend's `.env` only, then restart. Never put the service-role key in the frontend. Do not enable anonymous write policies; uploads pass through the authenticated owner-only backend route.

Uploads accept JPG/PNG/WebP up to 2 MB, validate image content, resize and convert to WebP. MongoDB records tenant ownership. Public images can be viewed by anyone with their URL: store only public product pictures/logos, never private documents. Without Supabase configuration, default pictures and direct HTTPS image URLs still work. Live Supabase upload was not tested with customer credentials; the upload pipeline has automated tests with a mocked remote client.

## Your existing Windows folder

Target: `F:\Project\POS System\v1\back-end\server`

Back up your starter first, then put the **contents** of this ZIP's `server` folder into that folder. Keep `package.json` directly inside the target; do not create `server\server`. The new entry point is `src/index.js`; the old `server.cjs` is not used. Run commands from the target folder. This delivery has not changed your existing F: drive files.

## Front-end connection and deployment

Development defaults: API 5000, frontend http://localhost:5173. The frontend's Vite proxy forwards `/api` to http://127.0.0.1:5000. Keep `CLIENT_ORIGIN=http://localhost:5173` and open the frontend using `localhost`.

For production, use HTTPS, `NODE_ENV=production` and your exact public origin in `CLIENT_ORIGIN`. Prefer one public origin with a reverse proxy routing `/api` to this backend and other paths to the built frontend. For optional combined serving, place frontend output at `client/dist` adjacent to this `server` folder; otherwise this package runs API-only. Different filesystem locations do not affect development proxy communication.

See `docs/API.md`, `docs/LIMITATIONS.md` and `docs/VERIFICATION.md`. Subscription requests and approval history are included, but payment verification remains manual; no payment gateway, refunds, offline mode, email reset or direct physical-printer integration is included. Production monitoring, backups and independent security review remain deployment work.
