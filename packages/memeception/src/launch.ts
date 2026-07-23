import { PublicKey } from '@solana/web3.js';
import { Registry } from './db';
import { Env } from './env';
import { ensureConfig } from './configFactory';
import { ChainContext, SOL_MINT } from './lib/chain';
import { BASE_TOKEN_DECIMALS, createDbcPool } from './lib/dbc';
import { mintDecimals } from './lib/token';
import { LaunchRequest, NodeRow } from './types';

const DEFAULT_URI = 'https://memeception.invalid/meta/placeholder.json';

/**
 * Launch a new meme on DBC quoted in its parent meme (or SOL for roots).
 * Ensures the (parent, riskTier) config exists, creates the pool, and
 * registers the node in the tree.
 */
export async function launchMeme(
  ctx: ChainContext,
  registry: Registry,
  env: Env,
  req: LaunchRequest
): Promise<{ node: NodeRow; txSignature: string }> {
  const riskTier = req.riskTier ?? 'DEGEN';

  let parent: NodeRow | null = null;
  let quoteMint = SOL_MINT;

  if (req.parentMint) {
    quoteMint = new PublicKey(req.parentMint);
    parent = registry.getNode(req.parentMint) ?? null;
    if (!parent) {
      // External parent (e.g. a pre-existing meme): register it as a root node.
      const decimals = await mintDecimals(ctx, quoteMint);
      parent = registry.insertNode({
        mint: req.parentMint,
        name: `External ${req.parentMint.slice(0, 6)}`,
        symbol: 'EXT',
        uri: null,
        parentMint: null,
        quoteMint: null,
        configKey: null,
        dbcPool: null,
        dammV2Pool: null,
        depth: 0,
        riskTier: null,
        decimals,
      });
    }
  }

  const config = await ensureConfig(
    ctx,
    registry,
    env,
    quoteMint,
    riskTier,
    req.migrationQuoteThresholdOverride
  );

  const { baseMint, dbcPool, sig } = await createDbcPool(ctx, {
    configKey: new PublicKey(config.configKey),
    quoteMint,
    name: req.name,
    symbol: req.symbol,
    uri: req.uri ?? DEFAULT_URI,
  });

  const node = registry.insertNode({
    mint: baseMint.toBase58(),
    name: req.name,
    symbol: req.symbol,
    uri: req.uri ?? DEFAULT_URI,
    parentMint: parent ? parent.mint : null,
    quoteMint: quoteMint.toBase58(),
    configKey: config.configKey,
    dbcPool: dbcPool.toBase58(),
    dammV2Pool: null,
    depth: parent ? parent.depth + 1 : 0,
    riskTier,
    decimals: BASE_TOKEN_DECIMALS,
  });

  return { node, txSignature: sig };
}
