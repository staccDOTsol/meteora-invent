import Decimal from 'decimal.js';
import { NodeRow } from './types';

/**
 * Scorekeeper math. Kept pure and injected with interfaces so the tree
 * conversion logic is unit-testable without a chain connection.
 */

export interface NodePoolSnapshot {
  /** Quote-side reserve of the node's own pool, in quote (parent) UI units. */
  quoteReserveUi: Decimal;
  /** Spot price of 1 node token expressed in quote (parent) UI units. */
  priceInParent: Decimal;
  /** Raw quote reserve (base units) for bookkeeping. */
  quoteReserveRaw: string;
}

export interface PoolInfoProvider {
  /** Snapshot of the node's own pool; null for nodes without a pool (external roots). */
  getSnapshot(node: NodeRow): Promise<NodePoolSnapshot | null>;
}

export interface TreeSource {
  getNode(mint: string): NodeRow | undefined;
  children(mint: string): NodeRow[];
}

/**
 * Conversion factor from `fromMint` UI units into `denomMint` UI units,
 * walking spot prices up the ancestry chain. Returns null when the walk
 * cannot reach `denomMint` (e.g. missing pools on the path).
 */
export async function conversionFactor(
  tree: TreeSource,
  provider: PoolInfoProvider,
  fromMint: string,
  denomMint: string
): Promise<Decimal | null> {
  let factor = new Decimal(1);
  let current = fromMint;
  const seen = new Set<string>();

  while (current !== denomMint) {
    if (seen.has(current)) return null;
    seen.add(current);

    const node = tree.getNode(current);
    if (!node || !node.quoteMint) return null;
    const snapshot = await provider.getSnapshot(node);
    if (!snapshot) return null;

    factor = factor.mul(snapshot.priceInParent);
    current = node.quoteMint;
  }
  return factor;
}

/**
 * score(node, denomMint) = own-pool quote reserve converted into denomMint
 * plus the recursive sum over all children.
 */
export async function subtreeScore(
  tree: TreeSource,
  provider: PoolInfoProvider,
  mint: string,
  denomMint: string
): Promise<Decimal> {
  const node = tree.getNode(mint);
  if (!node) return new Decimal(0);

  let total = new Decimal(0);

  const snapshot = await provider.getSnapshot(node);
  if (snapshot && node.quoteMint) {
    const factor = await conversionFactor(tree, provider, node.quoteMint, denomMint);
    if (factor !== null) {
      total = total.add(snapshot.quoteReserveUi.mul(factor));
    }
  }

  for (const child of tree.children(mint)) {
    total = total.add(await subtreeScore(tree, provider, child.mint, denomMint));
  }
  return total;
}

/**
 * Denomination used for a node's persisted snapshot score: its parent meme
 * (battles are sibling-only, so sibling scores share this denomination).
 * External roots fall back to their own mint.
 */
export function scoreDenom(node: NodeRow): string {
  return node.quoteMint ?? node.mint;
}
