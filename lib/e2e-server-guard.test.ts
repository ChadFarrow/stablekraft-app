// Run: npm run test:all
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * A test posts nothing to a public relay, BoostBox, podping or a webhook. The server of an e2e
 * script runs the app's real routes, so each script starts it with a preload that refuses every
 * socket beyond this machine (scripts/loopback-only.cjs).
 */

const SCRIPTS = join(process.cwd(), 'scripts');
const sources = readdirSync(SCRIPTS)
  .filter((f) => /^e2e-.*\.(mjs|ts)$/.test(f))
  .map((f) => ({ f, src: readFileSync(join(SCRIPTS, f), 'utf8') }));

test('every e2e script that starts the app gives its server the network guard', () => {
  const starters = sources.filter(({ src }) => /\.bin['/, ]+next'|'server\.js'\]/.test(src));
  assert.ok(starters.length >= 7, `the scan found only: ${starters.map((s) => s.f).join(', ')}`);
  for (const { f, src } of starters) {
    const guard = src.match(/NODE_OPTIONS: `--require \$\{path\.join\(ROOT, 'scripts', '(loopback-[\w-]+\.cjs)'\)\}`/)?.[1];
    assert.ok(guard, `${f} starts \`next\` without NODE_OPTIONS and scripts/loopback-only.cjs`);
    if (guard !== 'loopback-only.cjs') assert.equal(f, 'e2e-wavlake-gate.mjs', `${f} uses ${guard}`);
    assert.match(src, /includes\('loopback-only: on'\)/, `${f} does not check that the guard is on`);
  }
});

test('the Wavlake exception still refuses every other host', () => {
  const probe = `
    const net = require('node:net'); const dns = require('node:dns');
    const refused = (p) => p.then(() => 'open', (e) => e.message);
    const socket = (args) => new Promise((ok, no) => { const s = net.connect(...args); s.on('connect', ok); s.on('error', no); });
    (async () => {
      const out = [
        await refused(socket([{ host: 'relay.example', port: 443 }])),
        await refused(socket([443, '192.0.2.1'])),
        await refused(socket([{ host: 'wavlake.com.example', port: 443 }])),
        await refused(new Promise((ok, no) => dns.lookup('relay.example', (e) => (e ? no(e) : ok())))),
        await refused(new Promise((ok, no) => dns.lookup('www.wavlake.com', (e) => (e ? no(e) : ok())))),
      ];
      out.push((await dns.promises.lookup('www.wavlake.com')).address);
      console.log(JSON.stringify(out));
    })();`;
  const r = spawnSync(process.execPath, ['--require', join(SCRIPTS, 'loopback-or-wavlake.cjs'), '-e', probe], {
    encoding: 'utf8',
    timeout: 10_000,
    // test:all preloads loopback-only.cjs through NODE_OPTIONS. With it, the exception could let every host through unseen.
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  assert.equal(r.status, 0, `the probe did not end, so a host was let through\n${r.stderr}`);
  const out: string[] = JSON.parse(r.stdout);
  // The question of the shared fetch gets a fixed answer, not one of the network.
  assert.equal(out.pop(), '93.184.215.14');
  assert.equal(out.length, 5, r.stderr);
  for (const line of out) assert.match(line, /^loopback-only: this test may not reach /);
});
