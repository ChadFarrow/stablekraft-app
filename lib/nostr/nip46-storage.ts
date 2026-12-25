/**
 * NIP-46 Connection Storage
 * Handles persistence of NIP-46 connections in localStorage
 * 
 * IMPORTANT: Connections are tied to the user's Nostr account (pubkey from Amber),
 * not the connection token. Multiple connections with the same user pubkey = same account.
 */

import { generateKeyPair } from './keys';
import { getBrowserSecretStore } from '../secure-store';
import { AppKeyStore, readLegacyKeys, type AppKeyPair } from './nip46-app-keys';
import { CONNECTION_KEY as STORAGE_KEY, CONNECTIONS_BY_PUBKEY_KEY as STORAGE_KEY_BY_PUBKEY } from './signer-sign-in';

/**
 * NIP-46 Connection interface
 * Represents a connection to a remote signer (like Amber)
 */
export interface NIP46Connection {
  signerUrl: string;
  token: string;
  pubkey?: string;
  connected: boolean;
  connectedAt?: number;
  relayUrl?: string; // For bunker:// connections, store the actual relay URL separately
  relays?: string[]; // Every relay the signer listens on, the primary first. Absent on a pairing from before 2026-12-19: the primary alone
  signerAppPubkey?: string; // Signer service's actual pubkey (distinct from user's pubkey)
  /**
   * The signer returned the secret of the pairing link, or is the key that a bunker://
   * link names, and then said which account it holds. Absent on a connection saved before
   * 2026-12-19: that sign-in ends at the next page load (signer-sign-in.ts), and restoreSigner
   * in nip46-client.ts refuses it. The wallet backup needs it too (mayHoldWalletBackup).
   */
  proven?: boolean;
  /** Set by a load alone: when the saved connection ends without use. */
  expiresAt?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a saved connection stays without use. renewNIP46Connection() starts it again. */
const TOKEN_EXPIRY_MS = 7 * DAY_MS;

export interface StoredConnection {
  signerUrl: string;
  token: string;
  pubkey?: string; // User's Nostr account pubkey (from Amber)
  connectedAt?: number;
  expiresAt: number;
  relayUrl?: string; // For bunker:// connections, store the actual relay URL separately
  relays?: string[]; // Every relay the signer listens on
  signerAppPubkey?: string; // Signer service's actual pubkey (for encrypting/tagging sign_event requests)
  proven?: boolean;
}

/**
 * Save NIP-46 connection to localStorage
 * Connections are stored by user pubkey (Nostr account), allowing multiple connections per account
 */
export function saveNIP46Connection(connection: NIP46Connection): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    const stored: StoredConnection = {
      signerUrl: connection.signerUrl,
      token: connection.token,
      pubkey: connection.pubkey, // User's Nostr account pubkey (from Amber)
      connectedAt: connection.connectedAt || Date.now(),
      expiresAt: Date.now() + TOKEN_EXPIRY_MS,
      relayUrl: connection.relayUrl, // Store relay URL separately for bunker:// connections
      relays: connection.relays,
      signerAppPubkey: connection.signerAppPubkey, // Signer service's pubkey (for sign_event targeting)
      proven: connection.proven,
    };

    // Store the most recent connection (for backward compatibility)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    
    // Also store by user pubkey if available (allows multiple connections per account)
    if (connection.pubkey) {
      try {
        const byPubkey = JSON.parse(localStorage.getItem(STORAGE_KEY_BY_PUBKEY) || '{}');
        if (!byPubkey[connection.pubkey]) {
          byPubkey[connection.pubkey] = [];
        }
        // Add or update this connection
        const existingIndex = byPubkey[connection.pubkey].findIndex(
          (c: StoredConnection) => c.token === connection.token
        );
        if (existingIndex >= 0) {
          byPubkey[connection.pubkey][existingIndex] = stored;
        } else {
          byPubkey[connection.pubkey].push(stored);
        }
        // Keep only the most recent 5 connections per pubkey
        byPubkey[connection.pubkey] = byPubkey[connection.pubkey]
          .sort((a: StoredConnection, b: StoredConnection) => 
            (b.connectedAt || 0) - (a.connectedAt || 0)
          )
          .slice(0, 5);
        localStorage.setItem(STORAGE_KEY_BY_PUBKEY, JSON.stringify(byPubkey));
        console.log(`💾 NIP-46: Saved connection for user pubkey ${connection.pubkey.slice(0, 16)}... (total connections for this account: ${byPubkey[connection.pubkey].length})`);
      } catch (err) {
        console.warn('⚠️ Failed to save connection by pubkey:', err);
      }
    }
    
    console.log('💾 NIP-46: Saved connection to localStorage:', {
      userPubkey: connection.pubkey ? connection.pubkey.slice(0, 16) + '...' : 'N/A',
      relays: connection.relays,
      note: 'Connection tied to user\'s Nostr account (pubkey), not connection token',
    });
  } catch (error) {
    console.error('❌ Failed to save NIP-46 connection:', error);
  }
}

const ASKED_AT_KEY = 'nostr_signer_asked_at';
const ASK_AGAIN_MS = 60 * 60 * 1000;

/**
 * Shall this visit ask the signer of `account`, so that its connection stays (NostrContext)?
 * Yes when it last answered more than a day ago. A signer that stays silent is asked once an hour,
 * not on each page load: it may show every question as a prompt.
 */
export function takeRenewalTurn(account: string): boolean {
  const saved = loadNIP46Connection(account);
  const now = Date.now();
  if (!saved?.proven || (saved.expiresAt ?? 0) - now >= TOKEN_EXPIRY_MS - DAY_MS) return false;
  if (Math.abs(now - Number(localStorage.getItem(ASKED_AT_KEY))) < ASK_AGAIN_MS) return false;
  localStorage.setItem(ASKED_AT_KEY, String(now));
  return true;
}

const samePairing = (a: Partial<StoredConnection>, b: NIP46Connection) =>
  a.pubkey === b.pubkey && a.token === b.token && a.signerAppPubkey === b.signerAppPubkey;

/**
 * The signer of `connection` answered for its account just now: its 7 days start again.
 *
 * Not saveNIP46Connection(): the user may have signed out or paired again since the signer was
 * asked, also in another tab, and a save would put the old connection back. This changes the
 * time of rows that are there, and only of the pairing that the next page load would restore.
 */
export function renewNIP46Connection(connection: NIP46Connection): void {
  const account = connection.pubkey;
  if (typeof window === 'undefined' || !account) return;

  try {
    const signedIn = JSON.parse(localStorage.getItem('nostr_user') || 'null')?.nostrPubkey;
    const loginType = localStorage.getItem('nostr_login_type');
    if (signedIn !== account || (loginType !== 'nip46' && loginType !== 'nsecbunker')) return;

    const current = loadNIP46Connection(account);
    if (!current?.proven || !samePairing(current, connection)) return;

    const expiresAt = Date.now() + TOKEN_EXPIRY_MS;
    const renewed = (row: StoredConnection) => (samePairing(row, connection) ? { ...row, expiresAt } : row);
    const byPubkey = JSON.parse(localStorage.getItem(STORAGE_KEY_BY_PUBKEY) || '{}');
    if (byPubkey[account]) {
      byPubkey[account] = byPubkey[account].map(renewed);
      localStorage.setItem(STORAGE_KEY_BY_PUBKEY, JSON.stringify(byPubkey));
    }
    const latest = localStorage.getItem(STORAGE_KEY);
    if (latest) localStorage.setItem(STORAGE_KEY, JSON.stringify(renewed(JSON.parse(latest))));
  } catch (error) {
    console.warn('⚠️ NIP-46: Could not renew the saved connection:', error);
  }
}

/**
 * Load NIP-46 connection from localStorage
 * If userPubkey is provided, loads the most recent connection for that user account
 * Otherwise, loads the most recent connection (backward compatibility)
 */
export function loadNIP46Connection(userPubkey?: string): NIP46Connection | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    // If userPubkey is provided, try to load from pubkey-indexed storage first
    if (userPubkey) {
      try {
        const byPubkey = JSON.parse(localStorage.getItem(STORAGE_KEY_BY_PUBKEY) || '{}');
        const userConnections = byPubkey[userPubkey] || [];
        if (userConnections.length > 0) {
          // Get the most recent connection for this user
          const mostRecent = userConnections
            .filter((c: StoredConnection) => !c.expiresAt || Date.now() < c.expiresAt)
            .sort((a: StoredConnection, b: StoredConnection) => 
              (b.connectedAt || 0) - (a.connectedAt || 0)
            )[0];
          
          if (mostRecent) {
            console.log(`✅ NIP-46: Loaded connection for user pubkey ${userPubkey.slice(0, 16)}... (found ${userConnections.length} connection(s) for this account)`);
            return {
              signerUrl: mostRecent.signerUrl,
              token: mostRecent.token,
              pubkey: mostRecent.pubkey,
              connected: false, // Always start disconnected, need to reconnect
              connectedAt: mostRecent.connectedAt,
              relayUrl: mostRecent.relayUrl, // Restore relay URL for bunker:// connections
              relays: mostRecent.relays,
              signerAppPubkey: mostRecent.signerAppPubkey, // Restore signer's actual pubkey
              proven: mostRecent.proven,
              expiresAt: mostRecent.expiresAt,
            };
          }
        }
      } catch (err) {
        console.warn('⚠️ Failed to load connection by pubkey, falling back to default:', err);
      }
    }
    
    // Fall back to default storage (backward compatibility)
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) {
      return null;
    }

    const parsed: StoredConnection = JSON.parse(stored);

    // Check if connection has expired
    if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
      console.warn('⚠️ NIP-46 connection expired, removing');
      clearNIP46Connection();
      return null;
    }

    // If userPubkey was provided but doesn't match, return null
    // This ensures we only use connections for the correct user account
    if (userPubkey && parsed.pubkey && parsed.pubkey !== userPubkey) {
      console.warn(`⚠️ NIP-46: Stored connection is for different user pubkey (stored: ${parsed.pubkey.slice(0, 16)}..., requested: ${userPubkey.slice(0, 16)}...). Returning null.`);
      return null;
    }

    return {
      signerUrl: parsed.signerUrl,
      token: parsed.token,
      pubkey: parsed.pubkey,
      connected: false, // Always start disconnected, need to reconnect
      connectedAt: parsed.connectedAt,
      relayUrl: parsed.relayUrl, // Restore relay URL for bunker:// connections
      relays: parsed.relays,
      signerAppPubkey: parsed.signerAppPubkey, // Restore signer's actual pubkey
      proven: parsed.proven,
      expiresAt: parsed.expiresAt,
    };
  } catch (error) {
    console.error('❌ Failed to load NIP-46 connection:', error);
    return null;
  }
}

/**
 * Clear NIP-46 connection from localStorage
 */
export function clearNIP46Connection(): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    console.error('❌ Failed to clear NIP-46 connection:', error);
  }
}

/**
 * Clear NIP-46 connections for a specific user pubkey
 * This removes all connections stored for the given user
 */
export function clearNIP46ConnectionForUser(userPubkey: string): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    // Clear from pubkey-indexed storage
    const byPubkey = JSON.parse(localStorage.getItem(STORAGE_KEY_BY_PUBKEY) || '{}');
    if (byPubkey[userPubkey]) {
      delete byPubkey[userPubkey];
      localStorage.setItem(STORAGE_KEY_BY_PUBKEY, JSON.stringify(byPubkey));
      console.log(`✅ NIP-46: Cleared connections for user pubkey ${userPubkey.slice(0, 16)}...`);
    }

    // Also clear default storage if it matches this user
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      try {
        const parsed: StoredConnection = JSON.parse(stored);
        if (parsed.pubkey === userPubkey) {
          localStorage.removeItem(STORAGE_KEY);
          console.log(`✅ NIP-46: Cleared default connection for user pubkey ${userPubkey.slice(0, 16)}...`);
        }
      } catch (err) {
        // Ignore parse errors
      }
    }
  } catch (error) {
    console.error('❌ Failed to clear NIP-46 connections for user:', error);
  }
}

/**
 * Check if there's a valid existing NIP-46 connection
 * @returns true if a connection exists with valid pubkey and connection data
 */
export function hasValidConnection(): boolean {
  const connection = loadNIP46Connection();

  if (!connection) {
    return false;
  }

  // Check if connection has required fields
  const hasRequiredFields = !!(
    connection.pubkey &&
    connection.signerUrl &&
    connection.connected
  );

  if (!hasRequiredFields) {
    console.warn('ℹ️ NIP-46: Stored connection is missing required fields');
    return false;
  }

  // Connection exists and looks valid
  console.log('✅ NIP-46: Found valid stored connection for pubkey:', connection.pubkey?.slice(0, 16) + '...');
  return true;
}

/**
 * Load connection by user pubkey (Nostr account)
 * Returns the most recent connection for the given user account
 */
export function loadNIP46ConnectionByPubkey(userPubkey: string): NIP46Connection | null {
  return loadNIP46Connection(userPubkey);
}

/**
 * The app keypair this client uses with the user's bunker. Encrypted at rest since the
 * 2026-12-15 security review (M1); the logic, and why "not loaded" is not "absent", is in
 * `lib/nostr/nip46-app-keys.ts`. These wrappers keep the old call sites working.
 */
export type { AppKeyPair } from './nip46-app-keys';

let appKeyStore: AppKeyStore | null = null;

function getAppKeyStore(): AppKeyStore {
  if (!appKeyStore) {
    appKeyStore = new AppKeyStore({
      storage: window.localStorage,
      store: getBrowserSecretStore(),
      generate: generateKeyPair,
    });
  }
  return appKeyStore;
}

/**
 * Load the app keys (and move plain copies into the encrypted store). Every async entry
 * point of the NIP-46 client awaits this before it reads a key.
 */
export async function ensureAppKeysLoaded(): Promise<void> {
  if (typeof window === 'undefined') return;
  await getAppKeyStore().ensureLoaded();
}

/**
 * ensureAppKeysLoaded() for a NEW pairing: an unreadable encrypted record is dropped
 * instead of blocking the login forever. Never use it to restore a saved connection.
 */
export async function ensureAppKeysLoadedForNewPairing(): Promise<void> {
  if (typeof window === 'undefined') return;
  await getAppKeyStore().ensureLoadedForNewPairing();
}

/**
 * Move plain app keys into the encrypted store now, if there are any. Called once on
 * app load, so the plain copies do not wait for the next NIP-46 use (a signed-out user
 * may not have one for months). Costs one localStorage read when there is nothing to do.
 */
export async function migratePlainAppKeys(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!readLegacyKeys(window.localStorage)) return;
  await getAppKeyStore().ensureLoaded();
}

/**
 * Get or generate a persistent app key pair for NIP-46
 * This ensures the same key pair is used across sessions, preventing pubkey mismatches.
 * Throws NIP46_KEYS_NOT_LOADED when the encrypted keys are not loaded yet: await
 * ensureAppKeysLoaded() first. It never makes a new key in that case.
 */
export function getOrCreateAppKeyPair(): AppKeyPair {
  if (typeof window === 'undefined') {
    throw new Error('Cannot access localStorage on server');
  }
  return getAppKeyStore().getOrCreate();
}

/**
 * Clear the app key pair (useful for testing or resetting)
 */
export function clearAppKeyPair(): void {
  if (typeof window === 'undefined') {
    return;
  }
  getAppKeyStore().clearCurrent();
  console.log('✅ NIP-46: Cleared app key pair');
}

/**
 * Device fingerprint storage key
 */
const PREFERRED_SIGNER_STORAGE_KEY = 'nostr_preferred_signer';

/**
 * Generate a stable device fingerprint
 * Uses browser/device characteristics to create a unique but stable identifier
 */
export function getDeviceFingerprint(): string {
  if (typeof window === 'undefined') {
    return 'unknown';
  }

  try {
    // Check if we already have a device ID stored
    let deviceId = localStorage.getItem('nostr_device_id');
    if (deviceId) {
      return deviceId;
    }

    // Generate a new device ID based on available characteristics
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx?.fillText('nostr-device-id', 2, 2);
    const canvasFingerprint = canvas.toDataURL();

    // Combine with other stable characteristics
    const userAgent = navigator.userAgent;
    const language = navigator.language;
    const platform = navigator.platform;
    const screenResolution = `${screen.width}x${screen.height}`;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

    // Create a hash-like identifier (simple approach)
    const combined = `${userAgent}-${language}-${platform}-${screenResolution}-${timezone}-${canvasFingerprint.slice(0, 50)}`;
    
    // Simple hash function
    let hash = 0;
    for (let i = 0; i < combined.length; i++) {
      const char = combined.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    
    deviceId = `device-${Math.abs(hash).toString(36)}`;
    
    // Store for future use
    localStorage.setItem('nostr_device_id', deviceId);
    
    return deviceId;
  } catch (error) {
    console.warn('⚠️ Failed to generate device fingerprint:', error);
    // Fallback to a random ID if fingerprinting fails
    const fallbackId = `device-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    localStorage.setItem('nostr_device_id', fallbackId);
    return fallbackId;
  }
}

/**
 * Preferred signer preference interface
 */
export interface PreferredSigner {
  userPubkey: string;
  deviceId: string;
  signerType: 'extension' | 'nip46' | 'nip55' | 'nsecbunker';
  lastUsed: number;
}

/**
 * Save preferred signer for a user+device combination
 */
export function savePreferredSigner(userPubkey: string, signerType: 'extension' | 'nip46' | 'nip55' | 'nsecbunker'): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    const deviceId = getDeviceFingerprint();
    const preferences = JSON.parse(localStorage.getItem(PREFERRED_SIGNER_STORAGE_KEY) || '{}');
    
    const key = `${userPubkey}-${deviceId}`;
    preferences[key] = {
      userPubkey,
      deviceId,
      signerType,
      lastUsed: Date.now(),
    };

    localStorage.setItem(PREFERRED_SIGNER_STORAGE_KEY, JSON.stringify(preferences));
    console.log(`💾 Saved preferred signer: ${signerType} for user ${userPubkey.slice(0, 16)}... on device ${deviceId.slice(0, 16)}...`);
  } catch (error) {
    console.error('❌ Failed to save preferred signer:', error);
  }
}

/**
 * Get preferred signer for a user+device combination
 */
export function getPreferredSigner(userPubkey: string): 'extension' | 'nip46' | 'nip55' | 'nsecbunker' | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const deviceId = getDeviceFingerprint();
    const preferences = JSON.parse(localStorage.getItem(PREFERRED_SIGNER_STORAGE_KEY) || '{}');
    
    const key = `${userPubkey}-${deviceId}`;
    const preference = preferences[key] as PreferredSigner | undefined;
    
    if (preference && preference.signerType) {
      console.log(`✅ Found preferred signer: ${preference.signerType} for user ${userPubkey.slice(0, 16)}... on device ${deviceId.slice(0, 16)}...`);
      return preference.signerType;
    }
    
    return null;
  } catch (error) {
    console.warn('⚠️ Failed to get preferred signer:', error);
    return null;
  }
}

