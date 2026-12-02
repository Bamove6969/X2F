/**
 * Central port registry for apps/web e2e servers.
 *
 * Every e2e server port is derived from `X2F_E2E_PORT` (default 4317) + a unique offset (0..15), so
 * parallel runs with `X2F_E2E_PORT` values at least 16 apart never collide.
 *
 * Offset 1 is reserved for apps/staff-web's default port (4318 = 4317 + 1), so web and staff-web
 * runs with default (4317 / 4318) or consecutive (N / N + 1) base ports have zero overlap.
 */
export const DEFAULT_WEB_E2E_PORT = 4317;
export const STAFF_RESERVED_OFFSET = 1;

export const WEB_E2E_OFFSETS = {
  main: 0,
  refund: 2,
  pay: 3,
  'dispute-room': 4,
  release: 5,
  chat: 6,
  fold: 7,
  fund: 8,
  review: 9,
  'design-shots': 10,
  'proof-ocr': 11,
  proof: 12,
  integrity: 13,
  'proof-card': 14,
  'proof-pipeline': 15,
} as const;

export type WebE2eServerName = keyof typeof WEB_E2E_OFFSETS;

export function webBasePort(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.X2F_E2E_PORT);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_WEB_E2E_PORT;
}

export function webPortFor(name: WebE2eServerName, env: NodeJS.ProcessEnv = process.env): number {
  return webBasePort(env) + WEB_E2E_OFFSETS[name];
}
