// Lock-order tests: transactions held open on their own connections (outside the app's small pool),
// and a wait until a backend is blocked by one of them.
import pg from 'pg';

/** A connection of its own to the test database (the caller ends it), with its backend pid. */
export async function sideClient(db: pg.Pool): Promise<{ c: pg.Client; pid: number }> {
  const c = new pg.Client({ connectionString: (db as pg.Pool & { options: { connectionString: string } }).options.connectionString });
  await c.connect();
  const pid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
  return { c, pid };
}

/**
 * Polls until some backend waits on a lock `holderPid` holds. Throws when `done()` turns true first
 * (the racer finished without blocking) or after `timeoutMs`.
 */
export async function waitBlockedBy(db: pg.Pool, holderPid: number, what: string, done: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (done()) throw new Error(`${what} finished without blocking on pid ${holderPid}`);
    const { rows } = await db.query('select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [holderPid]);
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what} to block on pid ${holderPid}`);
}

/** Whether `sql` (a `for update nowait` of one row) gets its lock at once: the row is not locked by anyone else. */
export async function lockFree(db: pg.Pool, sql: string, params: unknown[]): Promise<boolean> {
  const { c } = await sideClient(db);
  try {
    await c.query('begin');
    await c.query(sql, params);
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === '55P03') return false;
    throw e;
  } finally {
    await c.query('rollback').catch(() => undefined);
    await c.end();
  }
}
