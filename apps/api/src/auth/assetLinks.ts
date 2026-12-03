import type { FastifyInstance } from 'fastify';
import { ApiError } from '../errors.js';
import { assetLinksFor } from './androidOrigins.js';

export const ASSET_LINKS_PATH = '/.well-known/assetlinks.json';

/**
 * `GET /.well-known/assetlinks.json`: the Digital Asset Links statement that lets the trader
 * Android app (`X2F_ANDROID_PACKAGE`, signed by a certificate in `X2F_ANDROID_APK_KEY_HASHES`) use
 * this site's RP ID for passkeys. Public by nature (Android fetches it with no session); built only
 * from configuration, it names the app and its certificate fingerprints and nothing else. Unset:
 * the plain 404, as for any unknown path. It is served on the trader API only; the staff RP host
 * has none (docs/android-auth.md).
 */
export function assetLinksRoute(app: FastifyInstance): void {
  app.get(ASSET_LINKS_PATH, async (req, reply) => {
    const links = assetLinksFor(req.server.deps.config);
    if (links === null) throw new ApiError(404, 'not-found');
    return reply.type('application/json').header('cache-control', 'public, max-age=3600').send(JSON.stringify(links));
  });
}
