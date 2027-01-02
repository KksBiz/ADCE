// Web Push (free, standards-based): browser push services (Google / Apple / Mozilla) deliver the message.
// No third-party account or paid API. The VAPID key pair is generated once and stored in the push_keys table.
// Usage from other modules:  push.ledger(userId, kind, amount)  /  push.notify(userId, category, payload)  -> queued
// The request handler awaits push.flush() before it ends, so sends are not lost when the serverless function freezes.
'use strict';
const CATS = ['reminders', 'earnings', 'team', 'promos'];
const DEFAULT_PREFS = { reminders: true, earnings: true, team: true, promos: false };
const money = n => '$' + (Math.round(Number(n) * 100) / 100).toFixed(2);

module.exports = function (R, C) {
  const { sb, send, authed, audit, actorOf } = C;
  const wp = C.webpush || require('web-push');
  const SEND_TIMEOUT = 5000, FLUSH_BUDGET = 8500, CONCURRENCY = 25;
  let keys = null, queue = [];

  async function loadKeys() {
    if (keys) return keys;
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) return (keys = { pub: process.env.VAPID_PUBLIC_KEY, priv: process.env.VAPID_PRIVATE_KEY });
    let { data } = await sb.from('push_keys').select('public_key,private_key').eq('id', 1).maybeSingle();
    if (!data) {
      const k = wp.generateVAPIDKeys();
      await sb.from('push_keys').insert({ id: 1, public_key: k.publicKey, private_key: k.privateKey });   // a concurrent first call may lose the race: re-read below
      ({ data } = await sb.from('push_keys').select('public_key,private_key').eq('id', 1).maybeSingle());
    }
    if (!data) throw new Error('push keys unavailable');
    return (keys = { pub: data.public_key, priv: data.private_key });
  }
  const subject = () => process.env.PUBLIC_URL || 'https://adce-zeta.vercel.app';
  const absUrl = u => String(u || '/').startsWith('/') ? String(u || '/') : '/';   // only same-origin paths

  // ---------- queue ----------
  function notify(uid, cat, p) {
    if (!uid || !CATS.includes(cat) || !p || !p.title) return;
    const key = uid + '|' + (p.tag || '');
    if (p.tag && p.amount !== undefined) {
      const ex = queue.find(q => q.key === key);
      if (ex) { ex.p.amount += Number(p.amount) || 0; ex.p.body = p.fmt ? p.fmt(ex.p.amount) : ex.p.body; return; }
    }
    queue.push({ key, uid, cat, p: Object.assign({}, p, { amount: p.amount === undefined ? undefined : Number(p.amount) || 0 }) });
    if (queue.length > 5000) queue.length = 5000;
  }
  const broadcast = (cat, p) => notify('*', cat, p);
  const MSG = {
    decision_reward: a => ({ cat: 'earnings', title: 'Decision reward credited', fmt: x => money(x) + ' was added to your earnings wallet.', tag: 'income', url: '/?p=history' }),
    referral_bonus: a => ({ cat: 'team', title: 'Team bonus credited', fmt: x => money(x) + ' team bonus was added to your earnings wallet.', tag: 'team-bonus', url: '/?p=team' }),
    deposit: a => ({ cat: 'earnings', title: 'Deposit credited', fmt: x => money(x) + ' was added to your deposit wallet.', tag: 'deposit', url: '/?p=history' }),
    admin_credit: a => ({ cat: 'earnings', title: 'Credit added to your account', fmt: x => money(x) + ' was added to your earnings wallet.', tag: 'credit', url: '/?p=history' }),
    deposit_refund: a => ({ cat: 'earnings', title: 'Refund added', fmt: x => money(x) + ' was returned to your deposit wallet.', tag: 'refund', url: '/?p=history' }),
    activation_bonus: a => ({ cat: 'team', title: 'Referral bonus credited', fmt: x => money(x) + ' referral bonus for your friend starting a cycle was added to your earnings wallet.', tag: 'activation', url: '/?p=team' }),
    pool_reward: a => ({ cat: 'team', title: 'Team pool reward', fmt: x => money(x) + ' from this week\'s team pool was added to your earnings wallet.', tag: 'pool', url: '/?p=team' }),
    earnings_refund: a => ({ cat: 'earnings', title: 'Withdrawal returned', fmt: x => money(x) + ' was returned to your earnings wallet.', tag: 'refund', url: '/?p=history' })
  };
  // Money event from the ledger -> queued notification (amount must be positive)
  function ledger(uid, kind, amount) {
    const m = MSG[kind]; const a = Number(amount); if (!m || !(a > 0)) return;
    const x = m(a); notify(uid, x.cat, { title: x.title, body: x.fmt(a), tag: x.tag, url: x.url, amount: a, fmt: x.fmt });
  }

  // ---------- sending ----------
  async function sendOne(row, payload, k) {
    const sub = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
    const body = JSON.stringify({ title: payload.title, body: payload.body || '', url: absUrl(payload.url), tag: payload.tag || undefined });
    let timer; const t = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { statusCode: 0 })), SEND_TIMEOUT); });
    try { await Promise.race([wp.sendNotification(sub, body, { TTL: 86400, urgency: 'high', vapidDetails: { subject: subject(), publicKey: k.pub, privateKey: k.priv } }), t]); return { ok: true }; }
    catch (e) { return { ok: false, gone: e.statusCode === 404 || e.statusCode === 410, code: e.statusCode }; }
    finally { clearTimeout(timer); }
  }
  async function flush() {
    if (!queue.length) return { sent: 0 };
    const items = queue; queue = [];
    const started = Date.now(); let sent = 0, failed = 0; const dead = [];
    try {
      const k = await loadKeys();
      const ids = [...new Set(items.filter(i => i.uid !== '*').map(i => i.uid))];
      const all = items.some(i => i.uid === '*');
      const rows = [];
      if (ids.length) { const { data } = await sb.from('push_subscriptions').select('id,user_id,endpoint,p256dh,auth,prefs').in('user_id', ids); rows.push(...(data || [])); }
      if (all) { const { data } = await sb.from('push_subscriptions').select('id,user_id,endpoint,p256dh,auth,prefs').limit(5000); rows.push(...(data || [])); }
      const jobs = [];
      for (const it of items) {
        const targets = it.uid === '*' ? rows : rows.filter(r => r.user_id === it.uid);
        for (const r of targets) {
          const pr = Object.assign({}, DEFAULT_PREFS, r.prefs || {});
          if (pr[it.cat] === false) continue;
          jobs.push({ r, p: it.p });
        }
      }
      let i = 0;
      const worker = async () => { while (i < jobs.length && Date.now() - started < FLUSH_BUDGET) { const j = jobs[i++]; const o = await sendOne(j.r, j.p, k); if (o.ok) sent++; else { failed++; if (o.gone) dead.push(j.r.id); } } };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
      if (dead.length) await sb.from('push_subscriptions').delete().in('id', dead);
    } catch (e) { /* notifications must never break the money flow */ }
    return { sent, failed, removed: dead.length };
  }

  // ---------- member routes ----------
  const validSub = s => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string' && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;
  const cleanPrefs = p => { const o = {}; for (const c of CATS) o[c] = p && p[c] !== undefined ? !!p[c] : DEFAULT_PREFS[c]; return o; };

  R['GET push/key'] = async (req, res) => {
    try { const k = await loadKeys(); return send(res, 200, { key: k.pub }); } catch (e) { return send(res, 503, { error: 'Notifications are not available right now.' }); }
  };
  R['GET push/status'] = async (req, res) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    const endpoint = String(req.query.endpoint || '');
    const { data } = await sb.from('push_subscriptions').select('endpoint,prefs').eq('user_id', u.id);
    const mine = (data || []).find(r => r.endpoint === endpoint);
    return send(res, 200, { devices: (data || []).length, subscribed: !!mine, prefs: cleanPrefs(mine && mine.prefs) });
  };
  R['POST push/subscribe'] = async (req, res, b) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    if (!validSub(b.subscription)) return send(res, 400, { error: 'Invalid subscription' });
    const { count } = await sb.from('push_subscriptions').select('id', { count: 'exact', head: true }).eq('user_id', u.id);
    const { data: ex } = await sb.from('push_subscriptions').select('id,user_id,prefs').eq('endpoint', b.subscription.endpoint).maybeSingle();
    if (!ex && (count || 0) >= 5) return send(res, 400, { error: 'You can enable notifications on up to 5 devices. Turn one off first.' });
    const row = { user_id: u.id, endpoint: b.subscription.endpoint, p256dh: b.subscription.keys.p256dh, auth: b.subscription.keys.auth, prefs: cleanPrefs(b.prefs !== undefined ? b.prefs : (ex && ex.user_id === u.id ? ex.prefs : undefined)), ua: String(req.headers['user-agent'] || '').slice(0, 200), fail_count: 0 };
    const { error } = await sb.from('push_subscriptions').upsert(row, { onConflict: 'endpoint' });   // same browser, new login: endpoint moves to the current member
    if (error) return send(res, 400, { error: error.message });
    if (!b.silent && (!ex || ex.user_id !== u.id)) notify(u.id, 'earnings', { title: 'Notifications are on', body: 'You will get alerts for income, deposits and withdrawals on this device.', tag: 'welcome', url: '/' });
    return send(res, 200, { ok: true, prefs: row.prefs });
  };
  R['POST push/prefs'] = async (req, res, b) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    const { error } = await sb.from('push_subscriptions').update({ prefs: cleanPrefs(b.prefs) }).eq('user_id', u.id);
    return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true, prefs: cleanPrefs(b.prefs) });
  };
  R['POST push/unsubscribe'] = async (req, res, b) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    let q = sb.from('push_subscriptions').delete().eq('user_id', u.id);
    if (b.endpoint) q = q.eq('endpoint', String(b.endpoint));
    const { error } = await q; return error ? send(res, 400, { error: error.message }) : send(res, 200, { ok: true });
  };
  R['POST push/test'] = async (req, res) => {
    const u = await authed(req); if (!u) return send(res, 401, { error: 'login required' });
    const { count } = await sb.from('push_subscriptions').select('id', { count: 'exact', head: true }).eq('user_id', u.id);
    if (!count) return send(res, 400, { error: 'Turn notifications on first.' });
    notify(u.id, 'earnings', { title: 'Test notification', body: 'If you can read this, phone notifications work.', tag: 'test', url: '/' });
    return send(res, 200, { ok: true });
  };

  // ---------- admin routes (module "cms") ----------
  R['GET admin/push-stats'] = async (req, res) => {
    const [{ count: devices }, { data: us }] = await Promise.all([sb.from('push_subscriptions').select('id', { count: 'exact', head: true }), sb.from('push_subscriptions').select('user_id').limit(5000)]);
    return send(res, 200, { devices: devices || 0, members: new Set((us || []).map(x => x.user_id)).size });
  };
  R['POST admin/push-broadcast'] = async (req, res, b) => {
    const title = String(b.title || '').trim().slice(0, 60), body = String(b.body || '').trim().slice(0, 180);
    if (title.length < 3) return send(res, 400, { error: 'Enter a title (at least 3 characters).' });
    if (!body) return send(res, 400, { error: 'Enter the message.' });
    broadcast('promos', { title, body, url: '/', tag: 'news' });
    audit(actorOf(req), 'push.broadcast', { title });
    return send(res, 200, { ok: true, note: 'Sending to members who turned on Promotions and news.' });
  };

  return { notify, broadcast, ledger, flush, loadKeys, CATS };
};
