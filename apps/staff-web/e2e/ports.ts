/**
 * Central port registry for apps/staff-web e2e servers.
 *
 * Every e2e server port is derived from `X2F_E2E_PORT` (default 4318) + a unique offset.
 * Default 4318 sits in apps/web's reserved offset +1 slot (4317 + 1), and any future staff
 * fixture servers start at offset 20 (default 4338+, above apps/web's 4317..4332 range) so web
 * and staff-web runs never overlap with default or consecutive base ports.
 */
export const DEFAULT_STAFF_E2E_PORT = 4318;

export const STAFF_E2E_OFFSETS = {
  main: 0,
} as const;

export type StaffE2eServerName = keyof typeof STAFF_E2E_OFFSETS;

export function staffBasePort(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.X2F_E2E_PORT);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_STAFF_E2E_PORT;
}

export function staffPortFor(name: StaffE2eServerName, env: NodeJS.ProcessEnv = process.env): number {
  return staffBasePort(env) + STAFF_E2E_OFFSETS[name];
}
