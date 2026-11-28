require("dotenv").config();
const express = require("express"), helmet = require("helmet"), rate = require("express-rate-limit"),
  { Pool } = require("pg"), bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"),
  cloudinary = require("cloudinary").v2, path = require("path"), crypto = require("crypto");

for (const k of ["DATABASE_URL", "JWT_SECRET"]) if (!process.env[k]) { console.error("Missing " + k + " in .env"); process.exit(1); }
cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET, secure: true });

const databaseUrl = new URL(process.env.DATABASE_URL);
if (["prefer", "require", "verify-ca"].includes(databaseUrl.searchParams.get("sslmode"))) databaseUrl.searchParams.set("sslmode", "verify-full");
const db = new Pool({ connectionString: databaseUrl.toString(), max: 5 });
const app = express();
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false })); // tighten once the front end has no inline scripts
app.use(express.json({ limit: "200kb" }));

const wrap = f => (q, s, n) => f(q, s, n).catch(e => {
  console.error(e);
  if (e.code === "42P01" || e.code === "42703") return s.status(503).json({ error: "The database is not set up yet. Run the project's schema.sql in the connected Neon database, then try again." });
  s.status(500).json({ error: "Something went wrong. Try again." });
});
const VALID_ROLES = new Set(["admin", "clearing_agent", "accounts"]);
const auth = (...roles) => (q, s, n) => {
  try {
    q.user = jwt.verify((q.headers.authorization || "").replace("Bearer ", ""), process.env.JWT_SECRET);
    if (!VALID_ROLES.has(q.user.role)) return s.status(403).json({ error: "Your account role is not authorized." });
    if (roles.length && !roles.includes(q.user.role)) return s.status(403).json({ error: "You do not have access to this." });
    n();
  } catch { s.status(401).json({ error: "Sign in again." }); }
};
const log = (q, action, entity, id, detail) =>
  db.query("insert into audit_log(user_id,action,entity,entity_id,detail) values($1,$2,$3,$4,$5)", [q.user.id, action, entity, id ? String(id) : null, detail || {}]);

app.get("/api/health", (q, s) => s.json({ ok: true }));

// ---- Public: active services shown on the company homepage
app.get("/api/public/services", wrap(async (q, s) => {
  const r = await db.query("select id,name,description,icon from services where active=true order by sort_order,name");
  s.json(r.rows);
}));
const DEFAULT_SITE_SETTINGS = {
  company_name: "ALKABAR OASIS INVESTMENT LTD", tagline: "Your gateway to global trade",
  mission: "To move cargo safely and efficiently by making trade and customs clearance simpler for every client.",
  vision: "To be a trusted East African partner connecting businesses to global markets.",
  address: "Uganda Property Building, Moi Avenue, Mombasa, Kenya", phones: [], email: "",
  gallery: []
};
const publicSiteSettings = async () => {
  const result = await db.query("select content from site_settings where id=true");
  return { ...DEFAULT_SITE_SETTINGS, ...(result.rows[0]?.content || {}) };
};
app.get("/api/public/settings", wrap(async (q, s) => s.json(await publicSiteSettings())));
app.get("/api/admin/site-settings", auth("admin"), wrap(async (q, s) => s.json(await publicSiteSettings())));
app.patch("/api/admin/site-settings", auth("admin"), wrap(async (q, s) => {
  const body = q.body || {};
  const stringField = (key, max) => String(body[key] ?? "").trim().slice(0, max);
  const phones = Array.isArray(body.phones) ? body.phones.map(value => String(value).trim().slice(0, 60)).filter(Boolean).slice(0, 8) : [];
  const gallery = Array.isArray(body.gallery) ? body.gallery.slice(0, 12).map(item => ({
    url: String(item?.url || ""), alt: String(item?.alt || "Company photo").trim().slice(0, 120)
  })) : [];
  const validImageUrl = value => /^https:\/\/res\.cloudinary\.com\/[a-zA-Z0-9_-]+\/image\/upload\//.test(value);
  if (gallery.some(item => !validImageUrl(item.url))) return s.status(400).json({ error: "Photos must be uploaded to the company media library." });
  const settings = {
    company_name: stringField("company_name", 140) || DEFAULT_SITE_SETTINGS.company_name,
    tagline: stringField("tagline", 180), mission: stringField("mission", 1000), vision: stringField("vision", 1000),
    address: stringField("address", 300), phones, email: stringField("email", 254), gallery
  };
  const result = await db.query("insert into site_settings(id,content,updated_at) values(true,$1,now()) on conflict(id) do update set content=excluded.content,updated_at=now() returning content", [settings]);
  await log(q, "update", "site_settings", "public", { gallery_count: gallery.length });
  s.json({ ...DEFAULT_SITE_SETTINGS, ...result.rows[0].content });
}));
app.post("/api/admin/site-media/sign", auth("admin"), wrap(async (q, s) => {
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) return s.status(503).json({ error: "Photo uploads are not configured yet." });
  const p = { timestamp: Math.round(Date.now() / 1e3), folder: "alkabar/site", allowed_formats: "jpg,jpeg,png,webp", transformation: "c_limit,w_1800,h_1400,q_auto,f_auto" };
  s.json({ ...p, signature: cloudinary.utils.api_sign_request(p, process.env.CLOUDINARY_API_SECRET), api_key: process.env.CLOUDINARY_API_KEY, cloud_name: process.env.CLOUDINARY_CLOUD_NAME });
}));

// ---- Sign in
app.post("/api/login", rate({ windowMs: 15 * 60e3, max: 10 }), wrap(async (q, s) => {
  const { email, password } = q.body || {};
  const u = (await db.query("select * from users where email=lower($1)", [String(email || "")])).rows[0];
  if (!u || !(await bcrypt.compare(String(password || ""), u.password_hash))) return s.status(401).json({ error: "Wrong email or password." });
  s.json({ token: jwt.sign({ id: u.id, role: u.role, name: u.name }, process.env.JWT_SECRET, { expiresIn: "12h" }), user: { name: u.name, role: u.role } });
}));

// Initial admin setup is available only until the first admin account is created.
app.get("/api/admin-registration-status", rate({ windowMs: 60e3, max: 30 }), wrap(async (q, s) => {
  const result = await db.query("select exists(select 1 from users where role='admin') as registered");
  s.json({ available: !result.rows[0].registered });
}));
app.post("/api/register-admin", rate({ windowMs: 60 * 60e3, max: 5 }), wrap(async (q, s) => {
  const body = q.body || {};
  const name = String(body.name || "").trim().slice(0, 100);
  const email = String(body.email || "").trim().toLowerCase().slice(0, 254);
  const password = String(body.password || "");
  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 || password.length > 200) {
    return s.status(400).json({ error: "Enter a valid name and email, and a password between 12 and 200 characters." });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const client = await db.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(90273451)");
    const registered = await client.query("select id from users where role='admin' limit 1");
    if (registered.rowCount) {
      await client.query("rollback");
      return s.status(409).json({ error: "Admin registration is closed. An administrator account already exists." });
    }
    const inserted = await client.query("insert into users(email,name,role,password_hash) values($1,$2,'admin',$3) returning id,name,role", [email, name, passwordHash]);
    const user = inserted.rows[0];
    await client.query("commit");
    s.status(201).json({ token: jwt.sign({ id: user.id, role: user.role, name: user.name }, process.env.JWT_SECRET, { expiresIn: "12h" }), user: { name: user.name, role: user.role } });
  } catch (error) {
    await client.query("rollback");
    if (error.code === "23505") return s.status(409).json({ error: "An account with this email already exists." });
    throw error;
  } finally { client.release(); }
}));

// ---- Public: tracking (status only, never charges or documents) and quote requests
async function findPublicTracking(ref) {
  const k = String(ref || "").trim().toUpperCase().replace(/\s/g, "");
  const r = await db.query("select job_no,cargo,route,stage from jobs where upper(job_no)=$1 or upper(replace(container_ref,' ',''))=$1 limit 1", [k]);
  return r.rows[0] || null;
}
app.get("/api/track/:q", rate({ windowMs: 60e3, max: 30 }), wrap(async (q, s) => {
  const result = await findPublicTracking(q.params.q);
  result ? s.json(result) : s.status(404).json({ error: "No shipment found for that number." });
}));

// ---- Public: AI chat uses the same restricted status lookup as public tracking
app.post("/api/chat", rate({ windowMs: 60e3, max: 20 }), wrap(async (q, s) => {
  const message = String((q.body || {}).message || "").trim().slice(0, 1200);
  if (!message) return s.status(400).json({ error: "Type a message to get started." });

  const jobMatch = message.match(/\bAK[-\s]?\d{3,}\b/i);
  const containerMatch = message.match(/\b[A-Z]{4}\s*-?\s*\d{6,8}\b/i);
  const labeledMatch = message.match(/(?:container(?:\s*(?:ref|number|no))?|reference)\s*[:#-]?\s*([A-Z0-9-]{5,24})/i);
  const ref = (jobMatch && jobMatch[0]) || (containerMatch && containerMatch[0]) || (labeledMatch && labeledMatch[1]);
  const asksTracking = /\b(track|tracking|where is|locate|shipment status|cargo status)\b/i.test(message);
  const greeting = /^(hi|hello|hey)(\b|[!.?,\s]|$)/i.test(message);
  let tracking = null;
  if (ref) tracking = await findPublicTracking(ref);

  const stageLabels = ["documents received", "customs clearance", "released", "dispatched", "delivered", "completed"];
  const trackingContext = ref
    ? (tracking
      ? `Verified public tracking result: job number ${tracking.job_no}; cargo ${tracking.cargo}; route ${tracking.route || "not specified"}; current stage ${tracking.stage} (${stageLabels[tracking.stage] || "in progress"}).`
      : `No public tracking result was found for reference ${ref}.`)
    : (asksTracking ? "The customer is asking about cargo tracking but has not provided a job number or container reference." : "No tracking lookup was requested.");

  let aiReply = "";
  if (process.env.DEEPSEEK_API_KEY) {
    const response = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY },
      body: JSON.stringify({
        model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
        messages: [
          { role: "system", content: `You are the public customer support assistant for Alkabar Oasis Investment Ltd. Be polite, concise, and helpful. If the user only greets you, reply exactly: "Welcome to Alkabar Oasis. How can I help you?" If tracking is requested without a reference, politely ask for their Job Number or Container Ref. Use only the tracking facts provided below; never invent status or reveal client details, charges, payments, or documents. If no result is found, ask them to check the reference. For a found shipment, state its job number and current stage in one clear sentence.\n\n${trackingContext}` },
          { role: "user", content: message }
        ]
      })
    });
    if (response.ok) {
      try { aiReply = String((await response.json()).choices?.[0]?.message?.content || "").trim(); } catch { aiReply = ""; }
    }
  }

  // Keep simple, data-backed answers clear even if the AI service is temporarily unavailable.
  if (greeting) return s.json({ reply: "Welcome to Alkabar Oasis. How can I help you?" });
  if (asksTracking && !ref) return s.json({ reply: "I’d be happy to check your shipment. What is your Job Number or Container Ref?" });
  if (ref && tracking && !aiReply) return s.json({ reply: `Your cargo ${tracking.job_no} is currently at ${stageLabels[tracking.stage] || "an active stage"}.` });
  if (ref && !tracking && !aiReply) return s.json({ reply: "No shipment found. Please check your reference number." });
  if (!aiReply) return s.status(502).json({ error: "Chat is temporarily unavailable. Please try again shortly." });
  s.json({ reply: aiReply });
}));
app.post("/api/quotes", rate({ windowMs: 60e3, max: 5 }), wrap(async (q, s) => {
  const b = q.body || {}, t = k => String(b[k] || "").trim().slice(0, 500);
  if (!t("name") || !t("phone") || !t("details")) return s.status(400).json({ error: "Enter your name, phone and cargo details." });
  await db.query("insert into quotes(name,phone,service,route,details,extra) values($1,$2,$3,$4,$5,$6)", [t("name"), t("phone"), t("service"), t("route"), t("details"), t("extra")]);
  s.json({ ok: true });
}));

// ---- Staff: quotes
app.get("/api/quotes", auth("admin"), wrap(async (q, s) => s.json((await db.query("select * from quotes order by created_at desc limit 200")).rows)));

// ---- Staff: jobs
async function refreshJobPaymentStatus(jobId, connection = db) {
  const result = await connection.query(`update jobs j set payment_status = case
    when p.paid_kes > 0 and p.paid_kes >= (j.fee_kes + j.duty_kes) then 'paid'
    when p.paid_kes > 0 then 'partially_paid'
    else 'unpaid'
  end from (select coalesce(sum(amount_kes),0) as paid_kes from payments where job_id=$1) p
  where j.id=$1 returning j.payment_status`, [jobId]);
  return result.rows[0]?.payment_status || null;
}
const J = "select j.*, coalesce((select sum(amount_kes) from payments p where p.job_id=j.id),0) as paid_kes from jobs j";
function jobForRole(job, role) {
  const result = { ...job };
  if (role === "clearing_agent") {
    for (const field of ["fee_kes", "duty_kes", "paid_kes", "payment_status", "payments", "invoice_value"]) delete result[field];
  }
  if (role === "accounts") delete result.documents;
  return result;
}
app.get("/api/jobs", auth("admin", "clearing_agent", "accounts"), wrap(async (q, s) => {
  const jobs = (await db.query(J + " order by j.created_at desc limit 500")).rows;
  s.json(jobs.map(job => jobForRole(job, q.user.role)));
}));

app.get("/api/payments", auth("admin", "accounts"), wrap(async (q, s) => {
  const result = await db.query(`select p.id,p.job_id,p.amount_kes,p.method,p.reference,p.paid_on,p.created_at,
    j.job_no,j.client_name,j.cargo from payments p join jobs j on j.id=p.job_id order by p.created_at desc limit 500`);
  s.json(result.rows);
}));
app.get("/api/jobs/:id", auth("admin", "clearing_agent", "accounts"), wrap(async (q, s) => {
  const r = await db.query(J + " where j.id=$1", [q.params.id]);
  if (!r.rows[0]) return s.status(404).json({ error: "Job not found." });
  const [p, d] = await Promise.all([
    ["admin", "accounts"].includes(q.user.role) ? db.query("select * from payments where job_id=$1 order by paid_on, created_at", [q.params.id]) : Promise.resolve({ rows: [] }),
    ["admin", "clearing_agent"].includes(q.user.role) ? db.query("select id,kind,original_name,format,bytes,created_at from documents where job_id=$1 order by created_at desc", [q.params.id]) : Promise.resolve({ rows: [] })]);
  const details = { ...r.rows[0], payments: p.rows, documents: d.rows };
  s.json(jobForRole(details, q.user.role));
}));
app.post("/api/jobs", auth("admin", "clearing_agent"), wrap(async (q, s) => {
  const b = q.body || {};
  if (!b.client_name || !b.cargo) return s.status(400).json({ error: "Enter the client and cargo." });
  const r = await db.query("insert into jobs(client_name,client_phone,cargo,container_ref,route,free_days_end,fee_kes,duty_kes,created_by) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *",
    [b.client_name, b.client_phone || null, b.cargo, b.container_ref || null, b.route || null, b.free_days_end || null, q.user.role === "admin" ? (+b.fee_kes || 0) : 0, q.user.role === "admin" ? (+b.duty_kes || 0) : 0, q.user.id]);
  await log(q, "create", "job", r.rows[0].id); s.json(jobForRole(r.rows[0], q.user.role));
}));
const FIELDS = ["client_name", "client_phone", "cargo", "container_ref", "route", "stage", "checks", "acd_ref", "ucr", "free_days_end", "fee_kes", "duty_kes", "consignee", "shipper", "container_numbers", "bl_number", "vessel", "port_of_loading", "port_of_discharge", "goods_description", "gross_weight", "invoice_value", "currency"];
app.patch("/api/jobs/:id", auth("admin", "clearing_agent"), wrap(async (q, s) => {
  const b = q.body || {}, ks = FIELDS.filter(k => k in b);
  if (q.user.role === "clearing_agent" && ["fee_kes", "duty_kes", "invoice_value"].some(field => field in b)) return s.status(403).json({ error: "Clearing agents cannot change financial values." });
  if (!ks.length) return s.status(400).json({ error: "Nothing to update." });
  if ("stage" in b && !(b.stage >= 0 && b.stage <= 5)) return s.status(400).json({ error: "Invalid stage." });
  const vals = ks.map(k => ["checks", "container_numbers"].includes(k) ? JSON.stringify(b[k]) : (b[k] === "" ? null : b[k]));
  const r = await db.query(`update jobs set ${ks.map((k, i) => k + "=$" + (i + 2)).join(",")}, updated_at=now() where id=$1 returning *`, [q.params.id, ...vals]);
  if (!r.rows[0]) return s.status(404).json({ error: "Job not found." });
  r.rows[0].payment_status = await refreshJobPaymentStatus(q.params.id);
  await log(q, "update", "job", q.params.id, b); s.json(jobForRole(r.rows[0], q.user.role));
}));

// ---- Staff: payments (recorded by hand for now)
app.post("/api/jobs/:id/payments", auth("admin", "accounts"), wrap(async (q, s) => {
  const b = q.body || {};
  if (!(+b.amount_kes > 0)) return s.status(400).json({ error: "Enter an amount above zero." });
  const r = await db.query("insert into payments(job_id,amount_kes,method,reference,recorded_by) values($1,$2,$3,$4,$5) returning *", [q.params.id, +b.amount_kes, b.method || "M-Pesa", b.reference || null, q.user.id]);
  r.rows[0].payment_status = await refreshJobPaymentStatus(q.params.id);
  await log(q, "payment", "job", q.params.id, { amount: +b.amount_kes }); s.json(r.rows[0]);
}));

function mpesaTimestamp() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date()).reduce((result, part) => (result[part.type] = part.value, result), {});
  return parts.year + parts.month + parts.day + parts.hour + parts.minute + parts.second;
}
function normalizeMpesaPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "254" + digits.slice(1);
  else if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) digits = "254" + digits;
  return /^254[17]\d{8}$/.test(digits) ? digits : null;
}
app.post("/api/mpesa/pay", auth("admin", "accounts"), rate({ windowMs: 60e3, max: 5 }), wrap(async (q, s) => {
  const { amount_kes, job_id } = q.body || {};
  const amount = Number(amount_kes);
  if (!job_id || !Number.isSafeInteger(amount) || amount < 1) return s.status(400).json({ error: "Enter a valid whole amount in KES and select a job." });
  const job = (await db.query("select id,job_no,client_phone from jobs where id=$1", [job_id])).rows[0];
  if (!job) return s.status(404).json({ error: "Job not found." });
  const phone = normalizeMpesaPhone(job.client_phone);
  if (!phone) return s.status(400).json({ error: "This job does not have a valid Kenyan M-Pesa phone number on record. Update the client phone first." });

  const env = process.env.MPESA_ENV === "production" ? "production" : "sandbox";
  const baseUrl = env === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
  const required = ["MPESA_CONSUMER_KEY", "MPESA_CONSUMER_SECRET", "MPESA_SHORTCODE", "MPESA_PASSKEY", "MPESA_CALLBACK_URL", "MPESA_CALLBACK_TOKEN"];
  if (required.some(key => !process.env[key])) return s.status(503).json({ error: "M-Pesa is not configured yet. Add the Daraja credentials and public callback URL to the server settings." });
  let callbackUrl;
  try { callbackUrl = new URL(process.env.MPESA_CALLBACK_URL); }
  catch { return s.status(503).json({ error: "The configured M-Pesa callback URL is invalid." }); }
  if (callbackUrl.protocol !== "https:") return s.status(503).json({ error: "The M-Pesa callback URL must use public HTTPS." });
  callbackUrl.searchParams.set("token", process.env.MPESA_CALLBACK_TOKEN);

  try {
    const credentials = Buffer.from(process.env.MPESA_CONSUMER_KEY + ":" + process.env.MPESA_CONSUMER_SECRET).toString("base64");
    const tokenResponse = await fetch(baseUrl + "/oauth/v1/generate?grant_type=client_credentials", {
      headers: { Authorization: "Basic " + credentials }, signal: AbortSignal.timeout(15000)
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) {
      console.error("Daraja OAuth request failed with status", tokenResponse.status);
      return s.status(502).json({ error: "Could not authenticate with Safaricom Daraja. Check the server credentials." });
    }

    const timestamp = mpesaTimestamp();
    const shortCode = process.env.MPESA_SHORTCODE;
    const password = Buffer.from(shortCode + process.env.MPESA_PASSKEY + timestamp).toString("base64");
    const stkResponse = await fetch(baseUrl + "/mpesa/stkpush/v1/processrequest", {
      method: "POST",
      headers: { Authorization: "Bearer " + tokenData.access_token, "Content-Type": "application/json" },
      body: JSON.stringify({
        BusinessShortCode: shortCode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: process.env.MPESA_TRANSACTION_TYPE || "CustomerPayBillOnline",
        Amount: amount,
        PartyA: phone,
        PartyB: shortCode,
        PhoneNumber: phone,
        CallBackURL: callbackUrl.toString(),
        AccountReference: String(job.job_no).slice(0, 12),
        TransactionDesc: "Shipment fee"
      }),
      signal: AbortSignal.timeout(20000)
    });
    const stk = await stkResponse.json().catch(() => ({}));
    if (!stkResponse.ok || String(stk.ResponseCode) !== "0" || !stk.CheckoutRequestID) {
      console.error("Daraja STK Push rejected with status", stkResponse.status, stk.errorMessage || stk.ResponseDescription || "unknown response");
      return s.status(502).json({ error: stk.CustomerMessage || stk.ResponseDescription || "Safaricom could not start the M-Pesa prompt. Check the phone number and try again." });
    }
    await db.query("insert into mpesa_requests(job_id,amount_kes,phone_number,merchant_request_id,checkout_request_id,created_by) values($1,$2,$3,$4,$5,$6)", [job.id, amount, phone, stk.MerchantRequestID || null, stk.CheckoutRequestID, q.user.id]);
    try { await log(q, "mpesa_stk_initiated", "job", job.id, { amount_kes: amount, phone_last4: phone.slice(-4), checkout_request_id: stk.CheckoutRequestID }); }
    catch (error) { console.error("Could not record M-Pesa STK audit event", error); }
    s.json({ ok: true, status: "pending", message: "STK Push sent. Waiting for the client to enter their M-Pesa PIN.", checkout_request_id: stk.CheckoutRequestID, phone_last4: phone.slice(-4), customer_message: stk.CustomerMessage || "Check the client's phone for the M-Pesa prompt." });
  } catch (error) {
    console.error("Daraja STK Push request failed", error.name || "Error");
    s.status(502).json({ error: "Could not reach Safaricom Daraja. Please try again shortly." });
  }
}));

// Safaricom posts the final transaction result to this token-protected callback.
app.post("/api/mpesa/callback", rate({ windowMs: 60e3, max: 120 }), wrap(async (q, s) => {
  const expected = String(process.env.MPESA_CALLBACK_TOKEN || "");
  const received = String(q.query.token || "");
  const receivedBuffer = Buffer.from(received), expectedBuffer = Buffer.from(expected);
  const validToken = expected && receivedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
  if (!validToken) return s.status(403).json({ error: "Forbidden." });
  const callback = q.body?.Body?.stkCallback;
  if (!callback?.CheckoutRequestID || callback.ResultCode === undefined) return s.status(400).json({ error: "Invalid callback." });
  const items = callback.CallbackMetadata?.Item || [];
  const metadata = Object.fromEntries(items.map(item => [item.Name, item.Value]));
  const client = await db.connect();
  try {
    await client.query("begin");
    const found = await client.query("select * from mpesa_requests where checkout_request_id=$1 for update", [callback.CheckoutRequestID]);
    const request = found.rows[0];
    if (!request || request.status !== "pending") {
      await client.query("commit");
      return s.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
    if (Number(callback.ResultCode) !== 0) {
      await client.query("update mpesa_requests set status='failed',result_code=$2,result_description=$3,updated_at=now() where id=$1", [request.id, String(callback.ResultCode), String(callback.ResultDesc || "Payment was not completed").slice(0, 500)]);
    } else {
      const callbackAmount = Number(metadata.Amount);
      const callbackPhone = metadata.PhoneNumber ? normalizeMpesaPhone(metadata.PhoneNumber) : request.phone_number;
      const receipt = String(metadata.MpesaReceiptNumber || "").trim();
      if (!receipt || callbackAmount !== Number(request.amount_kes) || callbackPhone !== request.phone_number || (request.merchant_request_id && callback.MerchantRequestID !== request.merchant_request_id)) {
        await client.query("update mpesa_requests set status='needs_review',result_code=$2,result_description=$3,updated_at=now() where id=$1", [request.id, String(callback.ResultCode), "Callback values did not match the pending request"]);
      } else {
        await client.query("insert into payments(job_id,amount_kes,method,reference,mpesa_checkout_request_id) values($1,$2,'M-Pesa',$3,$4) on conflict (mpesa_checkout_request_id) do nothing", [request.job_id, request.amount_kes, receipt, request.checkout_request_id]);
        await refreshJobPaymentStatus(request.job_id, client);
        await client.query("update mpesa_requests set status='paid',result_code=$2,result_description=$3,receipt_number=$4,updated_at=now() where id=$1", [request.id, String(callback.ResultCode), String(callback.ResultDesc || "Payment completed").slice(0, 500), receipt]);
        await client.query("insert into audit_log(action,entity,entity_id,detail) values('mpesa_payment_confirmed','job',$1,$2)", [String(request.job_id), JSON.stringify({ amount_kes: Number(request.amount_kes), receipt_number: receipt })]);
      }
    }
    await client.query("commit");
    s.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally { client.release(); }
}));

app.get("/api/mpesa/requests/:checkoutRequestId", auth("admin", "accounts"), wrap(async (q, s) => {
  const result = await db.query("select m.status,m.result_description,m.receipt_number,m.amount_kes,j.payment_status from mpesa_requests m join jobs j on j.id=m.job_id where m.checkout_request_id=$1", [q.params.checkoutRequestId]);
  if (!result.rows[0]) return s.status(404).json({ error: "M-Pesa request not found." });
  const request = result.rows[0];
  const payment = request.status === "paid" ? (await db.query("select * from payments where mpesa_checkout_request_id=$1", [q.params.checkoutRequestId])).rows[0] : null;
  s.json({ ...request, payment: payment || null });
}));

// ---- Staff: documents (browser uploads straight to Cloudinary with this signature)
app.post("/api/jobs/:id/uploads/sign", auth("admin", "clearing_agent"), wrap(async (q, s) => {
  const p = { timestamp: Math.round(Date.now() / 1e3), folder: "alkabar/jobs/" + q.params.id, type: "authenticated" };
  s.json({ ...p, signature: cloudinary.utils.api_sign_request(p, process.env.CLOUDINARY_API_SECRET), api_key: process.env.CLOUDINARY_API_KEY, cloud_name: process.env.CLOUDINARY_CLOUD_NAME });
}));
app.post("/api/jobs/:id/documents", auth("admin", "clearing_agent"), wrap(async (q, s) => {
  const b = q.body || {};
  if (!String(b.public_id || "").startsWith("alkabar/jobs/" + q.params.id + "/")) return s.status(400).json({ error: "Invalid upload." });
  const r = await db.query("insert into documents(job_id,kind,original_name,public_id,resource_type,format,bytes,uploaded_by) values($1,$2,$3,$4,$5,$6,$7,$8) returning id,kind,original_name,format,bytes,created_at",
    [q.params.id, b.kind || "other", b.original_name || null, b.public_id, b.resource_type || "image", b.format || null, +b.bytes || 0, q.user.id]);
  await log(q, "upload", "job", q.params.id, { kind: b.kind }); s.json(r.rows[0]);
}));
app.get("/api/documents/:id/url", auth("admin", "clearing_agent"), wrap(async (q, s) => {
  const d = (await db.query("select * from documents where id=$1", [q.params.id])).rows[0];
  if (!d) return s.status(404).json({ error: "Document not found." });
  s.json({ url: cloudinary.url(d.public_id, { resource_type: d.resource_type, type: "authenticated", sign_url: true, secure: true, format: d.format || undefined }) });
}));

// ---- Staff: AI reads pasted document text and suggests fields. Staff must check the result.
app.post("/api/ai/extract", auth("admin", "clearing_agent"), rate({ windowMs: 60e3, max: 10 }), wrap(async (q, s) => {
  const text = String((q.body || {}).text || "").slice(0, 12000);
  if (text.length < 20) return s.status(400).json({ error: "Paste the document text first." });
  if (!process.env.DEEPSEEK_API_KEY) return s.status(503).json({ error: "AI is not set up yet." });
  const r = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY },
    body: JSON.stringify({
      model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "Extract shipping fields from the document text. Reply with JSON only: {consignee, shipper, container_numbers, bl_number, vessel, port_of_loading, port_of_discharge, goods_description, gross_weight, invoice_value, currency}. Use null for anything not stated. Never guess." },
        { role: "user", content: text }] })
  });
  if (!r.ok) return s.status(502).json({ error: "The AI service did not respond. Try again." });
  let fields; try { fields = JSON.parse((await r.json()).choices[0].message.content); } catch { return s.status(502).json({ error: "The AI reply could not be read." }); }
  if (q.user.role === "clearing_agent") delete fields.invoice_value;
  await log(q, "ai_extract", "job", null);
  s.json({ fields, note: "Check every field against the original document before saving." });
}));

app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  maxAge: "1h",
  setHeaders(response, filePath) {
    if (/\.html?$/i.test(filePath)) response.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  }
}));
app.listen(process.env.PORT || 3000, () => console.log("Alkabar system running"));
