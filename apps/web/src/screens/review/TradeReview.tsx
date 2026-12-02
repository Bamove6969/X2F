import { useEffect, useState } from 'react';
import { shouldAskFeedback, type Side } from '@x2f/reputation';
import { FeedbackCard } from './FeedbackCard.js';
import { RatingSaved, ReviewCard, type ReviewOutcome } from './ReviewCard.js';
import { fetchCompletedTrades, fetchTradeReview, type TradeReviewView } from './api.js';
import { REVIEW_COPY } from './copy.js';

/**
 * The rating on a finished trade's own screen (Plan 5 Task 6): under Released, and on the dispute
 * ruling once the dispute is closed. The API decides whether this side may still rate
 * (`GET /v1/trades/:code/review`.reviewable: a released trade, or a disputed one once closed,
 * and not yet rated or skipped by this side), so the card shows exactly when the rate-first gate
 * would count the trade. Nothing shows while it loads, when it fails (the gate's sheet still asks
 * before the next trade), or when this side is done.
 *
 * After a star or Neutral rating: the board's "Rating saved" card, then "How's X2F doing?" when
 * `shouldAskFeedback` says so for the trader's completed trades now (P5-A19: the 1st and every
 * 10th), never before the rating is saved. After Skip review: nothing (it shows nothing to anyone).
 * A 409 `review-exists` or `not-reviewable` (skipped in another tab, a dispute opened meanwhile):
 * nothing was saved, so a neutral line, no feedback, and the trade's review state is read again
 * (review m2); read again as still reviewable, the card shows again.
 *
 * Review 18 Nov m5: `reviewable` is read again whenever `watch` changes. The screen around it
 * passes what decides it from the reads it already makes (the ruling screen: the dispute's status,
 * round and outcome and the trade's state, which its room or route re-reads on the live event, on
 * POLL_MS and on resume). So a dispute that turns final while the ruling stays open shows the card
 * without a reload, and one appealed meanwhile hides it. No poll of its own here. A failed re-read
 * keeps what was shown.
 */
export function TradeReview({
  code,
  counterparty,
  rated,
  load = fetchTradeReview,
  completed = fetchCompletedTrades,
  watch,
}: {
  code: string;
  counterparty: string;
  /** The side being rated: the other trader's role. */
  rated: Side;
  load?: (code: string, signal?: AbortSignal) => Promise<TradeReviewView>;
  completed?: () => Promise<number | null>;
  /** Changes when the screen's own re-read changed what decides `reviewable`: the review state is read again. */
  watch?: string;
}) {
  const [view, setView] = useState<TradeReviewView | null>(null);
  const [outcome, setOutcome] = useState<ReviewOutcome | null>(null);
  const [ask, setAsk] = useState(false);
  // Bumped after a `gone` outcome: the review state is read again.
  const [reads, setReads] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    load(code, ac.signal).then(
      (v) => {
        if (ac.signal.aborted) return;
        setView(v);
        // Read again after `gone` (or after `watch` changed): reviewable here, so the card comes back.
        if (v.reviewable) setOutcome((o) => (o === 'gone' ? null : o));
      },
      () => undefined,
    );
    return () => ac.abort();
  }, [code, load, reads, watch]);

  useEffect(() => {
    if (outcome !== 'rated' && outcome !== 'neutral') return;
    let live = true;
    completed().then(
      (n) => {
        if (live && n !== null && shouldAskFeedback(n)) setAsk(true);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [outcome, completed]);

  if (outcome === 'skipped') return null;
  if (outcome === 'gone') {
    return (
      <div data-part="trade-review">
        <p role="status" className="x2f-review__sub x2f-review__sub--body" data-part="review-gone">
          {REVIEW_COPY.gone}
        </p>
      </div>
    );
  }
  if (outcome !== null) {
    return (
      <div data-part="trade-review">
        <RatingSaved counterparty={counterparty} />
        {ask ? <FeedbackCard /> : null}
      </div>
    );
  }
  if (view === null || !view.reviewable) return null;
  return (
    <div data-part="trade-review">
      <ReviewCard
        code={code}
        counterparty={counterparty}
        rated={rated}
        onDone={(o) => {
          setOutcome(o);
          if (o === 'gone') setReads((n) => n + 1);
        }}
      />
    </div>
  );
}
