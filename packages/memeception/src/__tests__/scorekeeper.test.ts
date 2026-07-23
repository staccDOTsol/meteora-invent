import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  conversionFactor,
  NodePoolSnapshot,
  PoolInfoProvider,
  scoreDenom,
  subtreeScore,
  TreeSource,
} from '../scorekeeper';
import { NodeRow } from '../types';

const SOL = 'So11111111111111111111111111111111111111112';

function node(partial: Partial<NodeRow> & { mint: string }): NodeRow {
  return {
    name: partial.mint,
    symbol: partial.mint.slice(0, 4).toUpperCase(),
    uri: null,
    parentMint: null,
    quoteMint: null,
    configKey: null,
    dbcPool: null,
    dammV2Pool: null,
    depth: 0,
    riskTier: 'DEGEN',
    decimals: 6,
    createdAt: 0,
    ...partial,
  } as NodeRow;
}

class FakeTree implements TreeSource {
  constructor(private readonly nodes: NodeRow[]) {}
  getNode(mint: string): NodeRow | undefined {
    return this.nodes.find((n) => n.mint === mint);
  }
  children(mint: string): NodeRow[] {
    return this.nodes.filter((n) => n.parentMint === mint);
  }
}

class FakeProvider implements PoolInfoProvider {
  constructor(private readonly snapshots: Record<string, NodePoolSnapshot | null>) {}
  async getSnapshot(n: NodeRow): Promise<NodePoolSnapshot | null> {
    return this.snapshots[n.mint] ?? null;
  }
}

const snap = (reserve: number, price: number): NodePoolSnapshot => ({
  quoteReserveUi: new Decimal(reserve),
  priceInParent: new Decimal(price),
  quoteReserveRaw: String(reserve),
});

/**
 * Tree: ROOT (quoted in SOL, price 0.5 SOL) → CHILD (quoted in ROOT, price 0.1 ROOT)
 *       → GRANDCHILD (quoted in CHILD, price 0.2 CHILD)
 */
const root = node({ mint: 'ROOT', parentMint: null, quoteMint: SOL, depth: 0, dbcPool: 'p' });
const child = node({
  mint: 'CHILD',
  parentMint: 'ROOT',
  quoteMint: 'ROOT',
  depth: 1,
  dbcPool: 'p',
});
const grandchild = node({
  mint: 'GRAND',
  parentMint: 'CHILD',
  quoteMint: 'CHILD',
  depth: 2,
  dbcPool: 'p',
});
const tree = new FakeTree([root, child, grandchild]);
const provider = new FakeProvider({
  ROOT: snap(100, 0.5), // 100 SOL reserve, 1 ROOT = 0.5 SOL
  CHILD: snap(40, 0.1), // 40 ROOT reserve, 1 CHILD = 0.1 ROOT
  GRAND: snap(10, 0.2), // 10 CHILD reserve, 1 GRAND = 0.2 CHILD
});

describe('conversionFactor', () => {
  it('is 1 when from == denom', async () => {
    const f = await conversionFactor(tree, provider, 'ROOT', 'ROOT');
    expect(f!.toNumber()).toBe(1);
  });

  it('walks one hop up (CHILD -> ROOT)', async () => {
    const f = await conversionFactor(tree, provider, 'CHILD', 'ROOT');
    expect(f!.toNumber()).toBeCloseTo(0.1, 12);
  });

  it('walks multiple hops (GRAND -> SOL)', async () => {
    const f = await conversionFactor(tree, provider, 'GRAND', SOL);
    // 0.2 CHILD * 0.1 ROOT/CHILD * 0.5 SOL/ROOT
    expect(f!.toNumber()).toBeCloseTo(0.2 * 0.1 * 0.5, 12);
  });

  it('returns null when denom is not an ancestor', async () => {
    const f = await conversionFactor(tree, provider, 'ROOT', 'CHILD');
    expect(f).toBeNull();
  });

  it('returns null when a pool on the path is missing', async () => {
    const p = new FakeProvider({ GRAND: snap(10, 0.2) });
    const f = await conversionFactor(tree, p, 'GRAND', SOL);
    expect(f).toBeNull();
  });
});

describe('subtreeScore', () => {
  it('scores a leaf in its parent denomination (own reserve only)', async () => {
    const s = await subtreeScore(tree, provider, 'GRAND', 'CHILD');
    expect(s.toNumber()).toBeCloseTo(10, 12);
  });

  it('sums own reserve plus converted descendants (CHILD in ROOT)', async () => {
    const s = await subtreeScore(tree, provider, 'CHILD', 'ROOT');
    // own: 40 ROOT; grandchild: 10 CHILD * 0.1 ROOT/CHILD = 1 ROOT
    expect(s.toNumber()).toBeCloseTo(41, 12);
  });

  it('converts the whole tree into SOL at the root', async () => {
    const s = await subtreeScore(tree, provider, 'ROOT', SOL);
    // root own: 100 SOL
    // child: 40 ROOT * 0.5 = 20 SOL
    // grandchild: 10 CHILD * 0.1 * 0.5 = 0.5 SOL
    expect(s.toNumber()).toBeCloseTo(120.5, 12);
  });

  it('treats nodes without pools as zero own-score but still sums children', async () => {
    const externalRoot = node({ mint: 'EXT', parentMint: null, quoteMint: null });
    const kid = node({ mint: 'KID', parentMint: 'EXT', quoteMint: 'EXT', depth: 1, dbcPool: 'p' });
    const t = new FakeTree([externalRoot, kid]);
    const p = new FakeProvider({ EXT: null, KID: snap(7, 0.3) });
    const s = await subtreeScore(t, p, 'EXT', 'EXT');
    expect(s.toNumber()).toBeCloseTo(7, 12);
  });
});

describe('scoreDenom', () => {
  it('uses the parent quote mint when present', () => {
    expect(scoreDenom(child)).toBe('ROOT');
    expect(scoreDenom(root)).toBe(SOL);
  });
  it('falls back to the node mint for external roots', () => {
    expect(scoreDenom(node({ mint: 'EXT' }))).toBe('EXT');
  });
});
