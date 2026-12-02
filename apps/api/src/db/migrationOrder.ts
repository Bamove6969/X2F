/**
 * The order the API's migrations run in (db/migrate.ts), kept free of imports so the moderation
 * tests, which apply the API's migrations to their own database, can share it.
 */

/** `NNN_name.sql`: three digits or more (1000 and up follow 999 by number, not by spelling). */
export const MIGRATION_NAME = /^(\d{3,})_[a-z0-9_]+\.sql$/;

/** A migration file's number, or NaN for a name that is not one. */
export function migrationNumber(name: string): number {
  const m = MIGRATION_NAME.exec(name);
  return m ? Number(m[1]) : Number.NaN;
}

/** Migration order: by number, then by name (`1010_x` after `990_y`, which a plain string sort gets wrong). */
export function compareMigrations(a: string, b: string): number {
  return migrationNumber(a) - migrationNumber(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** `name` comes before `before` in migration order (`before` may be a bare number prefix such as '125'). */
export function migrationBefore(name: string, before: string): boolean {
  const n = migrationNumber(name);
  const b = Number(/^\d+/.exec(before)?.[0] ?? Number.NaN);
  return n < b || (n === b && name < before);
}
