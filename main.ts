// Solana 1H Bars Sprint entry: z-score dip core + strict breadth basket.
//
// Three sleeves, cash otherwise. Deterministic: no clock, no network, no
// randomness; every decision is a function of the bars seen so far.
//
// 1. Dip core. For each symbol, z = ln(close / EMA18) / (vol12 * sqrt(6)),
//    where vol12 is the population stdev of the last 12 hourly log returns.
//    Buy when z <= -1.0, the close is at least 4% under the trailing 36-bar
//    peak, and the 3-bar return is no worse than -4% (the fall is not in
//    freefall). Size 15% of equity, 24% when z <= -2.4. At most 3 new buys
//    per bar, deepest z first. Exits, measured from the decision close:
//    +7% take-profit, -4% stop (then a 36-bar cooldown in that symbol), or
//    44 bars held. No trailing stop: in local simulation over the dev
//    window, cold-start 72-bar subwindows, a log-mirrored (uptrend) copy
//    and synthetic rally/crash/flat/chop windows, trailing and z-recovery
//    exits both cut winners and scored worse than the plain rules above.
// 2. Breadth basket (rally insurance). A prize requires beating the
//    buy-and-hold baseline, so a strong broad rally must not find the bot
//    in cash: when at least 6 of 7 symbols are up over 12 bars and the
//    median 12-bar return is at least +3%, buy every symbol not held at
//    9% of equity each. Exits: -6% stop, a trailing stop once up 8%
//    (3.5% off the peak close), median 24-bar return under -1% after 8
//    bars, or 60 bars held; then a 72-bar basket cooldown. The trigger is
//    deliberately strict: looser versions bought false breadth in the
//    falling dev window and lost more than the rally cover was worth.
// 3. Pacing probe. The guardrail needs at least 8 trades. From scored bar
//    30, if fewer than 10 orders have been sent and nothing else trades
//    that bar, every 6 bars buy the strongest 12-bar symbol not held at
//    6% of equity; sell at +1.8%, -2.5%, or 6 bars.
//
// Orders fill at the next bar's open. max_slippage_bps caps the chase:
// 350 for dip buys (a bounce that already ran is not bought), 300 for
// basket/probe buys, 1000 for sells so exits actually fill. Buys are
// capped at 24% of equity (the weight cap is 25%) and at 98% of cash in
// total per bar; a sell's proceeds never fund a same-bar buy.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

type Sleeve = 'dip' | 'basket' | 'probe';
interface Held { sleeve: Sleeve; entryClose: number; bar: number; peak: number }
interface Feat {
  c: number; ret3: number | null; ret12: number | null; ret24: number | null;
  z: number | null; dd: number;
}

const closes = new Map<string, number[]>();
const ema = new Map<string, number>();
const held = new Map<string, Held>();
const pending = new Map<string, { sleeve: Sleeve; entryClose: number }>();
const cooldownUntil = new Map<string, number>();
let basketCooldownUntil = -99;
let sent = 0;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    const scored = seq - state.warmupBars;
    // Adopt fills: a position that appeared takes its pending sleeve.
    for (const sym of state.positions.keys()) {
      if (!held.has(sym)) {
        const p = pending.get(sym);
        if (p) held.set(sym, { sleeve: p.sleeve, entryClose: p.entryClose, bar: seq, peak: p.entryClose });
      }
    }
    pending.clear();
    for (const sym of [...held.keys()]) {
      if (!state.positions.has(sym)) held.delete(sym);
    }
    // Record closes (also during warm-up, so history is ready at bar 0).
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const c = Number(BigInt(bar.c)) / 10 ** scale;
      if (!(c > 0)) continue;
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(c);
      closes.set(bar.symbol, arr);
      const prev = ema.get(bar.symbol);
      ema.set(bar.symbol, prev === undefined ? c : prev + (2 / 19) * (c - prev));
      const h = held.get(bar.symbol);
      if (h && c > h.peak) h.peak = c;
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const feat = new Map<string, Feat>();
    for (const sym of symbols) {
      const cs = closes.get(sym) ?? [];
      if (cs.length === 0) continue;
      const c = cs[cs.length - 1]!;
      const ret = (k: number) => (cs.length > k ? c / cs[cs.length - 1 - k]! - 1 : null);
      const lr: number[] = [];
      for (let j = Math.max(1, cs.length - 12); j < cs.length; j++) {
        lr.push(Math.log(cs[j]! / cs[j - 1]!));
      }
      let z: number | null = null;
      if (lr.length >= 6) {
        const mean = lr.reduce((a, b) => a + b, 0) / lr.length;
        const vol = Math.sqrt(lr.reduce((a, b) => a + (b - mean) ** 2, 0) / lr.length);
        const e = ema.get(sym);
        if (vol > 0 && e !== undefined) z = Math.log(c / e) / (vol * Math.sqrt(6));
      }
      const peak36 = Math.max(...cs.slice(-36));
      feat.set(sym, { c, ret3: ret(3), ret12: ret(12), ret24: ret(24), z, dd: c / peak36 - 1 });
    }
    const r24 = symbols.map((s) => feat.get(s)?.ret24).filter((x): x is number => x !== null && x !== undefined);
    const med24 = r24.length ? median(r24) : null;

    const orders: OrderInput[] = [];
    const sold = new Set<string>();
    // Exits first.
    for (const [sym, h] of held) {
      const f = feat.get(sym);
      const pos = state.positions.get(sym);
      if (!f || !pos) continue;
      const gain = f.c / h.entryClose - 1;
      const barsHeld = seq - h.bar + 1;
      let sell = false;
      let stopHit = false;
      if (h.sleeve === 'dip') {
        if (gain >= 0.07) sell = true;
        else if (gain <= -0.04) { sell = true; stopHit = true; }
        else if (barsHeld >= 44) sell = true;
      } else if (h.sleeve === 'basket') {
        if (gain <= -0.06) { sell = true; stopHit = true; }
        else if (h.peak / h.entryClose - 1 >= 0.08 && f.c < h.peak * 0.965) sell = true;
        else if (barsHeld >= 8 && med24 !== null && med24 < -0.01) sell = true;
        else if (barsHeld >= 60) sell = true;
        if (sell) basketCooldownUntil = seq + 72;
      } else {
        if (gain >= 0.018 || gain <= -0.025 || barsHeld >= 6) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 1000 });
        sold.add(sym);
        sent++;
        if (stopHit) cooldownUntil.set(sym, seq);
      }
    }

    // Entries.
    interface Cand { key: number; sym: string; bps: number; sleeve: Sleeve; slip: number }
    const cands: Cand[] = [];
    const basketHeld = [...held].some(([s, h]) => h.sleeve === 'basket' && !sold.has(s));
    if (!basketHeld && seq > basketCooldownUntil) {
      const lb = symbols.map((s) => feat.get(s)?.ret12).filter((x): x is number => x !== null && x !== undefined);
      if (lb.length && lb.filter((x) => x > 0).length >= 6 && median(lb) >= 0.03) {
        for (const sym of symbols) {
          if (!state.positions.has(sym) && feat.has(sym)) {
            cands.push({ key: -5, sym, bps: 900, sleeve: 'basket', slip: 300 });
          }
        }
      }
    }
    const basketMode = cands.length > 0;
    if (!basketMode) {
      for (const sym of symbols) {
        if (state.positions.has(sym) || sold.has(sym)) continue;
        if (seq - (cooldownUntil.get(sym) ?? -99) <= 36) continue;
        const cs = closes.get(sym) ?? [];
        const f = feat.get(sym);
        if (!f || cs.length < 15) continue;
        if (f.z !== null && f.z <= -1.0 && f.dd <= -0.04 && f.ret3 !== null && f.ret3 >= -0.04) {
          cands.push({ key: f.z, sym, bps: f.z <= -2.4 ? 2400 : 1500, sleeve: 'dip', slip: 350 });
        }
      }
    }
    cands.sort((a, b) => a.key - b.key);
    let budget = (state.cash * 98n) / 100n;
    const cap = (state.equity * 2400n) / 10000n;
    for (const cand of cands.slice(0, basketMode ? 7 : 3)) {
      let amt = (state.equity * BigInt(cand.bps)) / 10000n;
      if (amt > cap) amt = cap;
      if (amt > budget) amt = budget;
      if (amt < 50_000_000n) continue; // under 50 USDC: not worth the fees
      orders.push({ side: 'buy', symbol: cand.sym, notional_quote_units: amt, max_slippage_bps: cand.slip });
      pending.set(cand.sym, { sleeve: cand.sleeve, entryClose: feat.get(cand.sym)!.c });
      sent++;
      budget -= amt;
    }

    // Pacing probe: keep the trade count safely over the guardrail.
    if (orders.length === 0 && scored >= 30 && sent < 10 && scored % 6 === 0) {
      // Strongest 12-bar symbol, but never a falling knife: if even the
      // strongest is down more than 3% over 12 bars, wait for the next
      // pacing slot instead of buying into a broad slide for trade count.
      const pool = symbols.filter((s) => !state.positions.has(s) && !sold.has(s)
        && feat.get(s)?.ret12 !== null && feat.get(s)?.ret12 !== undefined
        && feat.get(s)!.ret12! > -0.03);
      if (pool.length) {
        const sym = pool.reduce((a, b) => (feat.get(a)!.ret12! >= feat.get(b)!.ret12! ? a : b));
        let amt = (state.equity * 600n) / 10000n;
        if (amt > budget) amt = budget;
        if (amt >= 50_000_000n) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: 300 });
          pending.set(sym, { sleeve: 'probe', entryClose: feat.get(sym)!.c });
          sent++;
        }
      }
    }
    return orders;
  },
});
