// Growth features, both paid ONLY from verified client revenue (the database blocks anything else):
//  1) Referral Bonus  - one-time % of a referral's first cycle, paid to the sponsor. Admin switch, OFF by default.
//  2) Weekly Team Pool  - a share of the week's verified revenue, split by activity points (own decisions + L1-L3 team activity).
'use strict';
const LK = require('./locks.js');
const DAY = 864e5;
const iso = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => iso(new Date(new Date(s + 'T00:00:00Z').getTime() + n * DAY));
const weekStart = s => { const d = new Date(s + 'T00:00:00Z'); const back = (d.getUTCDay() + 6) % 7; return iso(new Date(d.getTime() - back * DAY)); };   // Monday
const r6 = x => +Number(x).toFixed(6);
const r2 = x => Math.round(Number(x) * 100) / 100;

module.exports = function (R, C) {
  const { sb, send, authed, audit, actorOf, payoutPosition, push } = C;

  // ---------- settings ----------
  const DEF = { activation_bonus_on: 'off', activation_bonus_pct: '5', activation_bonus_max: '250', pool_on: 'on', pool_pct: '4', pool_min_days: '3', pool_cap_pct: '10' };
  async function cfg() {
    const { data } = await sb.from('app_settings').select('key,value').in('key', Object.keys(DEF));
    const o = Object.assign({}, DEF); (data || []).forEach(r => { o[r.key] = r.value; });
    return { abOn: o.activation_bonus_on === 'on', abPct: Math.min(100, Math.max(0, Number(o.activation_bonus_pct) || 0)), abMax: Math.max(0, Number(o.activation_bonus_max) || 0),
      poolOn: o.pool_on !== 'off', poolPct: Math.min(100, Math.max(0, Number(o.pool_pct) || 0)), minDays: Math.max(1, Math.min(7, Math.round(Number(o.pool_min_days) || 3))), capPct: Math.min(100, Math.max(1, Number(o.pool_cap_pct) || 10)) };
  }
  const setSetting = (key, value) => sb.from('app_settings').upsert({ key, value: String(value) }, { onConflict: 'key' });

  // ================= 1) ACTIVATION BONUS =================
  async function hasActiveCycle(uid) { const { count } = await sb.from('cycles').select('id', { count: 'exact', head: true }).eq('user_id', uid).eq('status', 'active'); return (count || 0) > 0; }

  // Called after a cycle is created. Only the referral's FIRST cycle counts (referred_id is unique).
  async function onCycleActivated(userId, cycle) {
    try {
      const c = await cfg(); if (!c.abOn || !(c.abPct > 0)) return null;
      const { data: u } = await sb.from('users').select('id,referred_by').eq('id', userId).maybeSingle();
      if (!u || !u.referred_by) return null;
      const principal = Number(cycle.principal), due = r6(Math.min(principal * c.abPct / 100, c.abMax || Infinity));
      if (!(due > 0)) return null;
      const { data: had } = await sb.from('activation_bonuses').select('id').eq('referred_id', u.id).limit(1);
      if (had && had.length) return null;   // first cycle only
      const { error } = await sb.from('activation_bonuses').insert({ sponsor_id: u.referred_by, referred_id: u.id, cycle_id: cycle.id || null, principal, pct: c.abPct, amount_due: due });
      if (error) return null;   // already exists: one-time only
      audit('system', 'activation_bonus.created', { referred: u.id, sponsor: u.referred_by, due });
      return await payPending();
    } catch (e) { return null; }
  }
  // Pays pending bonuses oldest first, never more than the verified revenue still available. The sponsor must have an active cycle.
  async function payPending() {
    const out = { paid: 0, count: 0 };
    try {
      const c = await cfg(); if (!c.abOn) return out;
      const { data: rows } = await sb.from('activation_bonuses').select('id,sponsor_id,referred_id,amount_due,amount_paid').eq('status', 'pending').order('created_at', { ascending: true }).limit(200);
      if (!rows || !rows.length) return out;
      let avail = (await payoutPosition()).available;
      for (const r of rows) {
        if (avail <= 0.000001) break;
        if (!(await hasActiveCycle(r.sponsor_id))) continue;
        const left = r6(Number(r.amount_due) - Number(r.amount_paid)), pay = r6(Math.min(left, avail));
        if (!(pay > 0)) continue;
        const { error } = await sb.from('ledger').insert({ user_id: r.sponsor_id, kind: 'activation_bonus', amount: pay, ref_id: r.referred_id, note: 'activation:' + String(r.referred_id).slice(0, 8) });
        if (error) continue;
        const paid = r6(Number(r.amount_paid) + pay), done = paid >= Number(r.amount_due) - 0.000001;
        await sb.from('activation_bonuses').update({ amount_paid: paid, status: done ? 'paid' : 'pending', paid_at: done ? new Date().toISOString() : null }).eq('id', r.id);
        avail -= pay; out.paid = r6(out.paid + pay); out.count++;
        push.ledger(r.sponsor_id, 'activation_bonus', pay);
      }
    } catch (e) {}
    return out;
  }

  // ================= 2) WEEKLY TEAM POOL =================
  // A day is "complete" for a member when they answered at least as many tasks as their daily limit (from their active cycles).
  async function tiersFor() { const { data } = await sb.from('capacity_tiers').select('min_deposit,daily_decisions'); return (data || []).map(t => ({ min: Number(t.min_deposit), n: Number(t.daily_decisions) })); }
  const limitFor = (tiers, principal) => tiers.filter(t => t.min <= principal).reduce((m, t) => Math.max(m, t.n), 0);

  async function poolCompute(start, end, c) {
    const endEx = addDays(end, 1);
    const [{ data: decs }, { data: cyc }, tiers, { data: tr }] = await Promise.all([
      sb.from('decisions').select('user_id,submitted_at').gte('submitted_at', start + 'T00:00:00Z').lt('submitted_at', endEx + 'T00:00:00Z').limit(200000),
      sb.from('cycles').select('user_id,principal').eq('status', 'active').limit(100000),
      tiersFor(),
      sb.from('referral_tree').select('ancestor,descendant,level').lte('level', 3).limit(200000)]);
    const principal = {}; (cyc || []).forEach(x => { principal[x.user_id] = (principal[x.user_id] || 0) + Number(x.principal); });
    const cnt = {}; (decs || []).forEach(d => { const day = String(d.submitted_at).slice(0, 10); const k = d.user_id + '|' + day; cnt[k] = (cnt[k] || 0) + 1; });
    const complete = {};   // user -> Set(day)
    for (const k of Object.keys(cnt)) { const [u, day] = k.split('|'); const N = limitFor(tiers, principal[u] || 0); if (N > 0 && cnt[k] >= N) (complete[u] = complete[u] || new Set()).add(day); }
    const team = {};       // ancestor -> member-days (a team member only counts on a day the ancestor also completed)
    (tr || []).forEach(t => { const a = complete[t.ancestor], d = complete[t.descendant]; if (!a || !d) return; let n = 0; d.forEach(day => { if (a.has(day)) n++; }); if (n) team[t.ancestor] = (team[t.ancestor] || 0) + n; });
    const rows = [];
    for (const u of Object.keys(complete)) {
      const own = complete[u].size, teamDays = (team[u] || 0) * 0.5, streak = own >= 7 ? 2 : 0;
      const active = (principal[u] || 0) > 0;
      rows.push({ user_id: u, own_days: own, team_days: teamDays, streak_bonus: streak, points: r6(own + teamDays + streak), eligible: active && own >= c.minDays });
    }
    return rows;
  }
  const periodOf = dateStr => { const s = weekStart(dateStr); return { start: s, end: addDays(s, 6) }; };
  async function revenueIn(start, end) {
    const { data } = await sb.from('client_payments').select('amount,verified,received_at').eq('verified', true).gte('received_at', start + 'T00:00:00Z').lt('received_at', addDays(end, 1) + 'T00:00:00Z').limit(50000);
    return r6((data || []).reduce((a, x) => a + Number(x.amount), 0));
  }
  function split(rows, poolAmount, capPct) {
    const el = rows.filter(r => r.eligible && r.points > 0), total = el.reduce((a, r) => a + r.points, 0), cap = poolAmount * capPct / 100;
    return el.map(r => ({ user_id: r.user_id, reward: total ? Math.floor(Math.min(poolAmount * r.points / total, cap) * 100) / 100 : 0 }));   // rounded DOWN to cents so the total never exceeds the pool
  }
  async function poolPreview(dateStr) {
    const c = await cfg(), p = periodOf(dateStr || iso(new Date()));
    const [rows, rev, pos] = await Promise.all([poolCompute(p.start, p.end, c), revenueIn(p.start, p.end), payoutPosition()]);
    const pool = c.poolOn ? r2(Math.max(0, Math.min(rev * c.poolPct / 100, pos.available))) : 0;
    return { c, p, rows, revenue: rev, pool, shares: split(rows, pool, c.capPct) };
  }

  // Closes one week: computes points, stores them and pays rewards. Safe to call twice (unique period).
  async function closeRound(dateStr, by, early) {
    const c = await cfg(), p = periodOf(dateStr);
    if (!c.poolOn) return { error: 'The team pool is switched off.' };
    if (!early && p.end >= iso(new Date())) return { error: 'This week is not over yet (' + p.start + ' to ' + p.end + ').' };
    const { data: ex } = await sb.from('pool_rounds').select('id,status').eq('period_start', p.start).maybeSingle();
    if (ex) return { error: 'This week is already closed.' };
    const pv = await poolPreview(p.start);
    const { data: round, error } = await sb.from('pool_rounds').insert({ period_start: p.start, period_end: p.end, pct: c.poolPct, revenue_base: pv.revenue, pool_amount: pv.pool, members: pv.shares.filter(s => s.reward > 0).length, status: 'closing', created_by: by || 'system' }).select().single();
    if (error) return { error: /duplicate|unique/i.test(error.message) ? 'This week is already closed.' : error.message };
    const reward = {}; pv.shares.forEach(s => { reward[s.user_id] = s.reward; });
    let distributed = 0;
    const ptsRows = pv.rows.map(r => ({ round_id: round.id, user_id: r.user_id, own_days: r.own_days, team_days: r.team_days, streak_bonus: r.streak_bonus, points: r.points, reward: 0 }));
    // Pool rewards count toward the member's 2x cap: they are paid into active cycles that still have room (oldest first).
    const payIds = Object.keys(reward).filter(k => reward[k] > 0), room = {};
    if (payIds.length) { const { data: cy } = await sb.from('cycles').select('id,user_id,cap,earned,created_at').eq('status', 'active').in('user_id', payIds).order('created_at', { ascending: true }); (cy || []).forEach(x => { (room[x.user_id] = room[x.user_id] || []).push({ id: x.id, left: r6(Number(x.cap) - Number(x.earned)) }); }); }
    for (const r of pv.rows) {
      let want = reward[r.user_id] || 0, got = 0; if (!(want > 0)) { if (r.own_days > 0) push.notify(r.user_id, 'team', { title: 'Weekly pool closed', body: 'This week\'s team pool has closed. You were active ' + r.own_days + ' day' + (r.own_days === 1 ? '' : 's') + '. A new week starts now.', tag: 'pool-close', url: '/?p=team' }); continue; }
      for (const cy of (room[r.user_id] || [])) {
        if (!(want > 0)) break;
        const part = Math.floor(Math.min(want, cy.left) * 100) / 100; if (!(part > 0)) continue;
        const { error: le } = await sb.from('ledger').insert({ user_id: r.user_id, kind: 'pool_reward', amount: part, cycle_id: cy.id, note: 'pool:' + p.start });
        if (le) continue;   // blocked by the revenue rule or the 2x cap: nothing is paid beyond them
        got = r6(got + part); want = r6(want - part);
      }
      if (!(got > 0)) continue;
      distributed = r6(distributed + got); ptsRows.find(x => x.user_id === r.user_id).reward = got; push.ledger(r.user_id, 'pool_reward', got);
    }
    if (ptsRows.length) await sb.from('pool_points').insert(ptsRows);
    await sb.from('pool_rounds').update({ distributed, status: 'closed' }).eq('id', round.id);
    audit(by ? 'admin:' + by : 'system', 'pool.close', { period: p.start, pool: pv.pool, distributed, members: pv.shares.filter(s => s.reward > 0).length });
    return { ok: true, period: p, pool: pv.pool, distributed, revenue: pv.revenue };
  }

  // Called from the daily cron: on Sunday (UTC) closes the week that ends today, then retries pending referral bonuses.
  async function cron() {
    const out = { activation_paid: 0, pool: null };
    try { out.activation_paid = (await payPending()).paid; } catch (e) {}
    try { const today = iso(new Date()); if (new Date().getUTCDay() === 0) out.pool = await closeRound(today, null, true); } catch (e) {}
    return out;
  }

  // ---------- member routes ----------
  let cache = { t: 0, v: null };
  R['GET pool'] = async (req, res) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    const c = await cfg();
    if (!c.poolOn) return send(res, 200, { on: false });
    if (!cache.v || Date.now() - cache.t > 60000) cache = { t: Date.now(), v: await poolPreview() };
    const pv = cache.v, me = pv.rows.find(r => r.user_id === u.id), mine = pv.shares.find(s => s.user_id === u.id);
    const { data: last } = await sb.from('pool_points').select('points,reward,round_id').eq('user_id', u.id).order('round_id', { ascending: false }).limit(1);
    let lastRound = null;
    if (last && last[0]) { const { data: rd } = await sb.from('pool_rounds').select('period_start,period_end,pool_amount').eq('id', last[0].round_id).maybeSingle(); if (rd) lastRound = { start: rd.period_start, end: rd.period_end, pool: rd.pool_amount, points: last[0].points, reward: last[0].reward }; }
    const end = new Date(pv.p.end + 'T23:59:59Z'), daysLeft = Math.max(0, Math.ceil((end - Date.now()) / DAY));
    const active = await hasActiveCycle(u.id);
    return send(res, 200, { on: true, pct: pv.c.poolPct, period: pv.p, days_left: daysLeft, pool_estimate: pv.pool, min_days: pv.c.minDays, cap_pct: pv.c.capPct, has_package: active,
      me: { own_days: me ? me.own_days : 0, team_days: me ? me.team_days : 0, streak_bonus: me ? me.streak_bonus : 0, points: me ? me.points : 0, eligible: !!(me && me.eligible), estimate: mine ? mine.reward : 0 },
      participants: pv.rows.filter(r => r.eligible).length, last: lastRound });
  };

  // Public plan facts for the "Compensation plan" page: live numbers, so the page never drifts from the rules.
  let planCache = { t: 0, v: null };
  R['GET plan'] = async (req, res) => {
    if (!planCache.v || Date.now() - planCache.t > 60000) {
      const c = await cfg();
      const [t, l] = await Promise.all([
        sb.from('capacity_tiers').select('*').order('min_deposit', { ascending: true }),
        sb.from('referral_levels').select('level,pct').eq('enabled', true).order('level', { ascending: true })]);
      planCache = { t: Date.now(), v: {
        tiers: (t.data || []).map((x, i) => ({ min: Number(x.min_deposit), decisions: Number(x.daily_decisions), rank: x.name || LK.DEFAULT_RANK_NAMES[i] || ('Tier ' + (i + 1)) })),
        levels: (l.data || []).map(x => ({ level: Number(x.level), pct: Number(x.pct) })),
        locks: LK.LOCKS.map(l => ({ days: l[0], pct: l[1] })),
        activation: { on: c.abOn === true || c.abOn === 'on', pct: c.abPct, max: c.abMax },
        pool: { on: c.poolOn, pct: c.poolPct, min_days: c.minDays, cap_pct: c.capPct } } };
    }
    return send(res, 200, planCache.v);
  };

  // Member "Bonuses" page: every income stream with live totals.
  const STREAMS = ['decision_reward', 'referral_bonus', 'activation_bonus', 'pool_reward', 'admin_credit'];
  R['GET bonuses'] = async (req, res) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    const [lg, pend, c] = await Promise.all([
      sb.from('ledger').select('kind,amount,created_at').eq('user_id', u.id).in('kind', STREAMS).order('created_at', { ascending: false }).limit(50000),
      sb.from('activation_bonuses').select('amount_due,amount_paid').eq('sponsor_id', u.id).eq('status', 'pending').limit(1000),
      cfg()]);
    const now = Date.now(), dayStart = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime(), wk = now - 7 * DAY;
    const out = {}; STREAMS.forEach(k => { out[k] = { total: 0, today: 0, week: 0, count: 0, last: null }; });
    (lg.data || []).forEach(x => { const o = out[x.kind], a = Number(x.amount), t = new Date(x.created_at).getTime(); o.total += a; o.count++; if (t >= dayStart) o.today += a; if (t >= wk) o.week += a; if (!o.last || t > new Date(o.last).getTime()) o.last = x.created_at; });
    Object.values(out).forEach(o => { o.total = r2(o.total); o.today = r2(o.today); o.week = r2(o.week); });
    const pending = r2((pend.data || []).reduce((a, x) => a + Math.max(0, Number(x.amount_due) - Number(x.amount_paid)), 0));
    return send(res, 200, { streams: out, total: r2(STREAMS.reduce((a, k) => a + out[k].total, 0)), today: r2(STREAMS.reduce((a, k) => a + out[k].today, 0)), week: r2(STREAMS.reduce((a, k) => a + out[k].week, 0)),
      referral: { on: c.abOn, pct: c.abPct, max: c.abMax, pending }, pool_on: c.poolOn });
  };

  // ---------- admin routes (module "bonus") ----------
  const nameMap = async ids => { const o = {}; if (!ids.length) return o; const { data } = await sb.from('users').select('id,name,uid_code').in('id', ids); (data || []).forEach(x => { o[x.id] = { name: x.name, uid: x.uid_code }; }); return o; };
  R['GET admin/growth'] = async (req, res) => {
    const c = await cfg(), pv = await poolPreview();
    const [{ data: ab }, { data: rounds }] = await Promise.all([
      sb.from('activation_bonuses').select('id,sponsor_id,referred_id,principal,pct,amount_due,amount_paid,status,created_at,paid_at').order('created_at', { ascending: false }).limit(200),
      sb.from('pool_rounds').select('*').order('period_start', { ascending: false }).limit(26)]);
    const nm = await nameMap([...new Set([].concat((ab || []).flatMap(x => [x.sponsor_id, x.referred_id]), pv.rows.map(r => r.user_id).slice(0, 2000)))]);
    const top = pv.rows.slice().sort((a, b) => b.points - a.points).slice(0, 15).map(r => { const s = pv.shares.find(x => x.user_id === r.user_id); return Object.assign({}, r, { name: (nm[r.user_id] || {}).name, uid: (nm[r.user_id] || {}).uid, estimate: s ? s.reward : 0 }); });
    const sum = (arr, k) => r2((arr || []).reduce((a, x) => a + Number(x[k] || 0), 0));
    return send(res, 200, { settings: { activation_bonus_on: c.abOn, activation_bonus_pct: c.abPct, activation_bonus_max: c.abMax, pool_on: c.poolOn, pool_pct: c.poolPct, pool_min_days: c.minDays, pool_cap_pct: c.capPct },
      activation: { pending: (ab || []).filter(x => x.status === 'pending').length, pending_amount: r2((ab || []).filter(x => x.status === 'pending').reduce((a, x) => a + Number(x.amount_due) - Number(x.amount_paid), 0)), paid_amount: sum(ab, 'amount_paid'),
        rows: (ab || []).map(x => ({ id: x.id, sponsor: nm[x.sponsor_id] || null, referred: nm[x.referred_id] || null, principal: x.principal, pct: x.pct, due: x.amount_due, paid: x.amount_paid, status: x.status, created_at: x.created_at })) },
      pool: { period: pv.p, revenue: pv.revenue, pool: pv.pool, participants: pv.rows.filter(r => r.eligible).length, top, rounds: rounds || [], paid_total: sum(rounds, 'distributed') } });
  };
  R['POST admin/growth-settings'] = async (req, res, b) => {
    const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
    const changes = {};
    if (b.activation_bonus_on !== undefined) changes.activation_bonus_on = b.activation_bonus_on ? 'on' : 'off';
    if (b.activation_bonus_pct !== undefined) { const n = num(b.activation_bonus_pct, 0, 20); if (n === null) return send(res, 400, { error: 'Referral bonus must be between 0% and 20%.' }); changes.activation_bonus_pct = n; }
    if (b.activation_bonus_max !== undefined) { const n = num(b.activation_bonus_max, 0, 5000); if (n === null) return send(res, 400, { error: 'Maximum bonus must be between $0 and $5000.' }); changes.activation_bonus_max = n; }
    if (b.pool_on !== undefined) changes.pool_on = b.pool_on ? 'on' : 'off';
    if (b.pool_pct !== undefined) { const n = num(b.pool_pct, 0, 20); if (n === null) return send(res, 400, { error: 'Pool share must be between 0% and 20% of verified revenue.' }); changes.pool_pct = n; }
    if (b.pool_min_days !== undefined) { const n = num(b.pool_min_days, 1, 7); if (n === null) return send(res, 400, { error: 'Minimum days must be 1 to 7.' }); changes.pool_min_days = Math.round(n); }
    if (b.pool_cap_pct !== undefined) { const n = num(b.pool_cap_pct, 1, 100); if (n === null) return send(res, 400, { error: 'Per-member cap must be 1% to 100% of the pool.' }); changes.pool_cap_pct = n; }
    if (!Object.keys(changes).length) return send(res, 400, { error: 'Nothing to change.' });
    for (const k of Object.keys(changes)) { const { error } = await setSetting(k, changes[k]); if (error) return send(res, 400, { error: error.message }); }
    cache = { t: 0, v: null };
    audit(actorOf(req), 'growth.settings', changes);
    let paid = null; if (changes.activation_bonus_on === 'on') paid = await payPending();
    return send(res, 200, { ok: true, paid });
  };
  R['POST admin/activation-bonus-pay'] = async (req, res) => { const r = await payPending(); audit(actorOf(req), 'activation_bonus.pay', r); return send(res, 200, r); };
  R['POST admin/activation-bonus-cancel'] = async (req, res, b) => {
    const { data, error } = await sb.from('activation_bonuses').update({ status: 'cancelled' }).eq('id', String(b.id || '')).eq('status', 'pending').select('id,amount_due,amount_paid').maybeSingle();
    if (error || !data) return send(res, 404, { error: 'Pending bonus not found.' });
    audit(actorOf(req), 'activation_bonus.cancel', { id: data.id, unpaid: r6(Number(data.amount_due) - Number(data.amount_paid)) });
    return send(res, 200, { ok: true });
  };
  R['POST admin/pool-close'] = async (req, res, b) => {
    const who = (req.admin && req.admin.email) || 'key';
    const r = await closeRound(String(b.date || iso(new Date(Date.now() - 7 * DAY))).slice(0, 10), who, !!b.early);
    return r.error ? send(res, 400, r) : send(res, 200, r);
  };

  return { onCycleActivated, payPending, cron, poolPreview, closeRound, cfg };
};
