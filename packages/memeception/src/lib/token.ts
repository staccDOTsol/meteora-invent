import {
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { PublicKey, Transaction } from '@solana/web3.js';
import BN from 'bn.js';
import { ChainContext } from './chain';

export function ata(mint: PublicKey, owner: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}

/** Raw token balance of `owner`'s ATA for `mint` (0 when the ATA doesn't exist). */
export async function tokenBalance(
  ctx: ChainContext,
  mint: PublicKey,
  owner: PublicKey
): Promise<BN> {
  return tokenAccountBalance(ctx, ata(mint, owner));
}

export async function tokenAccountBalance(ctx: ChainContext, account: PublicKey): Promise<BN> {
  try {
    const res = await ctx.connection.getTokenAccountBalance(account);
    return new BN(res.value.amount);
  } catch {
    return new BN(0);
  }
}

export async function mintDecimals(ctx: ChainContext, mint: PublicKey): Promise<number> {
  const info = await ctx.connection.getParsedAccountInfo(mint);
  const data = info.value?.data;
  if (!data || !('parsed' in data)) throw new Error(`Mint not found: ${mint.toBase58()}`);
  return (data.parsed as { info: { decimals: number } }).info.decimals;
}

export async function ensureAta(
  ctx: ChainContext,
  mint: PublicKey,
  owner: PublicKey
): Promise<PublicKey> {
  const address = ata(mint, owner);
  const info = await ctx.connection.getAccountInfo(address);
  if (!info) {
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(ctx.partner.publicKey, address, owner, mint)
    );
    await ctx.send(tx, [ctx.partner], 'create-ata');
  }
  return address;
}

/** Burn `amount` of `mint` held by the partner treasury. */
export async function burnFromPartner(
  ctx: ChainContext,
  mint: PublicKey,
  amount: BN
): Promise<string> {
  const account = ata(mint, ctx.partner.publicKey);
  const tx = new Transaction().add(
    createBurnInstruction(account, mint, ctx.partner.publicKey, BigInt(amount.toString()))
  );
  return ctx.send(tx, [ctx.partner], 'burn-loser-base');
}
