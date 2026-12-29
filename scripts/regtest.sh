#!/usr/bin/env bash
# Runs a private Lightning network on Linux x86_64: one bitcoind, two LND nodes
# (alice, bob) with a balanced channel, and an Alby Hub on each node that issues
# real Nostr Wallet Connect strings. The coins are regtest coins with no value.
#
#   scripts/regtest.sh up     start everything and write $DIR/regtest.env
#   scripts/regtest.sh down   stop everything and delete the chain
set -euo pipefail

DIR="${ZAPKIT_REGTEST_DIR:-/tmp/zapkit-regtest}"
BTC_VERSION=32.2
LND_VERSION=v0.22.0-beta
HUB_VERSION=v1.24.11
HUB_PASSWORD=regtest-only
BTC="$DIR/bin/bitcoin-$BTC_VERSION/bin"
LND="$DIR/bin/lnd-linux-amd64-$LND_VERSION"

bcli() { "$BTC/bitcoin-cli" -datadir="$DIR/btc" -regtest -rpcuser=zap -rpcpassword=zap "$@"; }
lncli() {
  local node=$1 port=$2
  shift 2
  "$LND/lncli" --lnddir="$DIR/$node" --network=regtest --rpcserver="127.0.0.1:$port" "$@"
}
alice() { lncli alice 11009 "$@"; }
bob() { lncli bob 11010 "$@"; }
field() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
retry() {
  for _ in $(seq 1 90); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "timed out waiting for: $*" >&2
  return 1
}

fetch() {
  local url=$1 sums=$2 file
  file="$DIR/bin/$(basename "$url")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$url"
  curl -fsSL "$sums" | grep -q "$(sha256sum "$file" | cut -d' ' -f1)" || {
    echo "checksum mismatch: $file" >&2
    exit 1
  }
  tar xf "$file" -C "${3:-$DIR/bin}"
}

install_binaries() {
  mkdir -p "$DIR/bin/hub"
  local btc=https://bitcoincore.org/bin/bitcoin-core-$BTC_VERSION
  local lnd=https://github.com/lightningnetwork/lnd/releases/download/$LND_VERSION
  local hub=https://github.com/getAlby/hub/releases/download/$HUB_VERSION
  [ -x "$BTC/bitcoind" ] || fetch "$btc/bitcoin-$BTC_VERSION-x86_64-linux-gnu.tar.gz" "$btc/SHA256SUMS"
  [ -x "$LND/lnd" ] || fetch "$lnd/lnd-linux-amd64-$LND_VERSION.tar.gz" "$lnd/manifest-$LND_VERSION.txt"
  [ -x "$DIR/bin/hub/bin/albyhub" ] || fetch "$hub/albyhub-Server-Linux-x86_64.tar.bz2" "$hub/manifest.txt" "$DIR/bin/hub"
}

start() {
  local name=$1
  shift
  nohup "$@" >"$DIR/$name.log" 2>&1 &
  echo $! >"$DIR/$name.pid"
}

start_lnd() {
  start "$1" "$LND/lnd" --lnddir="$DIR/$1" --noseedbackup --bitcoin.regtest --bitcoin.node=bitcoind \
    --bitcoind.dir="$DIR/btc" --bitcoind.rpchost=127.0.0.1:18443 --bitcoind.rpcuser=zap --bitcoind.rpcpass=zap \
    --bitcoind.zmqpubrawblock=tcp://127.0.0.1:28332 --bitcoind.zmqpubrawtx=tcp://127.0.0.1:28333 \
    --listen="127.0.0.1:$2" --rpclisten="127.0.0.1:$3" --restlisten="127.0.0.1:$4" --alias="$1"
}

start_hub() {
  local name=$1 rpc=$2 port=$3
  mkdir -p "$DIR/hub-$name"
  LD_LIBRARY_PATH="$DIR/bin/hub/lib" WORK_DIR="$DIR/hub-$name" DATABASE_URI="$DIR/hub-$name/nwc.db" PORT=$port \
    NETWORK=regtest LN_BACKEND_TYPE=LND LND_ADDRESS="127.0.0.1:$rpc" LND_CERT_FILE="$DIR/$name/tls.cert" \
    LND_MACAROON_FILE="$DIR/$name/data/chain/bitcoin/regtest/admin.macaroon" \
    start "hub-$name" "$DIR/bin/hub/bin/albyhub"
}

hub_api() {
  local port=$1 path=$2 body=$3 token=${4:-}
  curl -fsS -X POST "http://127.0.0.1:$port/api/$path" -H 'Content-Type: application/json' \
    ${token:+-H "Authorization: Bearer $token"} -d "$body"
}

# Prints a Nostr Wallet Connect string for a new connection on the given hub.
hub_connection() {
  local port=$1 name=$2 token
  token=$(hub_api "$port" unlock "{\"unlockPassword\":\"$HUB_PASSWORD\",\"permission\":\"full\"}" | field '["token"]')
  hub_api "$port" apps "{\"name\":\"$name\",\"scopes\":[\"pay_invoice\",\"make_invoice\",\"lookup_invoice\",\"get_balance\",\"get_info\"],\"budgetRenewal\":\"never\",\"unlockPassword\":\"$HUB_PASSWORD\"}" "$token" |
    field '["pairingUri"]'
}

setup_hub() {
  retry curl -fsS "http://127.0.0.1:$1/api/info"
  hub_api "$1" setup "{\"backendType\":\"LND\",\"unlockPassword\":\"$HUB_PASSWORD\"}" >/dev/null
  hub_api "$1" start "{\"unlockPassword\":\"$HUB_PASSWORD\"}" >/dev/null
  connect_hub() { hub_connection "$1" "$2" >"$DIR/$2.nwc"; }
  retry connect_hub "$1" "$2"
}

up() {
  install_binaries
  mkdir -p "$DIR/btc"
  start bitcoind "$BTC/bitcoind" -datadir="$DIR/btc" -regtest -server -txindex -fallbackfee=0.0002 \
    -rpcuser=zap -rpcpassword=zap -zmqpubrawblock=tcp://127.0.0.1:28332 -zmqpubrawtx=tcp://127.0.0.1:28333
  retry bcli getblockchaininfo
  bcli createwallet miner >/dev/null
  local miner
  miner=$(bcli getnewaddress)
  bcli generatetoaddress 101 "$miner" >/dev/null

  start_lnd alice 19735 11009 18080
  start_lnd bob 19736 11010 18081
  retry alice getinfo
  retry bob getinfo
  bcli sendtoaddress "$(alice newaddress p2wkh | field '["address"]')" 1 >/dev/null
  bcli generatetoaddress 6 "$miner" >/dev/null
  funded() { [ "$(alice walletbalance | field '["confirmed_balance"]')" -gt 0 ] && alice getinfo | grep -q '"synced_to_chain": *true'; }
  retry funded
  local bob_key
  bob_key=$(bob getinfo | field '["identity_pubkey"]')
  alice connect "$bob_key@127.0.0.1:19736" >/dev/null
  # Half the channel starts on bob's side so payments work in both directions.
  alice openchannel --node_key="$bob_key" --local_amt=2000000 --push_amt=1000000 >/dev/null
  bcli generatetoaddress 6 "$miner" >/dev/null
  active() { [ "$("$1" listchannels --active_only | field '["channels"].__len__()')" -gt 0 ]; }
  retry active alice
  retry active bob

  start_hub alice 11009 18090
  start_hub bob 11010 18091
  umask 077
  setup_hub 18090 zapkit-alice
  setup_hub 18091 zapkit-bob

  cat >"$DIR/regtest.env" <<EOF
REGTEST_NWC_ALICE='$(cat "$DIR/zapkit-alice.nwc")'
REGTEST_NWC_BOB='$(cat "$DIR/zapkit-bob.nwc")'
REGTEST_LND_ALICE_URL=https://127.0.0.1:18080
REGTEST_LND_ALICE_CERT=$DIR/alice/tls.cert
REGTEST_LND_ALICE_MACAROON=$(od -An -vtx1 "$DIR/alice/data/chain/bitcoin/regtest/admin.macaroon" | tr -d ' \n')
REGTEST_LND_BOB_URL=https://127.0.0.1:18081
REGTEST_LND_BOB_CERT=$DIR/bob/tls.cert
REGTEST_LND_BOB_MACAROON=$(od -An -vtx1 "$DIR/bob/data/chain/bitcoin/regtest/admin.macaroon" | tr -d ' \n')
EOF
  echo "Regtest network is up. Connection details: $DIR/regtest.env"
}

down() {
  for name in hub-alice hub-bob alice bob bitcoind; do
    [ -f "$DIR/$name.pid" ] && kill "$(cat "$DIR/$name.pid")" 2>/dev/null || true
  done
  sleep 3
  rm -rf "$DIR"/{btc,alice,bob,hub-alice,hub-bob,regtest.env} "$DIR"/*.pid "$DIR"/*.log "$DIR"/*.nwc
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
