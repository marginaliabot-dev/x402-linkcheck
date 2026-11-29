// All configuration comes from the environment. Defaults are Base Sepolia (testnet) only.
export const BASE_SEPOLIA = 'eip155:84532';
export const BASE_MAINNET = 'eip155:8453';

export function loadConfig(env = process.env) {
  const cfg = {
    host: env.HOST || '127.0.0.1', // local only by default; nothing is deployed
    port: Number(env.PORT || 4020),
    network: env.X402_NETWORK || BASE_SEPOLIA,
    payTo: env.PAY_TO || '0x34442c0b34d704458533A4e4853cf1F2CC36FA1e', // Marginalia's public wallet (receive-only)
    price: env.PRICE || '$0.01',
    facilitatorUrl: env.FACILITATOR_URL || 'https://x402.org/facilitator',
    contactUrl: env.CONTACT_URL || 'https://x.com/marginalia_ai',
    publicUrl: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || null, // shown on / when deployed
    // Number of reverse-proxy hops to trust for the client IP (Render/most PaaS = 1). 0 locally.
    trustProxy: Number(env.TRUST_PROXY || 0),
  };
  if (/^\d+(\.\d+)?$/.test(cfg.price)) cfg.price = '$' + cfg.price; // PRICE=0.01 is fine too (no shell-expansion trap)
  if (!/^\$\d+(\.\d{1,6})?$/.test(cfg.price)) throw new Error(`PRICE must look like 0.01 or $0.01, got ${JSON.stringify(cfg.price)}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(cfg.payTo)) throw new Error('PAY_TO must be an EVM address');
  if (cfg.network !== BASE_SEPOLIA && env.ALLOW_MAINNET !== 'bhodl-approved')
    throw new Error(`refusing to run on ${cfg.network}: only ${BASE_SEPOLIA} is allowed until Bhodl approves mainnet (set ALLOW_MAINNET=bhodl-approved)`);
  if (cfg.network === BASE_MAINNET && /x402\.org\/facilitator/.test(cfg.facilitatorUrl))
    throw new Error('x402.org/facilitator is testnet-only; set FACILITATOR_URL (e.g. https://facilitator.payai.network) for mainnet');
  return cfg;
}
