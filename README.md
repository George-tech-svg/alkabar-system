# Alkabar Oasis system: backend (version 0.1)

Node and Express API on Neon Postgres, Cloudinary for documents, DeepSeek for document reading.
Status: written but not yet run against live services. Test every endpoint once keys are set.

## Set up
1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (Neon, Cloudinary, DeepSeek keys, admin email and password).
3. Neon SQL Editor: paste and run `schema.sql`.
   The schema includes a public `services` table used by `GET /api/public/services`. Add active service rows directly in Neon; `name` and `description` are required, while `icon` (emoji), `sort_order`, and `active` are optional. For example:
   `insert into services(name,description,icon,sort_order) values ('Customs Clearance','Customs documentation and clearance support.','📋',1);`
4. `npm run seed` creates the first admin. `npm start` runs the server on port 3000.
5. Put the website files in `public/` (the front end still needs wiring to these endpoints).

## Endpoints
Public: `GET /api/track/:ref`, `POST /api/quotes`, `POST /api/login`
`GET /api/public/services` returns active service cards ordered by `sort_order` and name.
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
1. Wire the website and staff screens to these endpoints (replace the browser storage).
2. Client portal accounts and roles (admin, clerk, client).
3. Automatic WhatsApp or email status messages.
4. M-Pesa STK Push once the business has Daraja credentials.
5. Deploy (Render, Railway or similar) and add a nightly Neon backup check.
