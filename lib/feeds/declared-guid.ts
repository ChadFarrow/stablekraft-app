/** The one read this needs; Prisma's client fits it. */
export interface GuidOwnerLookup {
  feed: {
    findFirst(args: { where: { guid: string; id: { not: string } }; select: { id: true } }): Promise<{ id: string } | null>;
  };
}

/**
 * The `guid` field of a reparse: the `podcast:guid` the feed declares.
 *
 * An artist who moves off Wavlake has two publisher feeds that declare the same GUID, and
 * `Feed.guid` is unique. Written blindly, the second row's whole update fails with "Unique
 * constraint failed", so its reparse failed every night and it stayed in error with no tracks to
 * keep it visible (Longy, 2026-04-27 to 2026-12-21). The row that holds the GUID keeps it; which
 * feed that row follows is `PUBLISHER_HANDOVERS` (./publisher-handover.ts).
 *
 * Publisher rows only. An album row that meets the same conflict is a duplicate of another album,
 * which is a different question.
 */
export async function declaredGuidFields(
  db: GuidOwnerLookup,
  feed: { id: string; type: string | null },
  declared: string | null | undefined
): Promise<{ guid?: string }> {
  if (!declared) return {};
  if (feed.type === 'publisher') {
    const owner = await db.feed.findFirst({ where: { guid: declared, id: { not: feed.id } }, select: { id: true } });
    if (owner) {
      console.warn(`[publisher-guid] ${feed.id} declares ${declared}, which ${owner.id} holds; kept its own`);
      return {};
    }
  }
  return { guid: declared };
}
