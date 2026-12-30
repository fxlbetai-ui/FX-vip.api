'use strict';

const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '256kb' }));

const PORT = process.env.PORT || 10000;
const DB_URL = process.env.FIREBASE_DATABASE_URL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();

if (!DB_URL) throw new Error('Missing FIREBASE_DATABASE_URL');
if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) throw new Error('Missing FIREBASE_SERVICE_ACCOUNT_JSON');
if (!ADMIN_PASSWORD) throw new Error('Missing ADMIN_PASSWORD');

let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
} catch {
  throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON');
}

// Prevent the API from silently connecting to a different Firebase project.
const EXPECTED_DB_URL = 'https://asraful-c4af7-default-rtdb.firebaseio.com';
if (String(DB_URL).replace(/\/+$/, '') !== EXPECTED_DB_URL) {
  throw new Error(`FIREBASE_DATABASE_URL must be ${EXPECTED_DB_URL}`);
}
if (serviceAccount.project_id !== 'asraful-c4af7') {
  throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON belongs to a different Firebase project');
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: EXPECTED_DB_URL
});
const db = admin.database();

app.use((req, res, next) => {
  // This API uses Bearer tokens, not cookie credentials; wildcard origin is
  // valid and avoids a stale ADMIN_ORIGIN setting breaking browser preflight.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function safeUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128 &&
    !/[.#$[\]/]/.test(uid);
}
function safeText(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const expiry = sessions.get(token);
  if (!token || !expiry || expiry < Date.now()) {
    sessions.delete(token);
    return res.status(401).json({ ok: false, error: 'Session expired. Please login again.' });
  }
  next();
}
function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
}
async function notify(uid, id, payload) {
  await db.ref(`notifications/${uid}/${id}`).set({
    title: safeText(payload.title, 100) || 'Account update',
    message: safeText(payload.message, 1000),
    type: safeText(payload.type, 40) || 'admin',
    amount: Number(payload.amount) || 0,
    requestId: safeText(payload.requestId, 150),
    read: false,
    createdAt: Date.now()
  });
}
function requestEntries(snapshot) {
  const root = snapshot.val() || {};
  const rows = [];
  for (const [topKey, value] of Object.entries(root)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    // Flat format: depositRequests/{requestId}
    if (value.uid || value.amount !== undefined || value.status) {
      rows.push({ path: `depositRequests/${topKey}`, requestId: value.requestId || value.id || topKey,
        uid: value.uid || '', request: value });
      continue;
    }
    // Nested format: depositRequests/{uid}/{requestId}
    for (const [childKey, child] of Object.entries(value)) {
      if (!child || typeof child !== 'object' || Array.isArray(child)) continue;
      rows.push({ path: `depositRequests/${topKey}/${childKey}`,
        requestId: child.requestId || child.id || childKey,
        uid: child.uid || topKey, request: child });
    }
  }
  return rows;
}
function normalizedStatus(status) {
  return String(status || '').trim().toLowerCase();
}
async function processApprovedRequest(path, requestId, request) {
  const uid = request.uid;
  const amount = Number(request.amount);
  if (!safeUid(uid) || !Number.isFinite(amount) || amount <= 0) {
    throw new Error('Deposit request has invalid UID or amount');
  }

  const userRef = db.ref(`users/${uid}`);
  let newlyCredited = false;
  const tx = await userRef.transaction(user => {
    user = user || {};
    user.processedDeposits = user.processedDeposits || {};
    if (user.processedDeposits[requestId]) return user;
    const current = Number(user.balance || 0);
    user.balance = current + amount;
    user.total_deposit = Number(user.total_deposit || 0) + amount;
    user.processedDeposits[requestId] = true;
    newlyCredited = true;
    return user;
  });

  if (!tx.committed) throw new Error('Could not update user balance');
  const record = {
    id: requestId, requestId, uid, amount,
    method: safeText(request.method, 40),
    phone: safeText(request.phone, 50),
    trxId: safeText(request.trxId, 100),
    status: 'approved',
    type: 'deposit',
    createdAt: Number(request.createdAt) || Date.now(),
    reviewedAt: Date.now()
  };
  await db.ref(`transactions/${uid}/deposits/${requestId}`).set(record);
  await db.ref(`transactions/${uid}/${requestId}`).set(record);
  await db.ref(path).update({ status: 'approved', creditStatus: 'credited', reviewedAt: Date.now() });
  if (newlyCredited) {
    await notify(uid, `deposit_approved_${requestId}`, {
      title: 'Deposit Approved',
      message: `আপনার ${amount} টাকা ডিপোজিট সফলভাবে Approved হয়েছে।`,
      type: 'deposit_approved', amount, requestId
    });
  }
  return { credited: newlyCredited, amount, uid };
}
async function processRejectedRequest(path, requestId, request) {
  const uid = request.uid;
  if (!safeUid(uid)) throw new Error('Deposit request has invalid UID');
  await db.ref(path).update({ status: 'rejected', creditStatus: 'not_credited', reviewedAt: Date.now() });
  await notify(uid, `deposit_rejected_${requestId}`, {
    title: 'Deposit Rejected',
    message: `আপনার ${Number(request.amount) || 0} টাকা ডিপোজিট রিকোয়েস্টটি Reject করা হয়েছে।`,
    type: 'deposit_rejected', amount: Number(request.amount) || 0, requestId
  });
  return { rejected: true, uid };
}

// Health check
app.get('/', (_req, res) => res.json({ ok: true, service: 'Firebase deposit approval worker + admin API', database: 'connected', version: '4.0.0' }));

// Admin login
app.post('/admin/login', (req, res) => {
  const supplied = typeof req.body.password === 'string' ? req.body.password : '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(ADMIN_PASSWORD);
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!valid) return res.status(401).json({ ok: false, error: 'ভুল Admin Password' });
  const token = crypto.createHmac('sha256', SESSION_SECRET)
    .update(crypto.randomBytes(32).toString('hex') + Date.now()).digest('hex');
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  res.json({ ok: true, token, expiresIn: SESSION_TTL_MS });
});
app.post('/admin/logout', auth, (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  sessions.delete(token);
  res.json({ ok: true });
});

app.get('/admin/deposits', auth, async (_req, res) => {
  try {
    const snap = await db.ref('depositRequests').once('value');
    const rows = requestEntries(snap).map(x => ({
      path: x.path, requestId: x.requestId, uid: x.uid,
      amount: Number(x.request.amount) || 0,
      method: x.request.method || '', phone: x.request.phone || '',
      trxId: x.request.trxId || '', status: x.request.status || 'pending',
      createdAt: Number(x.request.createdAt) || 0
    })).sort((a,b) => b.createdAt - a.createdAt);
    res.json({ ok: true, deposits: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/admin/deposits/review', auth, async (req, res) => {
  try {
    const path = safeText(req.body.path, 400);
    const decision = safeText(req.body.decision, 20).toLowerCase();
    if (!path.startsWith('depositRequests/') || path.split('/').length < 2 ||
        path.split('/').length > 3 || path.split('/').some(p => !p || /[.#$[\]]/.test(p))) {
      return res.status(400).json({ ok: false, error: 'Invalid deposit path' });
    }
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ ok: false, error: 'Invalid decision' });
    }
    const ref = db.ref(path);
    const snap = await ref.once('value');
    if (!snap.exists()) return res.status(404).json({ ok: false, error: 'Deposit not found' });
    const request = snap.val();
    const requestId = request.requestId || request.id || path.split('/').pop();
    const uid = request.uid || (path.split('/').length === 3 ? path.split('/')[1] : '');
    request.uid = uid;
    const status = normalizedStatus(request.status);
    if (['approved', 'approve', 'approver', 'rejected', 'reject'].includes(status) &&
        request.creditStatus) {
      return res.status(409).json({ ok: false, error: 'এই Deposit আগেই Review করা হয়েছে' });
    }
    if (decision === 'approve') {
      const result = await processApprovedRequest(path, requestId, request);
      return res.json({ ok: true, message: 'Deposit approved', result });
    }
    const result = await processRejectedRequest(path, requestId, request);
    return res.json({ ok: true, message: 'Deposit rejected', result });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});


// Wallet number management (stored as strings to preserve leading zeroes).
app.get('/admin/wallets', auth, async (_req, res) => {
  try {
    const snap = await db.ref('wallets').once('value');
    const wallets = snap.val() || {};
    res.json({ ok: true, bkash: String(wallets.bkash || ''), nagad: String(wallets.nagad || '') });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/admin/wallets', auth, async (req, res) => {
  try {
    const bkash = safeText(req.body.bkash, 20);
    const nagad = safeText(req.body.nagad, 20);
    if (!/^01\d{9}$/.test(bkash) || !/^01\d{9}$/.test(nagad)) {
      return res.status(400).json({ ok: false, error: 'bKash ও Nagad-এর সঠিক ১১ ডিজিটের নম্বর দিন' });
    }
    await db.ref('wallets').update({ bkash, nagad, updatedAt: Date.now(), updatedBy: 'admin' });
    res.json({ ok: true, bkash, nagad });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// New users are determined from common registration timestamp fields.
// Active means online/isOnline OR lastSeen/lastActiveAt within the last 5 minutes.
app.get('/admin/users/overview', auth, async (_req, res) => {
  try {
    const now = Date.now();
    const cutoff = now - 60 * 60 * 1000;
    const activeCutoff = now - 5 * 60 * 1000;
    const snap = await db.ref('users').once('value');
    const root = snap.val() || {};
    const newUsers = [];
    const activeUsers = [];
    const asMillis = value => {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e12 ? n * 1000 : n;
    };
    for (const [uid, raw] of Object.entries(root)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const createdAt = asMillis(raw.createdAt ?? raw.created_at ?? raw.joinedAt ??
        raw.registeredAt ?? raw.created_at_ms ?? raw.timestamp);
      const lastActiveAt = asMillis(raw.lastActiveAt ?? raw.lastSeen ??
        raw.last_seen ?? raw.lastLoginAt);
      const user = {
        uid, name: safeText(raw.name || raw.username || raw.fullName || '', 100),
        createdAt, lastActiveAt
      };
      if (createdAt >= cutoff && createdAt <= now) newUsers.push(user);
      const onlineFlag = raw.isOnline === true || raw.online === true || String(raw.status || '').toLowerCase() === 'online';
      if (onlineFlag || lastActiveAt >= activeCutoff) activeUsers.push(user);
    }
    newUsers.sort((a,b) => b.createdAt - a.createdAt);
    activeUsers.sort((a,b) => b.lastActiveAt - a.lastActiveAt);
    res.json({ ok: true, generatedAt: now, windowStart: cutoff, newUsers, activeUsers });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/admin/users/:uid', auth, async (req, res) => {
  try {
    const uid = req.params.uid;
    if (!safeUid(uid)) return res.status(400).json({ ok: false, error: 'Invalid UID' });
    const snap = await db.ref(`users/${uid}`).once('value');
    if (!snap.exists()) return res.status(404).json({ ok: false, error: 'User not found' });
    const user = snap.val() || {};
    res.json({ ok: true, uid, balance: Number(user.balance) || 0, name: user.name || user.username || '', status: user.status || 'ACTIVE' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/admin/users/:uid/balance', auth, async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    const amount = Number(req.body.amount);
    const mode = safeText(req.body.mode, 10).toLowerCase();
    if (!safeUid(uid)) return res.status(400).json({ ok: false, error: 'Invalid UID' });
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !['add', 'deduct'].includes(mode)) {
      return res.status(400).json({ ok: false, error: 'সঠিক Amount এবং Action দিন' });
    }

    // Game HTML reads/writes appdata/users (array of user objects with id=UID).
    // Admin panel reads users/{uid}. Keep both records synchronized atomically per node.
    const appUsersRef = db.ref('appdata/users');
    let gameBalance = null;
    let gameUserFound = false;
    let gameFailure = null;
    const gameTx = await appUsersRef.transaction(raw => {
      if (!raw) { gameFailure = 'game_users_missing'; return; }
      const arr = Array.isArray(raw) ? raw.slice() : (typeof raw === 'object' ? Object.values(raw) : null);
      if (!arr) { gameFailure = 'invalid_game_users'; return; }
      const idx = arr.findIndex(u => u && String(u.id ?? u.uid ?? '') === uid);
      if (idx < 0) { gameFailure = 'game_user_not_found'; return; }
      const user = { ...arr[idx] };
      const old = Number(user.balance ?? 0);
      if (!Number.isFinite(old) || old < 0) { gameFailure = 'invalid_game_balance'; return; }
      const next = mode === 'add' ? old + amount : old - amount;
      if (!Number.isFinite(next) || next < 0) { gameFailure = 'insufficient_balance'; return; }
      user.balance = Number(next.toFixed(2));
      user._mtime = Date.now();
      arr[idx] = user;
      gameBalance = user.balance;
      gameUserFound = true;
      gameFailure = null;
      return arr;
    }, undefined, false);

    if (!gameTx.committed || !gameUserFound) {
      const message = gameFailure === 'insufficient_balance' ? 'পর্যাপ্ত Balance নেই' :
        gameFailure === 'game_user_not_found' ? `appdata/users-এ UID ${uid} পাওয়া যায়নি` :
        'গেমের appdata/users রেকর্ড আপডেট হয়নি';
      return res.status(gameFailure === 'insufficient_balance' ? 400 : 409).json({ ok: false, error: message, reason: gameFailure || 'game_transaction_not_committed' });
    }

    // Keep the admin-panel record aligned with the game record.
    let rootBalance = null;
    let rootFailure = null;
    const rootTx = await db.ref(`users/${uid}`).transaction(user => {
      if (!user || typeof user !== 'object' || Array.isArray(user)) { rootFailure = 'root_user_missing'; return; }
      const old = Number(user.balance ?? 0);
      if (!Number.isFinite(old) || old < 0) { rootFailure = 'invalid_root_balance'; return; }
      const next = mode === 'add' ? old + amount : old - amount;
      if (!Number.isFinite(next) || next < 0) { rootFailure = 'insufficient_balance'; return; }
      user.balance = Number(next.toFixed(2));
      user.lastAdjusted = Date.now();
      rootBalance = user.balance;
      rootFailure = null;
      return user;
    }, undefined, false);

    if (!rootTx.committed) {
      // Roll back the game balance if admin-side root user record could not be committed.
      await appUsersRef.transaction(raw => {
        const arr = Array.isArray(raw) ? raw.slice() : (raw && typeof raw === 'object' ? Object.values(raw) : null);
        if (!arr) return;
        const idx = arr.findIndex(u => u && String(u.id ?? u.uid ?? '') === uid);
        if (idx < 0) return;
        const u = { ...arr[idx] };
        u.balance = Number((gameBalance - (mode === 'add' ? amount : -amount)).toFixed(2));
        u._mtime = Date.now(); arr[idx] = u; return arr;
      }, undefined, false);
      return res.status(409).json({ ok: false, error: 'Admin Firebase users রেকর্ড আপডেট হয়নি; গেম ব্যালেন্স rollback করা হয়েছে', reason: rootFailure || 'root_transaction_not_committed' });
    }

    const newBalance = rootBalance;
    const id = makeId('adjust');
    await db.ref(`balanceAdjustments/${uid}/${id}`).set({
      id, uid, mode, amount, balanceAfter: newBalance, source: 'admin', createdAt: Date.now()
    });
    await notify(uid, id, {
      title: mode === 'add' ? 'Balance Added' : 'Balance Deducted',
      message: mode === 'add' ? `${amount} টাকা আপনার Balance-এ যোগ করা হয়েছে।` : `${amount} টাকা আপনার Balance থেকে কাটা হয়েছে।`,
      type: `balance_${mode}`, amount
    });
    return res.json({ ok: true, uid, balance: newBalance, gameBalance, message: 'Balance সফলভাবে আপডেট হয়েছে' });
  } catch (e) {
    console.error('Manual balance update failed:', e);
    return res.status(500).json({ ok: false, error: 'Balance update failed: ' + (e && e.message ? e.message : 'Unknown error') });
  }
});

app.post('/admin/messages', auth, async (req, res) => {
  try {
    const uid = safeText(req.body.uid, 128);
    const title = safeText(req.body.title, 100) || 'Admin Message';
    const message = safeText(req.body.message, 1000);
    if (!safeUid(uid) || !message) return res.status(400).json({ ok: false, error: 'সঠিক UID এবং Message দিন' });
    const userSnap = await db.ref(`users/${uid}`).once('value');
    if (!userSnap.exists()) return res.status(404).json({ ok: false, error: 'User not found' });
    const id = makeId('admin');
    const notificationPath = `notifications/${uid}/${id}`;
    await notify(uid, id, { title, message, type: 'admin_message' });
    await db.ref(`adminMessages/${uid}/${id}`).set({ id, uid, title, message, status: 'sent', notificationPath, createdAt: Date.now() });
    res.json({ ok: true, message: 'Message sent to user notifications', id, uid, notificationPath });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Worker: supports both flat and nested depositRequests structures.
async function scanDeposits() {
  try {
    const snap = await db.ref('depositRequests').once('value');
    for (const item of requestEntries(snap)) {
      const status = normalizedStatus(item.request.status);
      const request = { ...item.request, uid: item.request.uid || item.uid };
      if (['approved', 'approve', 'approver'].includes(status) && request.creditStatus !== 'credited') {
        try { await processApprovedRequest(item.path, item.requestId, request); }
        catch (e) { console.error('Approve processing failed:', item.path, e.message); }
      } else if (['rejected', 'reject'].includes(status) && request.creditStatus !== 'not_credited') {
        try { await processRejectedRequest(item.path, item.requestId, request); }
        catch (e) { console.error('Reject processing failed:', item.path, e.message); }
      }
    }
  } catch (e) { console.error('Deposit scan failed:', e.message); }
}
const interval = Math.max(5000, Number(process.env.POLL_INTERVAL_MS) || 15000);
setInterval(scanDeposits, interval);
scanDeposits();

app.listen(PORT, () => console.log(`Admin worker listening on ${PORT}`));
