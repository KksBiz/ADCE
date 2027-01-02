// ADCE admin API v2 — all /api/admin/* management routes.
// Loaded from api/index.js:  const adminApi = require('../lib/admin-routes.js')(R, ctx);
// Every financial change goes through the append-only ledger AND writes an audit_log row.
const crypto = require('crypto');

module.exports = function (R, C) {
  const { sb, anon, send, audit, actorOf, payoutPosition, settleAll, hashPw, safeEq, adminTok, authed, dropStatus, RATE, NP_BASE } = C;
  const push = C.push || { notify() {}, broadcast() {}, ledger() {} };   // phone notifications (queued, sent before the request ends)

  // ───────────── access control ─────────────
  // module -> which roles may read (r) / write (w)
  const ALL = ['super', 'finance', 'support', 'content', 'viewer'];
  const ACL = {
    dashboard: { r: ALL, w: ['super'] },
    users: { r: ['super', 'finance', 'support', 'viewer'], w: ['super', 'support'] },
    impersonate: { r: ['super'], w: ['super'] },
    tasks: { r: ['super', 'content', 'finance', 'support', 'viewer'], w: ['super', 'content'] },
    evaluation: { r: ['super', 'finance', 'support', 'content', 'viewer'], w: ['super'] },
    deposits: { r: ['super', 'finance', 'support', 'viewer'], w: ['super', 'finance'] },
    cycles: { r: ['super', 'finance', 'support', 'viewer'], w: ['super', 'finance'] },
    ledger: { r: ['super', 'finance', 'support', 'viewer'], w: ['super'] },
    withdrawals: { r: ['super', 'finance', 'support', 'viewer'], w: ['super', 'finance'] },
    referrals: { r: ['super', 'finance', 'support', 'viewer'], w: ['super', 'finance'] },
    ranks: { r: ['super', 'finance', 'support', 'viewer'], w: ['super', 'finance'] },
    bonus: { r: ['super', 'finance', 'viewer'], w: ['super', 'finance'] },
    revenue: { r: ['super', 'finance', 'viewer'], w: ['super', 'finance'] },
    expenses: { r: ['super', 'finance', 'viewer'], w: ['super', 'finance'] },
    tickets: { r: ['super', 'support', 'content', 'viewer'], w: ['super', 'support'] },
    cms: { r: ['super', 'content', 'support', 'viewer'], w: ['super', 'content'] },
    telegram: { r: ['super', 'content'], w: ['super'] },
    gateway: { r: ['super', 'finance'], w: ['super'] },
    admins: { r: ['super'], w: ['super'] },
    reports: { r: ['super', 'finance', 'support', 'viewer'], w: ['super'] },
    security: { r: ['super'], w: ['super'] },
    system: { r: ['super', 'finance', 'content'], w: ['super'] },
    settings: { r: ['super', 'finance'], w: ['super', 'finance'] }
  };
  const MODULES = [
    [/^admin\/(me)$/, null],
    [/^admin\/(overview|stats)$/, 'dashboard'],
    [/^admin\/(users|user|user-edit|user-password|user-create)$/, 'users'],
    [/^admin\/user-login$/, 'impersonate'],
    [/^admin\/(task|tasks|task-edit|task-state|close|close-auto|run-bots|clients)$/, 'tasks'],
    [/^admin\/evaluation$/, 'evaluation'],
    [/^admin\/(requests|approve-deposit|reject-deposit|history|deposits|deposit)$/, 'deposits'],
    [/^admin\/(cycles|cycle-activate|cycle-lock|cycle-close)$/, 'cycles'],
    [/^admin\/ledger$/, 'ledger'],
    [/^admin\/(withdrawals|paid-withdrawal|reject-withdrawal)$/, 'withdrawals'],
    [/^admin\/(team|referrals|commissions|referral-levels|referral-level-save)$/, 'referrals'],
    [/^admin\/(ranks|rank-save|rank-award)$/, 'ranks'],
    [/^admin\/(compensate|growth|growth-settings|activation-bonus-pay|activation-bonus-cancel|pool-close)$/, 'bonus'],
    [/^admin\/(revenue|client|payment|verify|client-invoice|simulate-payment|pnl)$/, 'revenue'],
    [/^admin\/(expenses|expense|expense-delete)$/, 'expenses'],
    [/^admin\/(tickets|ticket|ticket-update)$/, 'tickets'],
    [/^admin\/(cms|cms-save|cms-delete|push-stats|push-broadcast)$/, 'cms'],
    [/^admin\/(telegram|telegram-save|telegram-menu)$/, 'telegram'],
    [/^admin\/(gateway|gateway-ping)$/, 'gateway'],
    [/^admin\/(admins|admin-save)$/, 'admins'],
    [/^admin\/report$/, 'reports'],
    [/^admin\/(audit|security)$/, 'security'],
    [/^admin\/(health|maintenance|settings)$/, 'system'],
    [/^admin\/setting$/, 'settings']
  ];
  const moduleOf = route => { for (const [re, m] of MODULES) if (re.test(route)) return m === null ? '*' : m; return 'system'; };
  const permsOf = role => { const o = {}; for (const k of Object.keys(ACL)) o[k] = ACL[k].w.includes(role) ? 'w' : ACL[k].r.includes(role) ? 'r' : ''; return o; };

  // Returns null when allowed, or { status, error }. Sets req.admin = { email, role }.
  async function gate(req, route, method) {
    const key = req.headers['x-admin-key'];
    if (process.env.ADMIN_KEY && key && safeEq(key, process.env.ADMIN_KEY)) { req.admin = { email: 'key', role: 'super' }; return null; }
    const t = adminTok(req);
    if (!t) return { status: 403, error: 'admin only' };
    const { data: a } = await sb.from('admin_users').select('email,role,active').eq('email', t.email).maybeSingle();
    if (!a || a.active === false) return { status: 403, error: 'admin only' };
    req.admin = { email: a.email, role: a.role || 'super' };
    const m = moduleOf(route); if (m === '*') return null;
    const need = method === 'GET' ? 'r' : 'w';
    if (!ACL[m][need].includes(req.admin.role)) return { status: 403, error: 'Your role (' + req.admin.role + ') has no ' + (need === 'r' ? 'read' : 'write') + ' access to ' + m };
    return null;
  }

  // ───────────── helpers ─────────────
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const r6 = x => +Number(x).toFixed(6);
  const lim = (v, d, m) => Math.max(1, Math.min(m || 500, parseInt(v, 10) || d));
  const clean = s => String(s == null ? '' : s).trim();
  const who = req => (req.admin && req.admin.email) || 'admin';
  const safeQ = s => clean(s).replace(/[,()%*\\]/g, '');
  async function usersMap(ids) {
    ids = [...new Set((ids || []).filter(Boolean))]; const m = {};
    if (!ids.length) return m;
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await sb.from('users').select('id,uid_code,name,email,status').in('id', ids.slice(i, i + 200));
      (data || []).forEach(u => { m[u.id] = u; });
    }
    return m;
  }
  const tag = (m, id) => { const u = m[id]; return u ? { uid: u.uid_code, name: u.name, email: u.email, status: u.status } : { uid: '—', name: 'Deleted user', email: '' }; };
  async function findUser(v) {
    v = clean(v); if (!v) return null;
    let q = sb.from('users').select('*');
    q = UUID.test(v) ? q.eq('id', v) : /^ADCE\d{6}$/i.test(v) ? q.eq('uid_code', v.toUpperCase()) : q.eq('email', v.toLowerCase());
    const { data } = await q.maybeSingle(); return data || null;
  }
  async function bal(uid) { const { data } = await sb.from('balances').select('*').eq('user_id', uid).maybeSingle(); return { deposit: +(data ? data.deposit_balance : 0), earnings: +(data ? data.earnings_balance : 0) }; }
  const dayKey = d => new Date(d).toISOString().slice(0, 10);
  const lastDays = n => { const a = []; for (let i = n - 1; i >= 0; i--) a.push(dayKey(Date.now() - i * 864e5)); return a; };
  const bucket = (rows, field, days, val) => { const m = {}; days.forEach(d => { m[d] = 0; }); (rows || []).forEach(r => { const k = dayKey(r[field]); if (k in m) m[k] += val ? val(r) : 1; }); return days.map(d => r6(m[d])); };
  const ledgerInsert = async (row) => sb.from('ledger').insert(row).select('id').single();

  // ───────────── identity ─────────────
  R['GET admin/me'] = async (req, res) => send(res, 200, { email: req.admin.email, role: req.admin.role, perms: permsOf(req.admin.role) });

  // ───────────── dashboard ─────────────
  R['GET admin/stats'] = async (req, res) => {
    const n = lim(req.query.days, 14, 60), days = lastDays(n), since = new Date(Date.now() - n * 864e5).toISOString();
    const [us, lg, dc, tot, pos, usr] = await Promise.all([
      sb.from('users').select('created_at').gte('created_at', since).limit(50000),
      sb.from('ledger').select('kind,amount,created_at').gte('created_at', since).limit(50000),
      sb.from('decisions').select('submitted_at').gte('submitted_at', since).limit(50000),
      sb.from('balances').select('deposit_balance,earnings_balance').limit(100000),
      payoutPosition(),
      sb.from('users').select('id,uid_code,name,created_at,activated_at').order('created_at', { ascending: false }).limit(6)]);
    const L = lg.data || [], K = ks => L.filter(r => ks.includes(r.kind));
    const sum = (rows, f) => (rows || []).reduce((a, r) => a + Number(f(r)), 0);
    const top = await sb.from('ledger').select('user_id,amount').in('kind', ['decision_reward', 'referral_bonus', 'activation_bonus', 'pool_reward']).gte('created_at', since).limit(50000);
    const by = {}; (top.data || []).forEach(r => { by[r.user_id] = (by[r.user_id] || 0) + Number(r.amount); });
    const topIds = Object.keys(by).sort((a, b) => by[b] - by[a]).slice(0, 5); const um = await usersMap(topIds);
    return send(res, 200, {
      days, signups: bucket(us.data, 'created_at', days),
      deposits: bucket(K(['deposit']), 'created_at', days, r => r.amount),
      rewards: bucket(K(['decision_reward', 'referral_bonus', 'admin_credit', 'activation_bonus', 'pool_reward']), 'created_at', days, r => r.amount),
      withdrawals: bucket(K(['deposit_withdrawal', 'earnings_withdrawal']), 'created_at', days, r => -r.amount),
      decisions: bucket(dc.data, 'submitted_at', days),
      liabilities: { deposit: r6(sum(tot.data, r => r.deposit_balance)), earnings: r6(sum(tot.data, r => r.earnings_balance)) },
      position: pos, newest: (usr.data || []).map(u => ({ uid: u.uid_code, name: u.name, at: u.created_at, active: !!u.activated_at })),
      top_earners: topIds.map(id => Object.assign(tag(um, id), { amount: r6(by[id]) }))
    });
  };

  // ───────────── users ─────────────
  R['GET admin/users'] = async (req, res) => {
    const q = safeQ(req.query.q), st = clean(req.query.status), act = clean(req.query.activated), bot = clean(req.query.bot);
    const off = Math.max(0, parseInt(req.query.offset, 10) || 0), lm = lim(req.query.limit, 50, 200);
    let qq = sb.from('users').select('id,uid_code,name,email,phone,country_code,auto_bot,created_at,activated_at,status,referred_by', { count: 'exact' }).order('created_at', { ascending: false }).range(off, off + lm - 1);
    if (q) qq = qq.or('email.ilike.%' + q + '%,name.ilike.%' + q + '%,phone.ilike.%' + q + '%,uid_code.ilike.%' + q + '%');
    if (['active', 'suspended', 'banned'].includes(st)) qq = qq.eq('status', st);
    if (act === '1') qq = qq.not('activated_at', 'is', null); if (act === '0') qq = qq.is('activated_at', null);
    if (bot === '1') qq = qq.eq('auto_bot', true);
    const { data, count } = await qq; const ids = (data || []).map(u => u.id);
    const { data: b } = ids.length ? await sb.from('balances').select('*').in('user_id', ids) : { data: [] };
    const bm = {}; (b || []).forEach(x => { bm[x.user_id] = x; });
    const sp = await usersMap((data || []).map(u => u.referred_by));
    return send(res, 200, { total: count || (data || []).length, users: (data || []).map(u => ({ id: u.id, uid: u.uid_code, name: u.name, email: u.email, mobile: (u.country_code || '') + ' ' + (u.phone || ''), bot: u.auto_bot, status: u.status, registered: u.created_at, activated: u.activated_at, sponsor: u.referred_by ? (sp[u.referred_by] || {}).uid_code || null : null, deposit: +(bm[u.id] ? bm[u.id].deposit_balance : 0), earnings: +(bm[u.id] ? bm[u.id].earnings_balance : 0) })) });
  };
  R['GET admin/user'] = async (req, res) => {
    const u = await findUser(req.query.id); if (!u) return send(res, 404, { error: 'User not found' });
    const [b, cyc, led, dep, wd, dec, tree, tix, tb] = await Promise.all([bal(u.id),
      sb.from('cycles').select('*').eq('user_id', u.id).order('created_at', { ascending: false }),
      sb.from('ledger').select('*').eq('user_id', u.id).order('created_at', { ascending: false }).limit(60),
      sb.from('deposit_requests').select('*').eq('user_id', u.id).order('created_at', { ascending: false }).limit(20),
      sb.from('withdrawal_requests').select('*').eq('user_id', u.id).order('created_at', { ascending: false }).limit(20),
      sb.from('decisions').select('id,task_id,answer,confidence,by_bot,submitted_at').eq('user_id', u.id).order('submitted_at', { ascending: false }).limit(30),
      sb.from('referral_tree').select('descendant,level').eq('ancestor', u.id),
      sb.from('support_tickets').select('id,subject,status,created_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(10),
      sb.from('ledger').select('amount').eq('user_id', u.id).eq('kind', 'referral_bonus').limit(50000)]);
    let sponsor = null; if (u.referred_by) { const { data: s } = await sb.from('users').select('uid_code,name').eq('id', u.referred_by).maybeSingle(); if (s) sponsor = { uid: s.uid_code, name: s.name }; }
    const lv = {}; (tree.data || []).forEach(t => { lv[t.level] = (lv[t.level] || 0) + 1; });
    const dids = (dec.data || []).map(d => d.id), tids = (dec.data || []).map(d => d.task_id);
    const [sc, tk] = await Promise.all([dids.length ? sb.from('decision_scores').select('*').in('decision_id', dids) : { data: [] }, tids.length ? sb.from('decision_tasks').select('id,question,category').in('id', tids) : { data: [] }]);
    const scm = {}; (sc.data || []).forEach(s => { scm[s.decision_id] = s; }); const tkm = {}; (tk.data || []).forEach(t => { tkm[t.id] = t; });
    const act = (cyc.data || []).filter(c => c.status === 'active');
    const { data: lim2 } = await sb.rpc('daily_limit', { p_user: u.id });
    const safe = Object.assign({}, u); delete safe.referred_by;
    return send(res, 200, { user: safe, sponsor, balances: b, daily_limit: lim2 || 0, active_principal: act.reduce((s, c) => s + Number(c.principal), 0), cycles: cyc.data || [], ledger: led.data || [], deposits: dep.data || [], withdrawals: wd.data || [],
      decisions: (dec.data || []).map(d => ({ at: d.submitted_at, question: (tkm[d.task_id] || {}).question, category: (tkm[d.task_id] || {}).category, answer: d.answer, confidence: d.confidence, bot: d.by_bot, accuracy: (scm[d.id] || {}).accuracy, reward: (scm[d.id] || {}).reward })),
      team: { total: (tree.data || []).length, levels: lv, bonus_earned: r6((tb.data || []).reduce((s, r) => s + Number(r.amount), 0)) }, tickets: tix.data || [] });
  };
  R['POST admin/user-edit'] = async (req, res, b) => {
    const u = await findUser(b.id); if (!u) return send(res, 404, { error: 'User not found' });
    const patch = {}, changes = {};
    const set = (k, v) => { if (v !== undefined && String(v) !== String(u[k] == null ? '' : u[k])) { patch[k] = v; changes[k] = [u[k], v]; } };
    if (b.name !== undefined) { const n = clean(b.name); if (n.length < 2) return send(res, 400, { error: 'Name is too short' }); set('name', n); }
    if (b.country_code !== undefined || b.phone !== undefined) {
      const cc = clean(b.country_code !== undefined ? b.country_code : u.country_code), ph = clean(b.phone !== undefined ? b.phone : u.phone).replace(/[\s-]/g, '');
      if (!/^\+\d{1,4}$/.test(cc) || !/^\d{6,14}$/.test(ph)) return send(res, 400, { error: 'Enter a valid country code and mobile number' });
      const { data: dup } = await sb.from('users').select('id').eq('country_code', cc).eq('phone', ph).neq('id', u.id).maybeSingle();
      if (dup) return send(res, 400, { error: 'This mobile number belongs to another member' });
      set('country_code', cc); set('phone', ph);
    }
    if (b.wallet_address !== undefined) set('wallet_address', clean(b.wallet_address) || null);
    if (b.admin_note !== undefined) set('admin_note', clean(b.admin_note).slice(0, 1000) || null);
    if (b.status !== undefined) { if (!['active', 'suspended', 'banned'].includes(b.status)) return send(res, 400, { error: 'Invalid status' }); set('status', b.status); }
    if (b.auto_bot !== undefined) set('auto_bot', !!b.auto_bot);
    if (b.bot_enabled !== undefined) set('bot_enabled', !!b.bot_enabled);
    if (b.email !== undefined && clean(b.email).toLowerCase() !== u.email) {
      const em = clean(b.email).toLowerCase(); if (!/^\S+@\S+\.\S+$/.test(em)) return send(res, 400, { error: 'Enter a valid email' });
      const { data: dup } = await sb.from('users').select('id').eq('email', em).neq('id', u.id).maybeSingle(); if (dup) return send(res, 400, { error: 'This email belongs to another member' });
      const { error: ae } = await sb.auth.admin.updateUserById(u.id, { email: em, email_confirm: true }); if (ae) return send(res, 400, { error: ae.message });
      patch.email = em; changes.email = [u.email, em];
    }
    if (b.sponsor_uid !== undefined) {
      const su = clean(b.sponsor_uid).toUpperCase();
      if (su === '' || su === 'NONE') { if (u.referred_by) { patch.referred_by = null; changes.sponsor = ['set', 'none']; } }
      else {
        const sp = await findUser(su); if (!sp) return send(res, 400, { error: 'Sponsor ID not found' });
        if (sp.id === u.id) return send(res, 400, { error: 'A member cannot sponsor themselves' });
        const { data: cyc } = await sb.from('referral_tree').select('descendant').eq('ancestor', u.id).eq('descendant', sp.id).limit(1);
        if (cyc && cyc.length) return send(res, 400, { error: 'That sponsor is inside this member\'s own team (would create a loop)' });
        if (sp.id !== u.referred_by) { patch.referred_by = sp.id; changes.sponsor = [u.referred_by, sp.uid_code]; }
      }
    }
    if (!Object.keys(patch).length) return send(res, 200, { ok: true, changed: 0 });
    const { error } = await sb.from('users').update(patch).eq('id', u.id); if (error) return send(res, 400, { error: error.message });
    if (patch.status) dropStatus(u.id);
    audit(actorOf(req), 'user.edit', { user: u.uid_code, changes });
    return send(res, 200, { ok: true, changed: Object.keys(patch).length });
  };
  const tempPw = () => { const c = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 12; i++) s += c[crypto.randomInt(0, c.length)]; return s + '9'; };
  R['POST admin/user-password'] = async (req, res, b) => {
    const u = await findUser(b.id); if (!u) return send(res, 404, { error: 'User not found' });
    const pw = b.password ? String(b.password) : tempPw(); if (pw.length < 6) return send(res, 400, { error: 'Password must be at least 6 characters' });
    const { error } = await sb.auth.admin.updateUserById(u.id, { password: pw }); if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), 'user.password_set', { user: u.uid_code });
    return send(res, 200, { ok: true, password: pw, note: 'Shown once. Share it with the member and ask them to change it.' });
  };
  R['POST admin/user-login'] = async (req, res, b) => {
    const u = await findUser(b.id); if (!u) return send(res, 404, { error: 'User not found' });
    if (u.status !== 'active') return send(res, 400, { error: 'This account is ' + u.status + '. Set it to Active first.' });
    try {
      const { data: lk, error: e1 } = await sb.auth.admin.generateLink({ type: 'magiclink', email: u.email });
      if (e1 || !lk || !lk.properties) throw new Error(e1 ? e1.message : 'link');
      const { data: ss, error: e2 } = await anon().auth.verifyOtp({ token_hash: lk.properties.hashed_token, type: 'magiclink' });
      if (e2 || !ss || !ss.session) throw new Error(e2 ? e2.message : 'session');
      audit(actorOf(req), 'user.impersonate', { user: u.uid_code, reason: clean(b.reason).slice(0, 200) || null });
      return send(res, 200, { ok: true, token: ss.session.access_token, name: u.name, uid: u.uid_code });
    } catch (e) { return send(res, 502, { error: 'Could not create a login session: ' + e.message }); }
  };
  R['POST admin/user-create'] = async (req, res, b) => {
    const name = clean(b.name), email = clean(b.email).toLowerCase(), cc = clean(b.country_code), ph = clean(b.phone).replace(/[\s-]/g, '');
    if (name.length < 2 || !/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { error: 'Name and a valid email are required' });
    if (!/^\+\d{1,4}$/.test(cc) || !/^\d{6,14}$/.test(ph)) return send(res, 400, { error: 'Enter a valid country code and mobile number' });
    const { data: dup } = await sb.from('users').select('id').eq('country_code', cc).eq('phone', ph).maybeSingle(); if (dup) return send(res, 400, { error: 'This mobile number is already registered' });
    let parent = null; if (clean(b.sponsor_uid)) { const sp = await findUser(b.sponsor_uid); if (!sp) return send(res, 400, { error: 'Sponsor ID not found' }); parent = sp.id; }
    const pw = b.password ? String(b.password) : tempPw(); if (pw.length < 6) return send(res, 400, { error: 'Password must be at least 6 characters' });
    const { data: cu, error: e1 } = await sb.auth.admin.createUser({ email, password: pw, email_confirm: true }); if (e1) return send(res, 400, { error: e1.message });
    const { error: e2 } = await sb.from('users').insert({ id: cu.user.id, email, name, referred_by: parent, phone: ph, country_code: cc });
    if (e2) { await sb.auth.admin.deleteUser(cu.user.id); return send(res, 400, { error: e2.message }); }
    const { data: pu } = await sb.from('users').select('uid_code,ref_code').eq('id', cu.user.id).single();
    audit(actorOf(req), 'user.create', { user: pu && pu.uid_code, sponsor: !!parent });
    return send(res, 200, { ok: true, uid: pu && pu.uid_code, ref_code: pu && pu.ref_code, password: pw });
  };

  // ───────────── tasks & evaluation ─────────────
  R['GET admin/clients'] = async (req, res) => { const { data } = await sb.from('clients').select('*').order('created_at', { ascending: false }); return send(res, 200, { clients: data || [] }); };
  R['GET admin/tasks'] = async (req, res) => {
    const st = clean(req.query.status), q = safeQ(req.query.q), lm = lim(req.query.limit, 100, 300);
    let qq = sb.from('decision_tasks').select('*').order('opens_at', { ascending: false }).limit(lm);
    if (q) qq = qq.ilike('question', '%' + q + '%'); if (clean(req.query.category)) qq = qq.eq('category', clean(req.query.category));
    const { data } = await qq; const ids = (data || []).map(t => t.id);
    const { data: dc } = ids.length ? await sb.from('decisions').select('task_id').in('task_id', ids).limit(50000) : { data: [] };
    const cnt = {}; (dc || []).forEach(d => { cnt[d.task_id] = (cnt[d.task_id] || 0) + 1; });
    const { data: cl } = await sb.from('clients').select('id,name'); const cm = {}; (cl || []).forEach(c => { cm[c.id] = c.name; });
    const now = Date.now();
    let rows = (data || []).map(t => ({ id: t.id, question: t.question, options: t.options, category: t.category, value: +t.value_per_decision, auto: t.auto, day: t.day, client: cm[t.client_id] || '—', client_id: t.client_id, opens_at: t.opens_at, closes_at: t.closes_at, decisions: cnt[t.id] || 0,
      state: t.closes_at && new Date(t.closes_at).getTime() <= now ? 'closed' : 'open' }));
    if (st === 'open' || st === 'closed') rows = rows.filter(r => r.state === st);
    const cats = [...new Set((data || []).map(t => t.category).filter(Boolean))].sort();
    return send(res, 200, { tasks: rows, categories: cats });
  };
  R['POST admin/task-edit'] = async (req, res, b) => {
    const { data: t } = await sb.from('decision_tasks').select('*').eq('id', b.id).maybeSingle(); if (!t) return send(res, 404, { error: 'Task not found' });
    const { count } = await sb.from('decisions').select('id', { count: 'exact', head: true }).eq('task_id', t.id);
    const patch = {};
    if (b.value_per_decision !== undefined) { const v = Number(b.value_per_decision); if (!(v > 0)) return send(res, 400, { error: 'Value must be above 0' }); patch.value_per_decision = v; }
    if (b.category !== undefined) patch.category = clean(b.category) || null;
    if (b.closes_at !== undefined) patch.closes_at = b.closes_at ? new Date(b.closes_at).toISOString() : null;
    if (b.question !== undefined || b.options !== undefined) {
      if (count > 0) return send(res, 400, { error: 'Question and options are locked because members already answered this task' });
      if (b.question !== undefined) { if (clean(b.question).length < 8) return send(res, 400, { error: 'Question is too short' }); patch.question = clean(b.question); }
      if (b.options !== undefined) { if (!Array.isArray(b.options) || b.options.length < 2 || b.options.length > 6 || b.options.some(o => !clean(o))) return send(res, 400, { error: 'Give 2 to 6 non-empty options' }); patch.options = b.options.map(clean); }
    }
    if (!Object.keys(patch).length) return send(res, 200, { ok: true, changed: 0 });
    const { error } = await sb.from('decision_tasks').update(patch).eq('id', t.id); if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), 'task.edit', { id: t.id, fields: Object.keys(patch) }); return send(res, 200, { ok: true, changed: Object.keys(patch).length });
  };
  R['POST admin/task-state'] = async (req, res, b) => {
    const { data: t } = await sb.from('decision_tasks').select('id,auto').eq('id', b.id).maybeSingle(); if (!t) return send(res, 404, { error: 'Task not found' });
    if (b.action === 'pause') await sb.from('decision_tasks').update({ closes_at: new Date().toISOString() }).eq('id', t.id);
    else if (b.action === 'resume') await sb.from('decision_tasks').update({ closes_at: null }).eq('id', t.id);
    else if (b.action === 'delete') {
      const { count } = await sb.from('decisions').select('id', { count: 'exact', head: true }).eq('task_id', t.id);
      if (count > 0) return send(res, 400, { error: 'This task has answers, so it cannot be deleted. Pause it instead.' });
      await sb.from('decision_tasks').delete().eq('id', t.id);
    } else return send(res, 400, { error: 'Unknown action' });
    audit(actorOf(req), 'task.' + b.action, { id: t.id }); return send(res, 200, { ok: true });
  };
  R['GET admin/evaluation'] = async (req, res) => {
    if (clean(req.query.task_id)) {
      const { data: t } = await sb.from('decision_tasks').select('*').eq('id', req.query.task_id).maybeSingle(); if (!t) return send(res, 404, { error: 'Task not found' });
      const { data: ds } = await sb.from('decisions').select('id,user_id,answer,confidence,by_bot,submitted_at').eq('task_id', t.id).order('submitted_at', { ascending: false }).limit(2000);
      const ids = (ds || []).map(d => d.id); const { data: sc } = ids.length ? await sb.from('decision_scores').select('*').in('decision_id', ids) : { data: [] };
      const scm = {}; (sc || []).forEach(s => { scm[s.decision_id] = s; }); const um = await usersMap((ds || []).map(d => d.user_id));
      const dist = {}; (ds || []).forEach(d => { dist[d.answer] = (dist[d.answer] || 0) + 1; });
      const maj = Object.keys(dist).sort((a, c) => dist[c] - dist[a])[0];
      return send(res, 200, { task: { id: t.id, question: t.question, options: t.options, category: t.category, value: +t.value_per_decision }, total: (ds || []).length, distribution: dist, majority: maj === undefined ? null : Number(maj),
        agreement: (ds || []).length ? Math.round(100 * (dist[maj] || 0) / ds.length) : 0, decisions: (ds || []).slice(0, 300).map(d => Object.assign(tag(um, d.user_id), { answer: d.answer, confidence: d.confidence, bot: d.by_bot, at: d.submitted_at, accuracy: (scm[d.id] || {}).accuracy, reward: (scm[d.id] || {}).reward })) });
    }
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const { data: ds } = await sb.from('decisions').select('id,user_id,by_bot,submitted_at').gte('submitted_at', since).order('submitted_at', { ascending: false }).limit(5000);
    const ids = (ds || []).map(d => d.id); const sc = [];
    for (let i = 0; i < ids.length; i += 300) { const { data } = await sb.from('decision_scores').select('*').in('decision_id', ids.slice(i, i + 300)); sc.push(...(data || [])); }
    const scm = {}; sc.forEach(s => { scm[s.decision_id] = s; });
    const agg = {}; (ds || []).forEach(d => { const s = scm[d.id]; if (!s) return; const a = agg[d.user_id] || (agg[d.user_id] = { n: 0, acc: 0, rew: 0, bot: 0 }); a.n++; a.acc += Number(s.accuracy || 0); a.rew += Number(s.reward || 0); if (d.by_bot) a.bot++; });
    const ranked = Object.keys(agg).filter(k => agg[k].n >= 3).sort((a, b) => agg[b].acc / agg[b].n - agg[a].acc / agg[a].n).slice(0, 25);
    const um = await usersMap(ranked);
    const all = Object.values(agg); const totalN = all.reduce((s, a) => s + a.n, 0);
    return send(res, 200, { window_days: 7, decisions: (ds || []).length, scored: totalN, avg_accuracy: totalN ? Math.round(all.reduce((s, a) => s + a.acc, 0) / totalN) : 0, bot_share: (ds || []).length ? Math.round(100 * (ds || []).filter(d => d.by_bot).length / ds.length) : 0,
      leaders: ranked.map(id => Object.assign(tag(um, id), { decisions: agg[id].n, avg_accuracy: Math.round(agg[id].acc / agg[id].n), reward: r6(agg[id].rew), bot_share: Math.round(100 * agg[id].bot / agg[id].n) })) });
  };

  // ───────────── deposits / withdrawals ─────────────
  R['GET admin/deposits'] = async (req, res) => {
    const st = clean(req.query.status); let q = sb.from('deposit_requests').select('*').order('created_at', { ascending: false }).limit(lim(req.query.limit, 100, 300));
    if (['pending', 'approved', 'rejected'].includes(st)) q = q.eq('status', st);
    const [{ data }, gp] = await Promise.all([q, sb.from('gateway_payments').select('*').order('created_at', { ascending: false }).limit(50)]);
    const um = await usersMap([...(data || []).map(d => d.user_id), ...(gp.data || []).map(d => d.user_id)]);
    return send(res, 200, { deposits: (data || []).map(d => Object.assign({}, d, { member: tag(um, d.user_id) })), gateway: (gp.data || []).map(d => Object.assign({}, d, { member: tag(um, d.user_id) })) });
  };
  // Manual deposit (payment received off-platform). Optionally activates a package in the same step.
  R['POST admin/deposit'] = async (req, res, b) => {
    const u = await findUser(b.user_id || b.uid); if (!u) return send(res, 404, { error: 'User not found' });
    const amount = Number(b.amount); if (!(amount >= 1 && amount <= 100000)) return send(res, 400, { error: 'Amount must be between 1 and 100000' });
    const ref = clean(b.tx_ref || b.note); if (ref.length < 3) return send(res, 400, { error: 'Add a payment reference (tx hash / receipt no.)' });
    const { data: row, error } = await ledgerInsert({ user_id: u.id, kind: 'deposit', amount, note: 'MANUAL: ' + ref + ' (by ' + who(req) + ')' });
    if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), 'deposit.manual', { user: u.uid_code, amount, ref, ledger: row.id }); push.ledger(u.id, 'deposit', amount);
    let cycle = null;
    if (b.activate) {
      const principal = Number(b.principal || amount); const r = await activate(req, u, principal, b.lock_days);
      if (r.error) return send(res, 200, { ok: true, ledger: row.id, activation_error: r.error });
      cycle = r.cycle;
    }
    return send(res, 200, { ok: true, ledger: row.id, cycle });
  };
  R['GET admin/withdrawals'] = async (req, res) => {
    const st = clean(req.query.status); let q = sb.from('withdrawal_requests').select('*').order('created_at', { ascending: false }).limit(lim(req.query.limit, 100, 300));
    if (['pending', 'paid', 'rejected'].includes(st)) q = q.eq('status', st);
    const { data } = await q; const um = await usersMap((data || []).map(d => d.user_id));
    return send(res, 200, { withdrawals: (data || []).map(d => Object.assign({}, d, { member: tag(um, d.user_id) })) });
  };
  R['POST admin/reject-withdrawal'] = async (req, res, b) => {
    const reason = clean(b.reason); if (reason.length < 3) return send(res, 400, { error: 'Give a reason for the member' });
    const { data: row } = await sb.from('withdrawal_requests').update({ status: 'rejected', reviewed_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'pending').select('*').maybeSingle();
    if (!row) return send(res, 404, { error: 'Pending withdrawal not found (maybe already processed)' });
    const kind = row.wallet === 'deposit' ? 'deposit_refund' : 'earnings_refund';
    const { data: lg, error } = await ledgerInsert({ user_id: row.user_id, kind, amount: Number(row.amount), note: 'REFUND rejected withdrawal: ' + reason + ' (by ' + who(req) + ')' });
    if (error) { await sb.from('withdrawal_requests').update({ status: 'pending', reviewed_at: null }).eq('id', row.id); return send(res, 400, { error: error.message }); }
    push.notify(row.user_id, 'earnings', { title: 'Withdrawal not processed', body: '$' + Number(row.amount).toFixed(2) + ' was returned to your wallet. Reason: ' + reason.slice(0, 100), tag: 'wd-' + row.id, url: '/?p=history' });
    audit(actorOf(req), 'withdrawal.reject', { id: row.id, amount: row.amount, wallet: row.wallet, ledger: lg.id, reason });
    return send(res, 200, { ok: true, refunded: Number(row.amount), wallet: row.wallet, note: row.wallet === 'deposit' ? 'Deposit wallet refunded. A package that was auto-closed by this withdrawal stays closed; activate a new one if needed.' : 'Earnings wallet refunded.' });
  };
  R['POST admin/paid-withdrawal'] = async (req, res, b) => {
    const { data: row } = await sb.from('withdrawal_requests').update({ status: 'paid', tx_hash: clean(b.tx_hash) || null, reviewed_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'pending').select('id,amount,user_id').maybeSingle();
    if (!row) return send(res, 404, { error: 'Pending withdrawal not found (maybe already processed)' });
    push.notify(row.user_id, 'earnings', { title: 'Withdrawal sent', body: '$' + Number(row.amount).toFixed(2) + ' was sent to your wallet address.', tag: 'wd-' + row.id, url: '/?p=history' });
    audit(actorOf(req), 'withdrawal.paid', { id: row.id, amount: row.amount, tx: clean(b.tx_hash) || null }); return send(res, 200, { ok: true });
  };

  // ───────────── packages & cycles ─────────────
  async function activate(req, u, principal, lockDays) {
    const lock = lockDays ? Number(lockDays) : null;
    if (!(principal >= 5 && principal <= 5000)) return { error: 'Package must be between $5 and $5000' };
    if (lock && ![7, 15, 30, 60].includes(lock)) return { error: 'Lock must be 7, 15, 30 or 60 days' };
    const b = await bal(u.id); const { data: act } = await sb.from('cycles').select('principal').eq('user_id', u.id).eq('status', 'active');
    const committed = (act || []).reduce((s, c) => s + Number(c.principal), 0);
    if (principal > b.deposit - committed + 1e-9) return { error: 'Insufficient free deposit balance ($' + r6(b.deposit - committed) + ')' };
    const bonus = lock ? (await sb.rpc('lock_bonus', { d: lock })).data : 0;
    const { data, error } = await sb.from('cycles').insert({ user_id: u.id, principal, lock_days: lock, lock_bonus_pct: bonus || 0, lock_until: lock ? new Date(Date.now() + lock * 864e5).toISOString() : null }).select().single();
    if (error) return { error: error.message };
    audit(actorOf(req), 'package.activate_admin', { user: u.uid_code, principal, lock_days: lock, cycle: data.id });
    if (C.growth) await C.growth.onCycleActivated(u.id, data);
    push.notify(u.id, 'earnings', { title: 'Package activated', body: '$' + Number(principal).toFixed(2) + ' package is now active. Your daily decisions are unlocked.', tag: 'pkg', url: '/?p=decisions' });
    return { cycle: data };
  }
  R['GET admin/cycles'] = async (req, res) => {
    const st = clean(req.query.status), q = safeQ(req.query.q); let uids = null;
    if (q) { const { data } = await sb.from('users').select('id').or('email.ilike.%' + q + '%,name.ilike.%' + q + '%,uid_code.ilike.%' + q + '%').limit(200); uids = (data || []).map(x => x.id); if (!uids.length) return send(res, 200, { cycles: [], totals: {} }); }
    let qq = sb.from('cycles').select('*').order('created_at', { ascending: false }).limit(lim(req.query.limit, 150, 400));
    if (['active', 'complete', 'closed'].includes(st)) qq = qq.eq('status', st); if (uids) qq = qq.in('user_id', uids);
    const { data } = await qq; const um = await usersMap((data || []).map(c => c.user_id));
    const all = await sb.from('cycles').select('status,principal,earned').limit(50000); const t = {};
    (all.data || []).forEach(c => { const x = t[c.status] || (t[c.status] = { n: 0, principal: 0, earned: 0 }); x.n++; x.principal += Number(c.principal); x.earned += Number(c.earned); });
    return send(res, 200, { cycles: (data || []).map(c => Object.assign({}, c, { member: tag(um, c.user_id), pct: c.cap > 0 ? r6(100 * c.earned / c.cap) : 0 })), totals: t });
  };
  R['POST admin/cycle-activate'] = async (req, res, b) => {
    const u = await findUser(b.user_id || b.uid); if (!u) return send(res, 404, { error: 'User not found' });
    const r = await activate(req, u, Number(b.principal), b.lock_days); return r.error ? send(res, 400, { error: r.error }) : send(res, 200, { ok: true, cycle: r.cycle });
  };
  R['POST admin/cycle-lock'] = async (req, res, b) => {
    const { data: c } = await sb.from('cycles').select('*').eq('id', b.id).maybeSingle(); if (!c || c.status !== 'active') return send(res, 404, { error: 'Active package not found' });
    const days = Number(b.days || 0); if (days && ![7, 15, 30, 60].includes(days)) return send(res, 400, { error: 'Lock must be 7, 15, 30 or 60 days (0 removes the lock)' });
    const bonus = days ? (await sb.rpc('lock_bonus', { d: days })).data || 0 : 0;
    const { error } = await sb.from('cycles').update({ lock_days: days || null, lock_bonus_pct: bonus, lock_until: days ? new Date(Date.now() + days * 864e5).toISOString() : null }).eq('id', c.id);
    if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), days ? 'package.lock_admin' : 'package.unlock_admin', { cycle: c.id, days, before: c.lock_days }); return send(res, 200, { ok: true });
  };
  R['POST admin/cycle-close'] = async (req, res, b) => {
    const { data: c } = await sb.from('cycles').update({ status: 'closed' }).eq('id', b.id).eq('status', 'active').select('id,user_id,principal').maybeSingle();
    if (!c) return send(res, 404, { error: 'Active package not found' });
    audit(actorOf(req), 'package.close_admin', { cycle: c.id, principal: c.principal, reason: clean(b.reason) || null }); return send(res, 200, { ok: true });
  };

  // ───────────── ledger & compensation ─────────────
  R['GET admin/ledger'] = async (req, res) => {
    const kind = clean(req.query.kind), from = clean(req.query.from), to = clean(req.query.to); let uid = null;
    if (clean(req.query.user)) { const u = await findUser(req.query.user); if (!u) return send(res, 200, { rows: [], totals: {}, count: 0 }); uid = u.id; }
    const mk = () => { let q = sb.from('ledger').select('*', { count: 'exact' }); if (uid) q = q.eq('user_id', uid); if (kind) q = q.eq('kind', kind); if (from) q = q.gte('created_at', new Date(from).toISOString()); if (to) q = q.lte('created_at', new Date(new Date(to).getTime() + 864e5 - 1).toISOString()); return q; };
    const off = Math.max(0, parseInt(req.query.offset, 10) || 0), lm = lim(req.query.limit, 100, 500);
    const [{ data, count }, tt] = await Promise.all([mk().order('id', { ascending: false }).range(off, off + lm - 1), mk().limit(50000)]);
    const totals = {}; (tt.data || []).forEach(r => { totals[r.kind] = r6((totals[r.kind] || 0) + Number(r.amount)); });
    const um = await usersMap((data || []).map(r => r.user_id));
    return send(res, 200, { count: count || 0, totals, rows: (data || []).map(r => Object.assign({}, r, { member: tag(um, r.user_id) })) });
  };
  R['POST admin/compensate'] = async (req, res, b) => {
    const u = await findUser(b.user_id || b.uid); if (!u) return send(res, 404, { error: 'User not found' });
    const amount = Number(b.amount), reason = clean(b.reason);
    if (!(amount > 0 && amount <= 100000)) return send(res, 400, { error: 'Amount must be above 0 and at most 100000' });
    if (reason.length < 5) return send(res, 400, { error: 'A reason of at least 5 characters is required (it is stored in the ledger and audit log)' });
    if (!['earnings', 'deposit'].includes(b.wallet) || !['credit', 'debit'].includes(b.direction)) return send(res, 400, { error: 'wallet must be earnings|deposit and direction credit|debit' });
    const kind = b.wallet === 'earnings' ? (b.direction === 'credit' ? 'admin_credit' : 'admin_debit') : (b.direction === 'credit' ? 'deposit_refund' : 'deposit_debit');
    const { data: row, error } = await ledgerInsert({ user_id: u.id, kind, amount: b.direction === 'credit' ? amount : -amount, note: 'ADMIN ' + b.direction.toUpperCase() + ': ' + reason + ' (by ' + who(req) + ')' });
    if (error) return send(res, 400, { error: /not funded/.test(error.message) ? 'Blocked: this credit is paid from verified client revenue and there is not enough revenue available. Record a verified client payment first.' : error.message });
    if (b.direction === 'credit') push.ledger(u.id, kind, amount);
    audit(actorOf(req), 'compensation.' + b.direction, { user: u.uid_code, wallet: b.wallet, amount, kind, reason, ledger: row.id });
    return send(res, 200, { ok: true, ledger: row.id, balances: await bal(u.id) });
  };

  // ───────────── referrals & ranks ─────────────
  R['GET admin/referral-levels'] = async (req, res) => { const { data } = await sb.from('referral_levels').select('*').order('level'); return send(res, 200, { levels: data || [] }); };
  R['POST admin/referral-level-save'] = async (req, res, b) => {
    const lv = Number(b.level), pct = Number(b.pct); if (!(lv >= 1 && lv <= 10) || !(pct >= 0 && pct <= 100)) return send(res, 400, { error: 'Level 1-10 and percent 0-100 required' });
    const { error } = await sb.from('referral_levels').upsert({ level: lv, pct, enabled: b.enabled !== false }); if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), 'referral_level.save', { level: lv, pct, enabled: b.enabled !== false }); return send(res, 200, { ok: true });
  };
  R['GET admin/team'] = async (req, res) => {
    const u = await findUser(req.query.user || req.query.id); if (!u) return send(res, 404, { error: 'User not found' });
    const [down, up] = await Promise.all([sb.from('referral_tree').select('descendant,level').eq('ancestor', u.id).limit(5000), sb.from('referral_tree').select('ancestor,level').eq('descendant', u.id)]);
    const ids = (down.data || []).map(d => d.descendant); const um = await usersMap([...ids, ...(up.data || []).map(x => x.ancestor)]);
    const { data: cy } = ids.length ? await sb.from('cycles').select('user_id,principal').in('user_id', ids.slice(0, 1000)).eq('status', 'active') : { data: [] };
    const pr = {}; (cy || []).forEach(c => { pr[c.user_id] = (pr[c.user_id] || 0) + Number(c.principal); });
    const levels = {}; (down.data || []).forEach(d => { const l = levels[d.level] || (levels[d.level] = { count: 0, active: 0, volume: 0 }); l.count++; if (pr[d.descendant]) { l.active++; l.volume += pr[d.descendant]; } });
    return send(res, 200, { user: { uid: u.uid_code, name: u.name }, levels, members: (down.data || []).sort((a, b) => a.level - b.level).slice(0, 500).map(d => Object.assign(tag(um, d.descendant), { level: d.level, principal: pr[d.descendant] || 0 })), upline: (up.data || []).sort((a, b) => a.level - b.level).map(x => Object.assign(tag(um, x.ancestor), { level: x.level })) });
  };
  R['GET admin/referrals'] = async (req, res) => {
    const [us, lg] = await Promise.all([sb.from('users').select('id,referred_by').not('referred_by', 'is', null).limit(50000), sb.from('ledger').select('user_id,amount').eq('kind', 'referral_bonus').limit(50000)]);
    const dir = {}; (us.data || []).forEach(x => { dir[x.referred_by] = (dir[x.referred_by] || 0) + 1; }); const bon = {}; (lg.data || []).forEach(x => { bon[x.user_id] = (bon[x.user_id] || 0) + Number(x.amount); });
    const ids = [...new Set([...Object.keys(dir), ...Object.keys(bon)])].sort((a, b) => (bon[b] || 0) - (bon[a] || 0) || (dir[b] || 0) - (dir[a] || 0)).slice(0, 30); const um = await usersMap(ids);
    return send(res, 200, { total_members_referred: (us.data || []).length, total_bonus: r6(Object.values(bon).reduce((a, b) => a + b, 0)), top: ids.map(id => Object.assign(tag(um, id), { directs: dir[id] || 0, bonus: r6(bon[id] || 0) })) });
  };
  R['GET admin/commissions'] = async (req, res) => {
    let q = sb.from('ledger').select('id,user_id,amount,ref_id,created_at').eq('kind', 'referral_bonus').order('id', { ascending: false }).limit(lim(req.query.limit, 100, 400));
    if (clean(req.query.user)) { const u = await findUser(req.query.user); if (!u) return send(res, 200, { rows: [] }); q = q.eq('user_id', u.id); }
    const { data } = await q; const um = await usersMap([...(data || []).map(r => r.user_id), ...(data || []).map(r => r.ref_id)]);
    const pairs = (data || []).filter(r => r.ref_id).map(r => r.user_id); const { data: tr } = pairs.length ? await sb.from('referral_tree').select('ancestor,descendant,level').in('ancestor', [...new Set(pairs)]) : { data: [] };
    const lm = {}; (tr || []).forEach(t => { lm[t.ancestor + '>' + t.descendant] = t.level; });
    return send(res, 200, { rows: (data || []).map(r => ({ id: r.id, at: r.created_at, amount: +r.amount, to: tag(um, r.user_id), from: r.ref_id ? tag(um, r.ref_id) : null, level: lm[r.user_id + '>' + r.ref_id] || null })) });
  };
  async function rankTable() { const { data } = await sb.from('ranks').select('*').order('id'); return data || []; }
  function rankOf(ranks, directs, vol) { let best = ranks[0] || { id: 0, name: 'Member' }; for (const r of ranks) if (r.enabled && directs >= r.min_directs && vol >= Number(r.min_team_volume) && r.id >= best.id) best = r; return best; }
  async function rankStats() {
    const [us, tr, cy] = await Promise.all([sb.from('users').select('id,referred_by').limit(50000), sb.from('referral_tree').select('ancestor,descendant').limit(200000), sb.from('cycles').select('user_id,principal').eq('status', 'active').limit(50000)]);
    const act = {}; (cy.data || []).forEach(c => { act[c.user_id] = (act[c.user_id] || 0) + Number(c.principal); });
    const directs = {}; (us.data || []).forEach(u => { if (u.referred_by && act[u.id]) directs[u.referred_by] = (directs[u.referred_by] || 0) + 1; });
    const vol = {}; (tr.data || []).forEach(t => { vol[t.ancestor] = (vol[t.ancestor] || 0) + (act[t.descendant] || 0); });
    return { directs, vol, act };
  }
  R['GET admin/ranks'] = async (req, res) => {
    const ranks = await rankTable(); const st = await rankStats(); const ids = Object.keys(st.act).concat(Object.keys(st.directs)); const uniq = [...new Set(ids)];
    const um = await usersMap(uniq.slice(0, 2000)); const dist = {}; ranks.forEach(r => { dist[r.id] = 0; });
    const rows = uniq.map(id => { const rk = rankOf(ranks, st.directs[id] || 0, st.vol[id] || 0); dist[rk.id] = (dist[rk.id] || 0) + 1; const nx = ranks.find(r => r.enabled && r.id > rk.id); return Object.assign(tag(um, id), { id, directs: st.directs[id] || 0, volume: r6(st.vol[id] || 0), rank: rk.name, rank_id: rk.id, next: nx ? { name: nx.name, need_directs: Math.max(0, nx.min_directs - (st.directs[id] || 0)), need_volume: Math.max(0, r6(Number(nx.min_team_volume) - (st.vol[id] || 0))) } : null }); })
      .sort((a, b) => b.rank_id - a.rank_id || b.volume - a.volume).slice(0, 100);
    return send(res, 200, { ranks, distribution: dist, members: rows });
  };
  R['POST admin/rank-save'] = async (req, res, b) => {
    const id = Number(b.id), d = Number(b.min_directs), v = Number(b.min_team_volume), rw = Number(b.reward_usd || 0);
    if (!(id >= 0 && id <= 20) || clean(b.name).length < 2 || !(d >= 0) || !(v >= 0) || !(rw >= 0)) return send(res, 400, { error: 'Rank id, name, directs, volume and reward are required' });
    const { error } = await sb.from('ranks').upsert({ id, name: clean(b.name), min_directs: d, min_team_volume: v, reward_usd: rw, enabled: b.enabled !== false }); if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), 'rank.save', { id, name: b.name, min_directs: d, min_team_volume: v, reward_usd: rw }); return send(res, 200, { ok: true });
  };
  // One-time rank reward, paid from verified client revenue (same funding rule as every payout)
  R['POST admin/rank-award'] = async (req, res, b) => {
    const u = await findUser(b.user_id || b.uid); if (!u) return send(res, 404, { error: 'User not found' });
    const ranks = await rankTable(); const rk = ranks.find(r => r.id === Number(b.rank_id)); if (!rk) return send(res, 404, { error: 'Rank not found' });
    if (!(Number(rk.reward_usd) > 0)) return send(res, 400, { error: 'This rank has no reward amount set' });
    const st = await rankStats(); const cur = rankOf(ranks, st.directs[u.id] || 0, st.vol[u.id] || 0);
    if (cur.id < rk.id) return send(res, 400, { error: 'Member has not reached ' + rk.name + ' yet (current rank: ' + cur.name + ')' });
    const tagNote = 'RANK:' + rk.id + ':' + rk.name; const { data: ex } = await sb.from('ledger').select('id').eq('user_id', u.id).eq('kind', 'admin_credit').like('note', tagNote + '%').limit(1);
    if (ex && ex.length) return send(res, 400, { error: 'This rank reward was already paid to the member' });
    const { data: row, error } = await ledgerInsert({ user_id: u.id, kind: 'admin_credit', amount: Number(rk.reward_usd), note: tagNote + ' reward (by ' + who(req) + ')' });
    if (error) return send(res, 400, { error: /not funded/.test(error.message) ? 'Blocked: not enough verified client revenue to fund this reward.' : error.message });
    push.notify(u.id, 'earnings', { title: rk.name + ' rank reward', body: '$' + Number(rk.reward_usd).toFixed(2) + ' rank reward was added to your earnings wallet.', tag: 'rank', url: '/?p=history' });
    audit(actorOf(req), 'rank.award', { user: u.uid_code, rank: rk.name, amount: rk.reward_usd, ledger: row.id }); return send(res, 200, { ok: true, ledger: row.id });
  };

  // ───────────── revenue & expenses ─────────────
  R['GET admin/expenses'] = async (req, res) => {
    const { data } = await sb.from('expenses').select('*').order('incurred_at', { ascending: false }).limit(lim(req.query.limit, 200, 500)); const by = {};
    (data || []).forEach(e => { by[e.category] = r6((by[e.category] || 0) + Number(e.amount)); });
    return send(res, 200, { expenses: data || [], by_category: by, total: r6((data || []).reduce((s, e) => s + Number(e.amount), 0)) });
  };
  R['POST admin/expense'] = async (req, res, b) => {
    const amount = Number(b.amount), cat = clean(b.category); if (!(amount > 0) || cat.length < 2) return send(res, 400, { error: 'Category and amount are required' });
    const { data, error } = await sb.from('expenses').insert({ category: cat, amount, note: clean(b.note) || null, incurred_at: b.incurred_at || new Date().toISOString().slice(0, 10), created_by: who(req) }).select('id').single();
    if (error) return send(res, 400, { error: error.message }); audit(actorOf(req), 'expense.add', { id: data.id, category: cat, amount }); return send(res, 200, { ok: true, id: data.id });
  };
  R['POST admin/expense-delete'] = async (req, res, b) => {
    const { data } = await sb.from('expenses').delete().eq('id', b.id).select('id,category,amount').maybeSingle(); if (!data) return send(res, 404, { error: 'Expense not found' });
    audit(actorOf(req), 'expense.delete', data); return send(res, 200, { ok: true });
  };
  R['GET admin/pnl'] = async (req, res) => {
    const months = []; for (let i = 5; i >= 0; i--) { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); months.push(d.toISOString().slice(0, 7)); }
    const [cp, lg, ex, pos] = await Promise.all([sb.from('client_payments').select('amount,verified,simulated,received_at').limit(50000), sb.from('ledger').select('kind,amount,created_at').in('kind', ['decision_reward', 'referral_bonus', 'admin_credit']).limit(50000), sb.from('expenses').select('amount,incurred_at').limit(50000), payoutPosition()]);
    const mk = (rows, f, v) => { const m = {}; months.forEach(x => { m[x] = 0; }); (rows || []).forEach(r => { const k = String(f(r)).slice(0, 7); if (k in m) m[k] += v(r); }); return months.map(x => r6(m[x])); };
    const real = (cp.data || []).filter(c => c.verified && !c.simulated), sim = (cp.data || []).filter(c => c.verified && c.simulated), S = (a, f) => a.reduce((s, r) => s + Number(f(r)), 0);
    const revenue = S(real, r => r.amount), simulated = S(sim, r => r.amount), payouts = S(lg.data || [], r => r.amount), exp = S(ex.data || [], r => r.amount);
    return send(res, 200, { months, revenue_by_month: mk(real, r => r.received_at, r => Number(r.amount)), payouts_by_month: mk(lg.data, r => r.created_at, r => Number(r.amount)), expenses_by_month: mk(ex.data, r => r.incurred_at, r => Number(r.amount)),
      totals: { revenue: r6(revenue), simulated_revenue: r6(simulated), payouts: r6(payouts), expenses: r6(exp), net_real: r6(revenue - exp - Math.max(0, payouts - simulated)) }, position: pos });
  };

  // ───────────── support tickets ─────────────
  R['GET admin/tickets'] = async (req, res) => {
    const st = clean(req.query.status); let q = sb.from('support_tickets').select('*').order('created_at', { ascending: false }).limit(lim(req.query.limit, 100, 300));
    if (['open', 'pending', 'resolved', 'closed'].includes(st)) q = q.eq('status', st); const { data } = await q; const um = await usersMap((data || []).map(t => t.user_id));
    const all = await sb.from('support_tickets').select('status').limit(50000); const c = {}; (all.data || []).forEach(t => { c[t.status] = (c[t.status] || 0) + 1; });
    return send(res, 200, { counts: c, tickets: (data || []).map(t => Object.assign({}, t, { member: tag(um, t.user_id) })) });
  };
  R['POST admin/ticket'] = async (req, res, b) => {
    const u = clean(b.user) ? await findUser(b.user) : null; if (clean(b.user) && !u) return send(res, 404, { error: 'User not found' });
    if (clean(b.subject).length < 3) return send(res, 400, { error: 'Subject is required' });
    const { data, error } = await sb.from('support_tickets').insert({ user_id: u ? u.id : null, subject: clean(b.subject), body: clean(b.body), priority: ['low', 'normal', 'high'].includes(b.priority) ? b.priority : 'normal' }).select('id').single();
    if (error) return send(res, 400, { error: error.message }); audit(actorOf(req), 'ticket.create', { id: data.id }); return send(res, 200, { ok: true, id: data.id });
  };
  R['POST admin/ticket-update'] = async (req, res, b) => {
    const p = { updated_at: new Date().toISOString() };
    if (b.status !== undefined) { if (!['open', 'pending', 'resolved', 'closed'].includes(b.status)) return send(res, 400, { error: 'Invalid status' }); p.status = b.status; }
    if (b.priority !== undefined) { if (!['low', 'normal', 'high'].includes(b.priority)) return send(res, 400, { error: 'Invalid priority' }); p.priority = b.priority; }
    if (b.admin_reply !== undefined) { p.admin_reply = clean(b.admin_reply).slice(0, 4000); p.replied_by = who(req); if (p.status === undefined) p.status = 'pending'; }
    const { data } = await sb.from('support_tickets').update(p).eq('id', b.id).select('id,user_id').maybeSingle(); if (!data) return send(res, 404, { error: 'Ticket not found' });
    if (b.admin_reply !== undefined && data.user_id) push.notify(data.user_id, 'earnings', { title: 'Support replied', body: 'We replied to your support request.', tag: 'ticket-' + data.id, url: '/?p=support' });
    audit(actorOf(req), 'ticket.update', { id: b.id, status: p.status, replied: b.admin_reply !== undefined }); return send(res, 200, { ok: true });
  };
  // member-facing (frontend can wire these later)
  R['POST support'] = async (req, res, b) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    if (clean(b.subject).length < 3 || clean(b.body).length < 5) return send(res, 400, { error: 'Please write a subject and a message' });
    const { count } = await sb.from('support_tickets').select('id', { count: 'exact', head: true }).eq('user_id', u.id).eq('status', 'open'); if (count >= 5) return send(res, 429, { error: 'You already have 5 open tickets. Please wait for a reply.' });
    const { error } = await sb.from('support_tickets').insert({ user_id: u.id, subject: clean(b.subject).slice(0, 120), body: clean(b.body).slice(0, 4000) }); return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true });
  };
  R['GET support'] = async (req, res) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    const { data } = await sb.from('support_tickets').select('id,subject,body,status,admin_reply,created_at,updated_at').eq('user_id', u.id).order('created_at', { ascending: false }).limit(50); return send(res, 200, { tickets: data || [] });
  };

  // ───────────── CMS ─────────────
  R['GET admin/cms'] = async (req, res) => { const { data } = await sb.from('cms_items').select('*').order('kind').order('sort').limit(500); return send(res, 200, { items: data || [] }); };
  R['POST admin/cms-save'] = async (req, res, b) => {
    const key = clean(b.key).toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 60); if (!key || clean(b.title).length < 2) return send(res, 400, { error: 'Key and title are required' });
    if (!['faq', 'policy', 'announcement', 'banner', 'page'].includes(b.kind)) return send(res, 400, { error: 'Invalid kind' });
    const { error } = await sb.from('cms_items').upsert({ key, kind: b.kind, title: clean(b.title), body: String(b.body || '').slice(0, 20000), published: !!b.published, sort: parseInt(b.sort, 10) || 0, updated_at: new Date().toISOString(), updated_by: who(req) });
    if (error) return send(res, 400, { error: error.message }); audit(actorOf(req), 'cms.save', { key, kind: b.kind, published: !!b.published }); return send(res, 200, { ok: true, key });
  };
  R['POST admin/cms-delete'] = async (req, res, b) => { const { data } = await sb.from('cms_items').delete().eq('key', b.key).select('key').maybeSingle(); if (!data) return send(res, 404, { error: 'Item not found' }); audit(actorOf(req), 'cms.delete', { key: b.key }); return send(res, 200, { ok: true }); };
  R['GET cms'] = async (req, res) => { const { data } = await sb.from('cms_items').select('key,kind,title,body,sort').eq('published', true).order('sort').limit(300); return send(res, 200, { items: data || [] }); };

  // ───────────── telegram & gateway ─────────────
  const TG_KEYS = ['bot_username', 'miniapp_url', 'welcome_text', 'support_contact'];
  const settingsMap = async keys => { const { data } = await sb.from('app_settings').select('key,value').in('key', keys); const o = {}; (data || []).forEach(r => { o[r.key] = r.value; }); return o; };
  R['GET admin/telegram'] = async (req, res) => {
    const out = { token_set: !!process.env.TELEGRAM_BOT_TOKEN, bot: null, settings: await settingsMap(TG_KEYS) };
    if (out.token_set) { try { const r = await fetch('https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/getMe'); const j = await r.json(); out.bot = j.ok ? { username: j.result.username, name: j.result.first_name, id: j.result.id } : { error: j.description || 'Telegram refused the token' }; } catch (e) { out.bot = { error: 'Could not reach Telegram' }; } }
    return send(res, 200, out);
  };
  R['POST admin/telegram-save'] = async (req, res, b) => {
    for (const k of TG_KEYS) if (b[k] !== undefined) { const { error } = await sb.from('app_settings').upsert({ key: k, value: String(b[k]).slice(0, 1000) }); if (error) return send(res, 400, { error: error.message }); }
    audit(actorOf(req), 'telegram.settings', { keys: TG_KEYS.filter(k => b[k] !== undefined) }); return send(res, 200, { ok: true });
  };
  R['POST admin/telegram-menu'] = async (req, res, b) => {
    if (!process.env.TELEGRAM_BOT_TOKEN) return send(res, 503, { error: 'Set TELEGRAM_BOT_TOKEN in Vercel first' });
    const url = clean(b.url); if (!/^https:\/\//.test(url)) return send(res, 400, { error: 'Mini App URL must start with https://' });
    try { const r = await fetch('https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/setChatMenuButton', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ menu_button: { type: 'web_app', text: clean(b.text).slice(0, 30) || 'Open ADCE', web_app: { url } } }) }); const j = await r.json();
      if (!j.ok) return send(res, 400, { error: j.description || 'Telegram refused' }); } catch (e) { return send(res, 502, { error: 'Could not reach Telegram' }); }
    audit(actorOf(req), 'telegram.menu_button', { url }); return send(res, 200, { ok: true });
  };
  R['GET admin/gateway'] = async (req, res) => {
    const host = req.headers.host, base = process.env.PUBLIC_URL || (host ? 'https://' + host : '');
    return send(res, 200, { nowpayments: { api_key: !!process.env.NOWPAYMENTS_API_KEY, ipn_secret: !!process.env.NOWPAYMENTS_IPN_SECRET, api_url: NP_BASE(), sandbox: /sandbox/.test(NP_BASE()), ipn_url: base + '/api/gateway/nowpayments' },
      email: { resend_key: !!process.env.RESEND_API_KEY, mail_from: process.env.MAIL_FROM || null }, cron: { secret: !!process.env.CRON_SECRET }, public_url: process.env.PUBLIC_URL || null, telegram_token: !!process.env.TELEGRAM_BOT_TOKEN,
      simulation: ((await settingsMap(['simulation_mode'])).simulation_mode || 'off') === 'on' });
  };
  R['POST admin/gateway-ping'] = async (req, res) => {
    if (!process.env.NOWPAYMENTS_API_KEY) return send(res, 503, { error: 'NOWPAYMENTS_API_KEY is not set in Vercel' });
    try { const t0 = Date.now(); const r = await fetch(NP_BASE() + '/status', { headers: { 'x-api-key': process.env.NOWPAYMENTS_API_KEY } }); const j = await r.json().catch(() => ({})); return send(res, 200, { ok: r.ok, http: r.status, message: j.message || null, ms: Date.now() - t0 }); }
    catch (e) { return send(res, 502, { error: 'Could not reach NOWPayments' }); }
  };

  // ───────────── admin accounts / security / system ─────────────
  R['GET admin/admins'] = async (req, res) => {
    const { data } = await sb.from('admin_users').select('id,email,role,active,last_login_at,created_at').order('created_at'); const perms = {}; ALL.forEach(r => { perms[r] = permsOf(r); });
    return send(res, 200, { admins: data || [], roles: ALL, permissions: perms });
  };
  R['POST admin/admin-save'] = async (req, res, b) => {
    const email = clean(b.email).toLowerCase(); if (!/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { error: 'Valid email required' });
    const role = b.role || 'viewer'; if (!ALL.includes(role)) return send(res, 400, { error: 'Invalid role' });
    const { data: ex } = await sb.from('admin_users').select('id,role,active').eq('email', email).maybeSingle();
    if (!ex && String(b.password || '').length < 10) return send(res, 400, { error: 'New admin needs a password of at least 10 characters' });
    if (b.password && String(b.password).length < 10) return send(res, 400, { error: 'Password must be at least 10 characters' });
    const active = b.active !== false;
    if (ex && ex.role === 'super' && ex.active && (role !== 'super' || !active)) {
      const { data: sup } = await sb.from('admin_users').select('id').eq('role', 'super').eq('active', true); if ((sup || []).length <= 1) return send(res, 400, { error: 'You cannot demote or disable the last active super admin' });
    }
    const row = { email, role, active }; if (b.password) row.pw_hash = hashPw(String(b.password));
    const { error } = await sb.from('admin_users').upsert(row, { onConflict: 'email' }); if (error) return send(res, 400, { error: error.message });
    audit(actorOf(req), ex ? 'admin.update' : 'admin.create', { email, role, active, password_changed: !!b.password }); return send(res, 200, { ok: true });
  };
  R['GET admin/audit'] = async (req, res) => {
    let q = sb.from('audit_log').select('*').order('id', { ascending: false }).limit(lim(req.query.limit, 200, 1000));
    if (clean(req.query.action)) q = q.ilike('action', '%' + safeQ(req.query.action) + '%'); if (clean(req.query.actor)) q = q.ilike('actor', '%' + safeQ(req.query.actor) + '%');
    const { data } = await q; return send(res, 200, { audit: data || [] });
  };
  R['GET admin/security'] = async (req, res) => {
    const day = new Date(Date.now() - 864e5).toISOString(), wk = new Date(Date.now() - 7 * 864e5).toISOString();
    const [lg, fl, imp, money] = await Promise.all([
      sb.from('audit_log').select('*').in('action', ['admin.login', 'admin.login_failed', 'admin.setup', 'admin.create', 'admin.update']).order('id', { ascending: false }).limit(100),
      sb.from('audit_log').select('id,actor,at').eq('action', 'admin.login_failed').gte('at', day).limit(1000),
      sb.from('audit_log').select('*').eq('action', 'user.impersonate').order('id', { ascending: false }).limit(30),
      sb.from('audit_log').select('*').or('action.like.compensation.%,action.like.withdrawal.%,action.like.deposit.%,action.like.package.%').gte('at', wk).order('id', { ascending: false }).limit(60)]);
    const bad = {}; (fl.data || []).forEach(r => { bad[r.actor] = (bad[r.actor] || 0) + 1; });
    return send(res, 200, { logins: lg.data || [], failed_24h: (fl.data || []).length, failed_by_actor: bad, impersonations: imp.data || [], money_actions: money.data || [] });
  };
  R['GET admin/settings'] = async (req, res) => { const { data } = await sb.from('app_settings').select('*').order('key'); return send(res, 200, { settings: data || [] }); };
  R['POST admin/maintenance'] = async (req, res, b) => {
    const on = !!b.on; await sb.from('app_settings').upsert({ key: 'maintenance', value: on ? 'on' : 'off' });
    if (b.message !== undefined) await sb.from('app_settings').upsert({ key: 'maintenance_msg', value: clean(b.message).slice(0, 300) });
    C.dropMaintenance(); audit(actorOf(req), 'maintenance.' + (on ? 'on' : 'off'), { message: clean(b.message) || null }); return send(res, 200, { ok: true, on });
  };
  R['GET admin/health'] = async (req, res) => {
    const t0 = Date.now(); const cnt = async t => (await sb.from(t).select('id', { count: 'exact', head: true })).count || 0; const cntK = async (t, k) => (await sb.from(t).select(k, { count: 'exact', head: true })).count || 0;
    const [users, ledger, decisions, tasks, cycles, audits] = await Promise.all([cnt('users'), cnt('ledger'), cnt('decisions'), cnt('decision_tasks'), cnt('cycles'), cnt('audit_log')]); const dbMs = Date.now() - t0;
    const [bl, cy, pos, pd, pw, st] = await Promise.all([sb.from('balances').select('user_id,deposit_balance,earnings_balance').limit(100000), sb.from('cycles').select('user_id,principal,earned,cap,status').limit(50000), payoutPosition(),
      sb.from('deposit_requests').select('id,created_at').eq('status', 'pending'), sb.from('withdrawal_requests').select('id,created_at').eq('status', 'pending'), settingsMap(['maintenance', 'maintenance_msg', 'simulation_mode'])]);
    const B = bl.data || [], C2 = cy.data || [], old = a => (a || []).filter(r => Date.now() - new Date(r.created_at).getTime() > 864e5).length;
    const negative = B.filter(b => Number(b.deposit_balance) < -1e-6 || Number(b.earnings_balance) < -1e-6).length, overCap = C2.filter(c => Number(c.earned) > Number(c.cap) + 1e-6).length;
    const dep = {}; B.forEach(b => { dep[b.user_id] = Number(b.deposit_balance); }); const act = {}; C2.filter(c => c.status === 'active').forEach(c => { act[c.user_id] = (act[c.user_id] || 0) + Number(c.principal); });
    const uncovered = Object.keys(act).filter(u => act[u] > (dep[u] || 0) + 1e-6).length;
    const checks = [
      { name: 'No wallet below zero', ok: negative === 0, detail: negative + ' wallets' },
      { name: 'Payouts within verified client revenue', ok: pos.paid <= pos.revenue + 1e-6, detail: 'paid ' + r6(pos.paid) + ' / revenue ' + r6(pos.revenue) },
      { name: 'No package above its 2x cap', ok: overCap === 0, detail: overCap + ' packages' },
      { name: 'Every active package is backed by deposit', ok: uncovered === 0, detail: uncovered + ' members' },
      { name: 'No deposit waiting over 24h', ok: old(pd.data) === 0, detail: old(pd.data) + ' old / ' + (pd.data || []).length + ' pending' },
      { name: 'No withdrawal waiting over 24h', ok: old(pw.data) === 0, detail: old(pw.data) + ' old / ' + (pw.data || []).length + ' pending' }];
    return send(res, 200, { db_ms: dbMs, counts: { users, ledger, decisions, tasks, cycles, audit: audits },
      env: { SUPABASE_URL: !!process.env.SUPABASE_URL, SUPABASE_SERVICE_KEY: !!process.env.SUPABASE_SERVICE_KEY, SUPABASE_ANON_KEY: !!process.env.SUPABASE_ANON_KEY, ADMIN_KEY: !!process.env.ADMIN_KEY, CRON_SECRET: !!process.env.CRON_SECRET, RESEND_API_KEY: !!process.env.RESEND_API_KEY, NOWPAYMENTS_API_KEY: !!process.env.NOWPAYMENTS_API_KEY, NOWPAYMENTS_IPN_SECRET: !!process.env.NOWPAYMENTS_IPN_SECRET, PUBLIC_URL: !!process.env.PUBLIC_URL, TELEGRAM_BOT_TOKEN: !!process.env.TELEGRAM_BOT_TOKEN },
      maintenance: { on: st.maintenance === 'on', message: st.maintenance_msg || '' }, simulation: st.simulation_mode === 'on', checks, healthy: checks.every(c => c.ok), server_time: new Date().toISOString(), node: process.version, region: process.env.VERCEL_REGION || null });
  };

  // ───────────── reports (flat rows for CSV) ─────────────
  R['GET admin/report'] = async (req, res) => {
    const type = clean(req.query.type), from = clean(req.query.from) ? new Date(req.query.from).toISOString() : null, to = clean(req.query.to) ? new Date(new Date(req.query.to).getTime() + 864e5 - 1).toISOString() : null;
    const rng = (q, f) => { if (from) q = q.gte(f, from); if (to) q = q.lte(f, to); return q; }; let rows = [];
    if (type === 'users') { const { data } = await rng(sb.from('users').select('*'), 'created_at').order('created_at').limit(20000); const sp = await usersMap((data || []).map(u => u.referred_by)); const { data: b } = await sb.from('balances').select('*').limit(100000); const bm = {}; (b || []).forEach(x => { bm[x.user_id] = x; });
      rows = (data || []).map(u => ({ uid: u.uid_code, name: u.name, email: u.email, phone: (u.country_code || '') + u.phone, status: u.status, sponsor: u.referred_by ? (sp[u.referred_by] || {}).uid_code : '', registered: u.created_at, activated: u.activated_at || '', bot: u.auto_bot, deposit_balance: +(bm[u.id] ? bm[u.id].deposit_balance : 0), earnings_balance: +(bm[u.id] ? bm[u.id].earnings_balance : 0) })); }
    else if (type === 'ledger') { const { data } = await rng(sb.from('ledger').select('*'), 'created_at').order('id').limit(20000); const um = await usersMap((data || []).map(r => r.user_id)); rows = (data || []).map(r => ({ id: r.id, at: r.created_at, uid: tag(um, r.user_id).uid, name: tag(um, r.user_id).name, kind: r.kind, amount: +r.amount, note: r.note || '' })); }
    else if (type === 'deposits') { const { data } = await rng(sb.from('deposit_requests').select('*'), 'created_at').order('created_at').limit(20000); const um = await usersMap((data || []).map(r => r.user_id)); rows = (data || []).map(r => ({ at: r.created_at, uid: tag(um, r.user_id).uid, name: tag(um, r.user_id).name, amount: +r.amount, status: r.status, tx: r.tx_hash })); }
    else if (type === 'withdrawals') { const { data } = await rng(sb.from('withdrawal_requests').select('*'), 'created_at').order('created_at').limit(20000); const um = await usersMap((data || []).map(r => r.user_id)); rows = (data || []).map(r => ({ at: r.created_at, uid: tag(um, r.user_id).uid, name: tag(um, r.user_id).name, wallet: r.wallet, amount: +r.amount, address: r.address, status: r.status, tx: r.tx_hash || '' })); }
    else if (type === 'cycles') { const { data } = await rng(sb.from('cycles').select('*'), 'created_at').order('created_at').limit(20000); const um = await usersMap((data || []).map(r => r.user_id)); rows = (data || []).map(r => ({ at: r.created_at, uid: tag(um, r.user_id).uid, name: tag(um, r.user_id).name, principal: +r.principal, cap: +r.cap, earned: +r.earned, lock_days: r.lock_days || '', status: r.status })); }
    else if (type === 'expenses') { const { data } = await rng(sb.from('expenses').select('*'), 'created_at').order('created_at').limit(20000); rows = (data || []).map(r => ({ date: r.incurred_at, category: r.category, amount: +r.amount, note: r.note || '', by: r.created_by || '' })); }
    else return send(res, 400, { error: 'type must be users, ledger, deposits, withdrawals, cycles or expenses' });
    audit(actorOf(req), 'report.export', { type, rows: rows.length, from, to }); return send(res, 200, { type, rows });
  };

  return { gate, permsOf };
};
