# syntax=docker/dockerfile:1
# X2F's own XMPP server as a Tor v3 onion service (docs/dev-setup.md, Jabber; owner, 2 Dec): one image
# with Prosody and Tor, run as two containers by compose.yaml. Debian bookworm, by digest.
# Tested 2026-12-02 with prosody 0.12.3-1+deb12u1, prosody-modules 0.0~hg20230223.556bf57d6417+dfsg-1
# (mod_onions), tor 0.4.9.11-0+deb12u1, lua-sec 1.2.0-2. Package versions are not pinned, so a rebuild
# picks up Debian security updates; re-run the check in docs/dev-setup.md after one.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# Only for a build host behind an HTTPS-only proxy (empty by default): APT_HTTPS_PROXY, and the proxy's
# CA as the optional build secret `apt_ca`. Neither stays in the image.
ARG APT_HTTPS_PROXY=
RUN --mount=type=secret,id=apt_ca,required=false,mode=0444 \
    set -eu; \
    if [ -n "$APT_HTTPS_PROXY" ]; then \
      printf 'Acquire::https::Proxy "%s";\n' "$APT_HTTPS_PROXY" > /etc/apt/apt.conf.d/90build-proxy; \
      sed -i 's#http://#https://#g' /etc/apt/sources.list.d/debian.sources; \
      if [ -f /run/secrets/apt_ca ]; then printf 'Acquire::https::CaInfo "/run/secrets/apt_ca";\n' >> /etc/apt/apt.conf.d/90build-proxy; fi; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends prosody prosody-modules tor lua-sec openssl; \
    rm -f /etc/apt/apt.conf.d/90build-proxy; \
    rm -rf /var/lib/apt/lists/*; \
    install -d -o prosody -g prosody -m 0750 /var/lib/x2f-onion-tls

EXPOSE 5223 5269
