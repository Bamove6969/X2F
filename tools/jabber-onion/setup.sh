#!/usr/bin/env bash
# Stands up X2F's XMPP server as a Tor v3 onion service (docs/dev-setup.md, Jabber). Idempotent: a
# second run keeps the onion key, the certificate and the accounts, and prints the settings again.
#
#   tools/jabber-onion/setup.sh                      the server and X2F's sending account
#   tools/jabber-onion/setup.sh --account mira       also a test account (for an end-to-end check)
#   tools/jabber-onion/setup.sh --renew-cert         a new certificate: a new X2F_XMPP_TLS_PIN, restart the API
#
# Secrets stay on this host: the onion key in the tor-data volume, the TLS key in prosody-tls,
# account passwords in tools/jabber-onion/secrets/ (chmod 600, git-ignored). Nothing is printed but
# the onion name, the certificate fingerprint and the paths.
set -euo pipefail
cd "$(dirname "$0")"
umask 077

accounts=(x2f-alerts)
renew=0
while [ $# -gt 0 ]; do
  case "$1" in
    --account) [[ "${2:-}" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]] || { echo "--account needs a lower-case name" >&2; exit 2; }; accounts+=("$2"); shift 2 ;;
    --renew-cert) renew=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

CFG=/etc/x2f/prosody.cfg.lua
# Built once; `docker compose build --pull` again for Debian security updates, then re-run this script.
docker image inspect x2f-jabber-onion:local >/dev/null 2>&1 || docker compose build
docker compose up -d tor

# Tor writes the onion name once it has made (or loaded) the service key.
domain=''
for _ in $(seq 1 60); do
  domain=$(docker compose exec -T tor cat /var/lib/tor/x2f-xmpp/hostname 2>/dev/null | tr -d '\r\n' || true)
  [ -n "$domain" ] && break
  sleep 2
done
[[ "$domain" =~ ^[a-z2-7]{55}d\.onion$ ]] || { echo "tor did not create the onion service (docker compose logs tor)" >&2; exit 1; }
printf 'X2F_ONION_DOMAIN=%s\n' "$domain" > .env
export X2F_ONION_DOMAIN="$domain"

# A self-signed certificate for the onion name (P-256, SAN = the name, not a CA). The API pins it.
docker compose run --rm --no-deps -T --entrypoint sh -e RENEW="$renew" prosody -c '
  set -eu
  cd /var/lib/x2f-onion-tls
  if [ "$RENEW" = 1 ] || [ ! -s onion.crt ]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 730 -sha256 \
      -subj "/CN=$X2F_ONION_DOMAIN" -addext "subjectAltName=DNS:$X2F_ONION_DOMAIN" \
      -addext "basicConstraints=critical,CA:FALSE" -addext "keyUsage=critical,digitalSignature" \
      -addext "extendedKeyUsage=serverAuth" -keyout onion.key.new -out onion.crt.new 2>/dev/null
    chmod 600 onion.key.new
    mv onion.key.new onion.key
    mv onion.crt.new onion.crt
  fi'

docker compose up -d --force-recreate prosody

# Accounts: the password goes in on stdin, never on a command line.
mkdir -p secrets
for name in "${accounts[@]}"; do
  pwfile="secrets/$name.password"
  if [ ! -s "$pwfile" ]; then
    openssl rand -base64 32 | tr -d '\n' > "$pwfile"
    pw=$(cat "$pwfile")
    printf '%s\n%s\n' "$pw" "$pw" | docker compose exec -T prosody prosodyctl --config "$CFG" adduser "$name@$domain" >/dev/null
  fi
done

pin=$(docker compose exec -T prosody openssl x509 -in /var/lib/x2f-onion-tls/onion.crt -noout -fingerprint -sha256 | sed 's/^.*=//' | tr -d '\r')
cat <<OUT

X2F's XMPP server is up as $domain (ports 5223 direct TLS, 5269 s2s; onion service only).
Back up the tor-data volume (the onion key is the address). Settings for the API (docs/dev-setup.md):

  X2F_XMPP_JID=x2f-alerts@$domain
  X2F_XMPP_PASSWORD_FILE=$PWD/secrets/x2f-alerts.password
  X2F_XMPP_SOCKS=127.0.0.1:9050          # the API host's own Tor SOCKS port
  X2F_XMPP_TLS_PIN=$pin
  (X2F_XMPP_HOST defaults to the domain; X2F_XMPP_PORT to 5223.)
OUT
