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
const VALID_ROLES = new Set(["admin", "manager", "clerk", "accountant", "clearing_agent", "accounts"]);
const auth = (...roles) => async (q, s, n) => {
  let tokenUser;
  try {
    tokenUser = jwt.verify((q.headers.authorization || "").replace("Bearer ", ""), process.env.JWT_SECRET);
  } catch { s.status(401).json({ error: "Sign in again." }); }
  if (!tokenUser) return;
  try {
    const current = (await db.query("select role,active from users where id=$1", [tokenUser.id])).rows[0];
    if (!current || !current.active) return s.status(401).json({ error: "This account is disabled. Contact an administrator." });
    q.user = { ...tokenUser, role: current.role };
    if (!VALID_ROLES.has(q.user.role)) return s.status(403).json({ error: "Your account role is not authorized." });
    if (roles.length && !roles.includes(q.user.role)) return s.status(403).json({ error: "You do not have access to this." });
    n();
  } catch (error) {
    console.error(error);
    if (error.code === "42P01" || error.code === "42703") return s.status(503).json({ error: "The database is not set up yet. Run the project's schema.sql in the connected Neon database, then try again." });
    s.status(503).json({ error: "Access could not be checked right now. Try again." });
  }
};
const log = (q, action, entity, id, detail) =>
  db.query("insert into audit_log(user_id,action,entity,entity_id,detail) values($1,$2,$3,$4,$5)", [q.user.id, action, entity, id ? String(id) : null, detail || {}]);

app.get("/api/health", (q, s) => s.json({ ok: true }));

// ---- Public: active services shown on the company homepage
app.get("/api/public/services", wrap(async (q, s) => {
  const r = await db.query("select id,name,description,icon from services where active=true order by sort_order,name");
  s.json(r.rows);
}));
app.get("/api/admin/services", auth("admin"), wrap(async (q, s) => {
  s.json((await db.query("select id,name,description,icon,base_fee_kes,sort_order,active from services order by sort_order,name")).rows);
}));
app.post("/api/admin/services", auth("admin"), wrap(async (q, s) => {
  const b = q.body || {}, name = String(b.name || "").trim().slice(0, 120), description = String(b.description || "").trim().slice(0, 1000);
  const icon = String(b.icon || "🚢").trim().slice(0, 12), fee = Number(b.base_fee_kes || 0), order = Number(b.sort_order || 0);
  if (name.length < 2 || !description || !Number.isFinite(fee) || fee < 0 || !Number.isInteger(order) || order < 0) return s.status(400).json({ error: "Enter a service name, description and valid non-negative fee and sort order." });
  if ((await db.query("select 1 from services where lower(name)=lower($1)", [name])).rowCount) return s.status(409).json({ error: "A service with this name already exists." });
  const service = (await db.query("insert into services(name,description,icon,base_fee_kes,sort_order,active) values($1,$2,$3,$4,$5,true) returning *", [name, description, icon, fee, order])).rows[0];
  await log(q, "create", "service", service.id, { name }); s.status(201).json(service);
}));
app.patch("/api/admin/services/:id", auth("admin"), wrap(async (q, s) => {
  const b = q.body || {}, allowed = ["name", "description", "icon", "base_fee_kes", "sort_order", "active"];
  const fields = Object.keys(b).filter(key => allowed.includes(key));
  if (!fields.length) return s.status(400).json({ error: "No valid service changes were provided." });
  if (b.name != null) {
    const name = String(b.name).trim();
    if (name.length < 2 || name.length > 120) return s.status(400).json({ error: "A service name must be between 2 and 120 characters." });
    if ((await db.query("select 1 from services where lower(name)=lower($1) and id<>$2", [name, q.params.id])).rowCount) return s.status(409).json({ error: "A service with this name already exists." });
  }
  if (b.description != null && (!String(b.description).trim() || String(b.description).length > 1000)) return s.status(400).json({ error: "Add a service description under 1,000 characters." });
  if (b.base_fee_kes != null && (!Number.isFinite(Number(b.base_fee_kes)) || Number(b.base_fee_kes) < 0)) return s.status(400).json({ error: "Enter a valid non-negative service fee." });
  if (b.sort_order != null && (!Number.isInteger(Number(b.sort_order)) || Number(b.sort_order) < 0)) return s.status(400).json({ error: "Sort order must be a whole number of zero or more." });
  const values = fields.map(key => b[key]);
  const assignments = fields.map((key, index) => `${key}=$${index + 2}`).join(", ");
  const result = await db.query(`update services set ${assignments} where id=$1 returning *`, [q.params.id, ...values]);
  if (!result.rows[0]) return s.status(404).json({ error: "Service not found." });
  await log(q, "update", "service", q.params.id, { fields }); s.json(result.rows[0]);
}));
app.delete("/api/admin/services/:id", auth("admin"), wrap(async (q, s) => {
  const result = await db.query("update services set active=false where id=$1 returning id,name", [q.params.id]);
  if (!result.rows[0]) return s.status(404).json({ error: "Service not found." });
  await log(q, "archive", "service", q.params.id, { name: result.rows[0].name }); s.json({ archived: true });
}));
const DEFAULT_SITE_SETTINGS = {
  company_name: "ALKABAR OASIS INVESTMENT LTD", tagline: "Your gateway to global trade",
  mission: "To move cargo safely and efficiently by making trade and customs clearance simpler for every client.",
  vision: "To be a trusted East African partner connecting businesses to global markets.",
  address: "Uganda Property Building, Moi Avenue, Mombasa, Kenya", phones: [], email: "",
  whatsapp: "", opening_hours: "", gallery: []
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
    address: stringField("address", 300), phones, email: stringField("email", 254),
    whatsapp: stringField("whatsapp", 60), opening_hours: stringField("opening_hours", 200), gallery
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
const STAFF_ROLES = new Set(["manager", "clerk", "accountant", "clearing_agent", "accounts"]);
app.get("/api/admin/users", auth("admin"), wrap(async (q, s) => {
  s.json((await db.query("select id,email,name,phone,role,active,last_seen_at,created_at,(id=$1) as is_self from users order by created_at", [q.user.id])).rows);
}));
app.post("/api/admin/users", auth("admin"), wrap(async (q, s) => {
  const b = q.body || {}, name = String(b.name || "").trim().slice(0, 100), email = String(b.email || "").trim().toLowerCase().slice(0, 254);
  const phone = String(b.phone || "").trim().slice(0, 60), role = String(b.role || ""), password = String(b.password || "");
  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !STAFF_ROLES.has(role) || password.length < 12 || password.length > 200) return s.status(400).json({ error: "Enter a name, valid email, supported staff role, and password of at least 12 characters." });
  const passwordHash = await bcrypt.hash(password, 12);
  try {
    const user = (await db.query("insert into users(email,name,phone,role,password_hash,active) values($1,$2,$3,$4,$5,true) returning id,email,name,phone,role,active,created_at", [email, name, phone || null, role, passwordHash])).rows[0];
    await log(q, "create", "user", user.id, { email, role }); s.status(201).json(user);
  } catch (error) { if (error.code === "23505") return s.status(409).json({ error: "An account with this email already exists." }); throw error; }
}));
app.patch("/api/admin/users/:id", auth("admin"), wrap(async (q, s) => {
  const b = q.body || {}, id = q.params.id;
  const user = (await db.query("select id,role,active from users where id=$1", [id])).rows[0];
  if (!user) return s.status(404).json({ error: "Staff account not found." });
  const role = b.role == null ? user.role : String(b.role);
  const active = b.active == null ? user.active : b.active;
  if (!VALID_ROLES.has(role) || typeof active !== "boolean") return s.status(400).json({ error: "Choose a valid role and account status." });
  if (String(id) === String(q.user.id) && (!active || role !== "admin")) return s.status(400).json({ error: "You cannot disable or change the role of your own active admin account." });
  if (user.role === "admin" && user.active && (!active || role !== "admin")) {
    const others = await db.query("select count(*)::int as count from users where role='admin' and active=true and id<>$1", [id]);
    if (!others.rows[0].count) return s.status(409).json({ error: "Keep at least one active admin account." });
  }
  const result = await db.query("update users set role=$2,active=$3 where id=$1 returning id,email,name,phone,role,active,last_seen_at,created_at", [id, role, active]);
  await log(q, active ? "update" : "disable", "user", id, { role, active }); s.json(result.rows[0]);
}));

// ---- Sign in
app.post("/api/login", rate({ windowMs: 15 * 60e3, max: 10 }), wrap(async (q, s) => {
  const { email, password } = q.body || {};
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const u = (await db.query("select * from users where email=$1", [normalizedEmail])).rows[0];
  if (!u || !u.active || !(await bcrypt.compare(String(password || ""), u.password_hash))) return s.status(401).json({ error: "Wrong email or password." });
  await db.query("update users set last_seen_at=now() where id=$1", [u.id]);
  s.json({ token: jwt.sign({ id: u.id, role: u.role, name: u.name }, process.env.JWT_SECRET, { expiresIn: "12h" }), user: { name: u.name, role: u.role } });
}));

// Initial admin setup is available only until the first admin account is created.
app.get("/api/admin-registration-status", rate({ windowMs: 60e3, max: 30 }), wrap(async (q, s) => {
  const result = await db.query("select exists(select 1 from users where role='admin') as registered");
  s.json({ available: !result.rows[0].registered, recoveryAvailable: Boolean(process.env.ADMIN_RECOVERY_TOKEN) });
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

// Admin account recovery is enabled only while a private recovery token is configured.
app.post("/api/recover-admin", rate({ windowMs: 60 * 60e3, max: 5 }), wrap(async (q, s) => {
  const body = q.body || {};
  const expectedToken = process.env.ADMIN_RECOVERY_TOKEN || "";
  const suppliedToken = String(body.recovery_token || "");
  const expected = Buffer.from(expectedToken);
  const supplied = Buffer.from(suppliedToken);
  if (!expected.length || expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    return s.status(401).json({ error: "Invalid recovery code." });
  }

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
    const updated = await client.query("update users set name=$2,password_hash=$3,active=true where email=$1 and role='admin' returning id,name,role", [email, name, passwordHash]);
    if (!updated.rowCount) {
      await client.query("rollback");
      return s.status(404).json({ error: "No admin account exists for that email." });
    }
    const user = updated.rows[0];
    await client.query("commit");
    s.json({ token: jwt.sign({ id: user.id, role: user.role, name: user.name }, process.env.JWT_SECRET, { expiresIn: "12h" }), user: { name: user.name, role: user.role } });
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally { client.release(); }
}));

// ---- Public: tracking (status only, never charges or documents) and quote requests
async function findPublicTrackingMatches(ref) {
  const key = String(ref || "").trim().toUpperCase().replace(/\s/g, "");
  if (key.length < 4 || key.length > 40) return [];
  const jobKey = key.replace(/-/g, "");
  const result = await db.query(`select j.job_no,j.cargo,j.route,j.stage,j.created_at,
    coalesce((select h.changed_at from job_stage_history h where h.job_id=j.id and h.stage=5 order by h.changed_at desc limit 1),j.updated_at,j.created_at) as delivered_at
    from jobs j
    where regexp_replace(upper(j.job_no),'[[:space:]-]','','g')=$2
      or regexp_replace(upper(coalesce(j.container_ref,'')),'[[:space:]]','','g')=$1
      or exists (
        select 1 from jsonb_array_elements(case when jsonb_typeof(j.container_numbers)='array' then j.container_numbers else '[]'::jsonb end) as item(value)
        where regexp_replace(upper(coalesce(case jsonb_typeof(item.value)
          when 'string' then item.value#>>'{}'
          when 'object' then coalesce(item.value->>'number',item.value->>'container_number',item.value->>'container_ref')
          else null end,'')),'[[:space:]]','','g')=$1
      )
    order by j.created_at desc limit 20`, [key, jobKey]);
  const expiredDelivered = row => Number(row.stage) >= 5 && Date.now() - new Date(row.delivered_at).getTime() > 90 * 86400 * 1000;
  return result.rows.map(row => ({ job_no: row.job_no, cargo: expiredDelivered(row) ? "Delivered" : row.cargo, route: expiredDelivered(row) ? null : row.route,
    stage: Number(row.stage), delivered_only: expiredDelivered(row) }));
}
async function findPublicTracking(ref) { return (await findPublicTrackingMatches(ref))[0] || null; }
app.get("/api/track/:q", rate({ windowMs: 60e3, max: 30, handler: (q, s) => s.status(429).json({ error: "Too many tracking attempts. Please try again shortly." }) }), wrap(async (q, s) => {
  const matches = await findPublicTrackingMatches(q.params.q);
  if (!matches.length) return s.status(404).json({ error: "No shipment found for that number." });
  s.json({ ...matches[0], earlier: matches.slice(1) });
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
      ? (tracking.delivered_only ? `Verified public tracking result: job number ${tracking.job_no}; delivery is complete.` : `Verified public tracking result: job number ${tracking.job_no}; cargo ${tracking.cargo}; route ${tracking.route || "not specified"}; current stage ${tracking.stage} (${stageLabels[tracking.stage] || "in progress"}).`)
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
  if (ref && tracking && !aiReply) return s.json({ reply: tracking.delivered_only ? `Your cargo ${tracking.job_no} has been delivered.` : `Your cargo ${tracking.job_no} is currently at ${stageLabels[tracking.stage] || "an active stage"}.` });
  if (ref && !tracking && !aiReply) return s.json({ reply: "No shipment found. Please check your reference number." });
  if (!aiReply) return s.status(502).json({ error: "Chat is temporarily unavailable. Please try again shortly." });
  s.json({ reply: aiReply });
}));
app.post("/api/quotes", rate({ windowMs: 60e3, max: 5, handler: (q, s) => s.status(202).json({ ok: true }) }), wrap(async (q, s) => {
  const b = q.body || {}, t = (key, max = 500) => String(b[key] || "").trim().slice(0, max);
  // Honeypot: tell bots the request succeeded without creating a lead.
  if (t("website", 300)) return s.status(201).json({ ok: true });
  if (!t("name", 120) || !t("phone", 60) || !t("details", 2000)) return s.status(400).json({ error: "Enter your name, phone number and cargo details." });
  if (t("email", 254) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t("email", 254))) return s.status(400).json({ error: "Enter a valid email address or leave it blank." });
  const ready = t("cargo_ready_date", 10);
  const readyDate = ready ? new Date(`${ready}T00:00:00Z`) : null;
  if (ready && (!/^\d{4}-\d{2}-\d{2}$/.test(ready) || !Number.isFinite(readyDate.getTime()) || readyDate.toISOString().slice(0, 10) !== ready)) return s.status(400).json({ error: "Choose a valid cargo ready date." });
  const result = await db.query(`insert into quotes(name,phone,email,company_name,service,route,weight_or_size,incoterm,cargo_ready_date,details,extra)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`, [t("name", 120), t("phone", 60), t("email", 254) || null, t("company_name", 160) || null,
    t("service", 120) || null, t("route", 250) || null, t("weight_or_size", 160) || null, t("incoterm", 20) || null, ready || null, t("details", 2000), t("extra", 500) || null]);
  await db.query("insert into audit_log(action,entity,entity_id,detail) values('public_quote_received','quote',$1,$2)", [String(result.rows[0].id), JSON.stringify({ source: "public_form" })]);
  s.status(201).json({ ok: true, id: result.rows[0].id });
}));

// ---- Staff: quotes
app.get("/api/quotes", auth("admin", "manager"), wrap(async (q, s) => s.json((await db.query("select * from quotes order by created_at desc limit 200")).rows)));
app.patch("/api/quotes/:id", auth("admin", "manager"), wrap(async (q, s) => {
  const body = q.body || {};
  const allowed = new Set(["new", "contacted", "quoted", "accepted", "lost"]);
  const status = String(body.status || "");
  const fee = body.quoted_fee_kes == null || body.quoted_fee_kes === "" ? null : Number(body.quoted_fee_kes);
  const lostReason = String(body.lost_reason || "").trim().slice(0, 300);
  if (!allowed.has(status)) return s.status(400).json({ error: "Choose a valid quote status." });
  if (status === "lost" && !lostReason) return s.status(400).json({ error: "Add a short reason before marking this quote as lost." });
  if (status === "quoted" && fee != null && (!Number.isFinite(fee) || fee < 0)) return s.status(400).json({ error: "Enter a valid quoted amount." });
  const current = (await db.query("select status,converted_job_id from quotes where id=$1", [q.params.id])).rows[0];
  if (!current) return s.status(404).json({ error: "Quote not found." });
  const transitions = { new: ["new", "contacted", "lost"], contacted: ["contacted", "quoted", "lost"], quoted: ["quoted", "accepted", "lost"], accepted: ["accepted"], lost: ["lost"], converted: [] };
  if (current.converted_job_id || !transitions[current.status]?.includes(status)) return s.status(409).json({ error: "That quote stage change is not allowed. Move the request through its normal steps." });
  const result = await db.query(`update quotes set status=$2, lost_reason=case when $2='lost' then $3 else lost_reason end,
    quoted_fee_kes=case when $4::numeric is null then quoted_fee_kes else $4 end,
    contacted_at=case when $2='contacted' and contacted_at is null then now() else contacted_at end,
    quoted_at=case when $2='quoted' and quoted_at is null then now() else quoted_at end
    where id=$1 and converted_job_id is null returning *`, [q.params.id, status, status === "lost" ? lostReason : null, status === "quoted" ? fee : null]);
  if (!result.rows[0]) return s.status(404).json({ error: "Quote not found, or it has already been converted." });
  await log(q, "update", "quote", q.params.id, { status, lost_reason: status === "lost" ? lostReason : null, quoted_fee_kes: fee });
  s.json(result.rows[0]);
}));
app.post("/api/quotes/:id/convert", auth("admin", "manager"), wrap(async (q, s) => {
  const client = await db.connect();
  try {
    await client.query("begin");
    const quote = (await client.query("select * from quotes where id=$1 for update", [q.params.id])).rows[0];
    if (!quote) { await client.query("rollback"); return s.status(404).json({ error: "Quote not found." }); }
    if (quote.converted_job_id) {
      const existing = (await client.query("select id,job_no,client_name,cargo,route,stage,fee_kes,duty_kes from jobs where id=$1", [quote.converted_job_id])).rows[0];
      await client.query("commit"); return s.json({ converted: true, job: existing });
    }
    if (quote.status !== "accepted") { await client.query("rollback"); return s.status(409).json({ error: "Mark the quote as accepted before converting it to a job." }); }
    const cargo = [quote.service, quote.details].filter(Boolean).join(" — ").slice(0, 500) || "Quoted shipment";
    const job = (await client.query(`insert into jobs(client_name,client_phone,cargo,route,fee_kes,created_by)
      values($1,$2,$3,$4,$5,$6) returning id,job_no,client_name,cargo,route,stage,fee_kes,duty_kes`, [quote.company_name || quote.name, quote.phone, cargo, quote.route, quote.quoted_fee_kes || 0, q.user.id])).rows[0];
    await client.query("insert into job_stage_history(job_id,stage,changed_by) values($1,$2,$3)", [job.id, job.stage, q.user.id]);
    await client.query("update quotes set status='converted',converted_job_id=$2 where id=$1", [q.params.id, job.id]);
    await client.query("insert into audit_log(user_id,action,entity,entity_id,detail) values($1,'convert','quote',$2,$3)", [q.user.id, q.params.id, JSON.stringify({ job_id: job.id, job_no: job.job_no })]);
    await client.query("commit");
    s.status(201).json({ converted: true, job });
  } catch (error) { await client.query("rollback"); throw error; }
  finally { client.release(); }
}));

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
  if (["clearing_agent", "clerk"].includes(role)) {
    for (const field of ["fee_kes", "duty_kes", "paid_kes", "payment_status", "payments", "invoice_value"]) delete result[field];
  }
  if (["accounts", "accountant"].includes(role)) delete result.documents;
  return result;
}
app.get("/api/jobs", auth("admin", "manager", "clerk", "accountant", "clearing_agent", "accounts"), wrap(async (q, s) => {
  const jobs = (await db.query(J + " order by j.created_at desc limit 500")).rows;
  s.json(jobs.map(job => jobForRole(job, q.user.role)));
}));

app.get("/api/payments", auth("admin", "manager", "accountant", "accounts"), wrap(async (q, s) => {
  const result = await db.query(`select p.id,p.job_id,p.amount_kes,p.method,p.reference,p.paid_on,p.created_at,
    j.job_no,j.client_name,j.cargo from payments p join jobs j on j.id=p.job_id order by p.created_at desc limit 500`);
  s.json(result.rows);
}));
app.get("/api/jobs/:id", auth("admin", "manager", "clerk", "accountant", "clearing_agent", "accounts"), wrap(async (q, s) => {
  const r = await db.query(J + " where j.id=$1", [q.params.id]);
  if (!r.rows[0]) return s.status(404).json({ error: "Job not found." });
  const [p, d] = await Promise.all([
    ["admin", "manager", "accountant", "accounts"].includes(q.user.role) ? db.query("select * from payments where job_id=$1 order by paid_on, created_at", [q.params.id]) : Promise.resolve({ rows: [] }),
    ["admin", "manager", "clerk", "clearing_agent"].includes(q.user.role) ? db.query("select id,kind,original_name,format,bytes,created_at from documents where job_id=$1 order by created_at desc", [q.params.id]) : Promise.resolve({ rows: [] })]);
  const details = { ...r.rows[0], payments: p.rows, documents: d.rows };
  s.json(jobForRole(details, q.user.role));
}));
app.post("/api/jobs", auth("admin", "manager", "clerk", "clearing_agent"), wrap(async (q, s) => {
  const b = q.body || {};
  if (!b.client_name || !b.cargo) return s.status(400).json({ error: "Enter the client and cargo." });
  const r = await db.query("insert into jobs(client_name,client_phone,cargo,container_ref,route,free_days_end,fee_kes,duty_kes,created_by) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *",
    [b.client_name, b.client_phone || null, b.cargo, b.container_ref || null, b.route || null, b.free_days_end || null, ["admin", "manager"].includes(q.user.role) ? (+b.fee_kes || 0) : 0, ["admin", "manager"].includes(q.user.role) ? (+b.duty_kes || 0) : 0, q.user.id]);
  await db.query("insert into job_stage_history(job_id,stage,changed_by) values($1,$2,$3)", [r.rows[0].id, r.rows[0].stage, q.user.id]);
  await log(q, "create", "job", r.rows[0].id); s.json(jobForRole(r.rows[0], q.user.role));
}));
const FIELDS = ["client_name", "client_phone", "cargo", "container_ref", "route", "stage", "checks", "acd_ref", "ucr", "free_days_end", "fee_kes", "duty_kes", "consignee", "shipper", "container_numbers", "bl_number", "vessel", "port_of_loading", "port_of_discharge", "goods_description", "gross_weight", "invoice_value", "currency"];
app.patch("/api/jobs/:id", auth("admin", "manager", "clerk", "clearing_agent"), wrap(async (q, s) => {
  const b = q.body || {}, ks = FIELDS.filter(k => k in b);
  if (["clearing_agent", "clerk"].includes(q.user.role) && ["fee_kes", "duty_kes", "invoice_value"].some(field => field in b)) return s.status(403).json({ error: "Clerks cannot change financial values." });
  if (!ks.length) return s.status(400).json({ error: "Nothing to update." });
  if ("stage" in b && (!Number.isInteger(Number(b.stage)) || Number(b.stage) < 0 || Number(b.stage) > 5)) return s.status(400).json({ error: "Choose a valid shipment stage." });
  const vals = ks.map(k => ["checks", "container_numbers"].includes(k) ? JSON.stringify(b[k]) : (b[k] === "" ? null : b[k]));
  const client = await db.connect();
  try {
    await client.query("begin");
    const previous = (await client.query("select stage from jobs where id=$1 for update", [q.params.id])).rows[0];
    if (!previous) { await client.query("rollback"); return s.status(404).json({ error: "Job not found." }); }
    const updated = await client.query(`update jobs set ${ks.map((k, i) => k + "=$" + (i + 2)).join(",")}, updated_at=now() where id=$1 returning *`, [q.params.id, ...vals]);
    if ("stage" in b && Number(previous.stage) !== Number(b.stage)) await client.query("insert into job_stage_history(job_id,stage,changed_by) values($1,$2,$3)", [q.params.id, Number(b.stage), q.user.id]);
    updated.rows[0].payment_status = await refreshJobPaymentStatus(q.params.id, client);
    await client.query("insert into audit_log(user_id,action,entity,entity_id,detail) values($1,'update','job',$2,$3)", [q.user.id, String(q.params.id), JSON.stringify(b)]);
    await client.query("commit");
    s.json(jobForRole(updated.rows[0], q.user.role));
  } catch (error) { await client.query("rollback"); throw error; }
  finally { client.release(); }
}));

// ---- Staff: payments (recorded by hand for now)
app.post("/api/jobs/:id/payments", auth("admin", "manager", "accountant", "accounts"), wrap(async (q, s) => {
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
app.post("/api/mpesa/pay", auth("admin", "manager", "accountant", "accounts"), rate({ windowMs: 60e3, max: 5 }), wrap(async (q, s) => {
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

app.get("/api/mpesa/requests/:checkoutRequestId", auth("admin", "manager", "accountant", "accounts"), wrap(async (q, s) => {
  const result = await db.query("select m.status,m.result_description,m.receipt_number,m.amount_kes,j.payment_status from mpesa_requests m join jobs j on j.id=m.job_id where m.checkout_request_id=$1", [q.params.checkoutRequestId]);
  if (!result.rows[0]) return s.status(404).json({ error: "M-Pesa request not found." });
  const request = result.rows[0];
  const payment = request.status === "paid" ? (await db.query("select * from payments where mpesa_checkout_request_id=$1", [q.params.checkoutRequestId])).rows[0] : null;
  s.json({ ...request, payment: payment || null });
}));

// ---- Staff: documents (browser uploads straight to Cloudinary with this signature)
app.post("/api/jobs/:id/uploads/sign", auth("admin", "manager", "clerk", "clearing_agent"), wrap(async (q, s) => {
  const p = { timestamp: Math.round(Date.now() / 1e3), folder: "alkabar/jobs/" + q.params.id, type: "authenticated" };
  s.json({ ...p, signature: cloudinary.utils.api_sign_request(p, process.env.CLOUDINARY_API_SECRET), api_key: process.env.CLOUDINARY_API_KEY, cloud_name: process.env.CLOUDINARY_CLOUD_NAME });
}));
app.post("/api/jobs/:id/documents", auth("admin", "manager", "clerk", "clearing_agent"), wrap(async (q, s) => {
  const b = q.body || {};
  if (!String(b.public_id || "").startsWith("alkabar/jobs/" + q.params.id + "/")) return s.status(400).json({ error: "Invalid upload." });
  const r = await db.query("insert into documents(job_id,kind,original_name,public_id,resource_type,format,bytes,uploaded_by) values($1,$2,$3,$4,$5,$6,$7,$8) returning id,kind,original_name,format,bytes,created_at",
    [q.params.id, b.kind || "other", b.original_name || null, b.public_id, b.resource_type || "image", b.format || null, +b.bytes || 0, q.user.id]);
  await log(q, "upload", "job", q.params.id, { kind: b.kind }); s.json(r.rows[0]);
}));
app.get("/api/documents/:id/url", auth("admin", "manager", "clerk", "clearing_agent"), wrap(async (q, s) => {
  const d = (await db.query("select * from documents where id=$1", [q.params.id])).rows[0];
  if (!d) return s.status(404).json({ error: "Document not found." });
  s.json({ url: cloudinary.url(d.public_id, { resource_type: d.resource_type, type: "authenticated", sign_url: true, secure: true, format: d.format || undefined }) });
}));

// ---- Staff: AI reads pasted document text and suggests fields. Staff must check the result.
app.post("/api/ai/extract", auth("admin", "manager", "clerk", "clearing_agent"), rate({ windowMs: 60e3, max: 10 }), wrap(async (q, s) => {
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
  if (["clearing_agent", "clerk"].includes(q.user.role)) delete fields.invoice_value;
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
