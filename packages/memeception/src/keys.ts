import { Keypair } from '@solana/web3.js';
import fs from 'fs';
import path from 'path';

/**
 * Load a keypair from disk, or generate a fresh one and persist it.
 * Keys always live inside a gitignored directory; we never touch
 * pre-existing user keypairs outside of the provided path.
 */
export function loadOrCreateKeypair(filePath: string): Keypair {
  const resolved = path.resolve(filePath);
  if (fs.existsSync(resolved)) {
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  const keypair = Keypair.generate();
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });
  return keypair;
}
