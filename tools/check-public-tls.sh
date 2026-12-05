#!/usr/bin/env bash
# ============================================================================
# Check what a public TLS endpoint accepts, from the control machine
# ============================================================================
# Usage:
#   tools/check-public-tls.sh strict   signaling.p2party.com
#   tools/check-public-tls.sh fallback signaling.p2party.com
#   tools/check-public-tls.sh relay    turn.p2party.com 443
#
# strict   A Caddy site while tls_require_post_quantum_key_exchange is true
#          (the default): TLS 1.3 with X25519MLKEM768 alone and an ECDSA P-384
#          certificate.
# fallback The same site after the one-line rollback (the variable false):
#          TLS 1.3 with X25519MLKEM768 or classical X25519, and P-384.
# relay    coturn's TURN over TLS: TLS 1.3 only, with classical X25519 still
#          accepted. The hybrid is reported, not required: the relay host
#          needs OpenSSL 3.5 for it (deploy/README.md, "Moving the relay host
#          to Ubuntu 26.04"), and browsers' TURN clients are not known to
#          offer it. Its certificate key is reported.
#
# Each check is one handshake that sends no request. The client must be
# OpenSSL 3.5 or later, the first release that offers X25519MLKEM768: set
# OPENSSL to it (with Homebrew on macOS, /opt/homebrew/opt/openssl@3/bin/openssl).
# The chain is verified against OpenSSL's default store, or SSL_CERT_FILE.
# A refusal counts only when the server sends a TLS alert, so an endpoint that
# cannot be reached fails. Exits 0 when every check passes
# (deploy/README.md, "Public TLS").
# ============================================================================
set -uo pipefail

mode=${1:-}
host=${2:-}
port=${3:-443}
case "$mode" in strict | fallback | relay) ;; *) mode= ;; esac
if [ -z "$mode" ] || [ -z "$host" ]; then
  echo "usage: $0 strict|fallback|relay <host> [port]" >&2
  exit 2
fi

openssl=${OPENSSL:-openssl}
if ! "$openssl" list -tls-groups 2>/dev/null | tr ':' '\n' | grep -qx X25519MLKEM768; then
  echo "$openssl cannot offer X25519MLKEM768; set OPENSSL to OpenSSL 3.5 or later" >&2
  exit 2
fi

failures=0
pass() { printf 'ok    %s\n' "$1"; }
fail() {
  printf 'FAIL  %s\n' "$1"
  failures=$((failures + 1))
}
note() { printf 'info  %s\n' "$1"; }

# One handshake with the given client options: s_client's brief report.
handshake() {
  "$openssl" s_client -connect "$host:$port" -servername "$host" -brief "$@" </dev/null 2>&1
}
# The key exchange group the server chose, from a report: OpenSSL names a
# hybrid group on its own line and a classical one as the peer's key.
group() { sed -n 's/^Negotiated TLS1.3 group: //p; s/^Peer Temp Key: \([^,]*\),.*/\1/p' <<<"$1"; }
# The server answered the handshake with an alert instead of completing it.
refused() { ! grep -q '^Protocol version:' <<<"$1" && grep -q 'alert number' <<<"$1"; }

echo "$host:$port ($mode), checked with $("$openssl" version)"

if handshake -verify_hostname "$host" -verify_return_error | grep -qx 'Verification: OK'; then
  pass "the certificate chain verifies for $host"
else
  fail "the certificate chain does not verify for $host"
fi

report=$(handshake -tls1_3 -groups X25519MLKEM768)
if [ "$(group "$report")" = X25519MLKEM768 ]; then
  pass "a client offering only X25519MLKEM768 is accepted"
elif [ "$mode" = relay ] && refused "$report"; then
  note "a client offering only X25519MLKEM768 is refused: the host's OpenSSL is older than 3.5"
else
  fail "a client offering only X25519MLKEM768 is not accepted"
fi

report=$(handshake -tls1_3)
chosen=$(group "$report")
if [ "$chosen" = X25519MLKEM768 ]; then
  pass "a client offering the hybrid and X25519 gets the hybrid"
elif [ "$mode" = relay ] && [ -n "$chosen" ]; then
  note "a client offering the hybrid and X25519 gets $chosen"
else
  fail "a client offering the hybrid and X25519 gets ${chosen:-no connection}"
fi

report=$(handshake -tls1_3 -groups X25519)
if [ "$mode" = strict ]; then
  if refused "$report"; then
    pass "a client offering only classical X25519 is refused"
  else
    fail "a client offering only classical X25519 is not refused"
  fi
elif [ "$(group "$report")" = X25519 ]; then
  pass "a client offering only classical X25519 is accepted"
else
  fail "a client offering only classical X25519 is not accepted"
fi

if refused "$(handshake -tls1_2)"; then
  pass "a TLS 1.2 client is refused"
else
  fail "a TLS 1.2 client is not refused"
fi

key=$("$openssl" s_client -connect "$host:$port" -servername "$host" </dev/null 2>/dev/null |
  "$openssl" x509 -noout -text 2>/dev/null |
  sed -n 's/^ *Public Key Algorithm: //p; s/^ *NIST CURVE: //p' | paste -sd ' ' -)
if [ "$mode" = relay ]; then
  note "certificate key: ${key:-unreadable}"
elif [ "$key" = "id-ecPublicKey P-384" ]; then
  pass "the certificate key is ECDSA P-384"
else
  fail "the certificate key is ${key:-unreadable}, not ECDSA P-384"
fi

[ "$failures" -eq 0 ]
