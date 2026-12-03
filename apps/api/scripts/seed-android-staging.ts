/**
 * NOT PART OF THE PRODUCT. `npm run seed:android-staging [-- flags]`: seeds a local or staging
 * `@x2f/api` database with demo data for a native client (androidSeed.ts says what and how).
 *
 * Run it with the same environment as the API it seeds (DATABASE_URL and every X2F_* key ring):
 * login names are stored only as keyed tags, and authenticator secrets and PGP keys are sealed
 * under the API's keys, so a seed made with other keys cannot be logged in to. The database must
 * be migrated (`npm run migrate -w @x2f/api`).
 *
 * It always refuses NODE_ENV=production and a mainnet API. It also refuses a DATABASE_URL that does
 * not look local or staging (androidSeed.ts `seedRefusal` has the exact rules: a production-looking
 * host, host or port override parameters, a remote host without a staging label) unless `--i-know`
 * is given; `--i-know` overrides that check only.
 *
 * Flags:
 *   --out <file>      the logins file (default .seed-android-staging/logins.json under the current
 *                     directory; gitignored, written 0600). It holds the throwaway private keys and
 *                     authenticator secrets, and lets a later run finish what an earlier one left.
 *   --fixed-prices    use fixed market prices (XMR $330) instead of the API's price sources.
 *   --i-know          run against a database whose URL the guard would refuse (never production or mainnet).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildApi, type Deps } from '../src/app.js';
import { fileAttestationPolicy } from '../src/auth/attestation.js';
import { loadPgpSigner } from '../src/auth/pgp.js';
import { assertSigningKeyFile, loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { productionNudgeWiring } from '../src/nudge/wiring.js';
import { PRICE_FEED_DEFAULTS, createPriceFeed } from '../src/price/feed.js';
import { createFxRates, fxSources } from '../src/price/fx.js';
import { createMarketPrices } from '../src/price/market.js';
import { loadFxSettings } from '../src/price/settings.js';
import { priceSources } from '../src/price/sources.js';
import { moneroAddressValidator } from '../src/wallets/address.js';
import {
  emptySeedFile, fixedMarketPrices, seedAndroidStaging, seedRefusal, throwawayAddresses, type SeedFile, type SeedLogin,
} from './androidSeed.js';

const USAGE = 'usage: npm run seed:android-staging -- [--out <file>] [--fixed-prices] [--i-know]';

function parseArgs(argv: string[]): { out: string; fixedPrices: boolean; iKnow: boolean } {
  let out = resolve('.seed-android-staging/logins.json');
  let fixedPrices = false;
  let iKnow = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--i-know') iKnow = true;
    else if (a === '--fixed-prices') fixedPrices = true;
    else if (a === '--out' && argv[i + 1] !== undefined) out = resolve(argv[++i]!);
    else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`seed: unknown argument ${a}\n${USAGE}`);
      process.exit(2);
    }
  }
  return { out, fixedPrices, iKnow };
}

function readSeedFile(path: string): SeedFile {
  if (!existsSync(path)) return emptySeedFile();
  const f = JSON.parse(readFileSync(path, 'utf8')) as SeedFile;
  if (f.version !== 1 || typeof f.logins !== 'object' || f.logins === null) throw new Error(`seed: ${path} is not a seed logins file`);
  return f;
}

function writeSeedFile(path: string, f: SeedFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(f, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function printLogins(logins: SeedLogin[], out: string): void {
  const traders = logins.filter((l) => l.kind === 'trader');
  const staff = logins.filter((l) => l.kind === 'staff');
  console.log('');
  console.log('Seeded logins (throwaway; no passwords). Traders log in with the login name and the authenticator code');
  console.log('(POST /v1/login/totp), or with their PGP key (POST /v1/login/pgp). Add the secret to any authenticator app.');
  for (const l of traders) {
    console.log(`  login name ${l.loginName.padEnd(20)} shown as ${l.tradeTag.padEnd(15)} ${l.vendor ? 'vendor' : 'trader'}  authenticator secret ${l.totpSecret ?? '(not set: see warnings)'}`);
  }
  for (const l of staff) {
    console.log(`Staff (the staff API, X2F_STAFF_ORIGIN): login name ${l.loginName}, shown as ${l.tradeTag}, ${l.role}.`);
    console.log('  Logs in with its two PGP keys, one after the other (/staff/v1/login/pgp, then again with the pendingId).');
  }
  console.log(`Private PGP keys and secrets: ${out} (0600; keep it out of git).`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const refused = seedRefusal(process.env, (process.env.X2F_MONERO_NETWORK ?? '').trim(), args.iKnow);
  if (refused !== null) {
    console.error(`seed: refused: ${refused}.`);
    process.exit(1);
  }
  if (args.iKnow) console.error('seed: --i-know given: the database-URL check is off.');

  const config = loadConfig(process.env);
  // The guard read the raw setting; this is the network the API itself would run on.
  if (config.moneroNetwork === 'mainnet') {
    console.error('seed: refused: the API config is mainnet (--i-know does not override this).');
    process.exit(1);
  }
  await assertSigningKeyFile(config.pgpSigningKeyPath);
  const pgpSigner = await loadPgpSigner(config.pgpSigningKeyPath, config.pgpSigningFingerprint);
  const attestation = fileAttestationPolicy(config.attestationDir);
  await attestation.init();
  const db = createPool(config.databaseUrl, 4);
  const clock = () => new Date();
  try {
    const migrated = await db.query<{ ok: boolean }>("select to_regclass('public.settings') is not null as ok");
    if (!migrated.rows[0]?.ok) throw new Error('seed: the database is not migrated (npm run migrate -w @x2f/api)');
    const prices = args.fixedPrices
      ? fixedMarketPrices(clock)
      : createMarketPrices({
          xmr: createPriceFeed(priceSources(config.priceSources), { ...PRICE_FEED_DEFAULTS, clock }),
          fx: createFxRates(fxSources(config.fxSources, fetch, clock), { clock, settings: () => loadFxSettings(db) }),
          clock,
          routes: config.priceRoutes,
          maxGapBps: config.priceRouteMaxGapBps,
        });
    await prices.poll();
    if (prices.current('USD') === null) console.error('seed: no XMR/USD price from the price sources (offline?); try --fixed-prices');
    const deps: Deps = {
      config, db, clock, attestation, pgpSigner, prices,
      addresses: await moneroAddressValidator(config.moneroNetwork),
      nudges: productionNudgeWiring(db),
    };
    // Quiet: the API's request log is not the seed's output.
    const app = await buildApi(deps, { logStream: { write: () => undefined } });
    const saved = readSeedFile(args.out);
    try {
      const report = await seedAndroidStaging({
        app, deps, saved, newAddress: throwawayAddresses(config.moneroNetwork), log: (line) => console.log(line),
      });
      console.log(`seed: ${report.created.length} logins made, ${report.offersPosted} offers posted, ${report.trades.length} trades opened; ${report.skipped.length} steps already done.`);
      for (const t of report.trades) console.log(`  ${t.name}: ${t.code} (${t.state})`);
      printLogins(Object.values(saved.logins), args.out);
      if (report.warnings.length > 0) {
        console.log(`\nseed: ${report.warnings.length} steps not done:`);
        for (const w of report.warnings) console.log(`  ${w}`);
        process.exitCode = 1;
      }
    } finally {
      // Whatever happened, the keys made so far are kept.
      writeSeedFile(args.out, saved);
      await app.close();
    }
  } finally {
    await db.end();
  }
}

await main();
// monero-ts keeps a worker alive: exit once the seed is written.
process.exit(process.exitCode ?? 0);
