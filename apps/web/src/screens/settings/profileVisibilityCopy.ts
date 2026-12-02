/**
 * Settings → Profile visibility (ProfileVisibility board, docs/design-boards/ProfileVisibility.dc.html;
 * the Settings board's Account row "Profile visibility · What other traders can see"). Lines taken
 * from the boards are as drawn. The board is "Draft copy" and predates the API's rounding: it rounds
 * to 0.1 XMR, but the API (owner Q63, @x2f/reputation `tradedBucketXmr`) shows a rounded-down
 * "X+ XMR" step and never the exact total, and imported volume is a dollar line per site (owner
 * p4-1). So the switch's description and the "not yet" line follow the API and are COPY-UNSIGNED.
 */
import { TRADED_MIN_XMR } from '@x2f/reputation';

export const PROFILE_VISIBILITY_PATH = '/settings/visibility';

export const PROFILE_VISIBILITY_COPY = {
  // Board (Settings and ProfileVisibility): the Settings row and the screen title.
  title: 'Profile visibility',
  // Board: the back link's name.
  back: 'Back to settings',
  // Board.
  intro: 'Choose what other traders see on your profile and ads.',
  // Board.
  volumeTitle: 'Trade volume',
  // Board.
  volumeLabel: 'Show my trade volume',
  // COPY-UNSIGNED: the board's description, worded for the API's rounded-down steps (not 0.1 XMR).
  volumeNote:
    'Shows “X+ XMR traded to date” on your profile and ads, rounded down so it never shows your exact total. Counts X2F trades only; imported volume shows on its own line.',
  // Board.
  previewTitle: 'On your profile and ads',
  // Board: the muted row while the switch is off.
  nothingShown: 'Nothing about your trade volume is shown.',
  // COPY-UNSIGNED: the board's "Shows once your total reaches 0.1 XMR.", at the API's lowest step.
  notYet: `Shows once your X2F total is more than ${TRADED_MIN_XMR} XMR.`,
  // COPY-UNSIGNED.
  loading: 'Loading…',
  // COPY-UNSIGNED.
  loadFailed: "Your profile visibility couldn't be loaded.",
  // COPY-UNSIGNED.
  failed: "That change didn't save. Try again.",
} as const;
