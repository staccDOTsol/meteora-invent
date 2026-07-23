import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  Transaction,
} from '@solana/web3.js';
import { DynamicBondingCurveClient } from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm } from '@meteora-ag/cp-amm-sdk';
import { Env } from '../env';
import { loadOrCreateKeypair } from '../keys';

export const SOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');
export const MAX_SEND_RETRIES = 10;

/** Shared chain context: connection, partner signer and SDK clients. */
export class ChainContext {
  readonly connection: Connection;
  readonly partner: Keypair;
  readonly dbc: DynamicBondingCurveClient;
  readonly cpAmm: CpAmm;
  readonly priorityFeeMicroLamports: number;

  constructor(env: Env) {
    this.connection = new Connection(env.rpcUrl, 'confirmed');
    this.partner = loadOrCreateKeypair(env.partnerKeypairPath);
    this.dbc = new DynamicBondingCurveClient(this.connection, 'confirmed');
    this.cpAmm = new CpAmm(this.connection);
    this.priorityFeeMicroLamports = env.priorityFeeMicroLamports;
  }

  async send(tx: Transaction, signers: Keypair[], label: string): Promise<string> {
    if (
      this.priorityFeeMicroLamports > 0 &&
      !tx.instructions.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId))
    ) {
      tx.instructions.unshift(
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: this.priorityFeeMicroLamports,
        })
      );
    }
    try {
      const sig = await sendAndConfirmTransaction(this.connection, tx, signers, {
        commitment: 'confirmed',
        maxRetries: MAX_SEND_RETRIES,
      });
      return sig;
    } catch (error) {
      throw new Error(`Transaction failed (${label}): ${(error as Error).message}`);
    }
  }
}
