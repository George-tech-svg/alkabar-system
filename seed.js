require("dotenv").config();
const { Pool } = require("pg"), bcrypt = require("bcryptjs");
(async () => {
  const { ADMIN_EMAIL: e, ADMIN_PASSWORD: p } = process.env;
  if (!e || !p || p.length < 12) { console.error("Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters) in .env"); process.exit(1); }
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  await db.query("insert into users(email,name,role,password_hash) values(lower($1),'Admin','admin',$2) on conflict(email) do nothing", [e, await bcrypt.hash(p, 12)]);
  console.log("Admin ready."); await db.end();
})();
