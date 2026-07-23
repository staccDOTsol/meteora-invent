import { describe, expect, it } from 'vitest';
import { battleParentKey, matchmake } from '../warEngine';
import { NodeRow } from '../types';

const candidate = (mint: string, parentKey: string, delta: number) => ({ mint, parentKey, delta });

describe('matchmake', () => {
  it('pairs the top-2 children by delta for a parent', () => {
    const results = matchmake([
      candidate('A', 'P', 5),
      candidate('B', 'P', 9),
      candidate('C', 'P', 1),
    ]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ parentKey: 'P', nodeA: 'B', nodeB: 'A', winner: 'B' });
    expect(results[0]!.scoreA).toBe(9);
    expect(results[0]!.scoreB).toBe(5);
  });

  it('skips parents with fewer than 2 children', () => {
    expect(matchmake([candidate('A', 'P', 5)])).toHaveLength(0);
    expect(matchmake([])).toHaveLength(0);
  });

  it('creates one battle per eligible parent', () => {
    const results = matchmake([
      candidate('A', 'P1', 5),
      candidate('B', 'P1', 3),
      candidate('C', 'P2', 2),
      candidate('D', 'P2', 8),
      candidate('E', 'P3', 4),
    ]);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.parentKey)).toEqual(['P1', 'P2']);
    expect(results.find((r) => r.parentKey === 'P2')!.winner).toBe('D');
  });

  it('the higher delta wins even when both are negative', () => {
    const results = matchmake([candidate('A', 'P', -3), candidate('B', 'P', -9)]);
    expect(results[0]!.winner).toBe('A');
  });

  it('breaks ties deterministically (first by mint order wins)', () => {
    const results = matchmake([candidate('B', 'P', 4), candidate('A', 'P', 4)]);
    expect(results[0]!.nodeA).toBe('A');
    expect(results[0]!.winner).toBe('A');
  });
});

describe('battleParentKey', () => {
  const base: NodeRow = {
    mint: 'M',
    name: 'm',
    symbol: 'M',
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
  };

  it('groups siblings by parent mint', () => {
    expect(battleParentKey({ ...base, parentMint: 'PARENT' })).toBe('PARENT');
  });

  it('groups roots by shared quote mint', () => {
    expect(battleParentKey({ ...base, quoteMint: 'SOLMINT' })).toBe('root:SOLMINT');
  });

  it('external roots form their own group', () => {
    expect(battleParentKey(base)).toBe('root:M');
  });
});
