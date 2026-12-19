/**
 * Preload for a test server: `NODE_OPTIONS="--require <this file>"`.
 *
 * A test may post nothing to a public relay, BoostBox, podping or a webhook, not even from a
 * throwaway key: other apps count what they see there. So the server of a test gets no socket
 * and no DNS lookup beyond this machine. `npm run test:all` and `test:one` load it too. Each refusal is one line in the server's log.
 */
'use strict';
const net = require('node:net');
const dns = require('node:dns');

const local = (host) => !host || /^(localhost|127(\.\d+){3}|::1|\[::1\]|0\.0\.0\.0|::)$/i.test(String(host));
// lib/feed-fetch.test.ts asks the real resolver for this one name, whose address is this machine.
const mayLookUp = (host) => local(host) || host === '127.0.0.1.nip.io';
const refusal = (host) => {
  console.warn(`loopback-only: refused ${host}`);
  return Object.assign(new Error(`loopback-only: this test may not reach ${host}`), { code: 'ECONNREFUSED' });
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect() passes its arguments already normalized, as one array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (local(host)) return connect.apply(this, args);
  process.nextTick(() => this.destroy(refusal(host)));
  return this;
};

const lookup = dns.lookup;
dns.lookup = function (host, options, callback) {
  if (mayLookUp(host)) return lookup.call(dns, host, options, callback);
  const done = typeof options === 'function' ? options : callback;
  process.nextTick(() => done(refusal(host)));
};
const lookupAsync = dns.promises.lookup;
dns.promises.lookup = (host, options) => (mayLookUp(host) ? lookupAsync.call(dns.promises, host, options) : Promise.reject(refusal(host)));

console.warn('loopback-only: on');
