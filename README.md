# ALKABAR OASIS INVESTMENT LTD

Company website and staff operations system for trade, customs clearance, freight forwarding, and shipment coordination in Mombasa, Kenya.

The project combines a public company website with a role-based staff dashboard. The dashboard manages shipments, documents, quotes, service listings, company information, and payment records. It is built with Node.js, Express, PostgreSQL on Neon, and static HTML, CSS, and JavaScript pages.

## Contents

- [Features](#features)
- [Technology](#technology)
- [Run locally](#run-locally)
- [Database setup](#database-setup)
- [Configuration](#configuration)
- [Create or recover the administrator](#create-or-recover-the-administrator)
- [Staff roles](#staff-roles)
- [API overview](#api-overview)
- [Deploy to Vercel](#deploy-to-vercel)
- [Security and operations](#security-and-operations)
- [Project layout](#project-layout)

## Features

### Public website

- Company profile, services, contact information, mission, vision, and photo gallery.
- Public shipment tracking with status-only results.
- Quote and service enquiry submission.
- AI-assisted public chat for general questions and shipment tracking.
- Responsive layouts and light/dark theme options.

### Staff workspace

- Shipment records with operational details, milestones, and stage history.
- Role-aware job and financial information.
- Secure document uploads to Cloudinary and short-lived signed document links.
- Quote management and quote-to-job conversion.
- Manual payment recording and an M-Pesa payment ledger.
- M-Pesa STK Push requests with verified callback processing.
- Admin tools for staff accounts, service listings, and company settings.
- AI suggestions for fields copied from shipping documents; a staff member reviews the result before saving.

## Technology

| Area | Technology |
| --- | --- |
| Server | Node.js 18+, Express |
| Database | PostgreSQL hosted by Neon |
| Authentication | bcryptjs password hashes and 12-hour JWTs |
| Website | Static HTML, Tailwind CSS, browser JavaScript |
| Document and image storage | Cloudinary authenticated assets |
| AI | DeepSeek API, optional |
| M-Pesa | Safaricom Daraja STK Push, optional |
| Hosting | Vercel-compatible Node application |

## Run locally

### Requirements

- Node.js 18 or newer and npm.
- A Neon PostgreSQL database.
- Cloudinary, DeepSeek, and Daraja credentials only for the features that use them.

### Install and configure

```sh
npm install
```

Copy `.env.example` to `.env`, then set at least `DATABASE_URL` and `JWT_SECRET`. Run the database setup in [Database setup](#database-setup) before starting the server.

```sh
npm start
```

The site is served from `public/` at `http://localhost:3000` by default. Set `PORT` to use another port. The API health check is available at `/api/health`.

After changing Tailwind utility classes, rebuild the generated stylesheet:

```sh
npm run build:css
```

## Database setup

1. Create or select the Neon database that the application will use.
2. Open that database’s Neon SQL Editor.
3. Run the **complete** [`schema.sql`](schema.sql) file. The script creates the tables and indexes used by the application and includes additive migrations for existing tables.
4. Confirm that the Vercel Production `DATABASE_URL` points to this same database. A successful query in a different Neon branch or database will not update the production database.

The schema covers users, shipments, stage history, payments, M-Pesa requests, documents, quotes, services, public site settings, and audit records. Re-run the complete schema when applying schema updates; its create and add-column statements are designed to be repeatable.

If a request returns a database setup error, check the Vercel runtime logs for the missing relation or column, then confirm the schema was run against the database configured in the **Production** environment.

## Configuration

Keep secrets in `.env` locally and in the hosting provider’s encrypted environment settings in production. Do not commit `.env` or put server secrets in browser code.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Neon PostgreSQL connection string. |
| `JWT_SECRET` | Yes | Secret used to sign staff sessions; use a long random value. |
| `PORT` | No | Local HTTP port; defaults to `3000`. |
| `CLOUDINARY_CLOUD_NAME` | For uploads | Cloudinary account name. |
| `CLOUDINARY_API_KEY` | For uploads | Cloudinary API key. |
| `CLOUDINARY_API_SECRET` | For uploads | Cloudinary API secret. |
| `DEEPSEEK_API_KEY` | For AI | Enables general AI chat and document-field suggestions. |
| `DEEPSEEK_MODEL` | No | DeepSeek model name; defaults to `deepseek-flash`. |
| `MPESA_ENV` | For M-Pesa | `sandbox` by default; set to `production` for live Daraja credentials. |
| `MPESA_CONSUMER_KEY` | For M-Pesa | Daraja consumer key. |
| `MPESA_CONSUMER_SECRET` | For M-Pesa | Daraja consumer secret. |
| `MPESA_SHORTCODE` | For M-Pesa | Paybill or shortcode configured with Daraja. |
| `MPESA_PASSKEY` | For M-Pesa | Daraja STK Push passkey. |
| `MPESA_CALLBACK_URL` | For M-Pesa | Public HTTPS base URL ending in `/api/mpesa/callback`. |
| `MPESA_CALLBACK_TOKEN` | For M-Pesa | Long random callback verification value, appended to the callback URL by the server. |
| `MPESA_TRANSACTION_TYPE` | No | Daraja transaction type; defaults to `CustomerPayBillOnline`. |
| `ADMIN_EMAIL` | For seed setup | Email for the first admin created by `npm run seed`. |
| `ADMIN_PASSWORD` | For seed setup | Initial admin password; at least 12 characters. |
| `ADMIN_RECOVERY_TOKEN` | Temporary | Private recovery code. Set only during admin recovery and remove after use. |

Optional integrations can remain unset when their features are not needed. For example, without Cloudinary the rest of the dashboard can still run, but image and document uploads are unavailable.

## Create or recover the administrator

### First administrator

Choose one setup method:

- **Website:** Start the app and use the small setup link at the top-right of the public site, or open `/admin.html?register=1`. Registration closes after the first administrator is created.
- **Seed script:** Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`, then run:

  ```sh
  npm run seed
  ```

The seed script will not create a second administrator if one already exists.

### Recover an existing administrator

Recovery updates the existing admin account; it does not create another one.

1. Set a long, private `ADMIN_RECOVERY_TOKEN` in the hosting environment and deploy the change.
2. Open `/admin.html?register=1`, choose **Recover existing admin account**, and enter the recovery token, the existing admin email, and a new password of at least 12 characters.
3. Sign in using the new password.
4. Remove `ADMIN_RECOVERY_TOKEN` from the hosting environment and redeploy. The recovery interface is unavailable when the variable is unset.

Never send the recovery token, database URL, or passwords in chat or commit them to the repository.

## Staff roles

Permissions are enforced by the API as well as by the dashboard.

| Role | Main access |
| --- | --- |
| `admin` | Full access, including users, services, company settings, quotes, shipments, documents, and payments. |
| `manager` | Shipments, financial information, documents, payments, and quote management. Cannot manage admin-only settings, services, or users. |
| `clearing_agent` | Shipment operations, stages, documents, and AI extraction. Financial fields and payment records are hidden or restricted. |
| `clerk` | Shipment operations, stages, documents, and AI extraction. Cannot change shipment financial values. |
| `accounts` | Shipment and financial views, payment ledger, manual payments, and M-Pesa payments. No document access or shipment editing. |
| `accountant` | Shipment and financial views, payment ledger, manual payments, and M-Pesa payments. No document access or shipment editing. |

Shipment stages are **Docs Received → Customs → Released → Dispatched → Delivered → Completed**. Payment status is derived from recorded payments compared with the shipment’s fees and duties.

## API overview

Staff endpoints require `Authorization: Bearer <token>`. Sign-in returns a 12-hour token. The server rechecks the user’s current role and active status when a protected endpoint is called.

| Area | Routes | Access |
| --- | --- | --- |
| Health | `GET /api/health` | Public |
| Public services and profile | `GET /api/public/services`, `GET /api/public/settings` | Public |
| Tracking, chat, and quote requests | `GET /api/track/:ref`, `POST /api/chat`, `POST /api/quotes` | Public, rate-limited |
| Authentication and setup | `POST /api/login`, `GET /api/admin-registration-status`, `POST /api/register-admin`, `POST /api/recover-admin` | Public, rate-limited; recovery also requires the configured recovery token |
| Users, services, company settings | `/api/admin/users`, `/api/admin/services`, `/api/admin/site-settings`, `/api/admin/site-media/sign` | Admin |
| Quote management | `GET /api/quotes`, `PATCH /api/quotes/:id`, `POST /api/quotes/:id/convert` | Admin and manager |
| Shipment operations | `GET/POST /api/jobs`, `GET/PATCH /api/jobs/:id` | Role-dependent |
| Payments | `GET /api/payments`, `POST /api/jobs/:id/payments`, `/api/mpesa/pay`, `/api/mpesa/requests/:checkoutRequestId` | Admin, manager, accounts, accountant |
| Documents and extraction | `/api/jobs/:id/uploads/sign`, `/api/jobs/:id/documents`, `/api/documents/:id/url`, `/api/ai/extract` | Role-dependent |
| Daraja callback | `POST /api/mpesa/callback` | Public callback, verified with `MPESA_CALLBACK_TOKEN` |

For exact payloads and validation rules, see the route handlers in [`server.js`](server.js).

## Deploy to Vercel

1. Import the GitHub repository into Vercel and set the project root to the directory containing `package.json`.
2. Add the required production environment variables, especially `DATABASE_URL` and `JWT_SECRET`. Add optional integration variables only when enabling those features.
3. Run the complete `schema.sql` in the Neon database referenced by the Production `DATABASE_URL`.
4. Deploy the `main` branch and confirm that `/api/health` returns `{"ok":true}`.
5. Check the Vercel runtime logs after first use. Database errors such as a missing relation or column mean the production database has not received the current schema.

When changing Vercel environment variables, redeploy for the new values to be available to the running deployment.

## Security and operations

- Passwords are stored as bcrypt hashes. Sign-in is rate-limited; registration and recovery have separate limits.
- Keep database, JWT, Cloudinary, DeepSeek, Daraja, and recovery secrets server-side.
- Public tracking returns shipment status only. Client details, charges, payment records, and documents require staff access.
- Cloudinary documents use authenticated storage and are delivered through signed links.
- M-Pesa callbacks are validated against pending checkout information before a payment is recorded.
- Key operational changes, such as shipment updates, payments, service edits, and staff changes, are recorded in `audit_log`.
- AI extraction reads pasted text; scanned images need OCR before extraction. Always compare AI suggestions with the original document before saving.
- Use Daraja sandbox credentials for development. Verify callback delivery and reconciliation before switching to production credentials.
- Keep regular backups of the Neon database and test recovery procedures.

## Project layout

```text
.
├── public/              Public pages, staff dashboard, styles, and images
├── schema.sql           PostgreSQL schema and repeatable schema updates
├── server.js            Express API and static file server
├── seed.js              One-time first-admin setup
├── tailwind.input.css   Tailwind source stylesheet
├── tailwind.config.js   Tailwind content configuration
├── .env.example         Environment variable template
└── package.json         Scripts and dependencies
```
