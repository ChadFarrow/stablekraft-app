'use client';

import React, { useState } from 'react';
import dynamic from 'next/dynamic';
import { useNostr } from '@/contexts/NostrContext';
import { useUserSettings } from '@/hooks/useUserSettings';
import { SettingsSection, SettingsRow } from './SettingsLayout';
import PersonAvatar from '@/components/PersonAvatar';
import FavoritesPrivacyControl from '@/components/favorites/FavoritesPrivacyControl';
import { useRouter } from 'next/navigation';
import { toast } from '@/components/Toast';
import { LOG_OUT_COST } from '@/lib/auth/browser-account';
import { canReconnectSigner } from '@/lib/nostr/note-failure';

// Lazy load LoginModal
const LoginModal = dynamic(() => import('@/components/Nostr/LoginModal'), {
  loading: () => (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center">
      <div className="bg-white rounded-lg p-6">
        <div className="text-gray-700">Loading...</div>
      </div>
    </div>
  ),
  ssr: false
});

export default function NostrSettings() {
  const { user, isAuthenticated, logout } = useNostr();
  const { settings, updateSettings } = useUserSettings();
  const router = useRouter();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [showRelays, setShowRelays] = useState(false);
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);

  const canReconnect = canReconnectSigner(user?.loginType);

  const handleNip38Toggle = () => {
    updateSettings({ nip38AutoStatus: !settings.nip38AutoStatus });
  };

  const handleLogout = async () => {
    setIsLoggingOut(true);
    try {
      await logout();
      // Stay on settings page after logout
    } catch (error) {
      console.error('Logout failed:', error);
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleReconnect = async () => {
    setIsReconnecting(true);
    try {
      const { reconnectSignerManually } = await import('@/lib/nostr/signer-reconnect');
      const result = await reconnectSignerManually();
      if (result.success) {
        toast.success('Signer reconnected');
      } else {
        toast.error(result.error || `Reconnect failed. Try it once more, or log out and sign in again. ${LOG_OUT_COST}`, { duration: 15_000 });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(`Reconnect failed: ${msg}`);
    } finally {
      setIsReconnecting(false);
    }
  };

  if (!isAuthenticated || !user) {
    return (
      <>
        <SettingsSection
          title="Nostr Account"
          description="Connect with Nostr to unlock social features"
        >
          <div className="text-center py-8">
            <p className="text-gray-400 mb-4">Not connected to Nostr</p>
            <button
              onClick={() => setShowLoginModal(true)}
              className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg transition-colors"
            >
              Connect Account
            </button>
          </div>
        </SettingsSection>

        {/* Login Modal */}
        {showLoginModal && <LoginModal onClose={() => setShowLoginModal(false)} />}
      </>
    );
  }

  return (
    <>
      {/* Account Info */}
      <SettingsSection
        title="Nostr Account"
        description="Your connected Nostr identity"
      >
        <div className="space-y-6 relative">
          {/* Profile Info */}
          <div className="flex items-center gap-4">
            <PersonAvatar src={user.avatar} size={64} />
            <div className="flex-1">
              <div className="text-white font-medium">
                {user.displayName || 'Unnamed User'}
              </div>
              <div className="text-sm text-gray-400 font-mono break-all">
                {user.nostrNpub || (user.nostrPubkey || 'No public key')}
              </div>
            </div>
          </div>

          {/* Relays Info */}
          {user.relays && user.relays.length > 0 && (
            <div>
              <button
                onClick={() => setShowRelays(!showRelays)}
                className="flex items-center gap-2 text-sm text-gray-400 hover:text-gray-300 transition-colors mb-2"
              >
                <span>Connected Relays ({user.relays.length})</span>
                <svg
                  className={`w-4 h-4 transition-transform ${showRelays ? 'rotate-180' : ''}`}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 9l-7 7-7-7"
                  />
                </svg>
              </button>
              {showRelays && (
                <div className="space-y-1 max-h-40 overflow-y-auto">
                  {user.relays.map((relay, index) => (
                    <div
                      key={index}
                      className="text-xs text-gray-500 font-mono bg-gray-900/50 px-3 py-1 rounded"
                    >
                      {relay}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* NIP-38 Now Playing Status */}
          <div className="border-t border-gray-700 pt-6">
        <SettingsRow
          label={
            <div className="flex items-center gap-2">
              <span className="text-base font-medium">Auto-publish status to Nostr</span>
              <div className="relative group">
                <svg
                  className="w-4 h-4 text-purple-400 cursor-help"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
                    clipRule="evenodd"
                  />
                </svg>
                {/* Tooltip */}
                <div className="absolute left-0 bottom-full mb-2 hidden group-hover:block w-80 bg-gray-900 border border-purple-700/50 rounded-lg p-3 shadow-xl z-10">
                  <p className="font-semibold mb-1 text-purple-200 text-sm">Now Playing Status (NIP-38)</p>
                  <p className="text-purple-300/80 text-xs mb-2">
                    Share what you&apos;re listening to on Nostr
                  </p>
                  {settings.nip38AutoStatus ? (
                    <>
                      <p className="font-medium mb-1 text-purple-200 text-sm">Status publishing is enabled</p>
                      <p className="text-purple-300/80 text-xs">
                        Your currently playing track will be shared to your Nostr relays.
                        This status is visible to anyone following you on Nostr and will persist
                        as &quot;last played&quot; until you play a different track or the expiration time is reached.
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="font-medium mb-1 text-purple-200 text-sm">Status publishing is disabled</p>
                      <p className="text-purple-300/80 text-xs">
                        Enable this to automatically share what you&apos;re listening to on Nostr.
                        Your currently playing track will be visible to anyone following you.
                      </p>
                    </>
                  )}
                  {/* Arrow */}
                  <div className="absolute left-4 top-full w-0 h-0 border-l-8 border-l-transparent border-r-8 border-r-transparent border-t-8 border-t-purple-700/50"></div>
                </div>
              </div>
            </div>
          }
          description=""
        >
          <label className="relative inline-flex items-center cursor-pointer">
            <input
              type="checkbox"
              aria-label="Auto-publish status to Nostr"
              checked={settings.nip38AutoStatus}
              onChange={handleNip38Toggle}
              className="sr-only peer"
            />
            <div className="w-11 h-6 bg-gray-700 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-purple-800 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-purple-600"></div>
          </label>
        </SettingsRow>
          </div>

          {/* Where favorites go on the shared cross-app list.
              Here rather than on /favorites, where a bordered settings panel sat
              above the user's albums and competed with them for the top of the
              screen. The disclosure on that page names the current mode and
              links here — one line, which is the part that has to be seen.
              Renders nothing outside the trial allowlist or for a read-only
              nip05 session, where there is no shared list to govern. */}
          <FavoritesPrivacyControl />

          {/* Logout Button - Bottom Right */}
          <div className="flex justify-end gap-2 border-t border-gray-700 pt-6">
            {canReconnect && (
              <button
                onClick={handleReconnect}
                disabled={isReconnecting || isLoggingOut}
                className="px-3 py-1.5 text-sm bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                title="Rebuild the NIP-46 signer connection without logging out"
              >
                {isReconnecting ? 'Reconnecting…' : 'Reconnect signer'}
              </button>
            )}
            <button
              onClick={handleLogout}
              disabled={isLoggingOut || isReconnecting}
              className="px-3 py-1.5 text-sm bg-red-600/20 hover:bg-red-600/30 text-red-400 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isLoggingOut ? 'Logging out...' : 'Logout'}
            </button>
          </div>
        </div>
      </SettingsSection>
    </>
  );
}
