# Old scripts that write to a database

These 78 one-time scripts did their work long ago. Nothing runs them: no workflow, no npm command and no
route does. They are kept as they were, so they do **not** have the lock (`real-db-lock.mjs`).

**Do not run one on the real database.** To read what one does, run it on the local copy:
`npm run db:on-copy -- npx tsx scripts/<name>`. To use one again, first add `assertMayWrite` before its first
write, add a dry run, and take it off this list.

This list is closed: `lib/database-target.test.ts` fails on a new script that writes without the lock. The test
reads only a script's own text, so a script that writes through a function of `lib/` needs a look of your own.

## They open `.env.local` themselves

Started with no more than their name, they write to the REAL database. A `DATABASE_URL` that is set wins, so
`db:on-copy` is safe for them.

- `clear-podroll-publisher-links.ts`
- `fix-all-track-orders.js`
- `integrate-recovered-tracks.js`
- `populate-all-playlist-tracks.js`
- `refresh-all-feed-v4v-podcastindex.ts`
- `refresh-behindthesch3m3s-feeds.ts`
- `refresh-v4v-data.ts`
- `reparse-publisher-feeds.ts`

## Never run these, also not with `db:on-copy`

The first puts the address of `.env.local` over the one that is set, so it always writes to the REAL database. The
second also sends a write request to the live site, which `db:on-copy` does not stop.

- `parse-hgh-feeds-to-database.js`
- `resolve-hgh-placeholders.ts`

## They use the DATABASE_URL that they are given

- `add-hgh-playlist-tracks.js`
- `add-itdv-playlist.js`
- `add-missing-playlist-feeds.js`
- `add-strange-textures-artwork.ts`
- `archived-migration-scripts/migrate-production.js`
- `archived-migration-scripts/migrate-static-playlists.js`
- `archived-migration-scripts/migrate-to-database.ts`
- `backfill-publisher-art.js`
- `backfill-publisher-ids.js`
- `backfill-v4v-data.ts`
- `backfill-v4v-from-rss.ts`
- `create-all-playlists.ts`
- `create-missing-hgh-tracks.ts`
- `create-playlist-from-xml.ts`
- `create-playlists-from-db.ts`
- `db-cleanup-duplicates.ts`
- `db-cleanup-empty-tracks.ts`
- `direct-parse-feeds.js`
- `discover-publishers.js`
- `fix-bloodshot-track-order.js`
- `fix-charlie-crown-publisher.ts`
- `fix-empty-tracks.ts`
- `fix-failed-track-orders-podcastindex.js`
- `fix-lnurl-test-feed.js`
- `fix-missing-audio-urls.ts`
- `fix-podcast-to-album.js`
- `fix-podcast-to-album.ts`
- `fix-track-order.js`
- `fix-track-v4v-splits.ts`
- `fix-tripodacus-v4v-manual.ts`
- `fix-tripodacus-v4v.ts`
- `fix-unresolved-feeds.ts`
- `hide-lnurl-test-from-main.ts`
- `import-feeds-from-json.js`
- `import-missing-publishers.ts`
- `import-mmm-tracks.ts`
- `import-publisher-albums.ts`
- `parse-existing-publishers.js`
- `parse-publisher-albums.js`
- `parse-publisher-remote-items.ts`
- `populate-all-guids.ts`
- `populate-search-vectors.ts`
- `reassign-tracks-to-correct-feeds.ts`
- `refresh-all-feed-v4v.ts`
- `refresh-feed-by-url.ts`
- `refresh-playlists.ts`
- `refresh-satellite-spotlight.js`
- `reimport-stay-awhile.ts`
- `relink-publishers.ts`
- `remove-bitpunk-fm-feed.ts`
- `remove-doerfel-verse-podcast.ts`
- `remove-fee-recipients.ts`
- `remove-lightning-thrashes-podcast.ts`
- `reparse-empty-feeds.ts`
- `reparse-missing-keysend.js`
- `reparse-v4v-data.js`
- `reparse-wavlake-feeds.js`
- `resolve-and-save-hgh-tracks.ts`
- `resolve-guid-feeds.ts`
- `resolve-single-guid.ts`
- `sync-production-data.js`
- `sync-v4v-data.ts`
- `sync-wavlake-fast.ts`
- `update-feed-payment-info.ts`
- `update-scoot-v4v.ts`
- `utils/add-tracks-template.js`
- `utils/fix-titles-now.js`
- `utils/prisma-helper.ts`
