#!/usr/bin/env bash
# Local fork fallback for MEMECEPTION e2e when the devnet faucet is rate-limited.
# Clones the DBC + DAMM v2 (cp-amm) + Metaplex token-metadata programs and all
# DAMM v2 migration fee configs from devnet into a solana-test-validator.
set -euo pipefail

LEDGER="${LEDGER:-/tmp/memeception-ledger}"
URL="${CLONE_URL:-https://api.devnet.solana.com}"

exec solana-test-validator \
  --url "$URL" \
  --clone-upgradeable-program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN \
  --clone-upgradeable-program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG \
  --clone-upgradeable-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s \
  --clone 7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd \
  --clone 2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k \
  --clone Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp \
  --clone 2c4cYd4reUYVRAB9kUUkrq55VPyy2FNQ3FDL4o12JXmq \
  --clone AkmQWebAwFvWk55wBoCr5D62C6VVDTzi84NJuD9H7cFD \
  --clone DbCRBj8McvPYHJG1ukj8RE15h2dCNUdTAESG49XpQ44u \
  --clone A8gMrEPJkacWkcb3DGwtJwTe16HktSEfvwtuDh2MCtck \
  --ledger "$LEDGER" --reset "$@"
