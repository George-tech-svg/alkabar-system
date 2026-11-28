require("dotenv").config();
const express = require("express"), helmet = require("helmet"), rate = require("express-rate-limit"),
  { Pool } = require("pg"), bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"),
  cloudinary = require("cloudinary").v2, path = require("path");

for (const k of ["DATABASE_URL", "JWT_SECRET"]) if (!process.env[k]) { console.error("Missing " + k + " in .env"); process.exit(1); }
cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET, secure: true });

const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const app = express();
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false })); // tighten once the front end has no inline scripts
app.use(express.json({ limit: "200kb" }));

const wrap = f => (q, s, n) => f(q, s, n).catch(e => { console.error(e); s.status(500).json({ error: "Something went wrong. Try again." }); });
const auth = (...roles) => (q, s, n) => {
  try {
    q.user = jwt.verify((q.headers.authorization || "").replace("Bearer ", ""), process.env.JWT_SECRET);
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

// ---- Sign in
app.post("/api/login", rate({ windowMs: 15 * 60e3, max: 10 }), wrap(async (q, s) => {
  const { email, password } = q.body || {};
  const u = (await db.query("select * from users where email=lower($1)", [String(email || "")])).rows[0];
  if (!u || !(await bcrypt.compare(String(password || ""), u.password_hash))) return s.status(401).json({ error: "Wrong email or password." });
  s.json({ token: jwt.sign({ id: u.id, role: u.role, name: u.name }, process.env.JWT_SECRET, { expiresIn: "12h" }), user: { name: u.name, role: u.role } });
}));

// ---- Public: tracking (status only, never charges or documents) and quote requests
app.get("/api/track/:q", rate({ windowMs: 60e3, max: 30 }), wrap(async (q, s) => {
  const k = q.params.q.trim().toUpperCase().replace(/\s/g, "");
  const r = await db.query("select job_no,cargo,route,stage from jobs where upper(job_no)=$1 or upper(replace(container_ref,' ',''))=$1 limit 1", [k]);
  r.rows[0] ? s.json(r.rows[0]) : s.status(404).json({ error: "No shipment found for that number." });
}));
app.post("/api/quotes", rate({ windowMs: 60e3, max: 5 }), wrap(async (q, s) => {
  const b = q.body || {}, t = k => String(b[k] || "").trim().slice(0, 500);
  if (!t("name") || !t("phone") || !t("details")) return s.status(400).json({ error: "Enter your name, phone and cargo details." });
  await db.query("insert into quotes(name,phone,service,route,details,extra) values($1,$2,$3,$4,$5,$6)", [t("name"), t("phone"), t("service"), t("route"), t("details"), t("extra")]);
  s.json({ ok: true });
}));

// ---- Staff: quotes
app.get("/api/quotes", auth(), wrap(async (q, s) => s.json((await db.query("select * from quotes order by created_at desc limit 200")).rows)));

// ---- Staff: jobs
const J = "select j.*, coalesce((select sum(amount_kes) from payments p where p.job_id=j.id),0) as paid_kes from jobs j";
app.get("/api/jobs", auth(), wrap(async (q, s) => s.json((await db.query(J + " order by j.created_at desc limit 500")).rows)));
app.get("/api/jobs/:id", auth(), wrap(async (q, s) => {
  const r = await db.query(J + " where j.id=$1", [q.params.id]);
  if (!r.rows[0]) return s.status(404).json({ error: "Job not found." });
  const [p, d] = await Promise.all([
    db.query("select * from payments where job_id=$1 order by paid_on, created_at", [q.params.id]),
    db.query("select id,kind,format,bytes,created_at from documents where job_id=$1 order by created_at desc", [q.params.id])]);
  s.json({ ...r.rows[0], payments: p.rows, documents: d.rows });
}));
app.post("/api/jobs", auth(), wrap(async (q, s) => {
  const b = q.body || {};
  if (!b.client_name || !b.cargo) return s.status(400).json({ error: "Enter the client and cargo." });
  const r = await db.query("insert into jobs(client_name,client_phone,cargo,container_ref,route,free_days_end,fee_kes,duty_kes,created_by) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *",
    [b.client_name, b.client_phone || null, b.cargo, b.container_ref || null, b.route || null, b.free_days_end || null, +b.fee_kes || 0, +b.duty_kes || 0, q.user.id]);
  await log(q, "create", "job", r.rows[0].id); s.json(r.rows[0]);
}));
const FIELDS = ["client_name", "client_phone", "cargo", "container_ref", "route", "stage", "checks", "acd_ref", "ucr", "free_days_end", "fee_kes", "duty_kes"];
app.patch("/api/jobs/:id", auth(), wrap(async (q, s) => {
  const b = q.body || {}, ks = FIELDS.filter(k => k in b);
  if (!ks.length) return s.status(400).json({ error: "Nothing to update." });
  if ("stage" in b && !(b.stage >= 0 && b.stage <= 5)) return s.status(400).json({ error: "Invalid stage." });
  const vals = ks.map(k => k === "checks" ? JSON.stringify(b[k]) : (b[k] === "" ? null : b[k]));
  const r = await db.query(`update jobs set ${ks.map((k, i) => k + "=$" + (i + 2)).join(",")}, updated_at=now() where id=$1 returning *`, [q.params.id, ...vals]);
  if (!r.rows[0]) return s.status(404).json({ error: "Job not found." });
  await log(q, "update", "job", q.params.id, b); s.json(r.rows[0]);
}));

// ---- Staff: payments (recorded by hand for now)
app.post("/api/jobs/:id/payments", auth(), wrap(async (q, s) => {
  const b = q.body || {};
  if (!(+b.amount_kes > 0)) return s.status(400).json({ error: "Enter an amount above zero." });
  const r = await db.query("insert into payments(job_id,amount_kes,method,reference,recorded_by) values($1,$2,$3,$4,$5) returning *", [q.params.id, +b.amount_kes, b.method || "M-Pesa", b.reference || null, q.user.id]);
  await log(q, "payment", "job", q.params.id, { amount: +b.amount_kes }); s.json(r.rows[0]);
}));

// ---- Staff: documents (browser uploads straight to Cloudinary with this signature)
app.post("/api/jobs/:id/uploads/sign", auth(), wrap(async (q, s) => {
  const p = { timestamp: Math.round(Date.now() / 1e3), folder: "alkabar/jobs/" + q.params.id, type: "authenticated" };
  s.json({ ...p, signature: cloudinary.utils.api_sign_request(p, process.env.CLOUDINARY_API_SECRET), api_key: process.env.CLOUDINARY_API_KEY, cloud_name: process.env.CLOUDINARY_CLOUD_NAME });
}));
app.post("/api/jobs/:id/documents", auth(), wrap(async (q, s) => {
  const b = q.body || {};
  if (!String(b.public_id || "").startsWith("alkabar/jobs/" + q.params.id + "/")) return s.status(400).json({ error: "Invalid upload." });
  const r = await db.query("insert into documents(job_id,kind,public_id,resource_type,format,bytes,uploaded_by) values($1,$2,$3,$4,$5,$6,$7) returning id,kind",
    [q.params.id, b.kind || "other", b.public_id, b.resource_type || "image", b.format || null, +b.bytes || 0, q.user.id]);
  await log(q, "upload", "job", q.params.id, { kind: b.kind }); s.json(r.rows[0]);
}));
app.get("/api/documents/:id/url", auth(), wrap(async (q, s) => {
  const d = (await db.query("select * from documents where id=$1", [q.params.id])).rows[0];
  if (!d) return s.status(404).json({ error: "Document not found." });
  s.json({ url: cloudinary.url(d.public_id, { resource_type: d.resource_type, type: "authenticated", sign_url: true, secure: true, format: d.format || undefined }) });
}));

// ---- Staff: AI reads pasted document text and suggests fields. Staff must check the result.
app.post("/api/ai/extract", auth(), rate({ windowMs: 60e3, max: 10 }), wrap(async (q, s) => {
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
  await log(q, "ai_extract", "job", null);
  s.json({ fields, note: "Check every field against the original document before saving." });
}));

app.use(express.static(path.join(__dirname, "public")));
app.listen(process.env.PORT || 3000, () => console.log("Alkabar system running"));
