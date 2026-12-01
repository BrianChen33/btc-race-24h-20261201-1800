// btc-race-24h-20261201-1800 — "Race a BTC trading bot live for 24 hours".
//
// Design (measured on the frozen dev window before writing this file; the
// numbers live in NOTES.md next to this bot, not in the code):
//   - One 25% purchase: $250 of cbBTC on the first tradable bar, the other
//     $750 stays in cash. A full-size hold lost money in the previous round's
//     falling final window; sizing first bounds what a bad day can cost
//     (a 5% BTC fall costs ~$12.50 at this size, before execution costs).
//   - One defensive exit, and only one: at completed 15-minute boundaries,
//     once 60 bars of history exist, compare the latest close with the close
//     60 bars earlier. When that trailing-hour return is below -0.5% at two
//     consecutive assessments, sell the whole position and stay in cash.
//     -0.5% an hour is about one standard deviation of the hourly return on
//     the dev tape. The two 60-minute windows behind consecutive assessments
//     overlap by 45 minutes, so this is a tripwire, not a test that separates
//     noise from a sustained decline: a single 0.6% drop followed by flat
//     prices can satisfy both assessments, while a persistent 0.4%/hour
//     decline may never trigger either. It is kept because, on the stress
//     tapes in NOTES.md, it caps the worst case at a small cost when the
//     market V-recovers, and it never fired spuriously on the dev window's
//     early dip (-0.86% then -0.47% on the trailing hour).
//     A sharp fall with a full recovery costs about $2.60 against holding,
//     while a steady -5 bps/bar decline costs about $9.68 to exit against
//     about $128.48 to hold.
//   - No scalping, no repeated dip-buying, no re-entry after the exit.
//   - A rejected buy does not count as the required fill: the buy is
//     retried on every bar until a fill arrives. A rejected sell is retried
//     on every bar until it fills, so a gap at the exit cannot strand the
//     position. max_slippage_bps is 500 on both sides: an order may fill up
//     to 5% adverse to the close it was decided on — the modelled 2 bps
//     slippage and the order's own price impact both count toward that 5%,
//     a buy can fill above the next open and a sell below it, and a
//     sufficiently adverse gap can still reject an order. A retry is decided
//     against a fresh close, so the cumulative loss from the original exit
//     signal can exceed 5%. The tolerance is directional (adverse moves
//     only); 500 bps is kept because it prioritises execution over price.
//   - The kit gives the bot no way to identify the final tradable callback:
//     hello carries no tape length and no last-batch flag, so no final-batch
//     guard is added and no sequence is hard-coded as the last bar. Orders
//     decided on the final batch are rejected by the harness (after_end)
//     and everything still held is flattened at the last close, which is
//     what handles the tail. A new exit cannot arm on the final batch of a
//     1,440-bar tape anyway (seq 1439 is not a 15-minute boundary), and
//     orders on the penultimate callback are preserved because they can
//     still fill at the last open. A buy retry or an armed sell re-issued
//     on the final batch is therefore harmless: rejected, never filled.
//   - Deterministic: no clock, no environment, no randomness. Every
//     decision is a pure function of the bars and fills received, using
//     integer arithmetic only, so two runs on the same data give the same
//     orders byte for byte.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $250 in USDC raw units (quote_scale 6): 25% of the $1,000 start.
const BUY_NOTIONAL = 250_000_000n;
// An order may fill up to 500 bps adverse to the latest close it was
// decided on; beyond that the harness rejects it and the retry below
// re-issues it against a fresh close. The modelled slippage and the
// order's own price impact both count toward the 500 bps.
const MAX_SLIPPAGE_BPS = 500;
// Defensive exit: assess at completed 15-minute boundaries, starting once
// 60 closes exist; the trailing-60-bar return must be below -0.5% at two
// consecutive assessments before the exit arms. The integer comparison is
// derived from EXIT_THRESHOLD_BPS below, not hard-coded.
const LOOKBACK_BARS = 60;
const ASSESS_EVERY_BARS = 15;
const EXIT_THRESHOLD_BPS = -50;
// Trailing-hour return below -0.5% exactly when
// now * 10000 < then * (10000 + EXIT_THRESHOLD_BPS) = then * 9950.
const EXIT_THRESHOLD_FACTOR = 10000n + BigInt(EXIT_THRESHOLD_BPS);

const closes: bigint[] = [];
let orderSeq = 0;
// Exact client ids of the currently outstanding orders (null when none).
// Fills are reconciled against these ids, never against a buy/sell prefix.
let pendingBuyId: string | null = null;
let pendingSellId: string | null = null;
let bought = false;
let exitArmed = false;
let exitDone = false;
// Sequence of the last valid weak assessment (trailing-60 return strictly
// below the threshold at a 15-minute boundary with both endpoint closes
// present). The exit arms only when the next weak assessment lands exactly
// 15 sequences later. A strong reading, an exactly-at-threshold reading,
// or a missing boundary clears it, so two weak readings separated by a
// missing boundary can never arm the exit.
let lastWeakSeq: number | null = null;

function nextClientId(kind: string): string {
  orderSeq += 1;
  return `${kind}${orderSeq}`;
}

await runBars({
  onBatch(state, batch) {
    // First, reconcile the fills of the orders decided on the previous
    // batch — by the EXACT outstanding client id. A fill for any other id
    // (an unrelated or repeated same-prefix result) is ignored, so it can
    // never clear the wrong flag. A rejected order is not a fill: clearing
    // its pending id lets the decision below re-issue it on this bar.
    for (const fill of batch.fills) {
      if (pendingBuyId !== null && fill.client_id === pendingBuyId) {
        pendingBuyId = null;
        if (fill.status === 'filled') bought = true;
      } else if (pendingSellId !== null && fill.client_id === pendingSellId) {
        pendingSellId = null;
        if (fill.status === 'filled') exitDone = true;
      }
    }

    const seq = state.seq;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      // No bar, so no assessment can run at this boundary. A missing
      // boundary must not preserve a weak streak: the next valid weak
      // assessment can only arm the exit if it lands exactly 15 sequences
      // after the previous valid weak one. An ordinary missing minute
      // between assessments is ignored — the assessments only need their
      // two endpoint closes to exist.
      if (seq >= LOOKBACK_BARS && seq % ASSESS_EVERY_BARS === 0) lastWeakSeq = null;
      return [];
    }
    closes[seq] = BigInt(bar.c);

    // Warm-up batches (none in this competition) never trade.
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;

    // Fallback if a fill result was omitted from the batch: the
    // authoritative position is the truth, and it is checked BEFORE any
    // recovery order is decided, so a lost result can never cause a
    // duplicate buy. A filled buy is the only way qty becomes positive;
    // a filled sell is the only way it returns to zero while a sell is
    // outstanding. No blind timeout retry is used: a rejected order whose
    // result never arrives simply stays pending (the documented contract
    // delivers every result in the next batch).
    if (pendingBuyId !== null && qty > 0n) {
      bought = true;
      pendingBuyId = null;
    }
    if (pendingSellId !== null && qty === 0n) {
      exitDone = true;
      pendingSellId = null;
    }

    // The one entry: $250 on the first tradable bar, retried every bar
    // until a fill arrives.
    if (!bought && pendingBuyId === null) {
      pendingBuyId = nextClientId('buy');
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: BUY_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: pendingBuyId,
        },
      ];
    }

    // Nothing to exit from, or the exit already happened.
    if (!bought || exitDone || qty === 0n) return [];

    // Once armed, sell everything on every bar until the sell fills.
    if (exitArmed && pendingSellId === null) {
      pendingSellId = nextClientId('sell');
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: pendingSellId,
        },
      ];
    }

    // Assess weakness only at completed 15-minute boundaries, once 60
    // closes exist. Integer comparison, no floats, derived from the
    // declared threshold: the trailing-hour return is below -0.5% exactly
    // when now * 10000 < then * 9950. Seq 60 compares the closes at seq 60
    // and seq 0 — 60 intervals apart, the 61st and first closes on a
    // complete zero-based tape.
    if (!exitArmed && seq >= LOOKBACK_BARS && seq % ASSESS_EVERY_BARS === 0) {
      const now = closes[seq];
      const then = closes[seq - LOOKBACK_BARS];
      if (now === undefined || then === undefined) {
        // A missing lookback endpoint means this boundary produced no valid
        // assessment: it must not preserve the streak.
        lastWeakSeq = null;
        return [];
      }
      if (now * 10000n < then * EXIT_THRESHOLD_FACTOR) {
        // Weak. Arm only on a second weak assessment exactly 15 sequences
        // after the previous valid weak one — a missing boundary in between
        // leaves a 30-sequence gap, so it cannot arm here.
        if (lastWeakSeq !== null && seq - lastWeakSeq === ASSESS_EVERY_BARS) {
          exitArmed = true;
          pendingSellId = nextClientId('sell');
          return [
            {
              side: 'sell',
              symbol: SYMBOL,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: pendingSellId,
            },
          ];
        }
        lastWeakSeq = seq;
      } else {
        // Strong, or exactly at the threshold: strict inequality, so an
        // exactly -0.5% reading breaks the streak.
        lastWeakSeq = null;
      }
    }

    return [];
  },
});
