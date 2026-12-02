import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STAFF_E2E_PORT,
  STAFF_E2E_OFFSETS,
  staffBasePort,
  staffPortFor,
  type StaffE2eServerName,
} from '../../staff-web/e2e/ports.js';
import {
  DEFAULT_WEB_E2E_PORT,
  STAFF_RESERVED_OFFSET,
  WEB_E2E_OFFSETS,
  webBasePort,
  webPortFor,
  type WebE2eServerName,
} from '../e2e/ports.js';

const WEB_E2E_DIR = fileURLToPath(new URL('../e2e', import.meta.url));
const STAFF_E2E_DIR = fileURLToPath(new URL('../../staff-web/e2e', import.meta.url));

function tsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && f !== 'ports.ts')
    .sort()
    .map((f) => join(dir, f));
}

describe('e2e fixture ports', () => {
  it('assigns unique non-negative offsets in web and skips the staff-reserved offset', () => {
    const values = Object.values(WEB_E2E_OFFSETS);
    for (const v of values) {
      expect(Number.isInteger(v) && v >= 0).toBe(true);
      expect(v).not.toBe(STAFF_RESERVED_OFFSET);
    }
    expect(new Set(values).size).toBe(values.length);
  });

  it('assigns unique non-negative offsets in staff-web', () => {
    const values = Object.values(STAFF_E2E_OFFSETS);
    for (const v of values) {
      expect(Number.isInteger(v) && v >= 0).toBe(true);
    }
    expect(new Set(values).size).toBe(values.length);
  });

  it('has zero port overlap across web and staff-web with default and consecutive custom bases', () => {
    const webNames = Object.keys(WEB_E2E_OFFSETS) as WebE2eServerName[];
    const staffNames = Object.keys(STAFF_E2E_OFFSETS) as StaffE2eServerName[];

    const defaultPorts = [
      ...webNames.map((n) => webPortFor(n, {})),
      ...staffNames.map((n) => staffPortFor(n, {})),
    ];
    expect(new Set(defaultPorts).size).toBe(defaultPorts.length);

    const customPorts = [
      ...webNames.map((n) => webPortFor(n, { X2F_E2E_PORT: '4500' })),
      ...staffNames.map((n) => staffPortFor(n, { X2F_E2E_PORT: '4501' })),
    ];
    expect(new Set(customPorts).size).toBe(customPorts.length);
  });

  it('derives ports from X2F_E2E_PORT and falls back on invalid values', () => {
    expect(webBasePort({})).toBe(DEFAULT_WEB_E2E_PORT);
    expect(staffBasePort({})).toBe(DEFAULT_STAFF_E2E_PORT);
    for (const bad of ['', '0', '-5', 'abc', '4500.5']) {
      expect(webBasePort({ X2F_E2E_PORT: bad })).toBe(DEFAULT_WEB_E2E_PORT);
      expect(staffBasePort({ X2F_E2E_PORT: bad })).toBe(DEFAULT_STAFF_E2E_PORT);
    }
    expect(webPortFor('fund', { X2F_E2E_PORT: '4500' })).toBe(4500 + WEB_E2E_OFFSETS.fund);
    expect(webPortFor('integrity', { X2F_E2E_PORT: '4500' })).toBe(4500 + WEB_E2E_OFFSETS.integrity);
    expect(staffPortFor('main', { X2F_E2E_PORT: '4600' })).toBe(4600);
  });

  it('has no hardcoded 43xx ports or ad-hoc PORT+N arithmetic in web or staff-web e2e files', () => {
    const forbidden: [RegExp, string][] = [
      [/\bconst\s+\w*PORT\w*\s*=\s*43\d\d\b/, 'hardcoded 43xx PORT constant'],
      [/\bPORT\s*\+\s*\d+/, 'ad-hoc PORT + N arithmetic'],
      [/X2F_E2E_PORT\s*\?\?\s*43\d\d\b/, 'inline X2F_E2E_PORT ?? 43xx fallback'],
      [/https?:\/\/(?:127\.0\.0\.1|localhost):43\d\d\b/, 'hardcoded 43xx loopback URL'],
      [/startFixtures\(\s*43\d\d\b/, 'hardcoded 43xx port passed to startFixtures'],
    ];
    const violations: string[] = [];
    for (const file of [...tsFiles(WEB_E2E_DIR), ...tsFiles(STAFF_E2E_DIR)]) {
      const src = readFileSync(file, 'utf8');
      for (const [re, label] of forbidden) {
        if (re.test(src)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('maps every non-main web e2e offset to exactly one spec file', () => {
    const usedBy = new Map<string, string[]>();
    for (const file of tsFiles(WEB_E2E_DIR)) {
      const src = readFileSync(file, 'utf8');
      for (const match of src.matchAll(/webPortFor\(\s*'([^']+)'\s*\)/g)) {
        const key = match[1]!;
        if (key === 'main') continue;
        const list = usedBy.get(key) ?? [];
        if (!list.includes(file)) list.push(file);
        usedBy.set(key, list);
      }
    }
    const fixtureKeys = Object.keys(WEB_E2E_OFFSETS).filter((k) => k !== 'main').sort();
    expect([...usedBy.keys()].sort()).toEqual(fixtureKeys);
    for (const [key, files] of usedBy) {
      expect(files, `offset key "${key}" must belong to a single spec`).toHaveLength(1);
    }
  });
});
