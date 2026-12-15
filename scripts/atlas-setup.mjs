#!/usr/bin/env node
// LayerZero ATLAS setup for the race. Keys stay in the macOS Keychain (service "perp-race"); none is printed.
//   node scripts/atlas-setup.mjs key    make the race's instruction key (ATLAS_KEY) once, print its address
//   node scripts/atlas-setup.mjs check  read only: is ATLAS_KEY bound to ATLAS_ACCOUNT, is the wallet active
//   node scripts/atlas-setup.mjs bind   open http://localhost:5210: your wallet (the ATLAS account owner) signs one
//                                       bind of that key (full trading scope, builder fee caps 0). If the wallet is
//                                       not open on ATLAS yet, the same signature enables trading and accepts the
//                                       Atlas Terms of Use. On success ATLAS_ACCOUNT is stored as your wallet address.
// An instruction key can trade, but can never withdraw or send funds to another wallet.
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress } from 'viem';
import { bindRequest, typedEnvelope, typedDigest, rpc } from '../lib/atlas.js';

const SEC = '/usr/bin/security', [cmd] = process.argv.slice(2), PORT = 5210;
const get = n => { try { return execFileSync(SEC, ['find-generic-password', '-s', 'perp-race', '-a', n, '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };
const put = (n, v) => execFileSync(SEC, ['add-generic-password', '-U', '-s', 'perp-race', '-a', n, '-w', v], { stdio: 'ignore' });

if (cmd === 'key') {
  let k = get('ATLAS_KEY');
  if (k) console.log('ATLAS_KEY already exists (kept as is).');
  else { k = generatePrivateKey(); put('ATLAS_KEY', k); console.log('ATLAS_KEY created and stored in the Keychain.'); }
  console.log('Instruction key address: ' + privateKeyToAccount(k).address);
  process.exit(0);
}
if (cmd === 'check') { // a read, never an order: is ATLAS_KEY bound to ATLAS_ACCOUNT and is the wallet active
  const { atlasCheck } = await import('../lib/atlas.js');
  const r = await atlasCheck({ ATLAS_KEY: get('ATLAS_KEY'), ATLAS_ACCOUNT: get('ATLAS_ACCOUNT') });
  console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 1);
}
if (cmd !== 'bind') { console.log('usage: node scripts/atlas-setup.mjs key | bind | check'); process.exit(1); }

const key = get('ATLAS_KEY'); if (!key) { console.error('No ATLAS_KEY yet: run `node scripts/atlas-setup.mjs key` first.'); process.exit(1); }
const keyAddr = privateKeyToAccount(key).address.toLowerCase();

// What to sign for this owner: a plain bind on an active wallet, or Enable Trading (bind + terms) on a new one.
async function plan(owner, chainId) {
  let state = null, keys = null;
  try { state = await rpc('/account/rpc', 'atlas.getAccountState', { accountAddress: owner }); } catch (e) { if (e.code !== -12015) throw e; } // -12015: no account yet
  try { keys = await rpc('/account/rpc', 'atlas.getKeys', { accountAddress: owner }); } catch {}
  const active = state && state.walletState === 'active';
  const ownerNonce = keys && keys.ownerKeyNonce != null ? BigInt(keys.ownerKeyNonce) : 0n;
  let statements = [], terms = null;
  if (!active) {
    const t = (await rpc('/account/rpc', 'atlas.getTerms'))[0]; terms = { url: t.documentUrl, id: t.terms.id, version: t.terms.version };
    statements = [{ label: 'Atlas Terms of Use', value: `${t.terms.id}@${t.terms.version} ${t.terms.contentHash}` }, { label: 'Request', value: 'enableTrading' }];
  }
  return { mode: active ? 'bind' : 'enableTrading', walletState: state ? state.walletState : 'none', balances: state ? (state.balances || null) : null, nonce: String(active ? ownerNonce + 1n : 1n), statements, terms, owner, chainId: Number(chainId), keyAddr };
}
const build = p => bindRequest({ owner: p.owner, key: keyAddr, nonce: BigInt(p.nonce), expiresAt: BigInt(p.expiresAt), statements: p.statements, domainChainId: p.chainId });

const PAGE = `<!doctype html><meta charset="utf-8"><title>ATLAS bind</title>
<body style="font:15px system-ui;max-width:720px;margin:40px auto;line-height:1.5">
<h2>Bind the Perp Race key to your ATLAS wallet</h2>
<p>Race key (instruction key): <code>${keyAddr}</code>. It can place and cancel orders, and can never withdraw or send funds to another wallet.</p>
<button id="go">Connect wallet</button><pre id="log" style="white-space:pre-wrap;background:#f4f4f4;padding:12px"></pre>
<script>
const log = t => document.getElementById('log').textContent += t + '\\n';
document.getElementById('go').onclick = async () => {
  try {
    const [owner] = await ethereum.request({ method: 'eth_requestAccounts' }), chainId = parseInt(await ethereum.request({ method: 'eth_chainId' }), 16);
    log('Wallet: ' + owner + ' (signing at chain id ' + chainId + ')');
    const p = await (await fetch('/prep?owner=' + owner + '&chainId=' + chainId)).json(); if (p.error) return log('Error: ' + p.error);
    log('ATLAS wallet state: ' + p.walletState + '. This signature will ' + (p.mode === 'bind' ? 'bind the race key.' : 'open the wallet, enable trading, bind the race key and accept the Atlas Terms of Use (' + p.terms.id + '@' + p.terms.version + ', ' + p.terms.url + ').'));
    if (p.mode !== 'bind' && !confirm('Accept the Atlas Terms of Use ' + p.terms.version + ' (' + p.terms.url + ') and enable trading?')) return log('Stopped.');
    const sig = await ethereum.request({ method: 'eth_signTypedData_v4', params: [owner, JSON.stringify(p.typedData)] });
    const r = await (await fetch('/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...p, typedData: undefined, signature: sig }) })).json();
    log(r.error ? 'Refused: ' + r.error : 'Done: ' + JSON.stringify(r.result) + '\\nATLAS_ACCOUNT stored. Wait 10 seconds before the first order.');
  } catch (e) { log('Error: ' + (e.message || e)); }
};
</script>`;

http.createServer(async (q, s) => {
  const u = new URL(q.url, 'http://x'), send = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o, (k, v) => typeof v === 'bigint' ? String(v) : v)); };
  try {
    if (u.pathname === '/') { s.writeHead(200, { 'content-type': 'text/html' }); return s.end(PAGE); }
    if (u.pathname === '/prep') {
      const owner = String(u.searchParams.get('owner') || '').toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(owner)) return send({ error: 'bad owner' });
      const p = await plan(owner, u.searchParams.get('chainId')); p.expiresAt = String(Math.floor(Date.now() / 1000) + 3600);
      return send({ ...p, typedData: build(p).typedData });
    }
    if (u.pathname === '/send' && q.method === 'POST') {
      let b = ''; for await (const c of q) b += c; const p = JSON.parse(b);
      const fresh = await plan(String(p.owner).toLowerCase(), p.chainId); // never trust the page for nonce or terms
      if (fresh.mode !== p.mode || fresh.nonce !== p.nonce || JSON.stringify(fresh.statements) !== JSON.stringify(p.statements)) return send({ error: 'state changed, reload and sign again' });
      const { tx, typedData } = build(p);
      const { EIP712Domain, ...types } = typedData.types;
      const who = (await recoverTypedDataAddress({ domain: typedData.domain, types, primaryType: typedData.primaryType, message: typedData.message, signature: p.signature })).toLowerCase();
      if (who !== p.owner.toLowerCase()) return send({ error: 'the signature is not from ' + p.owner });
      const raw = typedEnvelope(tx, p.chainId, p.signature);
      const result = p.mode === 'bind' ? await rpc('/seq/tx', 'atlas.sendRawTransaction', [raw]) : await rpc('/seq/tx', 'atlas.sendWalletReadyRequest', ['enableTrading', raw, p.statements]);
      put('ATLAS_ACCOUNT', p.owner.toLowerCase());
      console.log('bound: ' + JSON.stringify(result) + ' txId ' + typedDigest(typedData));
      return send({ result });
    }
    s.writeHead(404); s.end();
  } catch (e) { send({ error: e.message }, 200); }
}).listen(PORT, '127.0.0.1', () => console.log(`Open http://localhost:${PORT} in the browser that has your ATLAS wallet (MetaMask or similar). Ctrl+C when done.`));
