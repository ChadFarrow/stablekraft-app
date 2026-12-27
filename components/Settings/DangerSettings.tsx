'use client';

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDialogFocus } from '@/hooks/useDialogFocus';
import { useSession } from '@/contexts/SessionContext';
import { useNostr } from '@/contexts/NostrContext';
import { getSessionId } from '@/lib/session-utils';
import { FAVORITE_STATUSES_INVALIDATED_EVENT } from '@/lib/favorite-status-cache';
import { AlertTriangle, Trash2, Loader2, X } from 'lucide-react';
import { SettingsRow } from './SettingsLayout';

interface FavoriteCounts {
  nostr: { albums: number; tracks: number; total: number };
  local: { albums: number; tracks: number; total: number };
  all: { albums: number; tracks: number; total: number };
  hasNostrUser: boolean;
  hasSession: boolean;
}

interface NostrEventIds {
  albums: string[];
  tracks: string[];
}

export default function DangerSettings() {
  const { sessionId, isLoading: sessionLoading } = useSession();
  const { user: nostrUser, isAuthenticated: isNostrAuthenticated, isLoading: nostrLoading } = useNostr();
  const [counts, setCounts] = useState<FavoriteCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [showConfirmModal, setShowConfirmModal] = useState<'nostr' | 'local' | null>(null);
  const [deleteResult, setDeleteResult] = useState<{ success: boolean; message: string } | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, []);

  const dialogRef = useRef<HTMLDivElement>(null);
  const dialogKeys = useDialogFocus(!!showConfirmModal && mounted, dialogRef, {
    onClose: () => setShowConfirmModal(null),
    canClose: !deleting,
  });

  // Function to fetch favorite counts
  const fetchCounts = async () => {
    setLoading(true);
    try {
      const headers: HeadersInit = {};
      if (isNostrAuthenticated && nostrUser) {
        headers['x-nostr-user-id'] = nostrUser.id;
      }
      const currentSessionId = sessionId || getSessionId();
      if (currentSessionId) {
        headers['x-session-id'] = currentSessionId;
      }

      const response = await fetch('/api/favorites/delete-all', {
        method: 'GET',
        headers
      });

      if (response.ok) {
        const data = await response.json();
        if (data.success) {
          setCounts(data.counts);
        }
      }
    } catch (error) {
      console.error('Error fetching favorite counts:', error);
    } finally {
      setLoading(false);
    }
  };

  // Fetch favorite counts when contexts are ready
  useEffect(() => {
    // Wait for both contexts to finish loading
    if (sessionLoading || nostrLoading) {
      return;
    }

    fetchCounts();
  }, [sessionId, sessionLoading, nostrUser, isNostrAuthenticated, nostrLoading]);

  const handleDelete = async (type: 'nostr' | 'local') => {
    setDeleting(true);
    setDeleteResult(null);

    try {
      const headers: HeadersInit = {};
      if (type === 'nostr' && isNostrAuthenticated && nostrUser) {
        headers['x-nostr-user-id'] = nostrUser.id;
      }
      if (type === 'local') {
        const currentSessionId = sessionId || getSessionId();
        if (currentSessionId) {
          headers['x-session-id'] = currentSessionId;
        }
      }

      // For Nostr deletion, first get event IDs and publish deletion events
      let nostrDeletionCount = 0;
      if (type === 'nostr' && isNostrAuthenticated && nostrUser) {
        try {
          // Fetch event IDs
          const eventIdsResponse = await fetch(`/api/favorites/delete-all?type=nostr&includeEventIds=true`, {
            headers
          });
          const eventIdsData = await eventIdsResponse.json();

          if (eventIdsData.success && eventIdsData.nostrEventIds) {
            const allEventIds = [
              ...eventIdsData.nostrEventIds.albums,
              ...eventIdsData.nostrEventIds.tracks
            ];

            if (allEventIds.length > 0) {
              // Import deletion function
              const { deleteFavoriteFromNostr } = await import('@/lib/nostr/favorites');
              const userRelays = nostrUser.relays && nostrUser.relays.length > 0 ? nostrUser.relays : undefined;

              // Publish deletion events for each favorite
              for (const eventId of allEventIds) {
                try {
                  await deleteFavoriteFromNostr(eventId, null, userRelays);
                  nostrDeletionCount++;
                } catch (delError) {
                  console.warn(`Failed to delete event ${eventId} from Nostr:`, delError);
                }
              }
              console.log(`✅ Published ${nostrDeletionCount}/${allEventIds.length} deletion events to Nostr`);
            }
          }
        } catch (nostrError) {
          console.warn('Failed to publish Nostr deletion events:', nostrError);
          // Continue with database deletion even if Nostr deletion fails
        }
      }

      const response = await fetch(`/api/favorites/delete-all?type=${type}`, {
        method: 'DELETE',
        headers
      });

      const data = await response.json();

      if (data.success) {
        const nostrMessage = type === 'nostr' && nostrDeletionCount > 0
          ? ` (${nostrDeletionCount} deletion events published to Nostr)`
          : '';
        setDeleteResult({
          success: true,
          message: data.message + nostrMessage
        });
        // Every heart on every mounted surface is now wrong, and the batched
        // status cache serves a stale `true` without asking the server (a
        // cached answer is a known answer — issue #190). Nothing here reloads
        // the page, so say so explicitly.
        window.dispatchEvent(new Event(FAVORITE_STATUSES_INVALIDATED_EVENT));

        // Refresh counts
        await fetchCounts();
      } else {
        setDeleteResult({
          success: false,
          message: data.error || 'Failed to delete favorites'
        });
      }
    } catch (error) {
      console.error('Error deleting favorites:', error);
      setDeleteResult({
        success: false,
        message: 'An error occurred while deleting favorites'
      });
    } finally {
      setDeleting(false);
      setShowConfirmModal(null);
    }
  };

  const getConfirmModalContent = () => {
    if (showConfirmModal === 'nostr') {
      return {
        title: 'Delete All Nostr Favorites?',
        description: `This will permanently delete ${counts?.nostr.albums || 0} albums and ${counts?.nostr.tracks || 0} tracks from your Nostr favorites. Deletion events will be published to Nostr relays (requires signing). This action cannot be undone.`,
        buttonText: 'Delete Nostr Favorites'
      };
    } else if (showConfirmModal === 'local') {
      return {
        title: 'Delete All Local Favorites?',
        description: `This will permanently delete ${counts?.local.albums || 0} albums and ${counts?.local.tracks || 0} tracks from your local favorites. This action cannot be undone.`,
        buttonText: 'Delete Local Favorites'
      };
    }
    return null;
  };

  const hasNostrFavorites = counts && counts.nostr.total > 0;
  const hasLocalFavorites = counts && counts.local.total > 0;

  return (
    <div className="bg-red-950/30 backdrop-blur-sm rounded-lg p-4 sm:p-6 border border-red-900/50">
      <div className="mb-4 flex items-center gap-3">
        <AlertTriangle className="w-6 h-6 text-red-500" />
        <div>
          <h2 className="text-xl font-semibold text-red-400">Danger Zone</h2>
          <p className="text-sm text-red-400/70">Irreversible actions - proceed with caution</p>
        </div>
      </div>

      {/* Delete Result Message */}
      {deleteResult && (
        <div
          role="status"
          className={`mb-4 p-3 rounded-lg border ${
            deleteResult.success
              ? 'bg-green-900/30 border-green-700 text-green-400'
              : 'bg-red-900/30 border-red-700 text-red-400'
          }`}
        >
          {deleteResult.message}
        </div>
      )}

      <div className="space-y-6">
        {/* Delete Nostr Favorites */}
        <div className="border-b border-red-900/30 pb-6">
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-red-400 flex-shrink-0" />
                Delete Nostr Favorites
              </span>
            }
            description={
              <>
                Delete all favorites associated with your Nostr account.
                {loading || nostrLoading ? (
                  <span className="text-gray-500"> Loading counts...</span>
                ) : isNostrAuthenticated && nostrUser ? (
                  <span className="text-red-400/80">
                    {' '}({counts?.nostr.albums || 0} albums, {counts?.nostr.tracks || 0} tracks)
                  </span>
                ) : (
                  <span className="text-gray-500"> (Not logged in with Nostr)</span>
                )}
              </>
            }
          >
            <button
              onClick={() => setShowConfirmModal('nostr')}
              disabled={!isNostrAuthenticated || !nostrUser || !hasNostrFavorites || loading || nostrLoading}
              className="px-4 py-2 bg-red-900/50 hover:bg-red-800/50 text-red-400 hover:text-red-300 text-sm font-medium rounded-lg transition-colors border border-red-800/50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Delete Nostr Favorites
            </button>
          </SettingsRow>
        </div>

        {/* Delete Local Favorites */}
        <div>
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-red-400 flex-shrink-0" />
                Delete Local Favorites
              </span>
            }
            description={
              <>
                Delete all favorites stored in your browser session (not linked to Nostr).
                {loading || sessionLoading ? (
                  <span className="text-gray-500"> Loading counts...</span>
                ) : sessionId || getSessionId() ? (
                  <span className="text-red-400/80">
                    {' '}({counts?.local.albums || 0} albums, {counts?.local.tracks || 0} tracks)
                  </span>
                ) : (
                  <span className="text-gray-500"> (No session found)</span>
                )}
              </>
            }
          >
            <button
              onClick={() => setShowConfirmModal('local')}
              disabled={!(sessionId || getSessionId()) || !hasLocalFavorites || loading || sessionLoading}
              className="px-4 py-2 bg-red-900/50 hover:bg-red-800/50 text-red-400 hover:text-red-300 text-sm font-medium rounded-lg transition-colors border border-red-800/50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Delete Local Favorites
            </button>
          </SettingsRow>
        </div>
      </div>

      {/* Confirmation Modal */}
      {showConfirmModal && mounted && typeof window !== 'undefined' && createPortal(
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div
            ref={dialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sk-delete-title"
            aria-describedby="sk-delete-text"
            tabIndex={-1}
            onKeyDown={dialogKeys.onKeyDown}
            className="bg-gray-900 rounded-xl max-w-md w-full p-6 border border-red-900/50 focus:outline-none"
          >
            <div className="flex justify-between items-start mb-4">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-red-900/30 rounded-lg">
                  <AlertTriangle className="w-6 h-6 text-red-500" />
                </div>
                <h2 id="sk-delete-title" className="text-xl font-bold text-white">
                  {getConfirmModalContent()?.title}
                </h2>
              </div>
              <button
                onClick={() => setShowConfirmModal(null)}
                className="relative sk-hit text-gray-400 hover:text-white transition-colors"
                disabled={deleting}
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p id="sk-delete-text" className="text-gray-300 mb-6">
              {getConfirmModalContent()?.description}
            </p>

            <div className="bg-red-950/30 border border-red-900/50 rounded-lg p-4 mb-6">
              <p className="text-red-400 text-sm font-medium flex items-center gap-2">
                <AlertTriangle className="w-4 h-4" />
                This action is permanent and cannot be undone.
              </p>
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => setShowConfirmModal(null)}
                disabled={deleting}
                className="flex-1 py-2.5 px-4 bg-gray-800 hover:bg-gray-700 text-white rounded-lg font-medium transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => handleDelete(showConfirmModal)}
                disabled={deleting}
                className="flex-1 py-2.5 px-4 bg-red-600 hover:bg-red-500 text-white rounded-lg font-semibold transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {deleting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Deleting...
                  </>
                ) : (
                  getConfirmModalContent()?.buttonText
                )}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
