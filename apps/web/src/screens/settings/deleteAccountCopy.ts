// Plan 7 Task 18 (owner Q7, 2026-10-29: Delete my account): the words of the DeleteAccount board
// (docs/design-boards/DeleteAccount.dc.html). COPY-UNSIGNED: the owner signs them off with the board.
// Refusals (an open trade or dispute, an appeal window, a lien, the window to dispute a refund, a
// team) are CantDoThat's, worded in ui/cantDoCodes.ts.
//
// Changed from the board on purpose (lead to check with design): the board's "Your reviews, badges
// and reputation are gone for good" is not what happens (owner Q7, P7-A12: reviews by and about the
// account stay, and those about it show "Deleted user"), so that line says so; and the login name
// is burned too (owner 2026-10-29b), so the names line says both names.
import { DISPUTE_KEEP_DAYS, TRADE_KEEP_DAYS } from '@x2f/trade';

export const DELETE_ACCOUNT_PATH = '/settings/delete-account';

export const DELETE_ACCOUNT_COPY = {
  title: 'Delete my account',
  // Settings > Account: the row that opens the screen.
  link: 'Delete my account',
  // not-a-refusal: a warning of what a delete means, not a rule stopping the user (board DeleteAccount).
  permanent: "Deleting your account is permanent. There's no undo, and X2F can't bring it back.",
  whatTitle: 'What happens',
  what: [
    'Your username, your login name, your login methods, saved wallets and signature are deleted. Neither name can ever be used again.',
    'Your profile, badges and reputation are gone for good. Reviews you left stay without your name, and reviews about you show "Deleted user".',
    'Your offers come down straight away.',
    "Your coins aren't touched. They're in your own wallet, not with X2F.",
    `Records of your past trades and disputes stay until they auto-delete (trades ${TRADE_KEEP_DAYS} days after they end, disputes ${DISPUTE_KEEP_DAYS} days after they close). They show "Deleted user" instead of your name.`,
  ] as const,
  howTitle: 'How this works',
  typeLabel: 'To confirm, type your username:',
  next: "Next, you'll confirm it's you with your login method.",
  deleteButton: 'Delete my account forever',
  keep: 'Keep my account',
  // The blocked card's way out, one per refusal (lead review 59395550): where each is settled.
  seeTrades: 'See my open trades',
  seeAllTrades: 'See my trades', // COPY-UNSIGNED: an appeal or refund window (the trade itself is closed)
  seeLiens: 'See what you owe', // COPY-UNSIGNED: a lien, an unpaid fee or a freeze (Settings > What you owe)
  seeTeam: 'Go to Team', // COPY-UNSIGNED: team members or an open invite (Settings > Team)
  back: 'Back to settings',
  doneTitle: 'Your account is deleted',
  doneBody: "Thanks for trading on X2F. You've been logged out on every device.",
  home: 'Go to X2F home',
  loadFailed: 'Your account could not be loaded. Try again.',
  failed: 'Something went wrong and your account was not deleted. Try again.',
  signedOut: 'Log in to delete your account.',
} as const;
