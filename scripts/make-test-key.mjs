// Creates a THROWAWAY testnet key for tests. Never your real wallet. The key stays in a file
// (mode 600) and is never printed. Only the public address is printed.
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'testkeys');
const file = path.join(dir, 'throwaway-payer.key');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (!fs.existsSync(file)) {
  fs.writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
  console.log('created', file);
}
const key = fs.readFileSync(file, 'utf8').trim();
console.log('throwaway testnet payer address:', privateKeyToAccount(key).address);
