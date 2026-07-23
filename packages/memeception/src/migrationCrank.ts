import { PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { Registry } from './db';
import { ChainContext } from './lib/chain';
import { addPermanentlyLockedLiquidity, getDammPool, orientPool } from './lib/damm';
import { getDbcPoolByBaseMint, isCurveComplete, migrateDbcPoolToDammV2 } from './lib/dbc';

export interface CrankResult {
  mint: string;
  dammV2Pool: string;
  sigs: string[];
}

/**
 * Migration crank: permissionlessly migrate every completed DBC curve into
 * its DAMM v2 pool, then execute any pending-LP tasks that were deferred
 * until the winner migrated.
 */
export async function crankMigrations(
  ctx: ChainContext,
  registry: Registry
): Promise<CrankResult[]> {
  const results: CrankResult[] = [];

  for (const node of registry.allNodes()) {
    if (!node.dbcPool || node.dammV2Pool) continue;
    const baseMint = new PublicKey(node.mint);
    const info = await getDbcPoolByBaseMint(ctx, baseMint);
    if (!info || !isCurveComplete(info)) continue;

    const { dammV2Pool, sigs } = await migrateDbcPoolToDammV2(ctx, baseMint);
    registry.setDammV2Pool(node.mint, dammV2Pool.toBase58());
    results.push({ mint: node.mint, dammV2Pool: dammV2Pool.toBase58(), sigs });

    await executePendingLp(ctx, registry, node.mint, dammV2Pool);
  }

  return results;
}

/** Complete deferred war-spoil deposits once the winner has migrated. */
async function executePendingLp(
  ctx: ChainContext,
  registry: Registry,
  winnerMint: string,
  dammV2Pool: PublicKey
): Promise<void> {
  const pending = registry.pendingLpForMint(winnerMint);
  if (pending.length === 0) return;

  const info = await getDammPool(ctx, dammV2Pool);
  const orientation = orientPool(info, new PublicKey(winnerMint));

  for (const task of pending) {
    const base = new BN(task.baseAmount);
    const quote = new BN(task.quoteAmount);
    if (base.lten(0) && quote.lten(0)) {
      registry.markPendingLpDone(task.id);
      continue;
    }
    const maxA = orientation.baseIsA ? base : quote;
    const maxB = orientation.baseIsA ? quote : base;
    const result = await addPermanentlyLockedLiquidity(ctx, info, maxA, maxB);
    registry.markPendingLpDone(task.id);

    const battle = registry.getBattle(task.battleId);
    if (battle && result) {
      const txs = JSON.parse(battle.settlementTxs || '[]');
      txs.push({
        step: 'pending-lp-executed',
        sig: result.lockSig,
        detail: `position=${result.position.toBase58()} addSig=${result.addSig}`,
      });
      registry.updateBattle(task.battleId, { settlementTxs: JSON.stringify(txs) });
    }
  }
}
