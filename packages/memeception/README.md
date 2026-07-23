# MEMECEPTION

**A recursive meme launchpad + tribal-war engine on Meteora Dynamic Bonding Curve.**

Memes launch on DBC quoted in a **parent meme** instead of SOL (custom `quoteMint`). This
forms a **tree**: a root meme (quoted in SOL or pre-existing), children quoted in the root,
grandchildren quoted in children. Subtrees are **tribes**. Tribes fight in epochs, and the
platform — the DBC *partner* — drains its own unlocked post-migration LP from the loser's
pools and redeploys it into the winner. Memes all the way down; war all the way up.

```mermaid
graph TD
  SOL((SOL)) --> ROOT[ROOT meme]
  ROOT --> A[CHILD_A · tribe A]
  ROOT --> B[CHILD_B · tribe B]
  A --> A1[grandchild]
  A --> A2[grandchild]
  B --> B1[grandchild]
  style A fill:#143,stroke:#3ddc84
  style B fill:#411,stroke:#ff5470
```

## How it works

### Launch (`POST /launch`)
1. `configFactory` lazily creates **one DBC config per `(parentMint, riskTier)`** via
   `buildCurve`: `quoteMint = parent`, migration to **DAMM v2**, fees collected in the
   quote token (the parent meme), immutable metadata. The `migrationQuoteThreshold` is
   denominated in the parent token and derived from a target SOL value by walking pool
   spot prices up the tree (`MIGRATION_TARGET_SOL`), with a per-launch override.
2. `pool.createPool` launches the token on the curve; the node is registered in the
   SQLite tree registry.

### Risk tiers — the war chest
Tiers control the post-migration LP split (`liquidityDistribution`):

| tier | partner unlocked | partner locked | creator unlocked | creator locked |
|--------|-----------------:|---------------:|-----------------:|---------------:|
| DEGEN | **50%** | 5% | 40% | 5% |
| TURTLE | **20%** | 35% | 40% | 5% |

The **partner's unlocked LP is the tribal war chest** — the stake the platform can pull
if the tribe loses. DEGEN tribes wager big; TURTLE tribes keep most liquidity locked
forever and only risk a sliver.

### Scoring
`score(node, denom) =` quote-side reserves of the node's own pool (pre-bond: DBC
virtual-pool `quoteReserve`; post-bond: DAMM v2 quote vault balance) converted into
`denom` by walking pool spot prices up the ancestry, **plus** the recursive sum over
children. Battles are **sibling-only**, so battle scores share the parent denomination.

### Epochs & matchmaking
Epochs are `EPOCH_SECONDS` long (default 3 days). All nodes are snapshotted at epoch
boundaries. At close, for each parent with ≥ 2 children the **top-2 children by
Δ(subtree score)** since epoch start fight; the higher Δ wins. Battles persist with
scores, winner, and settlement transaction log.

### Settlement — the tribal war payout
For every migrated pool in the **loser's subtree**:
1. **Drain** — the partner removes all of its *unlocked* DAMM v2 liquidity
   (`removeLiquidity` with `liquidityDelta = unlockedLiquidity`); permanently locked
   liquidity stays as the tribe's floor.
2. **Burn** — the received loser-side base tokens are burned (`spl-token` burn), a
   deflationary funeral.
3. **Convert** — received quote tokens are sold up the tree, pool by pool, into the
   battle's parent denomination (deeper spoils cascade upward).
4. **Redeploy** — 50% of the parent-denominated proceeds market-buys the **winner**
   (through its DBC curve if pre-bond — accelerating its bonding — or its DAMM v2 pool
   if migrated). Then:
   - winner migrated → winner tokens + remaining proceeds are deposited as a **new,
     permanently locked** DAMM v2 position (spoils can never be re-drained);
   - winner pre-bond → amounts are held in the partner treasury as a `pending_lp` task
     that the migration crank executes right after the winner bonds.

Every step's tx signature is recorded in `battles.settlementTxs`.

### Migration crank
A permissionless poller: when a DBC curve completes, `migrateToDammV2` is called, the
node's `dammV2Pool` is recorded, and any pending-LP war spoils are deposited + locked.

## Package layout

```
packages/memeception/
├── src/
│   ├── db.ts              # SQLite tree registry (nodes/configs/epochs/battles/snapshots/pending_lp)
│   ├── configFactory.ts   # one DBC config per (parent, riskTier); threshold via spot-price walk
│   ├── launch.ts          # ensure config → createPool → register node
│   ├── scorekeeper.ts     # pure tree-conversion scoring math (unit-tested)
│   ├── liveProvider.ts    # chain-backed pool snapshots (DBC pre-bond / DAMM v2 post-bond)
│   ├── warEngine.ts       # epochs, boundary snapshots, sibling matchmaking (pure, unit-tested)
│   ├── settlement.ts      # drain loser LP → burn → convert → buy winner → lock LP
│   ├── migrationCrank.ts  # DBC→DAMM v2 migration + deferred pending-LP execution
│   ├── server.ts          # Fastify API + static dashboard + background cranks
│   ├── lib/               # clean SDK wrappers (dbc, damm, token, chain)
│   └── e2e/devnet.ts      # end-to-end verification scenario
├── public/index.html      # zero-build vanilla dashboard (tree, battles, launch form)
└── scripts/localnet.sh    # devnet-program fork fallback validator
```

## API

| method | path | description |
|--------|------|-------------|
| `POST` | `/launch` | `{name, symbol, uri?, parentMint?, riskTier?, migrationQuoteThresholdOverride?}` → launch a meme (no `parentMint` = SOL-quoted root) |
| `GET` | `/tree` | full tree with live subtree scores |
| `GET` | `/node/:mint` | node + subtree score + descendant mints |
| `GET` | `/epochs/current` | open epoch + seconds remaining |
| `GET` | `/battles` | battle log with parsed settlement txs |
| `POST` | `/admin/epoch/close` | close epoch → matchmake → open next |
| `POST` | `/admin/settle/:battleId` | execute the war settlement |
| `POST` | `/admin/crank` | run the migration crank |
| `GET` | `/` | dashboard |

## Running

```bash
cp packages/memeception/.env.example packages/memeception/.env   # defaults to devnet
pnpm install
pnpm --filter @meteora-invent/memeception start                  # server + dashboard on :3666
```

A fresh partner keypair is generated into the gitignored `.keys/` on first run.
**Mainnet RPCs are refused** — this is a devnet/localnet toy by design.

### Tests

```bash
pnpm --filter @meteora-invent/memeception test        # vitest: scoring math + matchmaking
pnpm --filter @meteora-invent/memeception type-check
pnpm --filter @meteora-invent/memeception lint
```

### End-to-end verification

```bash
pnpm --filter @meteora-invent/memeception e2e
```

The scenario: fund partner → mint ROOT (plain SPL, 6 decimals) → launch CHILD_A/CHILD_B
under ROOT (DEGEN, 20-ROOT threshold) → tribe-buy both to bonding → crank both into
DAMM v2 → extra buys make A out-raise B → close epoch → battle A-vs-B (A wins) → settle
→ assert: B's partner unlocked LP fully drained, drained B tokens burned, A's DAMM quote
liquidity strictly increased, battle row settled with tx sigs. Writes `e2e-report.json`.

If the devnet faucet is rate-limited (it caps airdrops per IP per day), run the fallback
fork with the real devnet programs cloned locally, then point the e2e at it:

```bash
pnpm --filter @meteora-invent/memeception localnet   # terminal 1 (solana-test-validator fork)
RPC_URL=http://127.0.0.1:8899 pnpm --filter @meteora-invent/memeception e2e   # terminal 2
```

One quirk the fork exposes: the DBC pool-authority PDA fronts rent for new DAMM v2
accounts during migration (on devnet/mainnet it is continuously topped up by protocol
fees). The migration crank tops it up automatically when its balance is low.

## Environment

| var | default | |
|-----|---------|---|
| `RPC_URL` | `https://api.devnet.solana.com` | mainnet is refused |
| `PARTNER_KEYPAIR_PATH` | `.keys/partner.json` | generated if missing |
| `EPOCH_SECONDS` | `259200` | battle epoch length |
| `PORT` | `3666` | API/dashboard port |
| `DB_PATH` | `memeception.db` | SQLite registry |
| `MIGRATION_TARGET_SOL` | `0.25` | SOL-equivalent bonding target |
| `SCORE_POLL_SECONDS` | `15` | crank/poll cadence |
