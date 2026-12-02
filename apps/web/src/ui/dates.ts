/**
 * The one way the app writes a moment ("6 Nov 2026, 15:00 UTC"). It lives in @x2f/core
 * (packages/core/src/dates.ts) so the staff app's ban preview words a ban's end exactly as the
 * trader's ban notice does; this module keeps the app's imports where they were.
 */
export { formatDate, formatDateTime, formatUtcTime, isMoment, type Moment } from '@x2f/core';
