/**
 * NOT PART OF THE PRODUCT. `npm run smoke:android-staging [-- flags]`: walks a staging `@x2f/api`
 * seeded with `npm run seed:android-staging` the way the native Android client will, and prints a
 * pass/fail table (androidStagingSmoke.ts has the checks; docs/android-staging-smoke.md how to run it).
 * Exits 1 on any failed check, 2 on bad arguments or a refused target.
 *
 * Environment:
 *   X2F_STAGING_URL           the trader API base, an origin (https://api.staging.example)
 *   X2F_STAGING_ORIGIN        the exact Origin it accepts (one of the API's X2F_ORIGINS)
 *   X2F_STAGING_STAFF_URL     optional: the staff API base (X2F_STAFF_ORIGIN / X2F_STAFF_PORT)
 *   X2F_STAGING_STAFF_ORIGIN  optional: its exact Origin (the API's X2F_STAFF_ORIGIN); both or neither
 *
 * It refuses NODE_ENV=production or X2F_MONERO_NETWORK=mainnet in its own shell, any host with
 * `prod`, `live` or `mainnet` in a label, and plain http off this machine (localhost, 127.0.0.0/8,
 * ::1). It stops the run if a wallet the API answers holds a Monero mainnet address (the target
 * check proper; the environment says nothing about the API). A remote host must carry a staging word
 * (staging, stage, stg, dev, test, sandbox, local) as a whole label unless `--i-know` is given;
 * `--i-know` overrides that check only.
 *
 * Flags:
 *   --logins <file>      the seed's logins file (default: .seed-android-staging/logins.json here,
 *                        else apps/api/.seed-android-staging/logins.json, where the seed writes it)
 *   --trader-login pgp|totp
 *                        how traders log in (default pgp; totp uses each account's current
 *                        authenticator code, and waits for the next one if it was already spent)
 *   --heartbeat          on /v1/events, wait for the 25 s heartbeat or an event, not just `retry:`
 *   --i-know             run against a host the staging-name check would refuse (never production)
 *
 * It never prints a token, a cookie, a key or an answer body.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { exitCodeFor, formatTable, parseLoginsFile, runSmoke, smokeRefusal, type TraderLoginMethod } from './androidStagingSmoke.js';

const USAGE = 'usage: npm run smoke:android-staging -- [--logins <file>] [--trader-login pgp|totp] [--heartbeat] [--i-know]';

interface Args {
  logins: string | null;
  traderLogin: TraderLoginMethod;
  heartbeat: boolean;
  iKnow: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { logins: null, traderLogin: 'pgp', heartbeat: false, iKnow: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--i-know') a.iKnow = true;
    else if (x === '--heartbeat') a.heartbeat = true;
    else if (x === '--logins' && argv[i + 1] !== undefined) a.logins = resolve(argv[++i]!);
    else if (x === '--trader-login' && (argv[i + 1] === 'pgp' || argv[i + 1] === 'totp')) a.traderLogin = argv[++i] as TraderLoginMethod;
    else if (x === '--help' || x === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`smoke: unknown argument ${x}\n${USAGE}`);
      process.exit(2);
    }
  }
  return a;
}

function loginsPath(given: string | null): string {
  if (given !== null) return given;
  const candidates = [resolve('.seed-android-staging/logins.json'), resolve('apps/api/.seed-android-staging/logins.json')];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const guard = smokeRefusal(process.env, args.iKnow);
  if ('refused' in guard) {
    console.error(`smoke: refused: ${guard.refused}.`);
    return 2;
  }
  if (args.iKnow) console.error('smoke: --i-know given: the staging-name check is off.');
  const path = loginsPath(args.logins);
  if (!existsSync(path)) {
    console.error(`smoke: no logins file at ${path} (run npm run seed:android-staging first, or pass --logins).`);
    return 2;
  }
  // The file holds throwaway private keys: say so if anyone else can read it (the seed writes it 0600).
  if ((statSync(path).mode & 0o077) !== 0) console.error(`smoke: warning: ${path} is readable by other users (chmod 600 it).`);
  const logins = parseLoginsFile(readFileSync(path, 'utf8'));
  const { target } = guard;
  console.log(`smoke: trader API ${target.baseUrl} (Origin ${target.origin})${target.staff ? `, staff API ${target.staff.baseUrl} (Origin ${target.staff.origin})` : ', no staff API'}`);
  console.log(`smoke: ${logins.length} seeded logins from ${path}; traders log in by ${args.traderLogin === 'pgp' ? 'PGP key' : 'authenticator code'}`);
  const results = await runSmoke({
    target, logins, traderLogin: args.traderLogin, waitHeartbeat: args.heartbeat,
    onResult: (r) => process.stderr.write(r.outcome === 'FAIL' ? 'F' : r.outcome === 'SKIP' ? 's' : '.'),
  });
  process.stderr.write('\n');
  console.log(formatTable(results));
  return exitCodeFor(results);
}

process.exit(await main());
