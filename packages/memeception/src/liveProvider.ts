import { PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { ChainContext, SOL_MINT } from './lib/chain';
import { dammSpotPrice, getDammPool } from './lib/damm';
import { dbcSpotPrice, getDbcPoolByBaseMint } from './lib/dbc';
import { mintDecimals, tokenAccountBalance } from './lib/token';
import { NodePoolSnapshot, PoolInfoProvider } from './scorekeeper';
import { NodeRow } from './types';
import { Registry } from './db';

/**
 * Chain-backed PoolInfoProvider.
 * Pre-bond: DBC virtual-pool quote reserve + curve spot price.
 * Post-bond: DAMM v2 quote vault balance + pool spot price.
 */
export class LivePoolProvider implements PoolInfoProvider {
  private readonly decimalsCache = new Map<string, number>([[SOL_MINT.toBase58(), 9]]);
  private readonly snapshotCache = new Map<string, NodePoolSnapshot | null>();

  constructor(
    private readonly ctx: ChainContext,
    private readonly registry: Registry
  ) {}

  /** Snapshots are cached per provider instance; create a new provider per polling round. */
  async getSnapshot(node: NodeRow): Promise<NodePoolSnapshot | null> {
    const cached = this.snapshotCache.get(node.mint);
    if (cached !== undefined) return cached;
    const snapshot = await this.fetchSnapshot(node);
    this.snapshotCache.set(node.mint, snapshot);
    return snapshot;
  }

  private async quoteDecimals(quoteMint: string): Promise<number> {
    const cached = this.decimalsCache.get(quoteMint);
    if (cached !== undefined) return cached;
    const parent = this.registry.getNode(quoteMint);
    const decimals = parent
      ? parent.decimals
      : await mintDecimals(this.ctx, new PublicKey(quoteMint));
    this.decimalsCache.set(quoteMint, decimals);
    return decimals;
  }

  private async fetchSnapshot(node: NodeRow): Promise<NodePoolSnapshot | null> {
    if (!node.quoteMint) return null;
    const quoteDecimals = await this.quoteDecimals(node.quoteMint);

    if (node.dammV2Pool) {
      const info = await getDammPool(this.ctx, new PublicKey(node.dammV2Pool));
      const baseMint = new PublicKey(node.mint);
      const orientationQuoteVault = info.state.tokenAMint.equals(baseMint)
        ? info.state.tokenBVault
        : info.state.tokenAVault;
      const reserveRaw = await tokenAccountBalance(this.ctx, orientationQuoteVault);
      return {
        quoteReserveRaw: reserveRaw.toString(),
        quoteReserveUi: rawToUi(reserveRaw, quoteDecimals),
        priceInParent: dammSpotPrice(info, baseMint, node.decimals, quoteDecimals),
      };
    }

    if (node.dbcPool) {
      const info = await getDbcPoolByBaseMint(this.ctx, new PublicKey(node.mint));
      if (!info) return null;
      return {
        quoteReserveRaw: info.state.quoteReserve.toString(),
        quoteReserveUi: rawToUi(info.state.quoteReserve, quoteDecimals),
        priceInParent: dbcSpotPrice(info, node.decimals, quoteDecimals),
      };
    }

    return null;
  }
}

export function rawToUi(raw: BN, decimals: number): Decimal {
  return new Decimal(raw.toString()).div(new Decimal(10).pow(decimals));
}
