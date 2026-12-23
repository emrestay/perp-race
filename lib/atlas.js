// LayerZero ATLAS perps (the headless exchange on Zero), https://docs.atlas.layerzero.network.
// ATLAS speaks JSON-RPC: market data on /market/rpc, signed writes on /seq/tx. A write is one binary
// envelope: 0x00, a scheme byte, the transaction bytes (chain id, authority, signer, nonce, command), then
// the signature. Orders are signed Opaque by an instruction key bound to the account with an increasing
// nonce. The probe is an IOC limit 3% away from mark, so it cannot fill; ATLAS answers the write with the
// order's immediate outcome, which is final for IOC, and the clock stops at that answer. Proof: the
// transaction id (the signing digest) on the ATLAS explorer.
// Without a key the lane reports network time only (atlas.getTime round trips).
import { keccak256, stringToBytes, hashTypedData, toHex, hexToBytes } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { randomBytes } from 'node:crypto';
import { now, normKey } from './util.js';
import { MARKETS as STOCKS, MAX_NOTIONAL_USD } from './markets.js';

export const ATLAS_API = 'https://api.atlas.layerzero.network', ATLAS_CHAIN = 33003;
export const ATLAS_EXPLORER = 'https://explorer.atlas.layerzero.network/tx/';
const SEL = { placeOrder: 0x61cd, setInstructionKey: 0xef2b, transfer: 0x6e61 };
// Opaque frame: 0x19 0x00, the last 20 bytes of keccak256("atlas/transaction/v1"), envelope type, scheme, salt.
const SALT = keccak256(stringToBytes('atlas'));
const OPAQUE_TAG = '0x' + keccak256(stringToBytes('atlas/transaction/v1')).slice(-40);

/* ---------- byte encoding (big-endian, fixed width) ---------- */
class W {
  constructor() { this.b = []; }
  u8(x) { this.b.push(Number(x) & 0xff); return this; }
  uint(x, n) { let v = BigInt(x); const o = []; for (let i = 0; i < n; i++) { o.unshift(Number(v & 0xffn)); v >>= 8n; } this.b.push(...o); return this; }
  int(x, n) { const v = BigInt(x); return this.uint(v < 0n ? (1n << BigInt(8 * n)) + v : v, n); }
  hex(h, n) { const s = String(h).replace(/^0x/, ''); if (s.length !== 2 * n) throw new Error(`expected ${n} bytes`); for (let i = 0; i < n; i++) this.b.push(parseInt(s.slice(2 * i, 2 * i + 2), 16)); return this; }
  bytes(a) { this.b.push(...a); return this; }
  out() { return Uint8Array.from(this.b); }
}
// "70300.5" at scale 10 → 703005000000000n; a digit past the scale is an error, never rounded (as ATLAS does).
export function mant(str, scale) {
  const s = String(str); if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error('bad decimal ' + s);
  const neg = s.startsWith('-'), [i, f = ''] = s.replace('-', '').split('.');
  if (f.length > scale) throw new Error(`${s} has more than ${scale} decimals`);
  const v = BigInt(i + f.padEnd(scale, '0')); return neg ? -v : v;
}
// Increasing nonce: (unixMs << 18) | (seq << 8) | channel, strictly above the last one signed on the channel.
let lastNonce = 0n;
export function nextNonce(channel = 0) { const n = (BigInt(Date.now()) << 18n) | BigInt(channel); lastNonce = n > lastNonce + 255n ? n : lastNonce + 256n; return lastNonce; }

// Transaction bytes: chainId (u32), authority, signer, nonce, selector, command fields.
export function txBytes({ authority, signer, nonce, selector, body }) {
  const w = new W().uint(ATLAS_CHAIN, 4).hex(authority, 20).hex(signer, 20);
  if (nonce.increasing != null) w.u8(1).uint(nonce.increasing, 8); else w.u8(0).uint(nonce.gapless, 8).uint(nonce.expiresAt, 8);
  return w.uint(selector, 2).bytes(body).out();
}
const sig65 = s => { const v = s.yParity ?? (Number(s.v) - 27); return new W().hex(s.r, 32).hex(s.s, 32).u8(v).out(); }; // viem signs low-s
export async function signOpaque(tx, privateKey) {
  const digest = keccak256(new Uint8Array([0x19, 0x00, ...hexToBytes(OPAQUE_TAG), 0x00, 0x01, ...hexToBytes(SALT), ...hexToBytes(keccak256(tx))]));
  const s = await sign({ hash: digest, privateKey });
  return { txId: digest, raw: toHex(new Uint8Array([0x00, 0x01, ...tx, 0x41, ...sig65(s)])) };
}
// Typed envelope from a signature made elsewhere (a wallet): the domain chain id it signed at travels with it.
export function typedEnvelope(tx, domainChainId, sigHex) {
  const b = hexToBytes(sigHex); if (b.length !== 65) throw new Error('signature must be 65 bytes');
  const v = b[64] >= 27 ? b[64] - 27 : b[64];
  return toHex(new Uint8Array([0x00, 0x11, ...tx, ...new W().uint(domainChainId, 8).out(), 0x41, ...b.slice(0, 64), v]));
}

/* ---------- commands ---------- */
// placeOrder: limit, perp market, cross, not reduce-only, no builder fee.
export function placeOrderBody({ account, perpId, clientOrderId, buy, qty, price, tif = 'ioc' }) {
  return new W().hex(account, 20).u8(1).uint(perpId, 4).hex(clientOrderId, 16).u8(buy ? 0 : 1).int(mant(qty, 8), 8)
    .u8(0).int(mant(price, 10), 8).u8(0) // limit, price, postOnly false
    .u8({ ioc: 0, gtc: 1, fok: 2 }[tif]).u8(0).u8(0).u8(0).out(); // timeInForce, cross, reduceOnly false, no builder fee
}
// Statements commitment: keccak256 of each line's EIP-712 struct hash, in order (keccak256("") with none).
const STMT_TYPE = keccak256(stringToBytes('Statement(string label,string value)'));
export function statementsHash(lines) {
  const parts = lines.map(l => hexToBytes(keccak256(new Uint8Array([...hexToBytes(STMT_TYPE), ...hexToBytes(keccak256(stringToBytes(l.label))), ...hexToBytes(keccak256(stringToBytes(l.value)))]))));
  return keccak256(new Uint8Array(parts.flatMap(p => [...p])));
}
// setInstructionKey bind (owner key, gapless nonce, Typed only): full scope, builder fee caps 0, increasing nonces.
export function bindRequest({ owner, key, nonce, expiresAt, statements = [], domainChainId }) {
  const body = new W().hex(owner, 20).hex(key, 20).u8(0).u8(3).int(0, 8).int(0, 8).u8(1).hex(statementsHash(statements), 32).out();
  const tx = txBytes({ authority: owner, signer: owner, nonce: { gapless: nonce, expiresAt }, selector: SEL.setInstructionKey, body });
  const typedData = {
    domain: { name: 'atlas', version: '1', chainId: Number(domainChainId), salt: SALT },
    primaryType: 'AtlasTransaction',
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'salt', type: 'bytes32' }],
      AtlasTransaction: [{ name: 'txType', type: 'uint8' }, { name: 'sigSuite', type: 'bytes1' }, { name: 'transaction', type: 'Transaction_Gapless_Bind' }],
      BuilderFeeCap: [{ name: 'perpBps', type: 'int64' }, { name: 'spotBps', type: 'int64' }],
      KeyChange_Bind: [{ name: 'Bind', type: 'bool' }, { name: 'scope', type: 'uint8' }, { name: 'builderFeeCap', type: 'BuilderFeeCap' }, { name: 'nonceMode', type: 'uint8' }, { name: 'statements', type: 'Statement[]' }],
      Nonce_Gapless: [{ name: 'Gapless', type: 'bool' }, { name: 'gapless_nonce', type: 'uint64' }, { name: 'expires_at', type: 'uint64' }],
      SetInstructionKey_Bind: [{ name: 'account', type: 'address' }, { name: 'instructionKey', type: 'address' }, { name: 'change', type: 'KeyChange_Bind' }],
      Statement: [{ name: 'label', type: 'string' }, { name: 'value', type: 'string' }],
      Transaction_Gapless_Bind: [{ name: 'chainId', type: 'uint32' }, { name: 'authority', type: 'address' }, { name: 'signer', type: 'address' }, { name: 'nonce', type: 'Nonce_Gapless' }, { name: 'selector', type: 'bytes2' }, { name: 'command', type: 'SetInstructionKey_Bind' }],
    },
    message: { txType: 0, sigSuite: '0x11', transaction: { chainId: ATLAS_CHAIN, authority: owner, signer: owner, nonce: { Gapless: true, gapless_nonce: BigInt(nonce), expires_at: BigInt(expiresAt) }, selector: '0xef2b',
      command: { account: owner, instructionKey: key, change: { Bind: true, scope: 3, builderFeeCap: { perpBps: 0n, spotBps: 0n }, nonceMode: 1, statements } } } },
  };
  return { tx, typedData };
}
// The same digest viem computes for the typed data (the bind's txId), to check a wallet signed what we built.
export const typedDigest = td => { const { EIP712Domain, ...types } = td.types; return hashTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message }); };

/* ---------- JSON-RPC ---------- */
let rid = 0;
export async function rpc(path, method, params = {}) {
  const r = await fetch(ATLAS_API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }) });
  const j = await r.json(); if (j.error) { const e = new Error(`${method}: ${j.error.code} ${j.error.message}`); e.code = j.error.code; e.data = j.error.data; throw e; }
  return j.result;
}
let symCache = null, symAt = 0;
export async function symbols() { if (!symCache || Date.now() - symAt > 600000) { symCache = await rpc('/market/rpc', 'atlas.getSymbols'); symAt = Date.now(); } return symCache; }

export function atlasCred(env) {
  const k = normKey(env.ATLAS_KEY), acct = String(env.ATLAS_ACCOUNT || '').trim().toLowerCase();
  if (!env.ATLAS_KEY && !env.ATLAS_ACCOUNT) return { cred: null, credError: null };
  if (!k || !/^0x[0-9a-f]{40}$/.test(acct)) return { cred: null, credError: 'ATLAS_KEY (instruction key, 32-byte hex) and ATLAS_ACCOUNT (the wallet address it is bound to) are both required' };
  return { cred: { key: k, signer: privateKeyToAccount(k).address.toLowerCase(), account: acct }, credError: null };
}
// Our key's binding on the account: scope, nonce mode and, for GAPLESS, the last nonce the slot accepted.
export async function binding(cred) {
  const kl = await rpc('/account/rpc', 'atlas.getKeys', { accountAddress: cred.account });
  const k = (kl.keys || []).find(x => String(x.instructionKey).toLowerCase() === cred.signer);
  const b = k && (k.bindings || []).find(x => String(x.accountAddress).toLowerCase() === cred.account);
  return b ? { scope: b.scope, nonceMode: b.nonceMode, lastGaplessNonce: b.lastGaplessNonce ?? null, owner: kl.ownerAddress } : null;
}
// A read, never an order: is the wallet active, is our key bound to it, what does it hold.
export async function atlasCheck(env) {
  const { cred, credError } = atlasCred(env); if (!cred) return { ok: false, error: credError || 'no key' };
  try {
    const [st, b] = await Promise.all([rpc('/account/rpc', 'atlas.getAccountState', { accountAddress: cred.account }), binding(cred)]);
    const full = !!b && b.scope === 'INSTRUCTION_KEY_SCOPE_FULL';
    return { ok: full && st && st.walletState === 'active', walletState: st && st.walletState, keyBound: !!b, scope: b && b.scope, nonceMode: b && b.nonceMode, signer: cred.signer, account: cred.account, balances: st && (st.balances || st.cash || null) };
  } catch (e) { return { ok: false, error: e.message }; }
}

const decimals = s => (String(s).split('.')[1] || '').replace(/0+$/, '').length;
const roundTo = (x, step, up) => { const d = decimals(step), st = Number(step), q = up ? Math.ceil(x / st - 1e-9) : Math.floor(x / st + 1e-9); return (q * st).toFixed(d); };

export function create(env, stock, side = 'short') {
  const buy = side === 'long', perpId = STOCKS[stock].atlas, { cred, credError } = atlasCred(env);
  const timeRpc = () => rpc('/seq/rpc', 'atlas.getTime');
  if (perpId == null) return { id: 'atlas', real: false, async connect() {}, async prepare() {}, async ping() { return 0; }, async fire() { return { basis: 'none', unlisted: true, error: `${stock} is not listed on ATLAS` }; }, close() {} };
  let sym, mark = null, order = null;
  return {
    id: 'atlas', real: false,
    async connect() { await Promise.all([timeRpc(), timeRpc()]); }, // open two kept-alive connections: one for the order, one for the ping
    async prepare() {
      const marketId = 2 ** 32 + perpId;
      const [all, tk] = await Promise.all([symbols(), rpc('/market/rpc', 'atlas.getTicker', { marketId })]);
      sym = all.find(s => s.marketId === marketId); if (!sym || sym.status !== 'ACTIVE') throw new Error(`market ${marketId} is not active`);
      mark = Number(tk.markPrice); if (!(mark > 0)) throw new Error('mark price unavailable');
      if (cred) {
        const price = roundTo(mark * (buy ? 0.97 : 1.03), sym.tickSize, !buy), minVal = Math.max(Number(sym.minOrderNotional || 10), 10) * 1.1;
        const qty = roundTo(Math.max(minVal / Number(price), Number(sym.minOrderSize)), sym.lotSize, true);
        if (Number(qty) * Number(price) > MAX_NOTIONAL_USD) throw new Error('order size check failed');
        const b = await binding(cred); if (!b) throw new Error('ATLAS_KEY is not bound to ATLAS_ACCOUNT');
        if (b.scope !== 'INSTRUCTION_KEY_SCOPE_FULL') throw new Error('ATLAS_KEY is bound reduce-only');
        order = { qty, price, gapless: b.nonceMode === 'GAPLESS' ? BigInt(b.lastGaplessNonce || 0) : null }; this.real = true;
      }
      await timeRpc();
    },
    async ping() { const t = now(); await timeRpc(); return now() - t; },
    async fire(t0) {
      const out = { basis: 'none' }; if (credError) out.keyError = credError;
      let ordP = null, o = null;
      if (this.real) { // signed inside the timed window, like every other venue
        const clientOrderId = '0x' + randomBytes(16).toString('hex');
        // GAPLESS slot: the next counter value (a refused order does not consume it); INCREASING: a time-stamped nonce.
        const nonce = order.gapless != null ? { gapless: order.gapless + 1n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 600) } : { increasing: nextNonce(0) };
        const tx = txBytes({ authority: cred.account, signer: cred.signer, nonce, selector: SEL.placeOrder, body: placeOrderBody({ account: cred.account, perpId, clientOrderId, buy, qty: order.qty, price: order.price }) });
        o = await signOpaque(tx, cred.key); out.kind = 'IOC order';
        ordP = fetch(ATLAS_API + '/seq/tx', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'atlas.sendRawTransaction', params: [o.raw] }) })
          .then(async r => { const t = now(); return { j: await r.json(), t }; });
        ordP.catch(() => {});
      }
      await timeRpc(); out.network = now() - t0;
      if (ordP) {
        try {
          const { j, t } = await ordP;
          if (j.error) { out.error = `order refused: ${j.error.code} ${j.error.message}`.slice(0, 200); }
          else {
            const r = j.result || {}; out.confirmed = t - t0; out.basis = 'real'; if (order.gapless != null) order.gapless += 1n; // applied: the slot moved on
            const filled = Number(r.filledSize || 0); // ATLAS reports an IOC that matched nothing as "partial"; say what happened instead
            out.status = filled > 0 ? `filled ${r.filledSize}` : 'expired, no fill';
            out.proof = { kind: 'tx', id: r.txId || o.txId, url: ATLAS_EXPLORER + (r.txId || o.txId), where: 'LayerZero ATLAS mainnet' };
            out.reply = Object.fromEntries(['type', 'orderId', 'side', 'orderType', 'price', 'size', 'filledSize', 'leavesQty', 'immediateOutcome', 'iocRemainder'].filter(k => r[k] != null).map(k => [k, r[k]]));
          }
        } catch (e) { out.error = e.message; }
      }
      return out;
    },
    close() {},
  };
}
