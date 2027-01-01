// Built-in question bank for automatic daily decision tasks (no external API needed).
// Every task is a yes/no or multi-choice opinion question scored by crowd majority.
const YN = ['Yes', 'No'];
const UD = ['Higher', 'Lower', 'About the same'];
const CATS = {
  Crypto: {
    t: [
      ['Will {e} close higher today than it opened?', YN],
      ['Will {e} move more than 3% in either direction today?', YN],
      ['Where will {e} trade at the end of today compared with now?', UD],
      ['Will {e} trading volume today be above its 7-day average?', YN],
      ['Which is more likely for {e} this week?', ['New weekly high', 'New weekly low', 'Stays in range']]
    ],
    e: ['Bitcoin', 'Ethereum', 'Solana', 'BNB', 'XRP', 'Cardano', 'Dogecoin', 'Toncoin', 'Avalanche', 'Polkadot', 'Chainlink', 'Litecoin']
  },
  Markets: {
    t: [
      ['Will the {e} close higher today?', YN],
      ['How will the {e} finish this week?', ['Up', 'Down', 'Flat']],
      ['Will the {e} be more volatile today than yesterday?', YN],
      ['Will gold close higher than the US dollar index gains today?', YN]
    ],
    e: ['S&P 500', 'Nasdaq 100', 'Dow Jones', 'Nifty 50', 'Sensex', 'FTSE 100', 'Nikkei 225', 'DAX', 'gold price', 'crude oil price', 'EUR/USD rate', 'USD/INR rate']
  },
  Tech: {
    t: [
      ['Will {e} announce a major new product or feature this month?', YN],
      ['Will {e} shares outperform the tech sector this week?', YN],
      ['Which matters most for {e} in the next year?', ['AI', 'Hardware', 'Services', 'Regulation']],
      ['Will a major outage or security incident be reported for {e} this month?', YN]
    ],
    e: ['Apple', 'Microsoft', 'Google', 'Amazon', 'Meta', 'Nvidia', 'Tesla', 'OpenAI', 'Samsung', 'Netflix', 'Intel', 'Telegram']
  },
  Sports: {
    t: [
      ['Will the favourite win the next big {e} match?', YN],
      ['In the next {e} match, will the total score be above average?', YN],
      ['Which is more likely in the next {e} match?', ['Home win', 'Away win', 'Draw or tie']],
      ['Will the next {e} match go to the last minutes before being decided?', YN]
    ],
    e: ['cricket', 'football', 'tennis', 'basketball', 'hockey', 'baseball', 'Formula 1', 'badminton', 'kabaddi', 'golf']
  },
  Weather: {
    t: [
      ['Will it rain in {e} today?', YN],
      ['Will the high temperature in {e} today be above yesterday?', YN],
      ['How will the weather in {e} feel tomorrow?', ['Warmer', 'Cooler', 'Same']],
      ['Will the air quality in {e} be worse tomorrow than today?', YN]
    ],
    e: ['Delhi', 'Mumbai', 'Patna', 'Kolkata', 'Chennai', 'London', 'New York', 'Dubai', 'Singapore', 'Sydney', 'Tokyo', 'Paris']
  },
  Business: {
    t: [
      ['Will the startup funding in {e} grow this quarter compared with the last?', YN],
      ['Will demand for {e} rise over the next 3 months?', YN],
      ['For small businesses, is {e} a good investment now?', ['Yes', 'No', 'Not sure']],
      ['Will prices in {e} go up in the next 3 months?', YN]
    ],
    e: ['e-commerce', 'fintech', 'real estate', 'electric vehicles', 'renewable energy', 'food delivery', 'online education', 'digital marketing', 'SaaS software', 'logistics']
  },
  Science: {
    t: [
      ['Will {e} see a widely reported breakthrough this year?', YN],
      ['Which is more likely to have the biggest impact in the next 5 years: {e}?', ['Big impact', 'Moderate impact', 'Small impact']],
      ['Will public interest in {e} grow this year?', YN],
      ['Will {e} become mainstream within 5 years?', YN]
    ],
    e: ['quantum computing', 'AI assistants', 'space tourism', 'gene editing', 'fusion energy', 'self-driving cars', 'humanoid robots', 'solid-state batteries', 'lab-grown meat', 'satellite internet']
  },
  Lifestyle: {
    t: [
      ['Will {e} become more popular this year?', YN],
      ['Do most people prefer {e}?', ['Yes', 'No', 'Depends']],
      ['Is {e} worth the price for an average person?', YN],
      ['Will you personally try {e} in the next 3 months?', YN]
    ],
    e: ['remote work', 'electric scooters', 'online shopping over stores', 'streaming over TV', 'home workouts', 'plant-based food', 'digital payments over cash', 'short video apps', 'smartwatches', 'e-books']
  }
};
const CAT_NAMES = Object.keys(CATS);
function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// Returns `perCat` tasks for every category, for the given day (YYYY-MM-DD). Deterministic per day, different every day.
function generate(day, perCat) {
  perCat = perCat || 8; const out = [];
  for (const c of CAT_NAMES) {
    const { t, e } = CATS[c]; const combos = [];
    t.forEach((tp, ti) => e.forEach((en, ei) => combos.push([ti, ei])));
    const r = rng(hash(day + '|' + c));
    for (let i = combos.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [combos[i], combos[j]] = [combos[j], combos[i]]; }
    combos.slice(0, perCat).forEach(([ti, ei]) => {
      out.push({ category: c, qkey: c + ':' + ti + ':' + ei, question: t[ti][0].replace('{e}', e[ei]), options: t[ti][1] });
    });
  }
  return out;
}
module.exports = { generate, CAT_NAMES };
