// One place for the lock periods and the rank names, so the API, the admin panel and the plan page never disagree.
'use strict';
// [days, extra % on decision income while the lock is running] - spread evenly from 5% to 50%
const LOCKS = [[7, 5], [15, 12.5], [30, 20], [60, 27.5], [120, 35], [240, 42.5], [365, 50]];
const LOCK_DAYS = LOCKS.map(l => l[0]);
const lockBonusFor = d => { const r = LOCKS.find(l => l[0] === Number(d)); return r ? r[1] : 0; };
const lockError = () => 'Lock must be ' + LOCK_DAYS.slice(0, -1).join(', ') + ' or ' + LOCK_DAYS[LOCK_DAYS.length - 1] + ' days';

// Rank = the capacity tier the member's total active cycle amount reaches (same rule as daily decisions).
const DEFAULT_RANK_NAMES = ['Starter', 'Basic', 'Growth', 'Pro', 'Elite'];
// tiers: [{ min, n, name? }] in any order. Returns null when the member has no active cycle.
function rankFor(total, tiers) {
  const t = (tiers || []).slice().sort((a, b) => a.min - b.min).map((x, i) => ({ min: Number(x.min), n: Number(x.n), name: x.name || DEFAULT_RANK_NAMES[i] || ('Tier ' + (i + 1)), level: i + 1 }));
  const amt = Number(total) || 0; if (!t.length || amt < t[0].min) return null;
  let cur = t[0]; for (const x of t) if (amt >= x.min) cur = x;
  const nx = t.find(x => x.min > amt) || null;
  return { name: cur.name, level: cur.level, of: t.length, daily: cur.n, min: cur.min, next: nx ? { name: nx.name, min: nx.min, need: Math.round((nx.min - amt) * 100) / 100 } : null };
}
module.exports = { LOCKS, LOCK_DAYS, lockBonusFor, lockError, rankFor, DEFAULT_RANK_NAMES };
