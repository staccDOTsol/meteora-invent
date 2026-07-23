import 'dotenv/config';
import path from 'path';

export interface Env {
  rpcUrl: string;
  partnerKeypairPath: string;
  epochSeconds: number;
  port: number;
  dbPath: string;
  migrationTargetSol: number;
  scorePollSeconds: number;
  isMainnet: boolean;
  priorityFeeMicroLamports: number;
}

export const MAINNET_OPT_IN = 'I_UNDERSTAND_REAL_FUNDS';

/** Mainnet requires an explicit opt-in: ALLOW_MAINNET=I_UNDERSTAND_REAL_FUNDS. */
function assertMainnetOptIn(rpcUrl: string): boolean {
  const isMainnet = rpcUrl.toLowerCase().includes('mainnet');
  if (isMainnet && process.env.ALLOW_MAINNET !== MAINNET_OPT_IN) {
    throw new Error(
      `MEMECEPTION refuses mainnet RPC (${rpcUrl}) without explicit opt-in. ` +
        `Set ALLOW_MAINNET=${MAINNET_OPT_IN} to spend real funds, or use devnet/localnet.`
    );
  }
  return isMainnet;
}

export function loadEnv(overrides: Partial<Env> = {}): Env {
  const rpcUrl = overrides.rpcUrl ?? process.env.RPC_URL ?? 'https://api.devnet.solana.com';
  const isMainnet = assertMainnetOptIn(rpcUrl);

  const env: Env = {
    rpcUrl,
    partnerKeypairPath: path.resolve(
      overrides.partnerKeypairPath ?? process.env.PARTNER_KEYPAIR_PATH ?? '.keys/partner.json'
    ),
    epochSeconds: overrides.epochSeconds ?? Number(process.env.EPOCH_SECONDS ?? 259200),
    port: overrides.port ?? Number(process.env.PORT ?? 3666),
    dbPath: overrides.dbPath ?? process.env.DB_PATH ?? 'memeception.db',
    migrationTargetSol:
      overrides.migrationTargetSol ?? Number(process.env.MIGRATION_TARGET_SOL ?? 0.25),
    scorePollSeconds: overrides.scorePollSeconds ?? Number(process.env.SCORE_POLL_SECONDS ?? 15),
    isMainnet,
    priorityFeeMicroLamports:
      overrides.priorityFeeMicroLamports ??
      Number(process.env.PRIORITY_FEE_MICROLAMPORTS ?? (isMainnet ? 100_000 : 0)),
  };

  if (!Number.isFinite(env.epochSeconds) || env.epochSeconds <= 0) {
    throw new Error(`Invalid EPOCH_SECONDS: ${env.epochSeconds}`);
  }
  return env;
}
