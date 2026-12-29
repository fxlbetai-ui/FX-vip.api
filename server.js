const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use((req,res,next)=>{res.setHeader("Access-Control-Allow-Origin","*");res.setHeader("Access-Control-Allow-Methods","GET,POST,PUT,OPTIONS");res.setHeader("Access-Control-Allow-Headers","Content-Type,x-uid,x-user-token,x-admin-token");if(req.method==="OPTIONS")return res.sendStatus(204);next();});
app.use(express.json({limit:"64kb"}));
app.use(express.urlencoded({extended:false}));
app.use(express.static(__dirname));
const PORT = process.env.PORT || 10000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const USER_TOKEN_SECRET = process.env.USER_TOKEN_SECRET;
if (!process.env.DATABASE_URL || !ADMIN_TOKEN || !USER_TOKEN_SECRET) {
  console.error("Set DATABASE_URL, ADMIN_TOKEN and USER_TOKEN_SECRET in Render Environment.");
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DB_SSL === "false" ? false : { rejectUnauthorized: false }
});
const uidOK = v => /^\d{8}$/.test(String(v||""));
const money = v => Number.isFinite(Number(v)) && Number(v)>0 && Number(v)<=10000000;
const sign = uid => crypto.createHmac("sha256", USER_TOKEN_SECRET || "missing").update(String(uid)).digest("hex");
function userAuth(req,res,next){
  const uid=String(req.header("x-uid")||req.query.uid||"");
  const token=String(req.header("x-user-token")||"");
  if(!uidOK(uid)||!token||token.length!==sign(uid).length||!crypto.timingSafeEqual(Buffer.from(token),Buffer.from(sign(uid)))) return res.status(401).json({error:"unauthorized"});
  req.uid=uid; next();
}
function adminAuth(req,res,next){
  const got=String(req.header("x-admin-token")||"");
  if(!ADMIN_TOKEN || got.length!==ADMIN_TOKEN.length || !crypto.timingSafeEqual(Buffer.from(got),Buffer.from(ADMIN_TOKEN))) return res.status(401).json({error:"admin_unauthorized"});
  next();
}
async function init(){
 await pool.query(`
 CREATE TABLE IF NOT EXISTS users(uid VARCHAR(8) PRIMARY KEY,balance NUMERIC(14,2) NOT NULL DEFAULT 0,total_deposit NUMERIC(14,2) NOT NULL DEFAULT 0,total_bet NUMERIC(14,2) NOT NULL DEFAULT 0,total_win NUMERIC(14,2) NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'active',created_at BIGINT NOT NULL,updated_at BIGINT NOT NULL);
 CREATE TABLE IF NOT EXISTS deposits(id TEXT PRIMARY KEY,uid VARCHAR(8) NOT NULL,amount NUMERIC(14,2) NOT NULL,method TEXT NOT NULL,trx_id TEXT NOT NULL UNIQUE,wallet TEXT,status TEXT NOT NULL DEFAULT 'pending',created_at BIGINT NOT NULL,decided_at BIGINT,admin_note TEXT);
 CREATE TABLE IF NOT EXISTS transactions(id BIGSERIAL PRIMARY KEY,uid VARCHAR(8) NOT NULL,type TEXT NOT NULL,amount NUMERIC(14,2) NOT NULL,balance_after NUMERIC(14,2) NOT NULL,ref TEXT,created_at BIGINT NOT NULL);
 CREATE TABLE IF NOT EXISTS user_messages(id BIGSERIAL PRIMARY KEY,uid VARCHAR(8) NOT NULL,message TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'info',created_at BIGINT NOT NULL,seen BOOLEAN NOT NULL DEFAULT FALSE);
 CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 `);
}
app.get("/health",(_,res)=>res.json({ok:true,service:"FX API"}));
app.post("/api/user/ensure",async(req,res)=>{
 try{
  const uid=String(req.body.uid||""); if(!uidOK(uid)) return res.status(400).json({error:"invalid_uid"});
  const now=Date.now();
  await pool.query("INSERT INTO users(uid,created_at,updated_at) VALUES($1,$2,$2) ON CONFLICT(uid) DO NOTHING",[uid,now]);
  const q=await pool.query("SELECT uid,balance,total_deposit,total_bet,total_win,status FROM users WHERE uid=$1",[uid]);
  res.json({ok:true,user:q.rows[0],token:sign(uid)});
 }catch(e){console.error(e);res.status(500).json({error:"server_error"});}
});
app.get("/api/user/balance",userAuth,async(req,res)=>{
 try{const q=await pool.query("SELECT uid,balance,total_deposit,total_bet,total_win,status FROM users WHERE uid=$1",[req.uid]); if(!q.rowCount)return res.status(404).json({error:"user_not_found"});res.json({ok:true,user:q.rows[0]});}
 catch(e){console.error(e);res.status(500).json({error:"server_error"});}
});
app.post("/api/game/balance",userAuth,async(req,res)=>{
 const amount=Number(req.body.amount), action=String(req.body.action||"");
 if(!money(amount)||action!=="bet")return res.status(403).json({error:"game_win_requires_server_validation"});
 const c=await pool.connect();
 try{
  await c.query("BEGIN");
  const q=await c.query("SELECT * FROM users WHERE uid=$1 FOR UPDATE",[req.uid]);
  if(!q.rowCount)throw new Error("user_not_found");
  const u=q.rows[0], delta=action==="bet"?-amount:amount, next=Number(u.balance)+delta;
  if(next<0)throw new Error("insufficient_balance");
  const now=Date.now();
  await c.query("UPDATE users SET balance=$2,total_bet=total_bet+$3,total_win=total_win+$4,updated_at=$5 WHERE uid=$1",[req.uid,next,action==="bet"?amount:0,action==="win"?amount:0,now]);
  await c.query("INSERT INTO transactions(uid,type,amount,balance_after,created_at) VALUES($1,$2,$3,$4,$5)",[req.uid,action,amount,next,now]);
  await c.query("COMMIT");res.json({ok:true,balance:next});
 }catch(e){await c.query("ROLLBACK");res.status(e.message==="insufficient_balance"?409:e.message==="user_not_found"?404:500).json({error:e.message||"server_error"});}
 finally{c.release();}
});
app.post("/api/deposit/submit",userAuth,async(req,res)=>{
 try{
  const {amount,method,trxId,wallet}=req.body; if(!money(amount)||!["bkash","nagad"].includes(method)||!String(trxId||"").trim())return res.status(400).json({error:"invalid_request"});
  const id="dp_"+crypto.createHash("sha256").update(String(method)+":"+String(trxId).trim().toUpperCase()).digest("hex").slice(0,36);
  await pool.query("INSERT INTO deposits(id,uid,amount,method,trx_id,wallet,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",[id,req.uid,amount,method,String(trxId).trim().toUpperCase(),String(wallet||""),Date.now()]);
  res.json({ok:true,id});
 }catch(e){if(e.code==="23505")return res.status(409).json({error:"trx_already_used"});console.error(e);res.status(500).json({error:"server_error"});}
});
app.get("/api/user/messages",userAuth,async(req,res)=>{
 try{const q=await pool.query("SELECT id,message,kind,created_at FROM user_messages WHERE uid=$1 AND seen=false ORDER BY id DESC LIMIT 20",[req.uid]);res.json({ok:true,messages:q.rows});}
 catch(e){res.status(500).json({error:"server_error"});}
});
app.post("/api/user/messages/seen",userAuth,async(req,res)=>{
 try{await pool.query("UPDATE user_messages SET seen=true WHERE uid=$1 AND id=ANY($2::bigint[])",[req.uid,Array.isArray(req.body.ids)?req.body.ids:[]]);res.json({ok:true});}
 catch(e){res.status(500).json({error:"server_error"});}
});
app.get("/api/admin/summary",adminAuth,async(req,res)=>{
 try{const [d,u]=await Promise.all([pool.query("SELECT status,count(*)::int AS count,COALESCE(sum(amount),0)::float AS amount FROM deposits GROUP BY status"),pool.query("SELECT count(*)::int AS users,COALESCE(sum(balance),0)::float AS balance FROM users")]);res.json({deposits:d.rows,users:u.rows[0]});}
 catch(e){res.status(500).json({error:"server_error"});}
});
app.get("/api/admin/deposits",adminAuth,async(req,res)=>{
 try{const status=["pending","accepted","rejected"].includes(req.query.status)?req.query.status:null;const q=status?await pool.query("SELECT * FROM deposits WHERE status=$1 ORDER BY created_at DESC LIMIT 500",[status]):await pool.query("SELECT * FROM deposits ORDER BY created_at DESC LIMIT 500");res.json({items:q.rows});}
 catch(e){res.status(500).json({error:"server_error"});}
});
app.post("/api/admin/deposits/:id/decision",adminAuth,async(req,res)=>{
 const decision=String(req.body.decision||"");if(!["accept","reject"].includes(decision))return res.status(400).json({error:"invalid_decision"});
 const c=await pool.connect();
 try{
  await c.query("BEGIN");
  const q=await c.query("SELECT * FROM deposits WHERE id=$1 FOR UPDATE",[req.params.id]);if(!q.rowCount)throw new Error("not_found");
  const d=q.rows[0];if(d.status!=="pending")throw new Error("already_decided");
  const now=Date.now();let balance=null;
  if(decision==="accept"){
   const uq=await c.query("SELECT * FROM users WHERE uid=$1 FOR UPDATE",[d.uid]);if(!uq.rowCount)throw new Error("user_not_found");
   balance=Number(uq.rows[0].balance)+Number(d.amount);
   await c.query("UPDATE users SET balance=$2,total_deposit=total_deposit+$3,updated_at=$4 WHERE uid=$1",[d.uid,balance,d.amount,now]);
   await c.query("INSERT INTO transactions(uid,type,amount,balance_after,ref,created_at) VALUES($1,'deposit',$2,$3,$4,$5)",[d.uid,d.amount,balance,d.id,now]);
  }
  await c.query("UPDATE deposits SET status=$2,decided_at=$3 WHERE id=$1",[d.id,decision==="accept"?"accepted":"rejected",now]);
  const msg=decision==="accept"?`আপনার ৳${Number(d.amount).toFixed(2)} ডিপোজিট গ্রহণ করা হয়েছে। নতুন ব্যালেন্স ৳${Number(balance).toFixed(2)}।`:`আপনার ৳${Number(d.amount).toFixed(2)} ডিপোজিট রিকোয়েস্ট বাতিল করা হয়েছে। প্রয়োজনে Admin-এর সঙ্গে যোগাযোগ করুন।`;
  await c.query("INSERT INTO user_messages(uid,message,kind,created_at) VALUES($1,$2,$3,$4)",[d.uid,msg,decision==="accept"?"success":"warning",now]);
  await c.query("COMMIT");res.json({ok:true,status:decision==="accept"?"accepted":"rejected",uid:d.uid,balance});
 }catch(e){await c.query("ROLLBACK");res.status(e.message==="not_found"?404:e.message==="already_decided"?409:500).json({error:e.message||"server_error"});}
 finally{c.release();}
});
app.post("/api/admin/balance",adminAuth,async(req,res)=>{
 const uid=String(req.body.uid||""),amount=Number(req.body.amount),action=String(req.body.action||"");
 if(!uidOK(uid)||!money(amount)||!["add","subtract"].includes(action))return res.status(400).json({error:"invalid_request"});
 const c=await pool.connect();try{
  await c.query("BEGIN");const q=await c.query("SELECT * FROM users WHERE uid=$1 FOR UPDATE",[uid]);if(!q.rowCount)throw new Error("user_not_found");
  const next=Number(q.rows[0].balance)+(action==="add"?amount:-amount);if(next<0)throw new Error("insufficient_balance");
  const now=Date.now();await c.query("UPDATE users SET balance=$2,updated_at=$3 WHERE uid=$1",[uid,next,now]);
  await c.query("INSERT INTO transactions(uid,type,amount,balance_after,created_at) VALUES($1,$2,$3,$4,$5)",[uid,"admin_"+action,amount,next,now]);
  await c.query("COMMIT");res.json({ok:true,balance:next});
 }catch(e){await c.query("ROLLBACK");res.status(e.message==="user_not_found"?404:e.message==="insufficient_balance"?409:500).json({error:e.message||"server_error"});}finally{c.release();}
});
app.post("/api/admin/message",adminAuth,async(req,res)=>{
 const uid=String(req.body.uid||""),message=String(req.body.message||"").trim(),kind=["info","success","warning","error"].includes(req.body.kind)?req.body.kind:"info";
 if(!uidOK(uid)||!message||message.length>500)return res.status(400).json({error:"invalid_request"});
 try{await pool.query("INSERT INTO user_messages(uid,message,kind,created_at) VALUES($1,$2,$3,$4)",[uid,message,kind,Date.now()]);res.json({ok:true});}
 catch(e){res.status(500).json({error:"server_error"});}
});
app.get("/api/admin/wallets",async(req,res)=>{
 try{const q=await pool.query("SELECT key,value FROM settings WHERE key IN ('bkash','nagad')");const wallets={};q.rows.forEach(x=>wallets[x.key]=x.value);res.json({wallets});}
 catch(e){res.json({wallets:{}});}
});
app.put("/api/admin/wallets",adminAuth,async(req,res)=>{
 try{for(const k of ["bkash","nagad"])if(req.body[k]!=null)await pool.query("INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[k,String(req.body[k]).slice(0,40)]);res.json({ok:true});}
 catch(e){res.status(500).json({error:"server_error"});}
});
app.get("/admin",(req,res)=>res.sendFile(path.join(__dirname,"admin.html")));
init().then(()=>app.listen(PORT,()=>console.log("FX API listening on "+PORT))).catch(e=>{console.error(e);process.exit(1);});
