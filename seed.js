require("dotenv").config();
const { Pool } = require("pg"), bcrypt = require("bcryptjs");
(async () => {
  const { ADMIN_EMAIL: e, ADMIN_PASSWORD: p } = process.env;
  if (!e || !p || p.length < 12) { console.error("Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters) in .env"); process.exit(1); }
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await db.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(90273451)");
    const existing = await client.query("select id from users where role='admin' limit 1");
    if (!existing.rowCount) {
      await client.query("insert into users(email,name,role,password_hash) values(lower($1),'Admin','admin',$2)", [e, await bcrypt.hash(p, 12)]);
      console.log("First admin created.");
    } else {
      console.log("Admin already exists; no account was added.");
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
    await db.end();
  }
})().catch(error => { console.error("Admin setup failed:", error.message); process.exit(1); });
