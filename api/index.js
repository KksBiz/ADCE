const { createClient } = require('@supabase/supabase-js');
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const anon = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
const send = (res, code, body) => res.status(code).json(body);
const missing = (b, keys) => keys.filter(k => b[k] === undefined || b[k] === '');
const isAdmin = req => !!process.env.ADMIN_KEY && (req.headers['x-admin-key'] === process.env.ADMIN_KEY || !!adminTok(req));
async function authed(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  const { data } = await sb.auth.getUser(t);
  return data && data.user ? data.user : null;
}
async function balances(uid) {
  const { data } = await sb.from('balances').select('*').eq('user_id', uid).maybeSingle();
  return data || { deposit_balance: 0, earnings_balance: 0 };
}
const crypto = require('crypto');
const b64u = b => Buffer.from(b).toString('base64url');
const sig = d => crypto.createHmac('sha256', process.env.ADMIN_KEY || 'unset').update(d).digest('base64url');
const signToken = o => { const d = b64u(JSON.stringify(o)); return d + '.' + sig(d); };
const readToken = t => { try { const [d, g] = String(t || '').split('.'); if (!d || !g || sig(d) !== g) return null; const o = JSON.parse(Buffer.from(d, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch (e) { return null; } };
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const adminTok = req => readToken(req.headers['x-admin-token']);
const actorOf = req => { const t = adminTok(req); return t ? 'admin:' + t.email : 'admin:key'; };
async function audit(actor, action, detail) { try { await sb.from('audit_log').insert({ actor, action, detail: detail || null }); } catch (e) {} }
const BOT_FEE = 25;

// Auto bot: submits open tasks for a bot user, following the current crowd majority (confidence 70)
async function runBot(uid) {
  const { data: u } = await sb.from('users').select('auto_bot,bot_enabled').eq('id', uid).single();
  if (!u || !u.auto_bot || !u.bot_enabled) return 0;
  const { data: act } = await sb.from('cycles').select('id').eq('user_id', uid).eq('status', 'active').limit(1);
  if (!act || !act.length) return 0;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const [{ count }, lim, { data: done }] = await Promise.all([
    sb.from('decisions').select('id', { count: 'exact', head: true }).eq('user_id', uid).gte('submitted_at', today.toISOString()),
    sb.rpc('daily_limit', { p_user: uid }), sb.from('decisions').select('task_id').eq('user_id', uid)]);
  let left = (lim.data || 0) - (count || 0); if (left <= 0) return 0;
  const ids = (done || []).map(d => d.task_id);
  let q = sb.from('decision_tasks').select('id,options').or('closes_at.is.null,closes_at.gt.' + new Date().toISOString()).limit(left);
  if (ids.length) q = q.not('id', 'in', '(' + ids.join(',') + ')');
  const { data: tasks } = await q; let n = 0;
  for (const t of tasks || []) {
    if (left <= 0) break;
    const { data: ds } = await sb.from('decisions').select('answer').eq('task_id', t.id).limit(2000);
    const c = {}; (ds || []).forEach(d => { c[d.answer] = (c[d.answer] || 0) + 1; });
    const top = Object.keys(c).sort((a, b) => c[b] - c[a])[0];
    const nOpt = Array.isArray(t.options) ? t.options.length : 2;
    const ans = top !== undefined ? Number(top) : Math.floor(Math.random() * Math.max(1, nOpt));
    const { error } = await sb.from('decisions').insert({ task_id: t.id, user_id: uid, answer: ans, confidence: 70, by_bot: true });
    if (!error) { n++; left--; }
  }
  return n;
}
async function runBotAll() { const { data } = await sb.from('users').select('id').eq('auto_bot', true).eq('bot_enabled', true).limit(500); let n = 0; for (const u of data || []) n += await runBot(u.id).catch(() => 0); return n; }
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
const checkPw = (pw, h) => { const [salt, hx] = String(h).split(':'); return !!salt && safeEq(crypto.scryptSync(String(pw), salt, 32).toString('hex'), hx); };
const R = {};

R['GET health'] = async (req, res) => {
  const t = await sb.from('capacity_tiers').select('*', { count: 'exact', head: true });
  const l = await sb.from('referral_levels').select('*', { count: 'exact', head: true });
  return send(res, t.error || l.error ? 500 : 200, { ok: !t.error && !l.error, capacity_tiers: t.count, referral_levels: l.count, admin_key_set: !!process.env.ADMIN_KEY, error: (t.error || l.error || {}).message });
};

// ── USER ROUTES ────────────────────────────────────────────────────────
R['POST register'] = async (req, res, b) => {
  const m = missing(b, ['email', 'password', 'name']); if (m.length) return send(res, 400, { error: 'missing: ' + m.join(',') });
  if (String(b.password).length < 6) return send(res, 400, { error: 'password min 6' });
  const cc = String(b.country_code || '').trim(), ph = String(b.phone || '').replace(/[\s-]/g, '');
  if (!/^\+\d{1,4}$/.test(cc) || !/^\d{6,14}$/.test(ph)) return send(res, 400, { error: 'Enter a valid country code and mobile number' });
  const { data: dupPhone } = await sb.from('users').select('id').eq('country_code', cc).eq('phone', ph).maybeSingle();
  if (dupPhone) return send(res, 400, { error: 'This mobile number is already registered' });
  let parent = null;
  if (b.ref) { const { data } = await sb.from('users').select('id').eq('ref_code', String(b.ref).trim().toUpperCase()).maybeSingle(); if (!data) return send(res, 400, { error: 'Invalid referral code' }); parent = data.id; }
  const { data: cu, error: e1 } = await sb.auth.admin.createUser({ email: b.email, password: b.password, email_confirm: true });
  if (e1) return send(res, 400, { error: e1.message });
  const { error: e2 } = await sb.from('users').insert({ id: cu.user.id, email: String(b.email).toLowerCase(), name: b.name, referred_by: parent, phone: ph, country_code: cc });
  if (e2) { await sb.auth.admin.deleteUser(cu.user.id); return send(res, 400, { error: e2.message }); }
  const { data: pu } = await sb.from('users').select('public_id,ref_code').eq('id', cu.user.id).single();
  audit('user:' + String(b.email).toLowerCase(), 'user.register', { referred: !!parent });
  return send(res, 200, { ok: true, user_id: pu ? pu.public_id : null, ref_code: pu ? pu.ref_code : null });
};
R['POST referrer'] = async (req, res, b) => {
  const code = String(b.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,12}$/.test(code)) return send(res, 200, { valid: false });
  const { data } = await sb.from('users').select('name').eq('ref_code', code).maybeSingle();
  return send(res, 200, data ? { valid: true, name: data.name } : { valid: false });
};
R['POST login'] = async (req, res, b) => {
  const { data, error } = await anon().auth.signInWithPassword({ email: b.email, password: b.password });
  if (error) return send(res, 401, { error: 'Incorrect email or password' });
  return send(res, 200, { token: data.session.access_token, refresh: data.session.refresh_token });
};
R['GET me'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  await runBot(u.id).catch(() => 0);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const [prof, bal, cyc, cnt, lim, botRows] = await Promise.all([
    sb.from('users').select('public_id,name,email,phone,country_code,ref_code,auto_bot,bot_enabled,created_at,activated_at').eq('id', u.id).single(), balances(u.id),
    sb.from('cycles').select('*').eq('user_id', u.id).order('created_at', { ascending: false }),
    sb.from('decisions').select('id', { count: 'exact', head: true }).eq('user_id', u.id).gte('submitted_at', today.toISOString()),
    sb.rpc('daily_limit', { p_user: u.id }),
    sb.from('decisions').select('submitted_at').eq('user_id', u.id).eq('by_bot', true).order('submitted_at', { ascending: false }).limit(200)]);
  const br = botRows.data || [], botToday = br.filter(r => new Date(r.submitted_at) >= today).length;
  return send(res, 200, { user: prof.data, balances: bal, cycles: cyc.data, decisions_today: cnt.count || 0, daily_limit: lim.data || 0, bot: { owned: !!(prof.data && prof.data.auto_bot), enabled: !!(prof.data && prof.data.bot_enabled), today: botToday, total: br.length, last: br.slice(0, 6).map(r => r.submitted_at) } });
};
R['GET tasks'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const { data: done } = await sb.from('decisions').select('task_id').eq('user_id', u.id);
  const ids = (done || []).map(d => d.task_id);
  let q = sb.from('decision_tasks').select('id,question,options,value_per_decision,closes_at')
    .or('closes_at.is.null,closes_at.gt.' + new Date().toISOString());
  if (ids.length) q = q.not('id', 'in', '(' + ids.join(',') + ')');
  const { data } = await q; return send(res, 200, { tasks: data || [] });
};
R['POST decide'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const conf = Number(b.confidence), ans = Number(b.answer);
  if (!b.task_id || !Number.isInteger(ans) || !(conf >= 0 && conf <= 100)) return send(res, 400, { error: 'task_id, answer and confidence (0-100) are required' });
  const { data: act } = await sb.from('cycles').select('id').eq('user_id', u.id).eq('status', 'active').limit(1);
  if (!act || !act.length) return send(res, 400, { error: 'Start a cycle first' });
  const { data: t } = await sb.from('decision_tasks').select('closes_at').eq('id', b.task_id).maybeSingle();
  if (!t || (t.closes_at && new Date(t.closes_at) <= new Date())) return send(res, 400, { error: 'This task is closed' });
  const { error } = await sb.from('decisions').insert({ task_id: b.task_id, user_id: u.id, answer: ans, confidence: conf });
  if (error) return send(res, 400, { error: error.message });
  return send(res, 200, { ok: true, note: 'Rewards are paid after the task is closed and scored' });
};
R['POST cycle'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const principal = Number(b.principal), lock = b.lock_days ? Number(b.lock_days) : null;
  if (!(principal >= 5 && principal <= 5000)) return send(res, 400, { error: 'principal must be between $5 and $5000' });
  if (lock && ![7, 15, 30, 60].includes(lock)) return send(res, 400, { error: 'lock must be 7, 15, 30 or 60 days' });
  const bal = await balances(u.id);
  const { data: act } = await sb.from('cycles').select('principal').eq('user_id', u.id).eq('status', 'active');
  const committed = (act || []).reduce((s, c) => s + Number(c.principal), 0);
  if (principal > Number(bal.deposit_balance) - committed) return send(res, 400, { error: 'Insufficient deposit balance' });
  const bonus = lock ? (await sb.rpc('lock_bonus', { d: lock })).data : 0;
  const { data, error } = await sb.from('cycles').insert({ user_id: u.id, principal, lock_days: lock, lock_bonus_pct: bonus || 0,
    lock_until: lock ? new Date(Date.now() + lock * 864e5).toISOString() : null }).select().single();
  if (error) return send(res, 400, { error: error.message });
  audit('user:' + u.email, 'package.activate', { principal, lock_days: lock });
  return send(res, 200, { cycle: data });
};
R['POST withdraw'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const amount = Number(b.amount), address = String(b.address || '').trim();
  if (!['deposit', 'earnings'].includes(b.wallet) || !(amount >= 5)) return send(res, 400, { error: 'wallet (deposit or earnings) and amount >= 5 are required' });
  if (address.length < 10) return send(res, 400, { error: 'A valid wallet address is required' });
  const { error } = await sb.from('ledger').insert({ user_id: u.id, kind: b.wallet === 'deposit' ? 'deposit_withdrawal' : 'earnings_withdrawal', amount: -amount, note: 'payout pending' });
  if (error) return send(res, 400, { error: error.message });
  await sb.from('withdrawal_requests').insert({ user_id: u.id, wallet: b.wallet, amount, address });
  audit('user:' + u.email, 'withdrawal.request', { amount, wallet: b.wallet });
  return send(res, 200, { ok: true, note: 'Withdrawal request recorded; the admin will send the payout' });
};
R['POST change-password'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  if (String(b.new_password || '').length < 6) return send(res, 400, { error: 'New password must be at least 6 characters' });
  const { error: e1 } = await anon().auth.signInWithPassword({ email: u.email, password: String(b.old_password || '') });
  if (e1) return send(res, 400, { error: 'Current password is incorrect' });
  const { error } = await sb.auth.admin.updateUserById(u.id, { password: String(b.new_password) });
  return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true });
};
R['POST bot/purchase'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const { data: pr } = await sb.from('users').select('auto_bot').eq('id', u.id).single();
  if (pr && pr.auto_bot) return send(res, 400, { error: 'Auto Decision Bot is already active' });
  const bal = await balances(u.id);
  const { data: act } = await sb.from('cycles').select('principal').eq('user_id', u.id).eq('status', 'active');
  const committed = (act || []).reduce((s, c) => s + Number(c.principal), 0);
  if (Number(bal.deposit_balance) - committed < BOT_FEE) return send(res, 400, { error: 'You need $' + BOT_FEE + ' of free deposit balance (not in an active package) to buy the bot' });
  const { error } = await sb.from('ledger').insert({ user_id: u.id, kind: 'bot_fee', amount: -BOT_FEE, note: 'Auto Decision Bot' });
  if (error) return send(res, 400, { error: error.message });
  await sb.from('users').update({ auto_bot: true, bot_enabled: true }).eq('id', u.id);
  audit('user:' + u.email, 'bot.purchase', { fee: BOT_FEE });
  const n = await runBot(u.id).catch(() => 0);
  return send(res, 200, { ok: true, submitted: n });
};
R['POST bot/toggle'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  await sb.from('users').update({ bot_enabled: !!b.enabled }).eq('id', u.id).eq('auto_bot', true);
  if (b.enabled) await runBot(u.id).catch(() => 0);
  return send(res, 200, { ok: true });
};
R['GET config'] = async (req, res) => {
  const { data } = await sb.from('app_settings').select('key,value').in('key', ['deposit_address', 'deposit_network']);
  const o = {}; (data || []).forEach(r => { o[r.key] = r.value; });
  return send(res, 200, { deposit_address: o.deposit_address || '', deposit_network: o.deposit_network || 'USDT (TRC20)' });
};
R['POST deposit-request'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const amount = Number(b.amount), tx = String(b.tx_hash || '').trim();
  if (!(amount >= 5 && amount <= 5000) || tx.length < 8) return send(res, 400, { error: 'amount (5-5000) and a transaction hash are required' });
  const { error } = await sb.from('deposit_requests').insert({ user_id: u.id, amount, tx_hash: tx });
  if (error) return send(res, 400, { error: /duplicate/.test(error.message) ? 'This transaction hash was already submitted' : error.message });
  audit('user:' + u.email, 'deposit.request', { amount, tx });
  return send(res, 200, { ok: true, note: 'Deposit submitted. It is credited after the admin verifies the transaction' });
};
R['GET history'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const [l, d, w, c] = await Promise.all([
    sb.from('ledger').select('kind,amount,note,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(100),
    sb.from('deposit_requests').select('amount,status,tx_hash,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50),
    sb.from('withdrawal_requests').select('amount,status,wallet,address,tx_hash,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50),
    sb.from('cycles').select('principal,lock_days,status,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50)]);
  return send(res, 200, { ledger: l.data || [], deposits: d.data || [], withdrawals: w.data || [], packages: c.data || [] });
};
R['GET team'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const { data: tree } = await sb.from('referral_tree').select('descendant,level').eq('ancestor', u.id).limit(5000);
  const ids = (tree || []).map(t => t.descendant), lvOf = {}; (tree || []).forEach(t => { lvOf[t.descendant] = t.level; });
  const info = {}, act = new Set();
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150);
    const [us, cs] = await Promise.all([sb.from('users').select('id,public_id,name,email,phone,country_code,created_at,activated_at').in('id', part), sb.from('cycles').select('user_id').eq('status', 'active').in('user_id', part)]);
    (us.data || []).forEach(x => { info[x.id] = x; }); (cs.data || []).forEach(x => act.add(x.user_id));
  }
  const levels = {}, direct = [];
  ids.forEach(id => { const x = info[id]; if (!x) return; const L = lvOf[id], o = levels[L] || (levels[L] = { members: 0, active: 0, list: [] });
    o.members++; if (act.has(id)) o.active++;
    o.list.push({ name: x.name, uid: x.public_id, registered: x.created_at, activated: x.activated_at });
    if (L === 1) direct.push({ name: x.name, uid: x.public_id, email: x.email, phone: x.phone ? x.country_code + ' ' + x.phone : '', registered: x.created_at, activated: x.activated_at }); });
  const { data: bn } = await sb.from('ledger').select('amount').eq('user_id', u.id).eq('kind', 'referral_bonus');
  return send(res, 200, { levels, direct, total: ids.length, earned: (bn || []).reduce((s, r) => s + Number(r.amount), 0) });
};

// ── ADMIN ROUTES (header: x-admin-key) ─────────────────────────────────
R['POST admin/client'] = async (req, res, b) => { audit(actorOf(req), 'client.create', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { data, error } = await sb.from('clients').insert({ name: b.name, contract_ref: b.contract_ref }).select().single(); return error ? send(res, 400, { error: error.message }) : send(res, 200, data); };
R['POST admin/payment'] = async (req, res, b) => { audit(actorOf(req), 'payment.record', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { data, error } = await sb.from('client_payments').insert({ client_id: b.client_id, amount: b.amount, bank_ref: b.bank_ref }).select().single(); return error ? send(res, 400, { error: error.message }) : send(res, 200, data); };
R['POST admin/verify'] = async (req, res, b) => { audit(actorOf(req), 'payment.verify', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { error } = await sb.from('client_payments').update({ verified: true }).eq('id', b.payment_id); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true }); };
R['POST admin/deposit'] = async (req, res, b) => { const { error } = await sb.from('ledger').insert({ user_id: b.user_id, kind: 'deposit', amount: Number(b.amount), note: b.tx_ref }); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true }); };
R['POST admin/task'] = async (req, res, b) => { const { data, error } = await sb.from('decision_tasks').insert({ client_id: b.client_id, question: b.question, options: b.options, value_per_decision: b.value_per_decision, closes_at: b.closes_at || null }).select().single(); if (!error) { audit(actorOf(req), 'task.publish', { id: data.id }); await runBotAll(); }
  return error ? send(res, 400, { error: error.message }) : send(res, 200, data); };

R['GET admin/requests'] = async (req, res) => {
  const [d, w] = await Promise.all([sb.from('deposit_requests').select('*').eq('status', 'pending').order('created_at'), sb.from('withdrawal_requests').select('*').eq('status', 'pending').order('created_at')]);
  return send(res, 200, { deposits: d.data || [], withdrawals: w.data || [] });
};
R['POST admin/approve-deposit'] = async (req, res, b) => {
  const { data: r } = await sb.from('deposit_requests').select('*').eq('id', b.id).eq('status', 'pending').maybeSingle();
  if (!r) return send(res, 404, { error: 'pending request not found' });
  const { error } = await sb.from('ledger').insert({ user_id: r.user_id, kind: 'deposit', amount: r.amount, note: r.tx_hash });
  if (error) return send(res, 400, { error: error.message });
  await sb.from('deposit_requests').update({ status: 'approved', reviewed_at: new Date().toISOString() }).eq('id', r.id);
  audit(actorOf(req), 'deposit.approve', { id: r.id, amount: r.amount, user: r.user_id });
  return send(res, 200, { ok: true });
};
R['POST admin/reject-deposit'] = async (req, res, b) => { audit(actorOf(req), 'deposit.reject', { id: b.id }); await sb.from('deposit_requests').update({ status: 'rejected', reviewed_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'pending'); return send(res, 200, { ok: true }); };
R['POST admin/paid-withdrawal'] = async (req, res, b) => { audit(actorOf(req), 'withdrawal.paid', { id: b.id, tx: b.tx_hash }); await sb.from('withdrawal_requests').update({ status: 'paid', tx_hash: b.tx_hash || null, reviewed_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'pending'); return send(res, 200, { ok: true }); };
R['POST admin/setting'] = async (req, res, b) => { audit(actorOf(req), 'setting.change', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { error } = await sb.from('app_settings').upsert({ key: b.key, value: String(b.value) }); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true }); };

// Close a task: accuracy = agreement with crowd majority; pay rewards + 10-level bonuses (only if funded by verified client revenue)
R['POST admin/close'] = async (req, res, b) => { audit(actorOf(req), 'task.close', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount });
  const { data: task } = await sb.from('decision_tasks').select('*').eq('id', b.task_id).single();
  await sb.from('decision_tasks').update({ closes_at: new Date().toISOString() }).eq('id', task.id);
  const { data: decs } = await sb.from('decisions').select('id,user_id,answer,confidence').eq('task_id', task.id);
  if (!decs || !decs.length) return send(res, 200, { paid: 0, note: 'no decisions' });
  const { data: sc } = await sb.from('decision_scores').select('decision_id').in('decision_id', decs.map(d => d.id));
  const done = new Set((sc || []).map(s => s.decision_id));
  const cnt = {}; decs.forEach(d => { cnt[d.answer] = (cnt[d.answer] || 0) + 1; });
  const maj = Number(Object.keys(cnt).sort((a, c) => cnt[c] - cnt[a])[0]);
  const { data: lv } = await sb.from('referral_levels').select('level,pct').eq('enabled', true);
  let paid = 0, bonuses = 0, scored = 0, stopped = null;
  for (const d of decs) {
    if (done.has(d.id)) continue;
    const accuracy = d.answer === maj ? 100 : 30;
    const { data: cyc } = await sb.from('cycles').select('id,lock_bonus_pct,cap,earned').eq('user_id', d.user_id).eq('status', 'active').order('created_at').limit(1).maybeSingle();
    let reward = 0;
    if (cyc) {
      reward = +(task.value_per_decision * accuracy / 100 * d.confidence / 100 * (1 + cyc.lock_bonus_pct / 100)).toFixed(6);
      reward = Math.max(0, Math.min(reward, +(Number(cyc.cap) - Number(cyc.earned)).toFixed(6)));   // never pay past the 2x cap: pay only what is left
      const { error } = await sb.from('ledger').insert({ user_id: d.user_id, kind: 'decision_reward', amount: reward, ref_id: d.id, cycle_id: cyc.id });
      if (error && /not funded/.test(error.message)) { stopped = 'Not enough verified client revenue; remaining decisions are unpaid (run close again after more revenue arrives)'; break; }
      if (error) reward = 0;
    }
    await sb.from('decision_scores').insert({ decision_id: d.id, accuracy, participation: 100, reward }); scored++;
    if (reward > 0) {
      paid += reward;
      const { data: anc } = await sb.from('referral_tree').select('ancestor,level').eq('descendant', d.user_id);
      for (const a of anc || []) {
        const l = (lv || []).find(x => x.level === a.level); if (!l) continue;
        const { data: ac } = await sb.from('cycles').select('id').eq('user_id', a.ancestor).eq('status', 'active').limit(1);
        if (!ac || !ac.length) continue;                       // inactive upline = zero income
        const bonus = +(reward * l.pct / 100).toFixed(6); if (bonus <= 0) continue;
        const { error: be } = await sb.from('ledger').insert({ user_id: a.ancestor, kind: 'referral_bonus', amount: bonus, ref_id: d.id });
        if (!be) bonuses += bonus;
      }
    }
  }
  return send(res, 200, { majority_answer: maj, decisions_scored: scored, rewards_paid: +paid.toFixed(6), referral_bonuses_paid: +bonuses.toFixed(6), stopped });
};

// ---------- Admin accounts ----------
R['POST auth/admin-setup'] = async (req, res, b) => {
  if (!process.env.ADMIN_KEY || !safeEq(req.headers['x-admin-key'] || '', process.env.ADMIN_KEY)) return send(res, 403, { error: 'Setup key is wrong' });
  const email = String(b.email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { error: 'Valid email required' });
  if (String(b.password || '').length < 10) return send(res, 400, { error: 'Password must be at least 10 characters' });
  const { error } = await sb.from('admin_users').upsert({ email, pw_hash: hashPw(String(b.password)) }, { onConflict: 'email' });
  if (error) return send(res, 400, { error: error.message });
  audit('admin:' + email, 'admin.setup', null);
  return send(res, 200, { ok: true });
};
R['POST auth/admin-login'] = async (req, res, b) => {
  const email = String(b.email || '').trim().toLowerCase();
  const { data } = await sb.from('admin_users').select('pw_hash').eq('email', email).maybeSingle();
  const ok = data ? checkPw(b.password, data.pw_hash) : (checkPw('x', hashPw('y')), false);
  if (!ok) { audit('unknown:' + email, 'admin.login_failed', null); return send(res, 401, { error: 'Wrong email or password' }); }
  audit('admin:' + email, 'admin.login', null);
  return send(res, 200, { token: signToken({ email, exp: Date.now() + 8 * 3600e3 }), email });
};
R['GET admin/overview'] = async (req, res) => {
  const day = new Date(Date.now() - 86400e3).toISOString(), wk = new Date(Date.now() - 7 * 86400e3).toISOString();
  const cnt = (t, f) => { let q = sb.from(t).select('id', { count: 'exact', head: true }); return (f ? f(q) : q).then(r => r.count || 0); };
  const sum = (rows, k) => (rows || []).reduce((a, r) => a + Number(r[k] || 0), 0);
  const [users, users24, active, lg, dr, wr, cyc, tasks, openTasks, bots, dec24, audits] = await Promise.all([
    cnt('users'), cnt('users', q => q.gte('created_at', day)), cnt('users', q => q.not('activated_at', 'is', null)),
    sb.from('ledger').select('kind,amount,created_at').limit(50000),
    sb.from('deposit_requests').select('amount,status'), sb.from('withdrawal_requests').select('amount,status'),
    sb.from('cycles').select('principal,earned,status').limit(50000),
    cnt('decision_tasks'), cnt('decision_tasks', q => q.or('closes_at.is.null,closes_at.gt.' + new Date().toISOString())),
    cnt('users', q => q.eq('auto_bot', true)), cnt('decisions', q => q.gte('submitted_at', day)),
    sb.from('audit_log').select('*').order('at', { ascending: false }).limit(25)]);
  const L = lg.data || [], by = k => L.filter(r => r.kind === k);
  const depTotal = sum(by('deposit'), 'amount'), depWeek = sum(by('deposit').filter(r => r.created_at >= wk), 'amount');
  const wdTotal = -(sum(by('deposit_withdrawal'), 'amount') + sum(by('earnings_withdrawal'), 'amount'));
  const activeCyc = (cyc.data || []).filter(c => c.status === 'active');
  return send(res, 200, {
    users, users_24h: users24, active_members: active,
    deposit_volume: depTotal, deposit_volume_7d: depWeek, withdrawal_volume: wdTotal,
    pending_deposits: (dr.data || []).filter(r => r.status === 'pending').length, pending_deposit_amount: sum((dr.data || []).filter(r => r.status === 'pending'), 'amount'),
    pending_withdrawals: (wr.data || []).filter(r => r.status === 'pending').length, pending_withdrawal_amount: sum((wr.data || []).filter(r => r.status === 'pending'), 'amount'),
    aum: sum(activeCyc, 'principal'), active_cycles: activeCyc.length, rewards_paid: sum(by('decision_reward'), 'amount'), referral_paid: sum(by('referral_bonus'), 'amount'),
    tasks, open_tasks: openTasks, bot_users: bots, decisions_24h: dec24, audit: audits.data || [] });
};
R['GET admin/users'] = async (req, res) => {
  const q = String(req.query.q || '').trim().replace(/[,()%]/g, '');
  let qq = sb.from('users').select('id,public_id,name,email,phone,country_code,auto_bot,created_at,activated_at').order('created_at', { ascending: false }).limit(100);
  if (q) qq = qq.or('email.ilike.%' + q + '%,name.ilike.%' + q + '%,phone.ilike.%' + q + '%');
  const { data } = await qq; const ids = (data || []).map(u => u.id);
  const { data: bal } = ids.length ? await sb.from('balances').select('*').in('user_id', ids) : { data: [] };
  const bm = {}; (bal || []).forEach(b => { bm[b.user_id] = b; });
  return send(res, 200, { users: (data || []).map(u => ({ uid: 'ADCE-' + String(u.public_id).padStart(6, '0'), name: u.name, email: u.email, mobile: (u.country_code || '') + ' ' + (u.phone || ''), bot: u.auto_bot, registered: u.created_at, activated: u.activated_at, deposit: +(bm[u.id] ? bm[u.id].deposit_balance : 0), earnings: +(bm[u.id] ? bm[u.id].earnings_balance : 0) })) });
};
R['GET admin/audit'] = async (req, res) => { const { data } = await sb.from('audit_log').select('*').order('at', { ascending: false }).limit(200); return send(res, 200, { audit: data || [] }); };
R['GET admin/history'] = async (req, res) => {
  const [d, w] = await Promise.all([sb.from('deposit_requests').select('*').neq('status', 'pending').order('created_at', { ascending: false }).limit(50), sb.from('withdrawal_requests').select('*').neq('status', 'pending').order('created_at', { ascending: false }).limit(50)]);
  return send(res, 200, { deposits: d.data || [], withdrawals: w.data || [] });
};
R['POST admin/run-bots'] = async (req, res) => { const n = await runBotAll(); audit(actorOf(req), 'bots.run', { decisions: n }); return send(res, 200, { ok: true, decisions: n }); };

module.exports = async (req, res) => {
  try {
    const route = String(req.query.r || '').replace(/\/$/, '');
    const h = R[req.method + ' ' + route];
    if (!h) return send(res, 404, { error: 'not found' });
    if (route.startsWith('admin/') && !isAdmin(req)) return send(res, 403, { error: 'admin only' });
    return await h(req, res, req.body && typeof req.body === 'object' ? req.body : {});
  } catch (e) { return send(res, 500, { error: e.message }); }
};
