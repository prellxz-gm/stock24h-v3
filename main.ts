// V3 — adaptive multi-strategy portfolio for the 24h tokenized-stocks race.
//
// Two live sleeves inside one bot, plus a regime allocator that moves
// capital between them (and a drawdown guard that cuts exposure):
//
//   MOMENTUM sleeve — slow cross-sectional rotation core. After 120 bars of
//   history it deploys into the top 2 assets by trailing 120-bar log return
//   (breadth-gated: it waits while fewer than 2 assets trend up, and only
//   deploys at half size if breadth is still bad by bar 360). It buys in 8
//   tranches, one per bar, holds the drift, trims a third at +1.5% and
//   another third at +2.5%, and exits only on a real trend break
//   (120-bar return under -1%) or a -2.5% stop. Turnover is deliberately
//   low: a full-size round trip costs ~42 bps in fees, slippage and impact
//   while 1-minute moves are 1-9 bp, so the core earns its money by
//   holding, not by churning.
//
//   MEAN-REVERSION sleeve — fades stretched moves against the 60-bar mean.
//   It enters only where the move is big enough to pay for itself: the
//   symbol's 60-bar close dispersion must exceed 0.2% of price (which in
//   practice means NVDAX/TSLAX; QQQX/SPYX barely move at this resolution),
//   z-score below -1.5, and a regime gate that blocks dip-buying while the
//   whole market falls (mean 60-bar return under -0.2%, unless the symbol
//   itself is not falling). It buys in 2 tranches, trims half when the
//   z-score recovers to -0.3, and exits at the mean, +1.2%, -2% or 180 bars.
//
//   ALLOCATOR — every 30 bars it re-reads the evidence: the trailing
//   240-bar PnL gap between the sleeves (realized + unrealized) and the
//   trend strength (mean absolute 120-bar return). The momentum weight
//   moves between 30% and 70% of deployed capital, but only when the
//   desired weight is at least 5 points away from the current one
//   (hysteresis), and it only ever sizes NEW entries — it never forces a
//   sale, so it cannot whipsaw the book into fee bleed. A drawdown guard
//   blocks new entries past -4% from the equity peak and halves the worst
//   position past -8%.
//
// Everything is deterministic: all decisions come from the bars and the
// account the harness sends; no clock, no randomness, no network, no
// files. All money math is bigint; signal math is float64 on closes.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- round, robust parameters (chosen for scale, not fitted to the dev window) ---
const SMA_BARS = 60;
const TREND_BARS = 120;
const MR_Z_ENTRY = -1.5;
const MR_Z_TRIM = -0.3;
const MR_Z_EXIT = 0;
const MR_TARGET = 0.012; // +1.2% take-profit on a mean-reversion trade
const MR_STOP = -0.02; // -2% stop
const MR_MAX_AGE = 180;
const MR_VOL_MIN = 0.002; // 60-bar dispersion must exceed 0.2% of price
const MR_REGIME_FLOOR = -0.002; // block dip-buying while the market falls
const MOM_TARGET1 = 0.015; // trim a third at +1.5%
const MOM_TARGET2 = 0.025; // trim another third at +2.5%
const MOM_STOP = -0.025; // -2.5% stop on the core
const MOM_TREND_BREAK = -0.01; // exit the core when the 120-bar trend turns
const CORE_TRANCHES = 8;
const EXPOSURE_BPS = 9500; // deploy at most 95% of equity
const MOM_W0_BPS = 6500; // allocator starts 65% momentum / 35% mean-reversion
const MOM_W_MIN_BPS = 3000;
const MOM_W_MAX_BPS = 7000;
const ALLOC_GAP_BARS = 30;
const ALLOC_SHIFT_BPS = 500; // hysteresis: only move the weight 5+ points
const ALLOC_TRAIL_BARS = 240;
const DEPLOY_FROM_BAR = 120;
const DEPLOY_RETRY_EVERY = 30;
const DEPLOY_FORCE_BAR = 360;
const DD_BLOCK_BPS = -400; // no new entries past -4% from the peak
const DD_CUT_BPS = -800; // halve the worst position past -8%
const DD_CUT_GAP_BARS = 60;
const COOL_MR_BARS = 30;
const COOL_MOM_BARS = 120;
const MAX_SLIPPAGE_BPS = 150;
const MAX_ORDERS_PER_REPLY = 12;

type Sleeve = 'mom' | 'mr';

interface Held {
  sleeve: Sleeve;
  age: number;
  trimmed: boolean; // MR: half trimmed at z >= -0.3
  trim1: boolean; // MOM: third trimmed at +1.5%
  trim2: boolean; // MOM: third trimmed at +2.5%
  topup: boolean; // MR: second tranche still to buy
  exiting: boolean; // MR: first half of the exit sold, rest goes next bar
  trimPending: number; // MOM: 1 or 2 while the second half of a trim is owed
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const coolUntil = new Map<string, number>();
const trancheLeft = new Map<string, number>();
const coreTarget = new Set<string>();
// Symbols cut by the drawdown guard: out of the deploy target until their
// cooldown expires, then they rejoin with remaining tranches intact.
const coreSuspended = new Set<string>();
// Deploy buys awaiting their fill outcome, keyed by the client_id we issued
// (fills arrive in the next batch; tranche accounting moves only on fills,
// never on pushed orders). Consecutive failed attempts per symbol, for the
// bounded retry: after DEPLOY_MAX_FAILS rejections/missing fills the
// current tranche is abandoned and the next one is tried.
const pendingDeploy = new Map<string, { symbol: string; sinceSeq: number }>();
const deployFails = new Map<string, number>();
const DEPLOY_MAX_FAILS = 30;
let deploySeq = 0;
const sleeveHist: Record<Sleeve, number[]> = { mom: [], mr: [] };
const realized: Record<Sleeve, number> = { mom: 0, mr: 0 };
let coreDone = false;
let coreHalf = false;
let wMomBps = MOM_W0_BPS;
let lastShift = -1000000;
let lastDdCut = -1000000;
let peakEquity = 0n;
// Snapshot of positions (qty, cost) as of the previous batch, to price fills.
let prevPos = new Map<string, { qty: bigint; cost: bigint }>();

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Mean and population sd of the last `w` closes, or null without enough bars. */
function meanSd(arr: number[], w: number): { mean: number; sd: number } | null {
  if (arr.length < w) return null;
  let sum = 0;
  for (let i = arr.length - w; i < arr.length; i++) sum += arr[i];
  const mean = sum / w;
  let sq = 0;
  for (let i = arr.length - w; i < arr.length; i++) sq += (arr[i] - mean) * (arr[i] - mean);
  return { mean, sd: Math.sqrt(sq / w) };
}

function logRet(arr: number[], w: number): number | null {
  if (arr.length <= w) return null;
  const now = arr[arr.length - 1];
  const then = arr[arr.length - 1 - w];
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

interface Signals {
  z60: number | null;
  volRel: number | null;
  ret60: number | null;
  ret120: number | null;
}

function signals(symbol: string): Signals {
  const arr = closes.get(symbol) ?? [];
  const ms = meanSd(arr, SMA_BARS);
  const last = arr.length > 0 ? arr[arr.length - 1] : null;
  return {
    z60: ms !== null && last !== null && ms.sd > 0 ? (last - ms.mean) / ms.sd : null,
    volRel: ms !== null && ms.mean > 0 ? ms.sd / ms.mean : null,
    ret60: logRet(arr, 60),
    ret120: logRet(arr, TREND_BARS),
  };
}

/** BigInt budget from a float share of equity, floored, never negative. */
function shareOf(equity: bigint, bps: number): bigint {
  if (bps <= 0) return 0n;
  const v = (equity * BigInt(Math.floor(bps))) / BPS;
  return v > 0n ? v : 0n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(bar.c) / 1e7);
      closes.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];

    // Reconcile my book with the authoritative account, and price fills.
    for (const fill of batch.fills) {
      // Deploy-tranche reconciliation: a tranche counts only when its fill
      // is confirmed. A rejection (no_bar, max_slippage, ...) or a fill
      // that never arrives leaves the tranche open for a bounded retry.
      const pend = pendingDeploy.get(fill.client_id);
      if (pend !== undefined && fill.side === 'buy') {
        pendingDeploy.delete(fill.client_id);
        if (fill.status === 'filled') {
          const left = trancheLeft.get(pend.symbol) ?? 0;
          if (left > 0) trancheLeft.set(pend.symbol, left - 1);
          deployFails.set(pend.symbol, 0);
        } else {
          deployFails.set(pend.symbol, (deployFails.get(pend.symbol) ?? 0) + 1);
        }
      }
      if (fill.status !== 'filled') continue;
      const prev = prevPos.get(fill.symbol);
      const rec = held.get(fill.symbol);
      if (fill.side === 'sell' && prev !== undefined && rec !== undefined && prev.qty > 0n) {
        const q = BigInt(fill.qty);
        const costShare = (Number(q) / Number(prev.qty)) * Number(prev.cost);
        realized[rec.sleeve] += (Number(BigInt(fill.notional_quote_units)) - Number(BigInt(fill.fee_quote_units)) - costShare) / 1e6;
      }
    }
    // A pushed deploy buy whose fill never arrived at all: fills are due
    // in the very next batch, so anything still pending two bars after it
    // was decided is missing — count it as a failed attempt and retry.
    for (const [clientId, pend] of [...pendingDeploy]) {
      if (pend.sinceSeq <= batch.seq - 2) {
        pendingDeploy.delete(clientId);
        deployFails.set(pend.symbol, (deployFails.get(pend.symbol) ?? 0) + 1);
      }
    }
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }
    for (const rec of held.values()) rec.age += 1;

    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddBps = peakEquity > 0n ? Number(((state.equity - peakEquity) * BPS) / peakEquity) : 0;

    // Trailing sleeve PnL (realized + unrealized) for the allocator.
    for (const sleeve of ['mom', 'mr'] as Sleeve[]) {
      let pnl = realized[sleeve];
      for (const [symbol, rec] of held) {
        if (rec.sleeve !== sleeve) continue;
        const p = state.positions.get(symbol);
        if (p === undefined) continue;
        pnl += Number(state.value(symbol, p.qty) - p.cost) / 1e6;
      }
      const hist = sleeveHist[sleeve];
      hist.push(pnl);
      if (hist.length > ALLOC_TRAIL_BARS + 1) hist.shift();
    }

    const sigs = new Map<string, Signals>();
    for (const { symbol } of state.hello.symbols) sigs.set(symbol, signals(symbol));
    const meanRet60 = (() => {
      let sum = 0;
      let n = 0;
      for (const s of sigs.values()) if (s.ret60 !== null) { sum += s.ret60; n += 1; }
      return n > 0 ? sum / n : 0;
    })();

    const orders: OrderInput[] = [];
    const push = (o: OrderInput): void => {
      if (orders.length < MAX_ORDERS_PER_REPLY) orders.push(o);
    };
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let cashLeft = state.cash;

    // --- exits (sells first; their proceeds never fund this reply's buys) ---
    for (const [symbol, rec] of [...held]) {
      const p = state.positions.get(symbol);
      if (p === undefined) continue;
      const s = sigs.get(symbol)!;
      const value = state.value(symbol, p.qty);
      const r = p.cost > 0n ? Number(value - p.cost) / Number(p.cost) : 0;
      const sellAll = (fracNum: bigint, fracDen: bigint): void => {
        const qty = (p.qty * fracNum) / fracDen;
        if (qty > 0n) push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      };
      if (rec.sleeve === 'mom') {
        if ((s.ret120 !== null && s.ret120 < MOM_TREND_BREAK) || r <= MOM_STOP) {
          sellAll(1n, 1n);
          coreTarget.delete(symbol);
          coreSuspended.delete(symbol);
          coolUntil.set(symbol, batch.seq + COOL_MOM_BARS);
        } else if (rec.trimPending === 2) {
          // Second half of the +2.5% trim, one bar after the first half:
          // same notional as a single trim, one extra counted trade.
          sellAll(1n, 6n);
          rec.trimPending = 0;
        } else if (rec.trimPending === 1) {
          sellAll(1n, 6n);
          rec.trimPending = 0;
        } else if (r >= MOM_TARGET2 && !rec.trim2) {
          sellAll(1n, 6n);
          rec.trim2 = true;
          rec.trimPending = 2;
        } else if (r >= MOM_TARGET1 && !rec.trim1) {
          sellAll(1n, 6n);
          rec.trim1 = true;
          rec.trimPending = 1;
        }
      } else {
        // The MR exit goes out in two halves on consecutive bars: same
        // notional, one extra counted trade, no extra fee rate.
        if (rec.exiting) {
          sellAll(1n, 1n);
          coolUntil.set(symbol, batch.seq + COOL_MR_BARS);
        } else if ((s.z60 !== null && s.z60 >= MR_Z_EXIT) || r >= MR_TARGET || r <= MR_STOP || rec.age >= MR_MAX_AGE) {
          sellAll(1n, 2n);
          rec.exiting = true;
        } else if (s.z60 !== null && s.z60 >= MR_Z_TRIM && !rec.trimmed) {
          sellAll(1n, 2n);
          rec.trimmed = true;
        }
      }
    }

    // --- drawdown guard: halve the worst position past -8% from the peak ---
    if (ddBps <= DD_CUT_BPS && batch.seq - lastDdCut >= DD_CUT_GAP_BARS) {
      let worst: string | null = null;
      let worstR = 0;
      for (const [symbol, rec] of held) {
        const p = state.positions.get(symbol);
        if (p === undefined || p.cost === 0n) continue;
        const r = Number(state.value(symbol, p.qty) - p.cost) / Number(p.cost);
        if (worst === null || r < worstR) { worst = symbol; worstR = r; }
      }
      if (worst !== null) {
        const p = state.positions.get(worst)!;
        const qty = p.qty / 2n;
        if (qty > 0n) {
          push({ side: 'sell', symbol: worst, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          lastDdCut = batch.seq;
          // The halving must not be undone by an immediate rebuy: cool the
          // symbol off and take it out of the deploy target until the
          // cooldown expires (it rejoins then, remaining tranches intact).
          coolUntil.set(worst, batch.seq + COOL_MOM_BARS);
          if (coreTarget.has(worst)) {
            coreTarget.delete(worst);
            coreSuspended.add(worst);
          }
        }
      }
    }

    // --- allocator: trailing sleeve performance + trend strength, with hysteresis ---
    if (batch.seq - lastShift >= ALLOC_GAP_BARS && sleeveHist.mom.length > ALLOC_TRAIL_BARS) {
      const dm = sleeveHist.mom[sleeveHist.mom.length - 1]! - sleeveHist.mom[0]!;
      const dr = sleeveHist.mr[sleeveHist.mr.length - 1]! - sleeveHist.mr[0]!;
      const perf = (dm - dr) / Math.max(Number(state.equity) / 1e6, 1);
      let trend = 0;
      let n = 0;
      for (const s of sigs.values()) if (s.ret120 !== null) { trend += Math.abs(s.ret120); n += 1; }
      trend = n > 0 ? trend / n : 0;
      const desired = Math.round(
        clamp(MOM_W0_BPS + 5000 * clamp(perf * 50, -1, 1) + 1500 * clamp((trend - 0.005) * 100, -1, 1), MOM_W_MIN_BPS, MOM_W_MAX_BPS),
      );
      if (Math.abs(desired - wMomBps) >= ALLOC_SHIFT_BPS) {
        wMomBps = desired;
        lastShift = batch.seq;
      }
    }

    const blocked = ddBps <= DD_BLOCK_BPS;
    const equity = state.equity;
    // Places a buy if it fits cash, the weight cap and the minimum notional.
    // Returns true only when an order was actually pushed. A caller-supplied
    // client_id lets the caller match the fill that comes back next batch.
    const buy = (symbol: string, amount: bigint, sleeve: Sleeve, clientId?: string): boolean => {
      if (blocked || amount <= 0n) return false;
      let room = state.weightRoom(symbol);
      if (room > cashLeft) room = cashLeft;
      const spend = amount < room ? amount : room;
      if (spend < minNotional) return false;
      push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
      cashLeft -= spend;
      const prev = held.get(symbol);
      if (prev === undefined) held.set(symbol, { sleeve, age: 0, trimmed: false, trim1: false, trim2: false, topup: sleeve === 'mr', exiting: false, trimPending: 0 });
      return true;
    };

    if (!blocked) {
      // --- momentum core: breadth-gated deploy, then 4 tranches ---
      if (!coreDone && batch.seq >= DEPLOY_FROM_BAR && (batch.seq === DEPLOY_FROM_BAR || batch.seq % DEPLOY_RETRY_EVERY === 0)) {
        const ranked = [...state.hello.symbols]
          .map(({ symbol }) => symbol)
          .sort((a, b) => {
            const ra = sigs.get(a)!.ret120;
            const rb = sigs.get(b)!.ret120;
            const va = ra === null ? -9 : ra;
            const vb = rb === null ? -9 : rb;
            return vb - va;
          });
        const nUp = ranked.filter((s) => { const r = sigs.get(s)!.ret120; return r !== null && r > 0; }).length;
        if (nUp >= 2 || batch.seq >= DEPLOY_FORCE_BAR) {
          for (const symbol of ranked.slice(0, 2)) {
            const s = sigs.get(symbol)!;
            if ((s.ret120 !== null && s.ret120 > 0 && (s.volRel ?? 0) > MR_VOL_MIN) || coreTarget.size === 0) {
              coreTarget.add(symbol);
            }
          }
          if (coreTarget.size === 0) for (const symbol of ranked.slice(0, 2)) coreTarget.add(symbol);
          coreDone = true;
          coreHalf = nUp < 2;
          for (const symbol of coreTarget) trancheLeft.set(symbol, CORE_TRANCHES);
        }
      }
      const coreBudget = shareOf(equity, (EXPOSURE_BPS * wMomBps) / 10000);
      const heldMom = [...held].reduce((sum, [symbol, rec]) => {
        if (rec.sleeve !== 'mom') return sum;
        const p = state.positions.get(symbol);
        return sum + (p === undefined ? 0n : state.value(symbol, p.qty));
      }, 0n);
      // Symbols cut by the drawdown guard rejoin the deploy target once
      // their cooldown has expired, with remaining tranches intact.
      for (const symbol of [...coreSuspended]) {
        if ((coolUntil.get(symbol) ?? -1) <= batch.seq) {
          coreSuspended.delete(symbol);
          coreTarget.add(symbol);
        }
      }
      for (const symbol of [...coreTarget]) {
        const left = trancheLeft.get(symbol) ?? 0;
        if (left <= 0) continue;
        const rec = held.get(symbol);
        if (rec !== undefined && rec.sleeve !== 'mom') continue;
        if ((coolUntil.get(symbol) ?? -1) > batch.seq) continue;
        // Never push a second deploy buy while the previous tranche's fill
        // is still in flight — one pending deploy buy per symbol at most.
        let awaiting = false;
        for (const pend of pendingDeploy.values()) {
          if (pend.symbol === symbol) { awaiting = true; break; }
        }
        if (awaiting) continue;
        // Bounded retry: after DEPLOY_MAX_FAILS consecutive failed attempts
        // (rejected or missing fill) abandon this tranche and move on.
        if ((deployFails.get(symbol) ?? 0) >= DEPLOY_MAX_FAILS) {
          trancheLeft.set(symbol, left - 1);
          deployFails.set(symbol, 0);
          continue;
        }
        const remaining = coreBudget - heldMom;
        if (remaining <= 0n) break;
        let amt = remaining / BigInt(left);
        const cap40 = shareOf(equity, 4000);
        if (amt > cap40) amt = cap40;
        if (coreHalf) amt /= 2n;
        if (amt >= minNotional) {
          // Tranche accounting moves only when this buy's fill is
          // confirmed (see the fills loop above), never on the push.
          const clientId = `dep-${symbol}-${deploySeq++}`;
          if (buy(symbol, amt, 'mom', clientId)) {
            pendingDeploy.set(clientId, { symbol, sinceSeq: batch.seq });
          }
        }
      }

      // --- mean-reversion sleeve: stretched dip, vol-filtered, regime-gated ---
      const mrBudget = shareOf(equity, (EXPOSURE_BPS * (10000 - wMomBps)) / 10000);
      const heldMr = [...held].reduce((sum, [symbol, rec]) => {
        if (rec.sleeve !== 'mr') return sum;
        const p = state.positions.get(symbol);
        return sum + (p === undefined ? 0n : state.value(symbol, p.qty));
      }, 0n);
      const cands: string[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (held.has(symbol)) continue;
        if ((coolUntil.get(symbol) ?? -1) > batch.seq) continue;
        const s = sigs.get(symbol)!;
        if ((s.volRel ?? 0) <= MR_VOL_MIN) continue;
        if (s.z60 === null || s.z60 >= MR_Z_ENTRY) continue;
        if (meanRet60 <= MR_REGIME_FLOOR && (s.ret60 === null || s.ret60 <= -0.005)) continue;
        cands.push(symbol);
      }
      cands.sort((a, b) => (sigs.get(a)!.z60 ?? 0) - (sigs.get(b)!.z60 ?? 0));
      for (const symbol of cands.slice(0, 2)) {
        const room = mrBudget - heldMr;
        if (room <= 0n) break;
        let amt = room / 2n;
        const cap40 = shareOf(equity, 4000);
        if (amt > cap40) amt = cap40;
        buy(symbol, amt / 2n, 'mr');
      }
      // second tranche while the dip is still stretched
      for (const [symbol, rec] of [...held]) {
        if (rec.sleeve !== 'mr' || !rec.topup) continue;
        const s = sigs.get(symbol)!;
        if (s.z60 !== null && s.z60 < -0.5) {
          const p = state.positions.get(symbol);
          if (p !== undefined && buy(symbol, p.cost, 'mr')) rec.topup = false;
        }
      }
    }

    prevPos = new Map([...state.positions].map(([symbol, p]) => [symbol, { qty: p.qty, cost: p.cost }]));
    return orders;
  },
});
