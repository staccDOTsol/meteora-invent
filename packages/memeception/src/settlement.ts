import { PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { Registry } from './db';
import { ChainContext } from './lib/chain';
import {
  addPermanentlyLockedLiquidity,
  dammSwap,
  getDammPool,
  getPartnerPositions,
  orientPool,
  removeUnlockedLiquidity,
} from './lib/damm';
import { dbcSwap } from './lib/dbc';
import { burnFromPartner, mintDecimals, tokenBalance } from './lib/token';
import { BattleRow, NodeRow, SettlementTxRecord } from './types';

/**
 * Settlement executor: the tribal-war payout.
 *
 * For every migrated pool in the LOSER's subtree the platform (DBC partner)
 * drains its own unlocked DAMM v2 LP, burns the received base tokens, and
 * converts the received quote tokens up the tree into the battle's parent
 * denomination. Half of the proceeds market-buy the WINNER; the winner tokens
 * plus the remaining half are redeposited as permanently locked liquidity in
 * the winner's DAMM v2 pool (or held as a pending-LP task until the winner
 * migrates).
 */
export async function settleBattle(
  ctx: ChainContext,
  registry: Registry,
  battleId: number
): Promise<BattleRow> {
  const battle = registry.getBattle(battleId);
  if (!battle) throw new Error(`Battle ${battleId} not found`);
  if (battle.status === 'settled' || battle.status === 'settling') {
    throw new Error(`Battle ${battleId} is already ${battle.status}`);
  }
  if (!battle.winner) throw new Error(`Battle ${battleId} has no winner`);

  const winnerMint = battle.winner;
  const loserMint = battle.winner === battle.nodeA ? battle.nodeB : battle.nodeA;
  const denomMint = battle.parentMint.startsWith('root:')
    ? battle.parentMint.slice('root:'.length)
    : battle.parentMint;

  const txs: SettlementTxRecord[] = JSON.parse(battle.settlementTxs || '[]');
  registry.updateBattle(battleId, { status: 'settling' });

  try {
    const proceeds = new Map<string, BN>(); // mint -> raw amount held for redeploy
    const addProceeds = (mint: string, amount: BN) => {
      if (amount.lten(0)) return;
      proceeds.set(mint, (proceeds.get(mint) ?? new BN(0)).add(amount));
    };

    // 1. Drain partner's unlocked LP from every migrated pool in the loser subtree.
    const loserSubtree = registry
      .subtree(loserMint)
      .filter((n) => n.dammV2Pool)
      .sort((a, b) => b.depth - a.depth);

    for (const node of loserSubtree) {
      const info = await getDammPool(ctx, new PublicKey(node.dammV2Pool!));
      const positions = await getPartnerPositions(ctx, info.pool);
      for (const position of positions) {
        if (position.state.unlockedLiquidity.isZero()) continue;

        const baseMint = new PublicKey(node.mint);
        const quoteMint = new PublicKey(node.quoteMint!);
        const baseBefore = await tokenBalance(ctx, baseMint, ctx.partner.publicKey);
        const quoteBefore = await tokenBalance(ctx, quoteMint, ctx.partner.publicKey);

        const sig = await removeUnlockedLiquidity(ctx, info, position);
        if (!sig) continue;
        txs.push({
          step: 'drain-loser-lp',
          sig,
          detail: `pool=${node.dammV2Pool} mint=${node.mint}`,
        });

        const baseDelta = (await tokenBalance(ctx, baseMint, ctx.partner.publicKey)).sub(
          baseBefore
        );
        const quoteDelta = (await tokenBalance(ctx, quoteMint, ctx.partner.publicKey)).sub(
          quoteBefore
        );

        // 2. Burn the loser-side base tokens.
        if (baseDelta.gtn(0)) {
          const burnSig = await burnFromPartner(ctx, baseMint, baseDelta);
          txs.push({
            step: 'burn-loser-base',
            sig: burnSig,
            detail: `mint=${node.mint} amount=${baseDelta.toString()}`,
          });
        }
        addProceeds(node.quoteMint!, quoteDelta);
      }
    }

    // 3. Convert proceeds up the tree into the battle parent denomination.
    //    Deeper tokens sell through their own pool into their parent, cascading up.
    let guard = 0;
    while (guard++ < 32) {
      const entry = [...proceeds.entries()].find(([mint, amt]) => mint !== denomMint && amt.gtn(0));
      if (!entry) break;
      const [mint, amount] = entry;
      proceeds.delete(mint);
      const node = registry.getNode(mint);
      if (!node || !node.quoteMint) continue; // cannot convert; leave stranded in treasury

      const parentMint = new PublicKey(node.quoteMint);
      const before = await tokenBalance(ctx, parentMint, ctx.partner.publicKey);
      const sig = await sellThroughOwnPool(ctx, registry, node, amount);
      txs.push({
        step: 'convert-to-parent',
        sig,
        detail: `sold=${mint} amount=${amount.toString()}`,
      });
      const delta = (await tokenBalance(ctx, parentMint, ctx.partner.publicKey)).sub(before);
      addProceeds(node.quoteMint, delta);
    }

    const totalParent = proceeds.get(denomMint) ?? new BN(0);

    if (totalParent.gtn(0)) {
      // 4. Swap 50% of the parent proceeds into the winner token.
      const spend = totalParent.divn(2);
      const remainder = totalParent.sub(spend);
      const winnerNode = registry.getNode(winnerMint);
      if (!winnerNode) throw new Error(`Winner node ${winnerMint} not registered`);

      const winnerPk = new PublicKey(winnerMint);
      const winnerBefore = await tokenBalance(ctx, winnerPk, ctx.partner.publicKey);
      const buySig = await buyWinner(ctx, winnerNode, new PublicKey(denomMint), spend);
      txs.push({
        step: 'buy-winner',
        sig: buySig,
        detail: `spend=${spend.toString()} of ${denomMint}`,
      });
      const bought = (await tokenBalance(ctx, winnerPk, ctx.partner.publicKey)).sub(winnerBefore);

      // 5. Redeploy as permanently locked LP (or defer until the winner migrates).
      if (winnerNode.dammV2Pool) {
        const info = await getDammPool(ctx, new PublicKey(winnerNode.dammV2Pool));
        const orientation = orientPool(info, winnerPk);
        const maxA = orientation.baseIsA ? bought : remainder;
        const maxB = orientation.baseIsA ? remainder : bought;
        const result = await addPermanentlyLockedLiquidity(ctx, info, maxA, maxB);
        if (result) {
          txs.push({
            step: 'add-winner-lp',
            sig: result.addSig,
            detail: `position=${result.position.toBase58()} base=${bought.toString()} quote=${remainder.toString()}`,
          });
          txs.push({ step: 'lock-winner-lp', sig: result.lockSig });
        }
      } else {
        const pending = registry.insertPendingLp(
          battleId,
          winnerMint,
          bought.toString(),
          remainder.toString()
        );
        txs.push({
          step: 'pending-lp',
          detail: `id=${pending.id} base=${bought.toString()} quote=${remainder.toString()} (winner pre-bond; will lock after migration)`,
        });
      }
    } else {
      txs.push({ step: 'no-proceeds', detail: 'no unlocked LP drained from loser subtree' });
    }

    return registry.updateBattle(battleId, {
      status: 'settled',
      settlementTxs: JSON.stringify(txs),
    });
  } catch (error) {
    registry.updateBattle(battleId, {
      status: 'failed',
      settlementTxs: JSON.stringify(txs),
    });
    throw error;
  }
}

async function sellThroughOwnPool(
  ctx: ChainContext,
  registry: Registry,
  node: NodeRow,
  amount: BN
): Promise<string> {
  const baseMint = new PublicKey(node.mint);
  if (node.dammV2Pool) {
    const info = await getDammPool(ctx, new PublicKey(node.dammV2Pool));
    const quoteDecimals =
      registry.getNode(node.quoteMint!)?.decimals ??
      (await mintDecimals(ctx, new PublicKey(node.quoteMint!)));
    const orientation = orientPool(info, baseMint);
    return dammSwap(ctx, {
      info,
      inputMint: baseMint,
      outputMint: new PublicKey(node.quoteMint!),
      amountIn: amount,
      tokenADecimal: orientation.baseIsA ? node.decimals : quoteDecimals,
      tokenBDecimal: orientation.baseIsA ? quoteDecimals : node.decimals,
    });
  }
  return dbcSwap(ctx, {
    baseMint,
    amountIn: amount,
    swapBaseForQuote: true,
    owner: ctx.partner,
  });
}

async function buyWinner(
  ctx: ChainContext,
  winnerNode: NodeRow,
  denomMint: PublicKey,
  spend: BN
): Promise<string> {
  const winnerPk = new PublicKey(winnerNode.mint);
  if (winnerNode.dammV2Pool) {
    const info = await getDammPool(ctx, new PublicKey(winnerNode.dammV2Pool));
    return dammSwap(ctx, {
      info,
      inputMint: denomMint,
      outputMint: winnerPk,
      amountIn: spend,
      tokenADecimal: winnerNode.decimals,
      tokenBDecimal: winnerNode.decimals,
    });
  }
  return dbcSwap(ctx, {
    baseMint: winnerPk,
    amountIn: spend,
    swapBaseForQuote: false,
    owner: ctx.partner,
  });
}
