# Pending Major Upgrades

Last reviewed: 2026-12-28 (the advisories; the table on 2026-09-26)

## Summary

These packages have major version updates available that require careful migration planning.

"Range" is the constraint in `package.json`; "Resolves to" is what that range installs today.
Re-check with `npm outdated` rather than trusting the numbers below — they drift within days.

| Package | Range | Resolves to | Latest | Priority |
|---------|-------|-------------|--------|----------|
| Prisma / @prisma/client | `6.19.3` / `6.19.3` (both pinned) | 6.19.3 | 7.10.0 | Medium |
| React / React DOM | `^18` | 18.3.1 | 19.3.0 | Low |
| Next.js | `15.5.28` (pinned) | 15.5.28 | 16.3.6 | Low — blocked by next-pwa (below); 15.5.29 to 15.5.31 break `compressedJson()` (`docs/http-responses.md`) |
| next-pwa | `^5.6.0` | 5.6.0 | 5.6.0 (unmaintained) | Medium — webpack-only, blocks Next 16 |
| TailwindCSS | `^3.4.19` | 3.4.19 | 4.3.3 | Low |
| ESLint | `^8` | 8.57.1 | 10.x | Low — `next lint` is removed in Next 16 |
| eslint-config-next | `15.5.28` | 15.5.28 | 16.x | Low — tracks Next |
| TypeScript | `^5` | 5.9.3 | 7.0.2 | Low |
| lucide-react | `^0.294.0` | 0.294.0 | 1.48.0 | Low |
| node-fetch | `^2.7.0` | 2.7.0 | 3.3.2 | Low |

**Node is pinned at 24** (`.nvmrc`, `node:24-alpine` in the Dockerfile, CI, `engines` `^24.22.1`),
moved from Node 22 on 2026-10-23 for the October 2026 security release (#289); Node 22 had replaced
Node 20 (end-of-life 2026-04-30) on 2026-09-26. **Node 24 is end-of-life 2028-04-30.** Whatever the
version, the server's relay sockets must stay on `ws` (`lib/nostr/node-websocket.ts`): Node 22's
undici `WebSocket` recurses with nostr-tools >= 2.25.2 on a failed connect. Node 24.22.1's does not
(measured 2026-10-24), but nostr-tools still calls `close()` from `onerror`, so that is the
runtime's fix, not one this app can rely on.

### Advisories left open on purpose (`npm audit`, 2026-12-28)

`npm audit --omit=dev`: 0 critical, 8 high, 1 moderate packages (from 0, 9, 3). Whole tree: 0 critical,
19 high, 21 moderate (from 0, 20, 23). Taken on 2026-12-28: `axios` removed (one script used it, now
`fetch`), `semver` 6.3.2 and 7.8.6, `postcss-selector-parser` 7.2.1 (the CSS of `app/globals.css` is
byte-identical with 7.1.6 and 7.2.1). `npm audit` calls `tar` fixable, but `npm audit fix` changes nothing.

On 2026-12-10:

`npm audit --omit=dev`: 0 critical, 6 high, 8 moderate, 0 low (from 0, 9, 9, 1). Whole tree:
0 critical, 17 high, 31 moderate, 0 low (from 1, 20, 32, 1). On 2026-09-26 it was 0 critical, 13 high.

Everything with a non-major fix was taken on 2026-12-10: `ws` 8.23.2 (pong-flood DoS), `terser`
5.51.4, `tsx` 4.23.15 (its esbuild ~0.28: 0.28.2 — `npm audit fix` alone moved esbuild DOWN to
0.27.2 instead), and in dev `cross-spawn` 7.1.2 (the critical), `tar` 7.5.24, `minimatch` 11.0.12.
Two `overrides` in `package.json` stay inside a major:

- **`effect` `^3.22.6`.** `@prisma/config` 6.19.3 pins 3.21.0 (ReDoS, fixed in 3.22.1). The Prisma
  CLI only (`generate`, `validate`, `migrate`); the client does not load it.
- **`next > postcss` → the root `postcss` (`^8.5.33`).** Next 15.5.28 and 15.5.29 pin 8.4.31
  (advisories up to 8.5.22). Next uses it for build-time CSS only (css loader, minifier, next/font);
  both CSS files of the build were byte-identical with 8.4.31 and 8.5.33 (2026-12-10). Drop the
  override when Next itself ships a fixed postcss.

`lib/package-overrides.test.ts` fails when `package-lock.json` keeps a copy that an override
replaces: adding an override to an existing lockfile left `next/node_modules/postcss@8.4.31` in
place, and `checks.sh` passed, because node_modules matched the lockfile.

What remains needs a major (Chad decides each):

- **next-pwa → workbox-build → rollup-plugin-terser → serialize-javascript 4** (needs 7), and
  **next-pwa → clean-webpack-plugin → del → globby/rimraf → glob**. Build-time only. `npm audit`'s
  "fix" is next-pwa 0.0.1, a downgrade. Goes away with the next-pwa replacement.
- **prisma → @prisma/config → deepmerge-ts 7.1.5** (stack exhaustion on recursive objects; needs 8).
  The CLI, not the client. The fix is Prisma 7, or an override of deepmerge-ts to 8 (a major).
- **next 15.5.28 itself**: three moderates (image-optimizer SVG bypass, Edge-runtime cookie header,
  proxied-response injection — `lib/forwarded-framing.ts` already closes the last in our proxies).
  15.5.29 fixes them and breaks `compressedJson()`, and 15.5.31 still does; see `docs/http-responses.md`.
- **Dev only:** lighthouse 12 → 13 (puppeteer-core, @puppeteer/browsers, extract-zip, basic-ftp,
  get-uri, the proxy agents, chromium-bidi → zod 3, @sentry/node → @opentelemetry/*, minimatch 9);
  eslint 8 → 10 (file-entry-cache → flat-cache → rimraf → glob; tied to `next lint` and Next 16);
  @capacitor/cli 8 → 9 (tar 7 → 8: no 8.x CLI takes tar 8).

---

## Prisma 6 → 7

**Migration Guide:** https://www.prisma.io/docs/orm/more/upgrade-guides/upgrading-versions/upgrading-to-prisma-7

### Breaking Changes
- Node.js 18.18+ required
- Removed deprecated features
- Schema changes may be required

### Upgrade Steps
```bash
npm install prisma@7 @prisma/client@7
npx prisma generate
npx prisma migrate dev
```

---

## React 18 → 19

**Migration Guide:** https://react.dev/blog/2024/04/25/react-19-upgrade-guide

### Breaking Changes
- New JSX transform required
- Removed deprecated APIs (propTypes, defaultProps on functions)
- `forwardRef` no longer needed (ref is a regular prop)
- Context as provider directly (`<Context>` instead of `<Context.Provider>`)
- Cleanup functions in refs

### Upgrade Steps
```bash
npm install react@19 react-dom@19
npm install @types/react@19 @types/react-dom@19
```

### Notes
- Wait for ecosystem compatibility (many libraries still React 18)
- Test thoroughly - behavior changes in Suspense/concurrent features

---

## Next.js 15 → 16

**Migration Guide:** https://nextjs.org/docs/app/building-your-application/upgrading/version-16

### Breaking Changes
- React 19 required
- New App Router features
- Turbopack changes

### Upgrade Steps
```bash
npm install next@16 react@19 react-dom@19
```

### Notes
- Upgrade React first
- Check middleware compatibility
- next-pwa may need updates

---

## TailwindCSS 3 → 4

**Migration Guide:** https://tailwindcss.com/docs/upgrade-guide

### Breaking Changes
- New configuration format (CSS-based instead of JS)
- PostCSS plugin changes
- Some utility class renames
- New color palette system

### Upgrade Steps
```bash
npm install tailwindcss@4
npx @tailwindcss/upgrade
```

### Notes
- Significant config rewrite required
- `tailwind.config.js` → `tailwind.config.ts` or CSS-based
- Consider waiting for ecosystem maturity

---

## ESLint 8 → 9

**Migration Guide:** https://eslint.org/docs/latest/use/migrate-to-9.0.0

### Breaking Changes
- Flat config format required (`.eslintrc` → `eslint.config.js`)
- Dropped Node.js 18.18 below support
- Removed formatters

### Upgrade Steps
```bash
npm install eslint@9 eslint-config-next@16
npx @eslint/migrate-config .eslintrc.json
```

### Notes
- Major config rewrite required
- Wait for eslint-config-next compatibility

---

## lucide-react 0.294 → 0.556

**Changelog:** https://github.com/lucide-icons/lucide/releases

### Breaking Changes
- Some icon names changed/removed
- New icon naming conventions

### Upgrade Steps
```bash
npm install lucide-react@latest
```

### Notes
- Check for renamed icons in your components
- Run build to find any broken imports

---

## node-fetch 2 → 3

**Migration Guide:** https://github.com/node-fetch/node-fetch/blob/main/docs/v3-UPGRADE-GUIDE.md

### Breaking Changes
- ESM only (no CommonJS)
- Node.js 12.20+ required
- Different import syntax

### Notes
- May not be needed - Next.js has built-in fetch
- Consider removing dependency entirely

---

## Recommended Upgrade Order

1. **lucide-react** - Low risk, just icon changes
2. **Prisma 7** - Independent of React ecosystem
3. **React 19 + Next.js 16** - Do together
4. **TailwindCSS 4** - After React/Next stable
5. **ESLint 9** - Last, after eslint-config-next updates

---

## Commands Reference

Check outdated packages:
```bash
npm outdated
```

Update within semver ranges (safe):
```bash
npm update
```

Check for vulnerabilities:
```bash
npm audit
```
