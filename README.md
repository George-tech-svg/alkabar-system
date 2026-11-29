# Alkabar Oasis system: backend (version 0.1)

Node and Express API on Neon Postgres, Cloudinary for documents, DeepSeek for document reading.
Status: written but not yet run against live services. Test every endpoint once keys are set.

## Set up
1. `npm install`
   Production pages use the generated local `public/tailwind.css`; after changing utility classes, regenerate it with `npm run build:css` before deploying.
2. Copy `.env.example` to `.env` and fill in the server credentials (Neon, Cloudinary, DeepSeek, and Daraja). `ADMIN_EMAIL` and `ADMIN_PASSWORD` are needed only if you choose the seed setup method.
3. Neon SQL Editor: paste and run `schema.sql` (run the updated schema again when applying later schema changes; it safely adds document filename, AI extraction, M-Pesa tracking, and public company settings to existing databases).
   The schema includes a public `services` table used by `GET /api/public/services`. Add active service rows directly in Neon; `name` and `description` are required, while `icon` (emoji), `sort_order`, and `active` are optional. For example:
   `insert into services(name,description,icon,sort_order) values ('Customs Clearance','Customs documentation and clearance support.','📋',1);`
4. Create the first admin either by running `npm run seed`, or start the server with `npm start` and open the small black dot at the top-right of the public site to use the one-time registration form. Once an admin exists, registration closes permanently; the seed script will also refuse to add another admin.
5. Serve the website from `public/`; the public and admin pages call the API routes below.

For Vercel, make sure the Production `DATABASE_URL` points to the Neon database where you ran `schema.sql`. If admin setup reports a missing database schema, run the full `schema.sql` in that connected Neon database and retry registration.

To recover an existing admin account, temporarily set a long random `ADMIN_RECOVERY_TOKEN` in the hosting environment and redeploy. Open `/admin.html?register=1`, choose **Recover existing admin account**, and submit the token, the existing admin email, and a new password (12+ characters). Remove `ADMIN_RECOVERY_TOKEN` from the hosting environment and redeploy as soon as recovery succeeds; the recovery form is unavailable when the variable is unset.

## Staff roles
The seeded account is an `admin`. Assign each additional staff account one of `clearing_agent` or `accounts` in Neon after creating the user:
`update users set role='clearing_agent' where email=lower('staff@example.com');`
`update users set role='accounts' where email=lower('accounts@example.com');`
Run the updated `schema.sql` once to migrate legacy `staff` roles to `clearing_agent`. Staff must sign out and back in after a role change so their JWT contains the current role.

Admins can use all staff endpoints. Clearing agents can create and update operational job fields, advance stages, and manage documents; job responses omit fees, payments, payment status, and invoice value. Accounts staff can view jobs and financial totals, record manual or M-Pesa payments, and cannot create or update jobs. Quote access is admin-only. API middleware enforces these rules independently of the dashboard UI.

## Endpoints
Public: `GET /api/track/:ref`, `POST /api/chat`, `POST /api/quotes`, `POST /api/login`, `GET /api/admin-registration-status`, one-time `POST /api/register-admin`
`GET /api/public/services` returns active service cards ordered by `sort_order` and name. `GET /api/public/settings` returns the public company profile, mission, vision, contact information, and gallery. Admins edit these from Settings; gallery uploads use the configured Cloudinary account and publish after saving. The public `Payments` tab gives admin and accounts staff a consolidated receipt ledger; manual payments and M-Pesa requests remain attached to individual jobs.
`POST /api/chat` uses the public tracking fields only for shipment questions; general AI replies require `DEEPSEEK_API_KEY`.
Staff can request an M-Pesa STK Push with `POST /api/mpesa/pay`; Daraja credentials, a public HTTPS `MPESA_CALLBACK_URL` ending in `/api/mpesa/callback`, and a long random `MPESA_CALLBACK_TOKEN` are required. The server appends the token to the callback URL. The callback records a payment only when its checkout ID, amount, phone, and receipt match a pending request, then updates the job's payment status and the open admin drawer shows a success toast. Payment status is derived from recorded payments against total fees, so partial payments remain marked partially paid. Keep all Daraja credentials in server environment settings. Sandbox requests use `MPESA_ENV=sandbox`; live prompts require Safaricom production credentials and `MPESA_ENV=production`.
Staff (Bearer token): jobs (list, get, create, patch), payments, document upload signature and records,
signed document links, quotes list, `POST /api/ai/extract`

## Rules we are following
- Secrets live only in `.env` on the server or the host's settings. Never in the front end, never in chat.
- Tracking shows status only. Charges, documents and client details need a staff login.
- Documents are stored as Cloudinary "authenticated" files and opened through short-lived signed links.
  If PDFs will not open, check Cloudinary Settings > Security > "Restricted media types".
- Every write is recorded in `audit_log`.
- AI output is a suggestion. A person confirms it before it is saved. Scanned images need OCR first;
  the extract endpoint reads text only.

## Next steps
1. Automatic WhatsApp or email status messages.
2. Configure Daraja production credentials and test STK Push callbacks before going live.
3. Deploy (Render, Railway or similar) and add a nightly Neon backup check.
