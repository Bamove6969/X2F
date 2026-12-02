-- X2F's own XMPP server as a Tor v3 onion service (tools/jabber-onion, docs/dev-setup.md).
-- Owner, 2 Dec: "an onion server link for the Jabber". It hosts X2F's sending account only
-- (x2f-alerts@<name>.onion); registration is closed and accounts are made with setup.sh.
--
-- What the API needs from it (apps/api/src/jabber/xmpp.ts): direct TLS on 5223 (XEP-0368), SASL
-- SCRAM inside it, resource binding, PEP (XEP-0163) with publish-options, ping (XEP-0199).

local domain = ENV_X2F_ONION_DOMAIN
assert(type(domain) == "string" and domain:match("^[a-z2-7]+%.onion$") and #domain == 62,
	"X2F_ONION_DOMAIN must be the v3 onion name from /var/lib/tor/x2f-xmpp/hostname (run setup.sh)")

pidfile = "/var/lib/prosody/prosody.pid"

-- Listen on loopback only: Tor, in the same network namespace, is the only way in.
interfaces = { "127.0.0.1" }
local_interfaces = { "127.0.0.1" }

modules_enabled = {
	"roster"; "saslauth"; "tls"; "disco"; "ping";
	"pep";        -- XEP-0163 with publish-options (persist_items, access_model=open) for OMEMO
	"onions";     -- prosody-modules: every outgoing s2s connection through Tor (below)
	"s2s_bidi";   -- XEP-0288: a peer can answer on the connection we opened
}
-- Nothing kept for an offline recipient, no archive, no registration, no HTTP, no admin socket.
modules_disabled = { "offline"; "register"; "http"; "admin_telnet" }
allow_registration = false

authentication = "internal_hashed"
storage = "internal"
data_path = "/var/lib/prosody"

-- TLS: the self-signed certificate setup.sh makes for the onion name. The API pins its SHA-256
-- fingerprint (X2F_XMPP_TLS_PIN); no public CA is involved.
certificates = "/var/lib/x2f-onion-tls"
ssl = {
	certificate = "/var/lib/x2f-onion-tls/onion.crt";
	key = "/var/lib/x2f-onion-tls/onion.key";
	protocol = "tlsv1_2+";
}

-- Client to server: direct TLS on 5223 only. No 5222, so no plaintext and no STARTTLS.
c2s_ports = { }
c2s_direct_tls_ports = { 5223 }
c2s_require_encryption = true

-- Server to server on 5269, TLS required (no plaintext s2s). Certificates of .onion peers cannot be
-- CA-checked, so mod_onions skips that check for them and dialback authenticates (reaching a peer's
-- onion name is itself proof of its key).
s2s_ports = { 5269 }
s2s_require_encryption = true
s2s_secure_auth = false

-- mod_onions: .onion peers through Tor, and (onions_tor_all) every other peer through Tor too, so
-- this server never connects out directly and never looks a peer's name up in DNS.
onions_socks5_host = "127.0.0.1"
onions_socks5_port = 9050
onions_tor_all = true

-- Minimal logging: warnings and errors only, to the container's stdout. No stanza or message
-- body is ever logged at these levels (mod_stanza_debug is not loaded), and every connection
-- comes from 127.0.0.1 (Tor), so no peer address is seen.
log = { warn = "*console" }

VirtualHost (domain)
