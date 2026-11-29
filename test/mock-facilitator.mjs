// MOCK facilitator for local tests. It does NOT touch any blockchain and settles nothing.
// It is deliberately strict about what it can check offline: it verifies the EIP-3009
// (TransferWithAuthorization) EIP-712 signature, recipient, amount, network, asset and
// validity window, and rejects nonce reuse. "Settle" just records the authorization.
import http from 'node:http';
import { verifyTypedData } from 'viem';

export function startMockFacilitator(port = 0) {
  const state = { verifyCalls: 0, settleCalls: 0, settled: [], seenNonces: new Set() };
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/supported')
      return send(200, { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: { 'eip155:*': ['0x0000000000000000000000000000000000000001'] } });
    if (req.method !== 'POST') return send(404, {});
    let raw = ''; for await (const c of req) raw += c;
    const { paymentPayload: pp, paymentRequirements: pr } = JSON.parse(raw);
    const check = async () => {
      const a = pp.payload?.authorization;
      if (!a) return { ok: false, reason: 'missing_authorization' };
      if (pr.scheme !== 'exact' || pr.network !== 'eip155:84532') return { ok: false, reason: 'wrong_scheme_or_network' };
      if (a.to.toLowerCase() !== pr.payTo.toLowerCase()) return { ok: false, reason: 'wrong_recipient' };
      if (BigInt(a.value) < BigInt(pr.amount)) return { ok: false, reason: 'amount_too_low' };
      const now = Math.floor(Date.now() / 1000);
      if (now < Number(a.validAfter) || now > Number(a.validBefore)) return { ok: false, reason: 'outside_validity_window' };
      const valid = await verifyTypedData({
        address: a.from,
        domain: { name: pr.extra?.name, version: pr.extra?.version, chainId: 84532, verifyingContract: pr.asset },
        types: { TransferWithAuthorization: [
          { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' } ] },
        primaryType: 'TransferWithAuthorization',
        message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
        signature: pp.payload.signature,
      });
      if (!valid) return { ok: false, reason: 'bad_signature' };
      return { ok: true, payer: a.from, nonce: a.nonce, value: a.value };
    };
    if (req.url === '/verify') {
      state.verifyCalls++;
      const r = await check();
      return send(200, r.ok ? { isValid: true, payer: r.payer } : { isValid: false, invalidReason: r.reason });
    }
    if (req.url === '/settle') {
      state.settleCalls++;
      const r = await check();
      if (!r.ok) return send(200, { success: false, errorReason: r.reason, transaction: '', network: pr.network });
      if (state.seenNonces.has(r.nonce)) return send(200, { success: false, errorReason: 'nonce_reused', transaction: '', network: pr.network });
      state.seenNonces.add(r.nonce);
      state.settled.push({ payer: r.payer, value: r.value, to: pp.payload.authorization.to });
      return send(200, { success: true, payer: r.payer, transaction: '0xMOCK' + state.settleCalls.toString(16).padStart(60, '0'), network: pr.network });
    }
    send(404, {});
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => server.close(r)) })));
}
