/**
 * The stopped status the page shows for a trade whose escrow cannot run. Kept apart from worker.ts so
 * the page (src/escrow/checkedWorker.ts) can use it without pulling the worker's code into its own.
 */
import type { EscrowStatus } from './runtime.js';

/**
 * The status every trade gets when the runtime could not be made (a build without its config, a
 * store that will not open): a stopped escrow, not endless "Setting up escrow" (landing review
 * Minor 3). Not retryable: the same worker would fail the same way.
 */
export const RUNTIME_FAILED: EscrowStatus = {
  phase: 'error',
  error: 'escrow-failed',
  retryable: false,
  refusal: null,
  checkWords: null,
  keepOpen: false,
  role: null,
  amountAtomic: null,
  fiatCents: null,
  escrowAddress: null,
  deal: null,
  methodId: null,
  paymentInstructions: null,
  instructionsMismatch: false,
  receivedAtomic: null,
  confirmedAtomic: null,
  paidRecorded: false,
  intentKind: null,
  handedOff: false,
};
