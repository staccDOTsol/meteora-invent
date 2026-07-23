import { PublicKey } from '@solana/web3.js';
import Decimal from 'decimal.js';
import { Registry } from './db';
import { Env } from './env';
import { ChainContext, SOL_MINT } from './lib/chain';
import { createDbcConfig } from './lib/dbc';
import { mintDecimals } from './lib/token';
import { LivePoolProvider } from './liveProvider';
import { conversionFactor } from './scorekeeper';
import { ConfigRow, RiskTier } from './types';

/**
 * Lazily creates one DBC config per (parent quote mint, risk tier).
 *
 * The migration threshold is denominated in the PARENT token. It is derived
 * from a target SOL value by walking spot prices up the tree to SOL. When the
 * walk is impossible (external root without a pool) an explicit override is
 * required, or the raw target value is used as a last resort.
 */
export async function ensureConfig(
  ctx: ChainContext,
  registry: Registry,
  env: Env,
  quoteMint: PublicKey,
  riskTier: RiskTier,
  thresholdOverride?: number
): Promise<ConfigRow> {
  const quoteKey = quoteMint.toBase58();
  const existing = registry.getConfig(quoteKey, riskTier);
  if (existing) return existing;

  const migrationQuoteThreshold =
    thresholdOverride ?? (await thresholdInParentUnits(ctx, registry, env, quoteKey));

  const quoteDecimals =
    registry.getNode(quoteKey)?.decimals ?? (await mintDecimals(ctx, quoteMint));

  const { configKey } = await createDbcConfig(ctx, {
    quoteMint,
    quoteDecimals,
    riskTier,
    migrationQuoteThreshold,
  });

  return registry.insertConfig({
    quoteMint: quoteKey,
    riskTier,
    configKey: configKey.toBase58(),
    migrationQuoteThreshold: String(migrationQuoteThreshold),
  });
}

async function thresholdInParentUnits(
  ctx: ChainContext,
  registry: Registry,
  env: Env,
  quoteMint: string
): Promise<number> {
  const target = new Decimal(env.migrationTargetSol);
  if (quoteMint === SOL_MINT.toBase58()) return target.toNumber();

  const provider = new LivePoolProvider(ctx, registry);
  const parentPriceInSol = await conversionFactor(
    registry,
    provider,
    quoteMint,
    SOL_MINT.toBase58()
  );
  if (parentPriceInSol && !parentPriceInSol.isZero()) {
    return target.div(parentPriceInSol).toNumber();
  }

  console.warn(
    `[configFactory] Cannot price ${quoteMint} in SOL (no pool path); using MIGRATION_TARGET_SOL value directly as parent-unit threshold.`
  );
  return target.toNumber();
}
