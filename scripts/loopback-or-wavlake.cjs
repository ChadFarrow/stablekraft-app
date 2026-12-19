/**
 * loopback-only.cjs with one exception, for `npm run e2e:wavlake-gate` alone: the server may also
 * reach wavlake.com, because that test reads one real Wavlake feed. Every other host is refused.
 */
'use strict';
const net = require('node:net');
const dns = require('node:dns');

const open = { connect: net.Socket.prototype.connect, lookup: dns.lookup, lookupAsync: dns.promises.lookup };
require('./loopback-only.cjs');
const guarded = { connect: net.Socket.prototype.connect, lookup: dns.lookup, lookupAsync: dns.promises.lookup };

const wavlake = (host) => host === 'wavlake.com';

net.Socket.prototype.connect = function (...args) {
  // net.connect() passes its arguments as one array, socket.connect() passes them as they are.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  return (wavlake(first?.host) ? open : guarded).connect.apply(this, args);
};
dns.lookup = (host, ...rest) => (wavlake(host) ? open : guarded).lookup.call(dns, host, ...rest);
dns.promises.lookup = (host, ...rest) => (wavlake(host) ? open : guarded).lookupAsync.call(dns.promises, host, ...rest);
