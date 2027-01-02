const { createClient } = require('@supabase/supabase-js');
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const anon = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
const send = (res, code, body) => res.status(code).json(body);
const missing = (b, keys) => keys.filter(k => b[k] === undefined || b[k] === '');
const isAdmin = req => !!process.env.ADMIN_KEY && (req.headers['x-admin-key'] === process.env.ADMIN_KEY || !!adminTok(req));
const statusCache = new Map();
const dropStatus = id => statusCache.delete(id);
async function userStatus(id) {
  const c = statusCache.get(id); if (c && c.exp > Date.now()) return c.s;
  const { data } = await sb.from('users').select('status').eq('id', id).maybeSingle();
  const s = (data && data.status) || 'active'; statusCache.set(id, { s, exp: Date.now() + 20000 }); return s;
}
let maintCache = null;
const dropMaintenance = () => { maintCache = null; };
async function maintenance() {
  if (maintCache && maintCache.exp > Date.now()) return maintCache;
  const { data } = await sb.from('app_settings').select('key,value').in('key', ['maintenance', 'maintenance_msg']);
  const o = {}; (data || []).forEach(r => { o[r.key] = r.value; });
  maintCache = { on: o.maintenance === 'on', msg: o.maintenance_msg || '', exp: Date.now() + 15000 }; return maintCache;
}
async function authed(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  const { data } = await sb.auth.getUser(t);
  if (!data || !data.user) return null;
  if ((await userStatus(data.user.id)) !== 'active') return null;   // suspended / banned members are signed out
  return data.user;
}
async function balances(uid) {
  const { data } = await sb.from('balances').select('*').eq('user_id', uid).maybeSingle();
  return data || { deposit_balance: 0, earnings_balance: 0 };
}
const crypto = require('crypto');
const bank = require('./bank.js');
const b64u = b => Buffer.from(b).toString('base64url');
const sig = d => crypto.createHmac('sha256', process.env.ADMIN_KEY || 'unset').update(d).digest('base64url');
const signToken = o => { const d = b64u(JSON.stringify(o)); return d + '.' + sig(d); };
const readToken = t => { try { const [d, g] = String(t || '').split('.'); if (!d || !g || sig(d) !== g) return null; const o = JSON.parse(Buffer.from(d, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch (e) { return null; } };
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const adminTok = req => readToken(req.headers['x-admin-token']);
const actorOf = req => { const t = adminTok(req); return t ? 'admin:' + t.email : 'admin:key'; };
async function audit(actor, action, detail) { try { await sb.from('audit_log').insert({ actor, action, detail: detail || null }); } catch (e) {} }
const BOT_FEE = 25;


// ---------- Daily income engine ----------
// Income per cycle per day = principal x rate, split over the day's N decisions.
// rate (percent) sits in a band: without Bot 0.3-0.5, with Bot 0.5-1.0. Position inside the band = decision quality
// q = accuracy/100 x confidence/100 (accuracy 100 if the answer matches the crowd majority, else 30).
// All N decisions done -> the whole day is credited to the Earnings wallet in ONE entry. Still blocked unless funded by verified client revenue.
const RATE = { manual: [0.3, 0.5], bot: [0.5, 1.0] };
// Daily income varies: a stable pseudo-random factor per member, per day (and a small jitter per decision). Stable inside a day so a preview always matches the credit.
// The rate always stays inside the band (manual 0.3-0.5%, bot 0.5-1%); the luck factor only moves it up or down inside it. Salt keeps it unpredictable.
const rnd01 = (...parts) => { const h = crypto.createHash('sha256').update((process.env.INCOME_SEED || process.env.ADMIN_KEY || 'adce') + '|' + parts.join('|')).digest(); return h.readUInt32BE(0) / 4294967296; };
const DAY_FACTOR = [0.15, 1.0], JITTER = 0.12;   // day luck scales the quality score between 15% and 100%; +-12% per decision
const dayFactor = (uid, day) => DAY_FACTOR[0] + (DAY_FACTOR[1] - DAY_FACTOR[0]) * rnd01('day', uid, day);
const r6 = x => +Number(x).toFixed(6);
const dayStart = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d; };
async function openTasksFor(uid, left) {
  const { data: done } = await sb.from('decisions').select('task_id').eq('user_id', uid);
  const ids = (done || []).map(d => d.task_id);
  let q = sb.from('decision_tasks').select('id,question,options,value_per_decision,closes_at,category').or('closes_at.is.null,closes_at.gt.' + new Date().toISOString()).order('opens_at', { ascending: false }).limit(400);
  if (ids.length) q = q.not('id', 'in', '(' + ids.join(',') + ')');
  const { data } = await q; const by = {}; (data || []).forEach(t => { (by[t.category || 'General'] = by[t.category || 'General'] || []).push(t); });
  const keys = Object.keys(by), mixed = [];
  for (let i = 0; mixed.length < left; i++) { let any = false; for (const k of keys) { if (by[k][i]) { any = true; if (mixed.length < left) mixed.push(by[k][i]); } } if (!any) break; }
  return mixed;
}
// The lock bonus only counts while the lock is running (lock_until in the future).
const LK = require('../lib/locks.js');
const lockPct = c => (c && c.lock_until && new Date(c.lock_until).getTime() > Date.now() ? Number(c.lock_bonus_pct || 0) : 0);
// Works out today's income for a user. Pure calculation, nothing is written.
async function computeDay(uid) {
  const day = todayUTC();
  const [{ data: u }, { data: cycles }, lim, { data: decs }, { data: led }] = await Promise.all([
    sb.from('users').select('auto_bot').eq('id', uid).single(),
    sb.from('cycles').select('id,principal,cap,earned,lock_bonus_pct,lock_until').eq('user_id', uid).eq('status', 'active').order('created_at'),
    sb.rpc('daily_limit', { p_user: uid }),
    sb.from('decisions').select('id,task_id,answer,confidence').eq('user_id', uid).gte('submitted_at', dayStart().toISOString()),
    sb.from('ledger').select('amount,note').eq('user_id', uid).like('note', 'daily:' + day + ':%')]);
  const N = lim.data || 0, out = { day, N, done: (decs || []).length, cycles: cycles || [], pending: [], per: [], total: 0, credited: 0, accN: 0, accSum: 0, match: 0, band: (u && u.auto_bot) ? RATE.bot : RATE.manual };
  out.credited = r6((led || []).reduce((a, r) => a + Number(r.amount), 0)); out.ledgerNotes = (led || []).map(r => r.note);
  if (!decs || !decs.length || !N || !out.cycles.length) return out;
  const [{ data: sc }, { data: tk }] = await Promise.all([sb.from('decision_scores').select('decision_id,accuracy').in('decision_id', decs.map(d => d.id)),
    sb.from('decision_tasks').select('id,auto').in('id', [...new Set(decs.map(d => d.task_id))])]);
  const scored = new Set((sc || []).map(x => x.decision_id));
  (sc || []).forEach(x => { out.accN++; out.accSum += Number(x.accuracy); if (Number(x.accuracy) >= 100) out.match++; });
  const auto = new Set((tk || []).filter(t => t.auto).map(t => t.id));
  out.pending = decs.filter(d => auto.has(d.task_id) && !scored.has(d.id));
  if (!out.pending.length) return out;
  const { data: all } = await sb.from('decisions').select('task_id,answer').in('task_id', [...new Set(out.pending.map(d => d.task_id))]).limit(20000);
  const cnt = {}; (all || []).forEach(a => { cnt[a.task_id] = cnt[a.task_id] || {}; cnt[a.task_id][a.answer] = (cnt[a.task_id][a.answer] || 0) + 1; });
  const [lo, hi] = out.band, df = dayFactor(uid, day);
  out.qs = out.pending.map(d => { const c = cnt[d.task_id] || {}, top = Object.keys(c).sort((a, b) => c[b] - c[a])[0]; const acc = Number(top) === d.answer ? 100 : 30; const q = acc / 100 * d.confidence / 100; const jit = 1 + JITTER * (2 * rnd01('q', d.id) - 1); return { id: d.id, acc, q, rate: lo + (hi - lo) * Math.min(1, q * df * jit) }; });
  out.qs.forEach(x => { out.accN++; out.accSum += x.acc; if (x.acc >= 100) out.match++; });
  out.per = out.cycles.map(c => {
    let amt = out.qs.reduce((a, x) => a + Number(c.principal) * x.rate / 100 / N, 0) * (1 + lockPct(c) / 100);
    amt = Math.max(0, Math.min(r6(amt), r6(Number(c.cap) - Number(c.earned))));
    return { cycle: c, amount: r6(amt) };
  });
  out.total = r6(out.per.reduce((a, x) => a + x.amount, 0));
  return out;
}
// name / public id / level of the members that generated team income for `owner`
async function sourceInfo(owner, refIds) {
  const ids = [...new Set((refIds || []).filter(Boolean))], out = {};
  if (!ids.length) return out;
  const [{ data: us }, { data: tr }] = await Promise.all([sb.from('users').select('id,name,uid_code').in('id', ids), sb.from('referral_tree').select('descendant,level').eq('ancestor', owner).in('descendant', ids)]);
  (us || []).forEach(x => { out[x.id] = { name: x.name, uid: x.uid_code }; });
  (tr || []).forEach(x => { if (out[x.descendant]) out[x.descendant].level = x.level; });
  return out;
}
async function payUplines(uid, reward) {
  const { data: lv } = await sb.from('referral_levels').select('level,pct').eq('enabled', true);
  const { data: anc } = await sb.from('referral_tree').select('ancestor,level').eq('descendant', uid); let sum = 0;
  for (const a of anc || []) {
    const l = (lv || []).find(x => x.level === a.level); if (!l) continue;
    const { data: ac } = await sb.from('cycles').select('id').eq('user_id', a.ancestor).eq('status', 'active').limit(1);
    if (!ac || !ac.length) continue;
    const bonus = r6(reward * l.pct / 100); if (bonus <= 0) continue;
    const { error } = await sb.from('ledger').insert({ user_id: a.ancestor, kind: 'referral_bonus', amount: bonus, ref_id: uid, note: 'team:' + uid.slice(0, 8) });
    if (!error) { sum += bonus; push.ledger(a.ancestor, 'referral_bonus', bonus); }
  }
  return sum;
}
// Credit the day. Normal: only when all N decisions are done. force: settle what exists (end of day).
async function payoutPosition() {
  const [{ data: pos }, { data: st }] = await Promise.all([sb.rpc('revenue_position'), sb.from('app_settings').select('value').eq('key', 'payout_share_pct').maybeSingle()]);
  const row = Array.isArray(pos) ? pos[0] : pos; const revenue = Number(row && row.revenue) || 0, paid = Number(row && row.paid) || 0;
  const share = st && Number(st.value) > 0 ? Math.min(100, Number(st.value)) : 100;
  return { revenue, paid, share, available: Math.max(0, revenue * share / 100 - paid) };
}
async function uplineFactor(uid) {
  const [{ data: lv }, { data: anc }] = await Promise.all([sb.from('referral_levels').select('level,pct').eq('enabled', true), sb.from('referral_tree').select('ancestor,level').eq('descendant', uid)]);
  if (!anc || !anc.length) return 0;
  const { data: ac } = await sb.from('cycles').select('user_id').in('user_id', anc.map(a => a.ancestor)).eq('status', 'active');
  const active = new Set((ac || []).map(c => c.user_id)); let f = 0;
  for (const a of anc) { const l = (lv || []).find(x => x.level === a.level); if (l && active.has(a.ancestor)) f += Number(l.pct) / 100; }
  return f;
}
// Credit the day. Normal: only when all N decisions are done. force: settle what exists (end of day).
// Income = min(formula income, what verified client revenue can still fund), so the company never pays out more than it earned.
async function settleUser(uid, force, pre) {
  const d = pre || await computeDay(uid);
  if (!d.pending.length) return { settled: 0, credited: d.credited, state: d.credited > 0 ? 'credited' : 'none' };
  if (!force && d.pending.length < d.N) return { settled: 0, credited: d.credited, state: 'waiting' };
  const [pos, f] = await Promise.all([payoutPosition(), uplineFactor(uid)]);
  const scale = d.total > 0 ? Math.min(1, pos.available / (1 + f) / d.total) : 0;
  if (d.total > 0 && d.total * scale < 0.000001) return { settled: 0, pending: d.total, state: 'unfunded' };
  let paid = 0, blocked = false;
  for (const x of d.per) {
    const note = 'daily:' + d.day + ':' + x.cycle.id;
    if (d.ledgerNotes.includes(note)) continue;
    const amt = r6(x.amount * scale); if (amt <= 0) continue;
    const { error } = await sb.from('ledger').insert({ user_id: uid, kind: 'decision_reward', amount: amt, cycle_id: x.cycle.id, note });
    if (error) { if (/not funded/.test(error.message)) { blocked = true; break; } continue; }
    paid += amt; capMilestone(uid, x.cycle, amt); await payUplines(uid, amt);
  }
  if (paid > 0) push.ledger(uid, 'decision_reward', paid);
  if (blocked) return { settled: 0, pending: d.total, state: 'unfunded' };
  const part = Math.min(100, Math.round(100 * d.pending.length / Math.max(1, d.N)));
  const share = d.pending.length ? r6(paid / d.pending.length) : 0;
  await sb.from('decision_scores').insert(d.qs.map(x => ({ decision_id: x.id, accuracy: x.acc, participation: part, reward: share })));
  audit('system', 'income.credit', { user: uid.slice(0, 8), day: d.day, amount: r6(paid), formula: d.total, scale: r6(scale), decisions: d.pending.length });
  return { settled: r6(paid), state: scale < 1 ? 'partial' : 'credited' };
}
async function settleAndInfo(uid, force) {
  const d = await computeDay(uid);
  const st = await settleUser(uid, force, d).catch(() => ({ settled: 0 }));
  const info = st.settled > 0 || st.state === 'unfunded' ? await todayInfo(uid) : await todayInfo(uid, d);
  return { st, info };
}
async function todayInfo(uid, pre) {
  const d = pre || await computeDay(uid); const allDone = d.N > 0 && d.done >= d.N;
  const credited = d.credited, est = d.pending.length ? d.total : 0;
  return { done: d.done, limit: d.N, estimate: r6(credited + est), credited, band: d.band, accuracy: d.accN ? Math.round(d.accSum / d.accN) : null, matched: d.match, judged: d.accN, state: credited > 0 && !d.pending.length ? 'credited' : (allDone ? 'unfunded' : 'working') };
}
// Bot: one step = submit one open task (taken from the END of the user's task list so manual play is not disturbed)
async function botStep(uid) {
  const { data: u } = await sb.from('users').select('auto_bot,bot_enabled').eq('id', uid).single();
  if (!u || !u.auto_bot || !u.bot_enabled) return null;
  const lim = (await sb.rpc('daily_limit', { p_user: uid })).data || 0;
  const { count } = await sb.from('decisions').select('id', { count: 'exact', head: true }).eq('user_id', uid).gte('submitted_at', dayStart().toISOString());
  const left = lim - (count || 0); if (left <= 0) return null;
  const list = (await openTasksFor(uid, left)).reverse();
  for (const t of list) {
    const { data: ds } = await sb.from('decisions').select('answer').eq('task_id', t.id).limit(2000);
    const c = {}; (ds || []).forEach(d => { c[d.answer] = (c[d.answer] || 0) + 1; });
    const top = Object.keys(c).sort((a, b) => c[b] - c[a])[0], nOpt = Array.isArray(t.options) ? t.options.length : 2;
    const ans = top !== undefined ? Number(top) : Math.floor(Math.random() * Math.max(1, nOpt));
    const { error } = await sb.from('decisions').insert({ task_id: t.id, user_id: uid, answer: ans, confidence: 70, by_bot: true });
    if (!error) return { task_id: t.id, question: t.question, answer: Array.isArray(t.options) ? t.options[ans] : ans };
  }
  return null;
}
async function runBot(uid) { let n = 0; for (let i = 0; i < 100; i++) { const r = await botStep(uid).catch(() => null); if (!r) break; n++; } return n; }
async function runBotAll() {
  await ensureDailyTasks().catch(() => 0);
  const { data } = await sb.from('users').select('id').eq('auto_bot', true).eq('bot_enabled', true).limit(500); let n = 0;
  for (const u of data || []) n += await runBot(u.id).catch(() => 0);
  return n;
}
// End of day: bots finish their quota, then every user's decisions are credited (partial days pay in proportion).
async function settleAll() {
  const bots = await runBotAll(); const { data } = await sb.from('decisions').select('user_id').gte('submitted_at', dayStart().toISOString()).limit(5000);
  const ids = [...new Set((data || []).map(d => d.user_id))]; let credited = 0, users = 0;
  for (const id of ids) { const r = await settleUser(id, true).catch(() => null); if (r && r.settled > 0) { credited += r.settled; users++; } }
  return { bot_decisions: bots, users_credited: users, credited: r6(credited) };
}
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
const checkPw = (pw, h) => { const [salt, hx] = String(h).split(':'); return !!salt && safeEq(crypto.scryptSync(String(pw), salt, 32).toString('hex'), hx); };

// ---------- Automatic daily tasks ----------
const todayUTC = () => new Date().toISOString().slice(0, 10);
async function ensureDailyTasks() {
  const day = todayUTC();
  const { count } = await sb.from('decision_tasks').select('id', { count: 'exact', head: true }).eq('auto', true).eq('day', day);
  if (count > 0) return 0;
  let { data: cl } = await sb.from('clients').select('id').eq('contract_ref', 'AUTO-DAILY').maybeSingle();
  if (!cl) { const r = await sb.from('clients').insert({ name: 'ADCE Daily Pool (auto tasks)', contract_ref: 'AUTO-DAILY' }).select('id').single(); cl = r.data; }
  if (!cl) return 0;
  const { data: st } = await sb.from('app_settings').select('value').eq('key', 'auto_task_value').maybeSingle();
  const val = Math.max(0.01, Number(st && st.value) || 0.1);
  const end = new Date(day + 'T23:59:59Z').toISOString();
  const rows = bank.generate(day, 8).map(t => ({ client_id: cl.id, question: t.question, options: t.options, value_per_decision: val, closes_at: end, category: t.category, auto: true, day, qkey: t.qkey }));
  const { error } = await sb.from('decision_tasks').upsert(rows, { onConflict: 'day,qkey', ignoreDuplicates: true });
  if (!error) audit('system', 'tasks.auto_generate', { day, count: rows.length });
  return error ? 0 : rows.length;
}
// OTP + email
const otpHash = (email, code) => crypto.createHmac('sha256', (process.env.ADMIN_KEY || 'unset') + ':otp').update(email + ':' + code).digest('hex');
async function sendMail(to, subject, html, text) {
  if (!process.env.RESEND_API_KEY) { const e = new Error('Email service is not configured yet'); e.code = 503; throw e; }
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.MAIL_FROM || 'ADCE <onboarding@resend.dev>', to: [to], subject, html, text }) });
  if (!r.ok) { const e = new Error('Could not send email'); e.code = 502; throw e; }
}
const escH = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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
  if (b.accept_terms !== true) return send(res, 400, { error: 'Please accept the Terms, Risk & Income Disclosure and Privacy Policy to continue' });
  const cc = String(b.country_code || '').trim(), ph = String(b.phone || '').replace(/[\s-]/g, '');
  if (!/^\+\d{1,4}$/.test(cc) || !/^\d{6,14}$/.test(ph)) return send(res, 400, { error: 'Enter a valid country code and mobile number' });
  const { data: dupPhone } = await sb.from('users').select('id').eq('country_code', cc).eq('phone', ph).maybeSingle();
  if (dupPhone) return send(res, 400, { error: 'This mobile number is already registered' });
  let parent = null;
  if (b.ref) { const { data } = await sb.from('users').select('id').eq('ref_code', String(b.ref).trim().toUpperCase()).maybeSingle(); if (!data) return send(res, 400, { error: 'Invalid referral code' }); parent = data.id; }
  const { data: cu, error: e1 } = await sb.auth.admin.createUser({ email: b.email, password: b.password, email_confirm: true });
  if (e1) return send(res, 400, { error: e1.message });
  const { error: e2 } = await sb.from('users').insert({ id: cu.user.id, email: String(b.email).toLowerCase(), name: b.name, referred_by: parent, phone: ph, country_code: cc, terms_version: String(b.terms_version || '').slice(0, 20) || null, terms_accepted_at: new Date().toISOString() });
  if (e2) { await sb.auth.admin.deleteUser(cu.user.id); return send(res, 400, { error: e2.message }); }
  const { data: pu } = await sb.from('users').select('uid_code,ref_code').eq('id', cu.user.id).single();
  audit('user:' + String(b.email).toLowerCase(), 'user.register', { referred: !!parent });
  if (parent) push.notify(parent, 'team', { title: 'New member joined your team', body: String(b.name).trim().slice(0, 40) + ' just registered with your referral code. Welcome them in!', tag: 'joined-' + cu.user.id.slice(0, 8), url: '/?p=team' });
  return send(res, 200, { ok: true, user_id: pu ? pu.uid_code : null, ref_code: pu ? pu.ref_code : null });
};
R['POST referrer'] = async (req, res, b) => {
  const code = String(b.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,12}$/.test(code)) return send(res, 200, { valid: false });
  const { data } = await sb.from('users').select('name').eq('ref_code', code).maybeSingle();
  return send(res, 200, data ? { valid: true, name: data.name } : { valid: false });
};
R['POST login'] = async (req, res, b) => {
  // Accepts an email or a User ID (ADCE123456). Same error for every failure so IDs and emails cannot be probed.
  const BAD = { error: 'Incorrect email/User ID or password' };
  let email = String(b.email || '').trim();
  if (email && !email.includes('@')) {
    const id = email.replace(/[-\s]/g, '').toUpperCase();
    if (!/^ADCE\d{4,10}$/.test(id)) return send(res, 401, BAD);
    const { data: ur } = await sb.from('users').select('email').eq('uid_code', id).maybeSingle();
    if (!ur || !ur.email) return send(res, 401, BAD);
    email = ur.email;
  }
  const { data, error } = await anon().auth.signInWithPassword({ email, password: b.password });
  if (error) return send(res, 401, BAD);
  const st = await userStatus(data.user.id);
  if (st !== 'active') return send(res, 403, { error: 'Your account is ' + st + '. Please contact support.' });
  return send(res, 200, { token: data.session.access_token, refresh: data.session.refresh_token, email });
};
R['GET me'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const sAI = settleAndInfo(u.id, false).catch(() => ({ info: null }));
  const [prof, bal, cyc, cnt, lim, botRows] = await Promise.all([
    sb.from('users').select('uid_code,referred_by,name,email,phone,country_code,ref_code,auto_bot,bot_enabled,created_at,activated_at').eq('id', u.id).single(), balances(u.id),
    sb.from('cycles').select('*').eq('user_id', u.id).order('created_at', { ascending: false }),
    sb.from('decisions').select('id', { count: 'exact', head: true }).eq('user_id', u.id).gte('submitted_at', today.toISOString()),
    sb.rpc('daily_limit', { p_user: u.id }),
    sb.from('decisions').select('submitted_at').eq('user_id', u.id).eq('by_bot', true).order('submitted_at', { ascending: false }).limit(200)]);
  const br = botRows.data || [], botToday = br.filter(r => new Date(r.submitted_at) >= today).length;
  let sponsor = null;
  if (prof.data && prof.data.referred_by) { const { data: sp } = await sb.from('users').select('name,uid_code').eq('id', prof.data.referred_by).maybeSingle(); if (sp) sponsor = { name: sp.name, uid: sp.uid_code }; }
  if (prof.data) delete prof.data.referred_by;
  return send(res, 200, { user: prof.data, sponsor, balances: bal, cycles: cyc.data, decisions_today: cnt.count || 0, daily_limit: lim.data || 0, streak: (await streakFor([u.id]))[u.id] || 0, rank: LK.rankFor((cyc.data || []).filter(c => c.status === 'active').reduce((a, c) => a + Number(c.principal), 0), await getTiers()), today: (await sAI).info, bot: { owned: !!(prof.data && prof.data.auto_bot), enabled: !!(prof.data && prof.data.bot_enabled), today: botToday, total: br.length, last: br.slice(0, 6).map(r => r.submitted_at) } });
};
R['GET tasks'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  await ensureDailyTasks().catch(() => 0);
  const [lim, { count }] = await Promise.all([sb.rpc('daily_limit', { p_user: u.id }), sb.from('decisions').select('id', { count: 'exact', head: true }).eq('user_id', u.id).gte('submitted_at', dayStart().toISOString())]);
  const left = Math.max(0, (lim.data || 0) - (count || 0));
  return send(res, 200, { tasks: left ? await openTasksFor(u.id, left) : [] });
};
R['POST decide'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const ans = Number(b.answer), conf = Number(b.confidence);
  if (!b.task_id || !Number.isInteger(ans) || ans < 0) return send(res, 400, { error: 'Invalid answer' });
  if (!(conf >= 0 && conf <= 100)) return send(res, 400, { error: 'Confidence must be 0 to 100' });
  const { data: t } = await sb.from('decision_tasks').select('id,options,closes_at').eq('id', b.task_id).maybeSingle();
  if (!t) return send(res, 404, { error: 'Task not found' });
  if (t.closes_at && new Date(t.closes_at) <= new Date()) return send(res, 400, { error: 'This task is closed' });
  if (Array.isArray(t.options) && ans >= t.options.length) return send(res, 400, { error: 'Invalid option' });
  const { error } = await sb.from('decisions').insert({ task_id: t.id, user_id: u.id, answer: ans, confidence: Math.round(conf), by_bot: false });
  if (error) return send(res, 400, { error: /duplicate|unique/i.test(error.message) ? 'You already answered this task' : error.message });
  const { st, info } = await settleAndInfo(u.id, false);
  return send(res, 200, { ok: true, settled: st.settled || 0, today: info });
};
// Consecutive days with at least one decision, counted up to today (or yesterday while today is still open).
async function streakFor(ids) {
  const out = {}; (ids || []).forEach(i => { out[i] = 0; });
  if (!ids || !ids.length) return out;
  const { data, error } = await sb.rpc('decision_days', { p_users: ids, p_since: new Date(Date.now() - 40 * 864e5).toISOString() });
  if (error || !Array.isArray(data)) return out;
  const by = {}; data.forEach(r => { (by[r.user_id] = by[r.user_id] || new Set()).add(String(r.day).slice(0, 10)); });
  const today = todayUTC();
  for (const id of ids) {
    const set = by[id]; if (!set) continue;
    let d = new Date(today + 'T00:00:00Z'); if (!set.has(today)) d = new Date(d.getTime() - 864e5);
    let n = 0; while (set.has(d.toISOString().slice(0, 10))) { n++; d = new Date(d.getTime() - 864e5); }
    out[id] = n;
  }
  return out;
}
// One-time alerts when a cycle crosses 25 / 50 / 75 / 100% of its cap (stateless: compares earned before and after this credit).
function capMilestone(uid, cyc, add) {
  try {
    const cap = Number(cyc.cap), b = Number(cyc.earned), a = b + Number(add);
    if (!(cap > 0) || !(add > 0)) return;
    const pc = x => x / cap * 100, hit = [100, 75, 50, 25].find(m => pc(b) < m - 1e-6 && (m === 100 ? a >= cap - 0.000001 : pc(a) >= m));
    if (!hit) return;
    const tag = 'cap-' + String(cyc.id).slice(0, 8) + '-' + hit, url = '/?p=lock';
    if (hit === 100) push.notify(uid, 'earnings', { title: 'Cycle complete', body: 'Your $' + Number(cyc.principal).toFixed(2) + ' cycle reached its $' + cap.toFixed(2) + ' cap. You can start a new cycle any time.', tag, url: '/?p=recharge' });
    else push.notify(uid, 'earnings', { title: 'Cycle ' + hit + '% of the way', body: 'You have earned $' + a.toFixed(2) + ' of the $' + cap.toFixed(2) + ' cap on your $' + Number(cyc.principal).toFixed(2) + ' cycle.', tag, url });
  } catch (e) {}
}
let tierCache = { t: 0, v: [] };
async function getTiers() {
  if (Date.now() - tierCache.t < 60000 && tierCache.v.length) return tierCache.v;
  const { data } = await sb.from('capacity_tiers').select('*').order('min_deposit', { ascending: true });
  tierCache = { t: Date.now(), v: (data || []).map(x => ({ min: Number(x.min_deposit), n: Number(x.daily_decisions), name: x.name || null })) };
  return tierCache.v;
}
R['POST cycle'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const principal = Number(b.principal), lock = b.lock_days ? Number(b.lock_days) : null;
  if (!(principal >= 5 && principal <= 5000)) return send(res, 400, { error: 'principal must be between $5 and $5000' });
  if (lock && !LK.LOCK_DAYS.includes(lock)) return send(res, 400, { error: LK.lockError() });
  const bal = await balances(u.id);
  const { data: act } = await sb.from('cycles').select('principal').eq('user_id', u.id).eq('status', 'active');
  const committed = (act || []).reduce((s, c) => s + Number(c.principal), 0);
  if (principal > Number(bal.deposit_balance) - committed) return send(res, 400, { error: 'Insufficient deposit balance' });
  const bonus = lock ? LK.lockBonusFor(lock) : 0;
  const tiers = await getTiers(), before = LK.rankFor(committed, tiers);
  const { data, error } = await sb.from('cycles').insert({ user_id: u.id, principal, lock_days: lock, lock_bonus_pct: bonus || 0,
    lock_until: lock ? new Date(Date.now() + lock * 864e5).toISOString() : null }).select().single();
  if (error) return send(res, 400, { error: error.message });
  audit('user:' + u.email, 'package.activate', { principal, lock_days: lock });
  await growth.onCycleActivated(u.id, data);
  const rank = LK.rankFor(committed + principal, tiers), rankUp = !!rank && (!before || rank.level > before.level);
  try {
    const [{ data: nm }, { data: mine }] = await Promise.all([sb.from('users').select('name,referred_by').eq('id', u.id).maybeSingle(), sb.from('cycles').select('id').eq('user_id', u.id).limit(2)]);
    if (rankUp) push.notify(u.id, 'earnings', { title: 'New rank: ' + rank.name, body: (nm && nm.name ? nm.name + ', you' : 'You') + ' reached ' + rank.name + ' rank and now get ' + rank.daily + ' decisions a day.', tag: 'rank', url: '/' });
    if (nm && nm.referred_by && mine && mine.length === 1) push.notify(nm.referred_by, 'team', { title: 'Your friend started a cycle', body: String(nm.name || 'A member').slice(0, 40) + ' just activated a cycle. Your team is growing!', tag: 'friend-' + String(u.id).slice(0, 8), url: '/?p=team' });
  } catch (e) {}
  return send(res, 200, { cycle: data, rank, rank_up: rankUp });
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
  return send(res, 200, { ok: true, note: b.wallet === 'deposit' ? 'Withdrawal request recorded. Active cycles that are no longer fully backed by your deposit were closed. The admin will send the payout' : 'Withdrawal request recorded; the admin will send the payout' });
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
  if (Number(bal.deposit_balance) - committed < BOT_FEE) return send(res, 400, { error: 'You need $' + BOT_FEE + ' of free deposit balance (not in an active cycle) to buy the bot' });
  const { error } = await sb.from('ledger').insert({ user_id: u.id, kind: 'bot_fee', amount: -BOT_FEE, note: 'Auto Decision Bot' });
  if (error) return send(res, 400, { error: error.message });
  await sb.from('users').update({ auto_bot: true, bot_enabled: true }).eq('id', u.id);
  audit('user:' + u.email, 'bot.purchase', { fee: BOT_FEE });
  return send(res, 200, { ok: true });
};
R['POST bot/toggle'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  await sb.from('users').update({ bot_enabled: !!b.enabled }).eq('id', u.id).eq('auto_bot', true);
  return send(res, 200, { ok: true });
};
R['POST bot/tick'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const { data: last } = await sb.from('decisions').select('submitted_at').eq('user_id', u.id).eq('by_bot', true).order('submitted_at', { ascending: false }).limit(1).maybeSingle();
  if (last && Date.now() - new Date(last.submitted_at).getTime() < 3000) return send(res, 200, { skipped: true, today: await todayInfo(u.id) });
  await ensureDailyTasks().catch(() => 0);
  const step = await botStep(u.id).catch(() => null);
  const { st, info } = await settleAndInfo(u.id, false);
  return send(res, 200, { step, settled: st.settled || 0, today: info });
};
R['GET cron/daily'] = async (req, res) => {
  if (!process.env.CRON_SECRET || !safeEq(req.headers.authorization || '', 'Bearer ' + process.env.CRON_SECRET)) return send(res, 403, { error: 'forbidden' });
  const r = await settleAll(); const g = await growth.cron(); r.growth = g; audit('system', 'cron.daily', r); return send(res, 200, r);
};
// ---------- Greeting notifications (morning / afternoon / evening) ----------
// Short original lines in the ADCE spirit. No income promises: they talk about decisions, rhythm and yesterday's real credit only.
const QUOTES = ['Small decisions, made daily, compound.', 'Good decisions start with a calm mind.', 'Consistency beats intensity.', 'Every answer sharpens your judgment.',
  'Trust data, then trust yourself.', 'Show up today. Your score will follow.', 'Clarity first, confidence second.', 'A steady rhythm builds a strong streak.',
  'Think it through, then commit.', 'Quality over speed. Accuracy pays.', 'Your crowd sense grows with practice.', 'One sharp decision can change your day.',
  'Patience is a skill. Practice it.', 'Learn from every outcome.', 'Discipline turns effort into results.', 'Make today\'s set count.',
  'The best time to decide is now.', 'Progress is quiet. Keep going.', 'Ask why before you answer.', 'Focus on the process, not the noise.',
  'Great teams decide well together.', 'Your streak is built one day at a time.', 'Stay curious. Stay accurate.', 'Good habits are your edge.'];
const quoteOf = slot => QUOTES[(Math.floor(Date.now() / 864e5) * 3 + ({ morning: 0, afternoon: 1, evening: 2 })[slot]) % QUOTES.length];
async function greetRun(slot) {
  const { data: subs } = await sb.from('push_subscriptions').select('user_id,prefs').limit(20000);
  const ids = [...new Set((subs || []).filter(x => !x.prefs || x.prefs.reminders !== false).map(x => x.user_id))];
  const tiers = await getTiers(), day0 = dayStart().toISOString(), since24 = new Date(Date.now() - 864e5).toISOString(); let queued = 0, skipped = 0;
  const title = { morning: n => 'Good morning, ' + n + ' ☀️', afternoon: n => 'Good afternoon, ' + n + ' 🌤️', evening: n => 'Good evening, ' + n + ' 🌙' }[slot];
  for (let i = 0; i < ids.length; i += 150) {
    const ch = ids.slice(i, i + 150);
    const [us, cy, dc, lg, stk] = await Promise.all([
      sb.from('users').select('id,name').in('id', ch),
      sb.from('cycles').select('user_id,principal').eq('status', 'active').in('user_id', ch),
      sb.from('decisions').select('user_id').gte('submitted_at', day0).in('user_id', ch).limit(20000),
      slot !== 'afternoon' ? sb.from('ledger').select('user_id,amount').eq('kind', 'decision_reward').gte('created_at', slot === 'morning' ? since24 : day0).in('user_id', ch).limit(20000) : Promise.resolve({ data: [] }),
      slot !== 'afternoon' ? streakFor(ch) : Promise.resolve({})]);
    const nm = {}, pr = {}, done = {}, inc = {};
    (us.data || []).forEach(u => { nm[u.id] = u.name; }); (cy.data || []).forEach(c => { pr[c.user_id] = (pr[c.user_id] || 0) + Number(c.principal); });
    (dc.data || []).forEach(d => { done[d.user_id] = (done[d.user_id] || 0) + 1; }); (lg.data || []).forEach(l => { inc[l.user_id] = (inc[l.user_id] || 0) + Number(l.amount); });
    for (const id of ch) {
      const rk = LK.rankFor(pr[id] || 0, tiers); if (!rk || !nm[id]) { skipped++; continue; }
      const first = String(nm[id]).trim().split(/\s+/)[0], limit = rk.daily, d = done[id] || 0, left = Math.max(0, limit - d), q = quoteOf(slot); let body = '';
      const sk = stk[id] || 0, skTxt = sk >= 2 ? '🔥 ' + sk + '-day streak. ' : '';
      if (slot === 'morning') { if (left <= 0) { skipped++; continue; } body = (inc[id] > 0.005 ? 'Yesterday\'s decision income: $' + inc[id].toFixed(2) + '. ' : '') + skTxt + 'Your ' + limit + ' decisions for today are ready. ' + q; }
      else if (slot === 'afternoon') { if (left <= 0) { skipped++; continue; } body = (d > 0 ? d + ' of ' + limit + ' decisions done today. Finish the rest to keep your rhythm. ' : 'Your ' + limit + ' decisions are waiting. ') + q; }
      else { body = left > 0 ? left + ' decision' + (left > 1 ? 's' : '') + ' left today. Finish them before the day closes. ' + q : 'All ' + limit + ' decisions done today. Great work! ' + skTxt + (inc[id] > 0.005 ? 'Today\'s decision income: $' + inc[id].toFixed(2) + '. ' : '') + q; }
      push.notify(id, 'reminders', { title: title(first), body, tag: 'greet-' + slot, url: '/?p=decisions' }); queued++;
    }
  }
  return { slot, subscribed_users: ids.length, queued, skipped };
}
['morning', 'afternoon', 'evening'].forEach(slot => {
  R['GET cron/greet-' + slot] = async (req, res) => {
    if (!process.env.CRON_SECRET || !safeEq(req.headers.authorization || '', 'Bearer ' + process.env.CRON_SECRET)) return send(res, 403, { error: 'forbidden' });
    const r = await greetRun(slot); return send(res, 200, r);
  };
});
R['GET config'] = async (req, res) => {
  const { data } = await sb.from('app_settings').select('key,value').in('key', ['deposit_address', 'deposit_network']);
  const o = {}; (data || []).forEach(r => { o[r.key] = r.value; });
  return send(res, 200, { deposit_address: o.deposit_address || '', deposit_network: o.deposit_network || 'USDT (TRC20)', gateway: !!process.env.NOWPAYMENTS_API_KEY });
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
  const [l, d, w, c, g] = await Promise.all([
    sb.from('ledger').select('kind,amount,note,ref_id,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(100),
    sb.from('deposit_requests').select('amount,status,tx_hash,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50),
    sb.from('withdrawal_requests').select('amount,status,wallet,address,tx_hash,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50),
    sb.from('cycles').select('principal,lock_days,lock_bonus_pct,lock_until,status,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50),
    sb.from('gateway_payments').select('amount,status,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(30)]);
  const gmap = { finished: 'approved', failed: 'rejected', expired: 'rejected', refunded: 'rejected' };
  const gw = (g.data || []).map(x => ({ amount: x.amount, status: gmap[x.status] || 'pending', tx_hash: 'Crypto payment', created_at: x.created_at }));
  const src = await sourceInfo(u.id, (l.data || []).filter(x => x.kind === 'referral_bonus' || x.kind === 'activation_bonus').map(x => x.ref_id));
  const ledger = (l.data || []).map(x => { const o = { kind: x.kind, amount: x.amount, note: x.note, created_at: x.created_at }; if (x.kind === 'referral_bonus' || x.kind === 'activation_bonus') o.from = src[x.ref_id] || null; return o; });
  // Real totals for the wallet cards on the History page (over ALL records, not just the rows listed above).
  const t0 = dayStart().getTime(), wk = Date.now() - 7 * 864e5;
  const [al, ad, aw, ac, aq, dc] = await Promise.all([
    sb.from('ledger').select('kind,amount,created_at').eq('user_id', u.id).limit(50000),
    sb.from('deposit_requests').select('amount,status').eq('user_id', u.id).limit(5000),
    sb.from('withdrawal_requests').select('amount,status').eq('user_id', u.id).limit(5000),
    sb.from('cycles').select('principal,lock_days,lock_until,status,earned,cap').eq('user_id', u.id).limit(5000),
    sb.from('gateway_payments').select('amount,status').eq('user_id', u.id).limit(5000),
    sb.from('decisions').select('id', { count: 'exact', head: true }).eq('user_id', u.id)]);
  // Decision income grouped per day (a day can pay several cycles; members see one row per day).
  const since90 = new Date(Date.now() - 90 * 864e5).toISOString();
  const [dr, dd, cid] = await Promise.all([
    sb.from('ledger').select('amount,note,cycle_id,created_at').eq('user_id', u.id).eq('kind', 'decision_reward').order('created_at', { ascending: false }).limit(5000),
    sb.from('decisions').select('submitted_at,by_bot').eq('user_id', u.id).gte('submitted_at', since90).limit(8000),
    sb.from('cycles').select('id,principal').eq('user_id', u.id).limit(5000)]);
  const prin = {}; (cid.data || []).forEach(x => { prin[x.id] = Number(x.principal); });
  const dayOf = x => { const m = /^daily:(\d{4}-\d{2}-\d{2})/.exec(x.note || ''); return m ? m[1] : String(x.created_at).slice(0, 10); };
  const dmap = {};
  (dr.data || []).forEach(x => { const k = dayOf(x), o = dmap[k] = dmap[k] || { day: k, amount: 0, decisions: 0, bot: 0, parts: {} }; const a = Number(x.amount); o.amount += a; const pk = x.cycle_id || 'x'; o.parts[pk] = o.parts[pk] || { principal: prin[x.cycle_id] || null, amount: 0 }; o.parts[pk].amount += a; });
  (dd.data || []).forEach(x => { const k = String(x.submitted_at).slice(0, 10); if (dmap[k]) { dmap[k].decisions++; if (x.by_bot) dmap[k].bot++; } });
  const allDays = Object.values(dmap).sort((a, b) => b.day.localeCompare(a.day));
  const daily = allDays.slice(0, 90).map(o => ({ day: o.day, amount: r6(o.amount), decisions: o.decisions, bot: o.bot, parts: Object.values(o.parts).map(p => ({ principal: p.principal, amount: r6(p.amount) })).sort((a, b) => (a.principal || 0) - (b.principal || 0)) }));
  const kinds = {}; (al.data || []).forEach(x => { const o = kinds[x.kind] = kinds[x.kind] || { sum: 0, count: 0, today: 0, week: 0 }, a = Number(x.amount), t = new Date(x.created_at).getTime(); o.sum += a; o.count++; if (t >= t0) o.today += a; if (t >= wk) o.week += a; });
  Object.values(kinds).forEach(o => { o.sum = r6(o.sum); o.today = r6(o.today); o.week = r6(o.week); });
  const grp = (rows, f) => { const o = {}; rows.forEach(x => { const k = f(x); o[k] = o[k] || { sum: 0, count: 0 }; o[k].sum += Number(x.amount); o[k].count++; }); Object.values(o).forEach(v => { v.sum = r6(v.sum); }); return o; };
  const gstat = { finished: 'approved', failed: 'rejected', expired: 'rejected', refunded: 'rejected' };
  const dep = grp((ad.data || []).concat((aq.data || []).map(x => ({ amount: x.amount, status: gstat[x.status] || 'pending' }))), x => x.status);
  const cyc = ac.data || [], now = Date.now(), act = cyc.filter(x => x.status === 'active'), lockedNow = act.filter(x => x.lock_days && x.lock_until && new Date(x.lock_until).getTime() > now);
  const nextUnlock = lockedNow.map(x => new Date(x.lock_until).getTime()).sort((a, b) => a - b)[0] || null;
  const totals = { kinds, decisions: dc.count || 0, income_days: allDays.length, deposits: dep, withdrawals: grp(aw.data || [], x => x.status),
    cycles: { count: cyc.length, active: act.length, complete: cyc.filter(x => x.status === 'complete').length, closed: cyc.filter(x => x.status === 'closed').length, started: r6(cyc.reduce((a, x) => a + Number(x.principal), 0)), invested_now: r6(act.reduce((a, x) => a + Number(x.principal), 0)),
      earned_now: r6(act.reduce((a, x) => a + Number(x.earned), 0)), cap_now: r6(act.reduce((a, x) => a + Number(x.cap), 0)), locked_count: lockedNow.length, locked_amount: r6(lockedNow.reduce((a, x) => a + Number(x.principal), 0)), ever_locked: cyc.filter(x => x.lock_days).length, next_unlock: nextUnlock ? new Date(nextUnlock).toISOString() : null } };
  return send(res, 200, { ledger, deposits: (d.data || []).concat(gw).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))), withdrawals: w.data || [], cycles: c.data || [], daily, totals });
};
// Member insights: everything is computed from the member's own scored decisions (last 30 days).
R['GET insights'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const [{ data: decs }, lim, { data: led }] = await Promise.all([
    sb.from('decisions').select('id,task_id,confidence,submitted_at,by_bot').eq('user_id', u.id).gte('submitted_at', since).order('submitted_at', { ascending: false }).limit(5000),
    sb.rpc('daily_limit', { p_user: u.id }),
    sb.from('ledger').select('amount,created_at').eq('user_id', u.id).eq('kind', 'decision_reward').gte('created_at', since).limit(20000)]);
  const D = decs || [], N = lim.data || 0;
  const chunks = []; for (let i = 0; i < D.length; i += 150) chunks.push(D.slice(i, i + 150).map(d => d.id));
  const tids = [...new Set(D.map(d => d.task_id))], tchunks = []; for (let i = 0; i < tids.length; i += 150) tchunks.push(tids.slice(i, i + 150));
  const [scs, tks] = await Promise.all([Promise.all(chunks.map(c => sb.from('decision_scores').select('decision_id,accuracy,participation,reward').in('decision_id', c))), Promise.all(tchunks.map(c => sb.from('decision_tasks').select('id,category').in('id', c)))]);
  const sc = {}; scs.forEach(r => (r.data || []).forEach(x => { sc[x.decision_id] = x; }));
  const cat = {}; tks.forEach(r => (r.data || []).forEach(x => { cat[x.id] = x.category || 'General'; }));
  const day = t => String(t).slice(0, 10), today = new Date().toISOString().slice(0, 10);
  const days = []; for (let i = 6; i >= 0; i--) days.push(new Date(Date.now() - i * 864e5).toISOString().slice(0, 10));
  const per = {}; days.forEach(d => { per[d] = { day: d, decisions: 0, scored: 0, acc: 0, earned: 0 }; });
  const cats = {}; let sAcc = 0, sConf = 0, sN = 0, bot = 0; const active = new Set();
  D.forEach(d => {
    const k = day(d.submitted_at); active.add(k); if (d.by_bot) bot++;
    const s = sc[d.id];
    if (per[k]) { per[k].decisions++; if (s) { per[k].scored++; per[k].acc += Number(s.accuracy); } }
    if (s) { sAcc += Number(s.accuracy); sConf += Number(d.confidence); sN++; const c = cat[d.task_id] || 'General'; cats[c] = cats[c] || { name: c, n: 0, acc: 0, conf: 0 }; cats[c].n++; cats[c].acc += Number(s.accuracy); cats[c].conf += Number(d.confidence); }
  });
  (led || []).forEach(x => { const k = day(x.created_at); if (per[k]) per[k].earned += Number(x.amount); });
  let streak = 0; for (let i = active.has(today) ? 0 : 1; ; i++) { const k = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10); if (active.has(k)) streak++; else break; if (i > 60) break; }
  const trend = days.map(d => ({ day: d, decisions: per[d].decisions, accuracy: per[d].scored ? Math.round(per[d].acc / per[d].scored) : null, earned: r6(per[d].earned) }));
  const fullDays = days.filter(d => N > 0 && per[d].decisions >= N).length;
  return send(res, 200, {
    decisions_30d: D.length, scored_30d: sN, bot_share: D.length ? Math.round(bot / D.length * 100) : 0, streak, daily_limit: N,
    accuracy: sN ? Math.round(sAcc / sN) : null, confidence: sN ? Math.round(sConf / sN) : null, participation: N > 0 ? Math.round(fullDays / 7 * 100) : null,
    earned_7d: r6(trend.reduce((a, x) => a + x.earned, 0)), trend,
    categories: Object.values(cats).map(c => ({ name: c.name, decisions: c.n, accuracy: Math.round(c.acc / c.n), confidence: Math.round(c.conf / c.n) })).sort((a, b) => b.decisions - a.decisions).slice(0, 8) });
};
R['GET team'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const { data: tree } = await sb.from('referral_tree').select('descendant,level').eq('ancestor', u.id).limit(5000);
  const ids = (tree || []).map(t => t.descendant), lvOf = {}; (tree || []).forEach(t => { lvOf[t.descendant] = t.level; });
  const info = {}, act = new Set();
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150);
    const [us, cs] = await Promise.all([sb.from('users').select('id,uid_code,name,email,phone,country_code,created_at,activated_at').in('id', part), sb.from('cycles').select('user_id').eq('status', 'active').in('user_id', part)]);
    (us.data || []).forEach(x => { info[x.id] = x; }); (cs.data || []).forEach(x => act.add(x.user_id));
  }
  const levels = {}, direct = [];
  ids.forEach(id => { const x = info[id]; if (!x) return; const L = lvOf[id], o = levels[L] || (levels[L] = { members: 0, active: 0, list: [] });
    o.members++; if (act.has(id)) o.active++;
    o.list.push({ name: x.name, uid: x.uid_code, registered: x.created_at, activated: x.activated_at });
    if (L === 1) direct.push({ name: x.name, uid: x.uid_code, email: x.email, phone: x.phone ? x.country_code + ' ' + x.phone : '', registered: x.created_at, activated: x.activated_at }); });
  const { data: bn } = await sb.from('ledger').select('amount,ref_id,created_at').eq('user_id', u.id).eq('kind', 'referral_bonus').order('created_at', { ascending: false }).limit(300);
  const income = (bn || []).map(r => { const x = info[r.ref_id]; return { name: x ? x.name : 'Team member', uid: x ? x.uid_code : null, level: lvOf[r.ref_id] || null, amount: Number(r.amount), at: r.created_at }; });
  const { data: all } = await sb.from('ledger').select('amount').eq('user_id', u.id).eq('kind', 'referral_bonus').limit(50000);
  return send(res, 200, { levels, direct, income, total: ids.length, earned: (all || []).reduce((s, r) => s + Number(r.amount), 0) });
};

// ── ADMIN ROUTES (header: x-admin-key) ─────────────────────────────────
R['POST admin/client'] = async (req, res, b) => { audit(actorOf(req), 'client.create', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { data, error } = await sb.from('clients').insert({ name: b.name, contract_ref: b.contract_ref }).select().single(); return error ? send(res, 400, { error: error.message }) : send(res, 200, data); };
R['POST admin/payment'] = async (req, res, b) => { audit(actorOf(req), 'payment.record', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { data, error } = await sb.from('client_payments').insert({ client_id: b.client_id, amount: b.amount, bank_ref: b.bank_ref }).select().single(); return error ? send(res, 400, { error: error.message }) : send(res, 200, data); };
R['POST admin/verify'] = async (req, res, b) => { audit(actorOf(req), 'payment.verify', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { error } = await sb.from('client_payments').update({ verified: true }).eq('id', b.payment_id); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true }); };
R['POST admin/deposit'] = async (req, res, b) => { const { error } = await sb.from('ledger').insert({ user_id: b.user_id, kind: 'deposit', amount: Number(b.amount), note: b.tx_ref }); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true }); };
R['POST admin/task'] = async (req, res, b) => { const { data, error } = await sb.from('decision_tasks').insert({ client_id: b.client_id, question: b.question, options: b.options, value_per_decision: b.value_per_decision, closes_at: b.closes_at || null }).select().single(); if (!error) { audit(actorOf(req), 'task.publish', { id: data.id }); push.broadcast('reminders', { title: 'New decision task', body: 'A new decision is waiting for you. Submit it to keep your daily progress.', tag: 'task', url: '/?p=decisions' }); await runBotAll(); }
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
  push.ledger(r.user_id, 'deposit', r.amount);
  audit(actorOf(req), 'deposit.approve', { id: r.id, amount: r.amount, user: r.user_id });
  return send(res, 200, { ok: true });
};
R['POST admin/reject-deposit'] = async (req, res, b) => { audit(actorOf(req), 'deposit.reject', { id: b.id }); await sb.from('deposit_requests').update({ status: 'rejected', reviewed_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'pending'); return send(res, 200, { ok: true }); };
R['POST admin/paid-withdrawal'] = async (req, res, b) => { audit(actorOf(req), 'withdrawal.paid', { id: b.id, tx: b.tx_hash }); await sb.from('withdrawal_requests').update({ status: 'paid', tx_hash: b.tx_hash || null, reviewed_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'pending'); return send(res, 200, { ok: true }); };
R['POST admin/setting'] = async (req, res, b) => { audit(actorOf(req), 'setting.change', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount }); const { error } = await sb.from('app_settings').upsert({ key: b.key, value: String(b.value) }); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true }); };

// Close a task: accuracy = agreement with crowd majority; pay rewards + 10-level bonuses (only if funded by verified client revenue)
R['POST admin/close'] = async (req, res, b) => { audit(actorOf(req), 'task.close', { key: b.key, id: b.task_id || b.payment_id || b.client_id, amount: b.amount });
  const { data: task } = await sb.from('decision_tasks').select('*').eq('id', b.task_id).single();
  if (task.auto) return send(res, 400, { error: 'Auto tasks are credited automatically to users. Use Settle day instead.' });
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
    const { data: cyc } = await sb.from('cycles').select('id,lock_bonus_pct,lock_until,cap,earned').eq('user_id', d.user_id).eq('status', 'active').order('created_at').limit(1).maybeSingle();
    let reward = 0;
    if (cyc) {
      reward = +(task.value_per_decision * accuracy / 100 * d.confidence / 100 * (1 + lockPct(cyc) / 100)).toFixed(6);
      reward = Math.max(0, Math.min(reward, +(Number(cyc.cap) - Number(cyc.earned)).toFixed(6)));   // never pay past the 2x cap: pay only what is left
      const { error } = await sb.from('ledger').insert({ user_id: d.user_id, kind: 'decision_reward', amount: reward, ref_id: d.id, cycle_id: cyc.id });
      if (error && /not funded/.test(error.message)) { stopped = 'Not enough verified client revenue; remaining decisions are unpaid (run close again after more revenue arrives)'; break; }
      if (error) reward = 0;
    }
    await sb.from('decision_scores').insert({ decision_id: d.id, accuracy, participation: 100, reward }); scored++;
    if (reward > 0) {
      paid += reward; capMilestone(d.user_id, cyc, reward); push.ledger(d.user_id, 'decision_reward', reward);
      const { data: anc } = await sb.from('referral_tree').select('ancestor,level').eq('descendant', d.user_id);
      for (const a of anc || []) {
        const l = (lv || []).find(x => x.level === a.level); if (!l) continue;
        const { data: ac } = await sb.from('cycles').select('id').eq('user_id', a.ancestor).eq('status', 'active').limit(1);
        if (!ac || !ac.length) continue;                       // inactive upline = zero income
        const bonus = +(reward * l.pct / 100).toFixed(6); if (bonus <= 0) continue;
        const { error: be } = await sb.from('ledger').insert({ user_id: a.ancestor, kind: 'referral_bonus', amount: bonus, ref_id: d.id });
        if (!be) { bonuses += bonus; push.ledger(a.ancestor, 'referral_bonus', bonus); }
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
  const { data } = await sb.from('admin_users').select('pw_hash,role,active').eq('email', email).maybeSingle();
  const ok = data ? (checkPw(b.password, data.pw_hash) && data.active !== false) : (checkPw('x', hashPw('y')), false);
  if (!ok) { audit('unknown:' + email, 'admin.login_failed', null); return send(res, 401, { error: 'Wrong email or password' }); }
  audit('admin:' + email, 'admin.login', null);
  try { await sb.from('admin_users').update({ last_login_at: new Date().toISOString() }).eq('email', email); } catch (e) {}
  return send(res, 200, { token: signToken({ email, exp: Date.now() + 8 * 3600e3 }), email, role: data.role || 'super' });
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
  let qq = sb.from('users').select('id,uid_code,name,email,phone,country_code,auto_bot,created_at,activated_at').order('created_at', { ascending: false }).limit(100);
  if (q) qq = qq.or('email.ilike.%' + q + '%,name.ilike.%' + q + '%,phone.ilike.%' + q + '%,uid_code.ilike.%' + q + '%');
  const { data } = await qq; const ids = (data || []).map(u => u.id);
  const { data: bal } = ids.length ? await sb.from('balances').select('*').in('user_id', ids) : { data: [] };
  const bm = {}; (bal || []).forEach(b => { bm[b.user_id] = b; });
  return send(res, 200, { users: (data || []).map(u => ({ uid: u.uid_code, name: u.name, email: u.email, mobile: (u.country_code || '') + ' ' + (u.phone || ''), bot: u.auto_bot, registered: u.created_at, activated: u.activated_at, deposit: +(bm[u.id] ? bm[u.id].deposit_balance : 0), earnings: +(bm[u.id] ? bm[u.id].earnings_balance : 0) })) });
};
R['GET admin/audit'] = async (req, res) => { const { data } = await sb.from('audit_log').select('*').order('at', { ascending: false }).limit(200); return send(res, 200, { audit: data || [] }); };
R['GET admin/history'] = async (req, res) => {
  const [d, w] = await Promise.all([sb.from('deposit_requests').select('*').neq('status', 'pending').order('created_at', { ascending: false }).limit(50), sb.from('withdrawal_requests').select('*').neq('status', 'pending').order('created_at', { ascending: false }).limit(50)]);
  const { data: gp } = await sb.from('gateway_payments').select('id,user_id,amount,status,credited,created_at').order('created_at', { ascending: false }).limit(50);
  return send(res, 200, { deposits: d.data || [], withdrawals: w.data || [], gateway: gp || [] });
};
R['POST admin/run-bots'] = async (req, res) => { const r = await settleAll(); audit(actorOf(req), 'bots.run', r); return send(res, 200, Object.assign({ ok: true, decisions: r.bot_decisions }, r)); };

// ---------- Lock an existing cycle ----------
// ---------- NOWPayments deposits ----------
const sortDeep = o => Array.isArray(o) ? o.map(sortDeep) : (o && typeof o === 'object') ? Object.keys(o).sort().reduce((a, k) => { a[k] = sortDeep(o[k]); return a; }, {}) : o;
const NP_BASE = () => process.env.NOWPAYMENTS_API_URL || 'https://api.nowpayments.io/v1';
R['POST deposit/create'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  if (!process.env.NOWPAYMENTS_API_KEY) return send(res, 503, { error: 'Online payment is not enabled yet' });
  const amount = Number(b.amount); if (!(amount >= 5 && amount <= 5000)) return send(res, 400, { error: 'Amount must be between $5 and $5000' });
  const since = new Date(Date.now() - 3600e3).toISOString();
  const { count } = await sb.from('gateway_payments').select('id', { count: 'exact', head: true }).eq('user_id', u.id).gte('created_at', since);
  if (count >= 10) return send(res, 429, { error: 'Too many payment attempts. Try again later.' });
  const { data: row, error } = await sb.from('gateway_payments').insert({ user_id: u.id, amount }).select('id').single();
  if (error) return send(res, 400, { error: error.message });
  const base = process.env.PUBLIC_URL || ('https://' + req.headers.host);
  let inv;
  try {
    const r = await fetch(NP_BASE() + '/invoice', { method: 'POST', headers: { 'x-api-key': process.env.NOWPAYMENTS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ price_amount: amount, price_currency: 'usd', order_id: row.id, order_description: 'ADCE deposit', ipn_callback_url: base + '/api/gateway/nowpayments', success_url: base + '/?paid=1', cancel_url: base + '/' }) });
    inv = await r.json(); if (!r.ok || !inv.invoice_url) throw new Error('gateway');
  } catch (e) { await sb.from('gateway_payments').update({ status: 'failed' }).eq('id', row.id); return send(res, 502, { error: 'Could not start the payment. Please try again.' }); }
  await sb.from('gateway_payments').update({ np_invoice_id: String(inv.id || ''), invoice_url: inv.invoice_url }).eq('id', row.id);
  audit('user:' + u.email, 'deposit.gateway_start', { amount, order: row.id });
  return send(res, 200, { ok: true, order_id: row.id, invoice_url: inv.invoice_url });
};
R['GET deposit/status'] = async (req, res) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const { data } = await sb.from('gateway_payments').select('status,credited,amount').eq('id', String(req.query.id || '')).eq('user_id', u.id).maybeSingle();
  if (!data) return send(res, 404, { error: 'not found' });
  return send(res, 200, data);
};
R['POST gateway/nowpayments'] = async (req, res, b) => {
  const secret = process.env.NOWPAYMENTS_IPN_SECRET;
  if (!secret) return send(res, 503, { error: 'not configured' });
  const given = String(req.headers['x-nowpayments-sig'] || '');
  const calc = crypto.createHmac('sha512', secret).update(JSON.stringify(sortDeep(b))).digest('hex');
  if (!given || !safeEq(given.toLowerCase(), calc)) { audit('gateway', 'ipn.bad_signature', null); return send(res, 403, { error: 'bad signature' }); }
  const { data: row } = await sb.from('gateway_payments').select('*').eq('id', String(b.order_id || '')).maybeSingle();
  if (!row) {
    // a client paying a revenue invoice: verify the client payment automatically
    const { data: cp } = await sb.from('client_payments').select('*').eq('id', String(b.order_id || '')).maybeSingle();
    if (!cp) return send(res, 200, { ok: true, ignored: true });
    const st = String(b.payment_status || '');
    await sb.from('client_payments').update({ np_status: st }).eq('id', cp.id);
    if (st === 'finished' && !cp.verified) {
      if (!(Number(b.actually_paid) >= Number(b.pay_amount) * 0.995)) { audit('gateway', 'client_payment.underpaid', { id: cp.id }); return send(res, 200, { ok: true, underpaid: true }); }
      const { data: ok } = await sb.from('client_payments').update({ verified: true, received_at: new Date().toISOString() }).eq('id', cp.id).eq('verified', false).select('id');
      if (ok && ok.length) audit('gateway', 'client_payment.verified', { id: cp.id, amount: cp.amount, client: cp.client_id });
    }
    return send(res, 200, { ok: true });
  }
  const status = String(b.payment_status || '');
  await sb.from('gateway_payments').update({ status, np_payment_id: b.payment_id ? String(b.payment_id) : row.np_payment_id, updated_at: new Date().toISOString() }).eq('id', row.id);
  if (status === 'finished' && !row.credited) {
    const paidOk = Number(b.actually_paid) >= Number(b.pay_amount) * 0.995;          // underpayments are not credited automatically
    if (!paidOk) { audit('gateway', 'ipn.underpaid', { order: row.id, paid: b.actually_paid, due: b.pay_amount }); return send(res, 200, { ok: true, underpaid: true }); }
    const { data: claimed } = await sb.from('gateway_payments').update({ credited: true }).eq('id', row.id).eq('credited', false).select('id');   // claim once, so a repeated callback cannot credit twice
    if (claimed && claimed.length) {
      const { error } = await sb.from('ledger').insert({ user_id: row.user_id, kind: 'deposit', amount: row.amount, note: 'np:' + row.id });
      if (error) { await sb.from('gateway_payments').update({ credited: false }).eq('id', row.id); return send(res, 500, { error: 'credit failed' }); }
      push.ledger(row.user_id, 'deposit', row.amount);
      audit('gateway', 'deposit.credited', { order: row.id, amount: row.amount, user: String(row.user_id).slice(0, 8) });
    }
  }
  return send(res, 200, { ok: true });
};

// ---------- Client revenue: payment link (auto-verified) + funding dashboard ----------
R['POST admin/client-invoice'] = async (req, res, b) => {
  if (!process.env.NOWPAYMENTS_API_KEY) return send(res, 503, { error: 'Payment gateway is not configured' });
  const amount = Number(b.amount); if (!(amount > 0)) return send(res, 400, { error: 'Amount required' });
  const { data: cl } = await sb.from('clients').select('id,name').eq('id', b.client_id).maybeSingle();
  if (!cl) return send(res, 404, { error: 'Client not found' });
  const { data: row, error } = await sb.from('client_payments').insert({ client_id: cl.id, amount, bank_ref: 'NOWPayments pending', verified: false }).select('id').single();
  if (error) return send(res, 400, { error: error.message });
  const base = process.env.PUBLIC_URL || ('https://' + req.headers.host);
  try {
    const r = await fetch(NP_BASE() + '/invoice', { method: 'POST', headers: { 'x-api-key': process.env.NOWPAYMENTS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ price_amount: amount, price_currency: 'usd', order_id: row.id, order_description: 'ADCE client payment: ' + cl.name, ipn_callback_url: base + '/api/gateway/nowpayments' }) });
    const inv = await r.json(); if (!r.ok || !inv.invoice_url) throw new Error('gateway');
    await sb.from('client_payments').update({ np_invoice_id: String(inv.id || ''), invoice_url: inv.invoice_url, bank_ref: 'NOWP:' + String(inv.id || row.id) }).eq('id', row.id);
    audit(actorOf(req), 'client_payment.link', { client: cl.id, amount });
    return send(res, 200, { ok: true, payment_id: row.id, invoice_url: inv.invoice_url });
  } catch (e) { await sb.from('client_payments').delete().eq('id', row.id); return send(res, 502, { error: 'Could not create the payment link' }); }
};
async function simOn() { const { data } = await sb.from('app_settings').select('value').eq('key', 'simulation_mode').maybeSingle(); return !!data && String(data.value) === 'on'; }
// TEST ONLY: records a verified client payment without a real gateway. Works only while the admin has switched Simulation mode ON.
R['POST admin/simulate-payment'] = async (req, res, b) => {
  if (!(await simOn())) return send(res, 403, { error: 'Simulation mode is OFF. Turn it on in Revenue & Payouts first.' });
  const amount = Number(b.amount); if (!(amount > 0) || amount > 1000000) return send(res, 400, { error: 'Enter a valid amount' });
  let cid = b.client_id;
  if (!cid) {
    const { data: ex } = await sb.from('clients').select('id').eq('contract_ref', 'SIMULATED-TEST').maybeSingle();
    if (ex) cid = ex.id; else { const { data: nc, error } = await sb.from('clients').insert({ name: 'Simulated Client (TEST)', contract_ref: 'SIMULATED-TEST' }).select('id').single(); if (error) return send(res, 400, { error: error.message }); cid = nc.id; }
  }
  const { data: row, error } = await sb.from('client_payments').insert({ client_id: cid, amount, bank_ref: 'SIMULATED-TEST', verified: true, simulated: true, received_at: new Date().toISOString() }).select('id').single();
  if (error) return send(res, 400, { error: error.message });
  audit(actorOf(req), 'client_payment.simulated', { id: row.id, amount, client: cid });
  return send(res, 200, { ok: true, payment_id: row.id, simulated: true });
};
R['GET admin/revenue'] = async (req, res) => {
  const [pos, { data: cps }, { data: cyc }, { data: usr }, { data: cl }, { data: led }] = await Promise.all([
    payoutPosition(),
    sb.from('client_payments').select('id,client_id,amount,verified,simulated,np_status,invoice_url,bank_ref,received_at').order('received_at', { ascending: false }).limit(50),
    sb.from('cycles').select('user_id,principal').eq('status', 'active').limit(20000),
    sb.from('users').select('id,auto_bot').limit(50000), sb.from('clients').select('id,name,contract_ref'),
    sb.from('ledger').select('kind,amount,created_at').in('kind', ['decision_reward', 'referral_bonus']).gte('created_at', dayStart().toISOString())]);
  const bot = new Set((usr || []).filter(u => u.auto_bot).map(u => u.id));
  let needLo = 0, needHi = 0;
  (cyc || []).forEach(c => { const b = RATE[bot.has(c.user_id) ? 'bot' : 'manual']; needLo += Number(c.principal) * b[0] / 100; needHi += Number(c.principal) * b[1] / 100; });
  const bonusMax = 1.30;   // decision income + the 10 team levels (30% in total)
  const paidToday = (led || []).reduce((a, r) => a + Number(r.amount), 0);
  return send(res, 200, { revenue: pos.revenue, paid: pos.paid, share: pos.share, available: pos.available,
    need_min_per_day: r6(needLo), need_max_per_day: r6(needHi * bonusMax), paid_today: r6(paidToday),
    days_of_cover: needHi > 0 ? r6(pos.available / (needHi * bonusMax)) : null, clients: cl || [], payments: cps || [], simulation: await simOn(), simulated_total: r6((cps || []).filter(x => x.simulated && x.verified).reduce((a, x) => a + Number(x.amount), 0)), active_packages: (cyc || []).length });
};

R['POST lock'] = async (req, res, b) => {
  const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
  const days = Number(b.days); if (!LK.LOCK_DAYS.includes(days)) return send(res, 400, { error: LK.lockError() });
  const { data: c } = await sb.from('cycles').select('*').eq('id', b.cycle_id).eq('user_id', u.id).maybeSingle();
  if (!c || c.status !== 'active') return send(res, 404, { error: 'Active cycle not found' });
  if (c.lock_until && new Date(c.lock_until) > new Date()) return send(res, 400, { error: 'This cycle is already locked until ' + new Date(c.lock_until).toLocaleDateString('en-GB') });
  const bonus = LK.lockBonusFor(days);
  const { data: upd, error } = await sb.from('cycles').update({ lock_days: days, lock_bonus_pct: bonus, lock_until: new Date(Date.now() + days * 864e5).toISOString() }).eq('id', c.id).select().single();
  if (error) return send(res, 400, { error: error.message });
  audit('user:' + u.email, 'package.lock', { cycle: c.id, days, bonus });
  return send(res, 200, { ok: true, bonus_pct: bonus, cycle: upd });
};

// ---------- Forgot password (email OTP) ----------
R['POST auth/forgot'] = async (req, res, b) => {
  const email = String(b.email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { error: 'Enter a valid email' });
  if (!process.env.RESEND_API_KEY) return send(res, 503, { error: 'Email service is not configured yet. Please contact support.' });
  const { data: usr } = await sb.from('users').select('id,name').eq('email', email).maybeSingle();
  const since = new Date(Date.now() - 15 * 60e3).toISOString();
  const { count } = await sb.from('password_otps').select('id', { count: 'exact', head: true }).eq('email', email).gte('created_at', since);
  if (count >= 3) return send(res, 429, { error: 'Too many requests. Please try again in 15 minutes.' });
  const generic = { ok: true, note: 'If this email is registered, a 6-digit code has been sent. It is valid for 10 minutes.' };
  if (!usr) { await sb.from('password_otps').insert({ email, code_hash: 'none', expires_at: new Date().toISOString(), used: true }); return send(res, 200, generic); }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await sb.from('password_otps').insert({ email, code_hash: otpHash(email, code), expires_at: new Date(Date.now() + 10 * 60e3).toISOString() });
  try {
    await sendMail(email, 'ADCE password reset code: ' + code, '<div style="font-family:Arial,sans-serif;max-width:420px"><h2 style="margin:0 0 8px">ADCE password reset</h2><p>Hello ' + escH(usr.name) + ',</p><p>Your verification code is:</p><p style="font-size:30px;letter-spacing:6px;font-weight:700">' + code + '</p><p>It is valid for 10 minutes. If you did not ask for this, ignore this email; your password is unchanged.</p></div>', 'Your ADCE verification code is ' + code + '. It is valid for 10 minutes.');
  } catch (e) { return send(res, e.code || 502, { error: e.message }); }
  audit('user:' + email, 'password.otp_sent', null);
  return send(res, 200, generic);
};
R['POST auth/reset'] = async (req, res, b) => {
  const email = String(b.email || '').trim().toLowerCase(), otp = String(b.otp || '').trim(), pw = String(b.password || '');
  if (!/^\d{6}$/.test(otp)) return send(res, 400, { error: 'Enter the 6-digit code' });
  if (pw.length < 6) return send(res, 400, { error: 'Password must be at least 6 characters' });
  const { data: row } = await sb.from('password_otps').select('*').eq('email', email).eq('used', false).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!row || new Date(row.expires_at) < new Date()) return send(res, 400, { error: 'Code expired. Request a new one.' });
  if (row.attempts >= 5) return send(res, 429, { error: 'Too many wrong attempts. Request a new code.' });
  if (!safeEq(otpHash(email, otp), row.code_hash)) { await sb.from('password_otps').update({ attempts: row.attempts + 1 }).eq('id', row.id); audit('user:' + email, 'password.otp_failed', null); return send(res, 400, { error: 'Wrong code' }); }
  const { data: usr } = await sb.from('users').select('id,name,ref_code,uid_code,created_at').eq('email', email).maybeSingle();
  if (!usr) return send(res, 400, { error: 'Account not found' });
  const { error } = await sb.auth.admin.updateUserById(usr.id, { password: pw });
  if (error) return send(res, 400, { error: error.message });
  await sb.from('password_otps').update({ used: true }).eq('email', email);
  audit('user:' + email, 'password.reset', null);
  const when = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' }) + ' IST';
  let emailed = true;
  try {
    await sendMail(email, 'ADCE password changed - your slip', '<div style="font-family:Arial,sans-serif;max-width:440px"><h2 style="margin:0 0 8px">ADCE Password Reset Slip</h2><table cellpadding="6" style="border-collapse:collapse;width:100%"><tr><td>User name</td><td><b>' + escH(usr.name) + '</b></td></tr><tr><td>User ID</td><td><b>' + escH(usr.uid_code) + '</b></td></tr><tr><td>Email</td><td><b>' + escH(email) + '</b></td></tr><tr><td>Referral code</td><td><b>' + escH(usr.ref_code) + '</b></td></tr><tr><td>Password</td><td><b>Changed successfully</b></td></tr><tr><td>Date</td><td><b>' + escH(when) + '</b></td></tr></table><p style="color:#666;font-size:12px">For your security the password itself is never sent by email. If this was not you, reset it again and contact support.</p></div>',
      'ADCE Password Reset Slip\nUser name: ' + usr.name + '\nUser ID: ' + usr.uid_code + '\nEmail: ' + email + '\nReferral code: ' + usr.ref_code + '\nPassword: changed successfully\nDate: ' + when);
  } catch (e) { emailed = false; }
  return send(res, 200, { ok: true, emailed, slip: { name: usr.name, uid: usr.uid_code, email, ref_code: usr.ref_code, date: when } });
};

R['POST admin/close-auto'] = async (req, res) => {
  const r = await settleAll(); audit(actorOf(req), 'income.settle_all', r); return send(res, 200, r);
};

const push = require('../lib/push.js')(R, { sb, send, authed, audit, actorOf });
const growth = require('../lib/growth.js')(R, { sb, send, authed, audit, actorOf, payoutPosition, push });
const adminApi = require('../lib/admin-routes.js')(R, { growth, push, sb, anon, send, audit, actorOf, payoutPosition, settleAll, hashPw, safeEq, adminTok, authed, dropStatus, dropMaintenance, RATE, NP_BASE });

module.exports = async (req, res) => {
  try {
    const route = String(req.query.r || '').replace(/\/$/, '');
    const h = R[req.method + ' ' + route];
    if (!h) return send(res, 404, { error: 'not found' });
    if (route.startsWith('admin/')) { const g = await adminApi.gate(req, route, req.method); if (g) return send(res, g.status, { error: g.error }); }
    else if (!route.startsWith('auth/admin') && !['health', 'config', 'cron/daily', 'cron/greet-morning', 'cron/greet-afternoon', 'cron/greet-evening', 'gateway/nowpayments'].includes(route)) {
      const m = await maintenance(); if (m.on) return send(res, 503, { error: m.msg || 'ADCE is under maintenance. Please try again shortly.' });
    }
    const out = await h(req, res, req.body && typeof req.body === 'object' ? req.body : {});
    await push.flush();   // queued phone notifications go out before the function freezes
    return out;
  } catch (e) { try { await push.flush(); } catch (x) {} return send(res, 500, { error: e.message }); }
};
