/**
 * A stand-in for a wallet that a person connects with a nostr+walletconnect:// link, and for its relay:
 * both on loopback. It answers the library's requests (NIP-47, NIP-44 encryption), refuses a method that
 * it does not list, and writes down what it is asked to pay. It pays nothing.
 */
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';

const { finalizeEvent, generateSecretKey, getPublicKey, nip44 } = createRequire(import.meta.url)('nostr-tools');

const BOOST_RECORD = 7629169;
const text = (hex) => Buffer.from(hex, 'hex').toString();

/** `port` 0 takes a free one. */
export async function walletRelay(port = 0) {
  const wallets = new Map();
  const server = new WebSocketServer({ host: '127.0.0.1', port });
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const url = `ws://127.0.0.1:${server.address().port}`;
  const now = () => Math.floor(Date.now() / 1000);

  server.on('connection', (ws) => {
    const send = (...msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
    const subs = new Map(); // the id of a request → the subscriptions that wait for its answer
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      const [type, a, filter] = JSON.parse(raw.toString());
      if (type === 'REQ') {
        const wallet = wallets.get(filter.authors?.[0]);
        if (wallet && filter.kinds?.includes(13194)) send('EVENT', a, finalizeEvent({ kind: 13194, created_at: now(), tags: [['encryption', 'nip44_v2']], content: wallet.methods.join(' ') }, wallet.sk));
        for (const id of filter['#e'] ?? []) subs.set(id, [...(subs.get(id) ?? []), a]);
        send('EOSE', a);
      }
      if (type !== 'EVENT') return;
      send('OK', a.id, true, '');
      const wallet = wallets.get(a.tags.find((t) => t[0] === 'p')?.[1]);
      if (a.kind !== 23194 || !wallet) return;
      const key = nip44.getConversationKey(wallet.sk, a.pubkey);
      const { method, params } = JSON.parse(nip44.decrypt(a.content, key));
      wallet.heard.push(method);
      const offered = wallet.methods.includes(method);
      if (offered && method.startsWith('pay_')) {
        const records = Object.fromEntries((params.tlv_records ?? []).map((r) => [r.type, text(r.value)]));
        const says = JSON.parse(records[BOOST_RECORD] ?? '{}');
        delete records[BOOST_RECORD];
        // `lnbc4000n1…` is an invoice for 400 sats.
        const sats = params.invoice ? Number(/^lnbc(\d+)n1/.exec(params.invoice)?.[1]) / 10 : params.amount / 1000;
        wallet.asked.push({ to: params.pubkey ?? 'an invoice', sats, records, says });
      }
      const answer = !offered ? { error: { code: 'NOT_IMPLEMENTED', message: `${method} is not offered` } }
        : { result: { get_info: { alias: 'probe-wallet', methods: wallet.methods }, get_balance: { balance: 1_000_000_000 } }[method] ?? { preimage: 'aa'.repeat(32) } };
      const event = finalizeEvent({ kind: 23195, created_at: now(), tags: [['p', a.pubkey], ['e', a.id]], content: nip44.encrypt(JSON.stringify({ result_type: method, ...answer }), key) }, wallet.sk);
      for (const sub of subs.get(a.id) ?? []) send('EVENT', sub, event);
    });
  });

  return {
    url,
    /** A wallet that offers these NIP-47 methods. `heard`: each request. `asked`: each payment. */
    wallet(...methods) {
      const [sk, secret] = [generateSecretKey(), generateSecretKey()];
      const me = { sk, methods, heard: [], asked: [], link: `nostr+walletconnect://${getPublicKey(sk)}?relay=${encodeURIComponent(url)}&secret=${Buffer.from(secret).toString('hex')}` };
      wallets.set(getPublicKey(sk), me);
      return me;
    },
    close() {
      for (const ws of server.clients) ws.terminate();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
