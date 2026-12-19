/**
 * Unified Nostr Signer Interface
 * Abstracts NIP-07 (browser extensions) and NIP-46 (remote signing)
 */

import { Event, EventTemplate } from 'nostr-tools';
import { NIP46Client } from './nip46-client';
import { NIP55Client } from './nip55-client';
import { loadNIP46Connection, saveNIP46Connection, clearNIP46Connection, getPreferredSigner, savePreferredSigner } from './nip46-storage';
import { isAndroid, isIOS } from '@/lib/utils/device';

export type SignerType = 'nip07' | 'nip46' | 'nip55' | 'nsecbunker' | null;

export interface Signer {
  type: SignerType;
  getPublicKey: () => Promise<string>;
  signEvent: (event: Event) => Promise<Event>;
  isAvailable: () => boolean;
  /**
   * NIP-44 encrypt/decrypt, optional because not every signer can do it:
   * NIP-07 extensions only expose `window.nostr.nip44` if they implement it,
   * NIP-55 (Amber over Android intents) implements only sign_event, and a
   * nip05 session has no signer at all. Callers must gate on supportsNip44()
   * and degrade rather than assume — see lib/nostr/nwc-backup.ts.
   */
  supportsNip44?: () => boolean;
  nip44Encrypt?: (pubkey: string, plaintext: string) => Promise<string>;
  nip44Decrypt?: (pubkey: string, ciphertext: string) => Promise<string>;
}

/**
 * NIP-07 Signer (Browser Extension)
 */
class NIP07Signer implements Signer {
  type: SignerType = 'nip07';
  private nostr: any | null = null;
  private _checkedAvailability: boolean = false;

  constructor() {
    // Don't access window.nostr in constructor - do it lazily in isAvailable()
    // This prevents triggering Alby popups when the signer is created
  }

  isAvailable(): boolean {
    // Lazy check - only access window.nostr when explicitly checked
    // This prevents triggering popups when the signer is created but not used
    if (!this._checkedAvailability && typeof window !== 'undefined') {
      this.nostr = (window as any).nostr;
      this._checkedAvailability = true;
    }
    return typeof window !== 'undefined' && !!this.nostr;
  }

  async getPublicKey(): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error('NIP-07 extension not available');
    }
    return this.nostr.getPublicKey();
  }

  async signEvent(event: Event): Promise<Event> {
    if (!this.isAvailable()) {
      throw new Error('NIP-07 extension not available');
    }

    // Prepare event template (without id and sig)
    const eventTemplate = {
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      created_at: event.created_at,
    };

    return this.nostr.signEvent(eventTemplate);
  }

  supportsNip44(): boolean {
    if (!this.isAvailable()) return false;
    const nip44 = this.nostr?.nip44;
    return !!nip44 && typeof nip44.encrypt === 'function' && typeof nip44.decrypt === 'function';
  }

  async nip44Encrypt(pubkey: string, plaintext: string): Promise<string> {
    if (!this.supportsNip44()) {
      throw new Error('This extension does not support NIP-44 encryption');
    }
    return this.nostr.nip44.encrypt(pubkey, plaintext);
  }

  async nip44Decrypt(pubkey: string, ciphertext: string): Promise<string> {
    if (!this.supportsNip44()) {
      throw new Error('This extension does not support NIP-44 encryption');
    }
    return this.nostr.nip44.decrypt(pubkey, ciphertext);
  }
}

/**
 * NIP-46 Signer (Remote Signing)
 */
class NIP46Signer implements Signer {
  type: SignerType = 'nip46';
  private client: NIP46Client;
  private pubkey: string | null = null;

  constructor(client: NIP46Client) {
    this.client = client;
  }

  isAvailable(): boolean {
    return this.client.isConnected();
  }

  /** Best-guess label for nudge toasts based on the signer URL. */
  private signerLabel(): string {
    const url = this.client.getConnection()?.signerUrl || '';
    if (url.includes('primal.net')) return 'Primal';
    if (url.includes('nsec.app')) return 'nsec.app';
    if (url.includes('alby')) return 'Alby';
    if (url.includes('bunker://')) return 'your signer';
    return 'your signer app';
  }

  async getPublicKey(): Promise<string> {
    if (this.pubkey) return this.pubkey;
    const { withSignerNudge } = await import('./signer-nudge');
    this.pubkey = await withSignerNudge(() => this.client.getPublicKey(), {
      signerLabel: this.signerLabel(),
      op: 'getPublicKey',
    });
    return this.pubkey;
  }

  async signEvent(event: Event): Promise<Event> {
    if (!this.isAvailable()) {
      throw new Error('NIP-46 client not connected');
    }
    const { withSignerNudge } = await import('./signer-nudge');
    return withSignerNudge(() => this.client.signEvent(event), {
      signerLabel: this.signerLabel(),
      op: 'sign',
    });
  }

  // NIP-46 signers (Amber, Primal, bunker) all speak nip44_encrypt/decrypt —
  // it's how the transport itself is encrypted. Capability is just connectivity.
  supportsNip44(): boolean {
    return this.isAvailable();
  }

  async nip44Encrypt(pubkey: string, plaintext: string): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error('NIP-46 client not connected');
    }
    const { withSignerNudge } = await import('./signer-nudge');
    return withSignerNudge(() => this.client.nip44Encrypt(pubkey, plaintext), {
      signerLabel: this.signerLabel(),
      op: 'encrypt',
    });
  }

  async nip44Decrypt(pubkey: string, ciphertext: string): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error('NIP-46 client not connected');
    }
    const { withSignerNudge } = await import('./signer-nudge');
    return withSignerNudge(() => this.client.nip44Decrypt(pubkey, ciphertext), {
      signerLabel: this.signerLabel(),
      op: 'decrypt',
    });
  }

  getClient(): NIP46Client {
    return this.client;
  }
}

/**
 * NIP-55 Signer (Android Intent-based Signing)
 */
class NIP55Signer implements Signer {
  type: SignerType = 'nip55';
  private client: NIP55Client;
  private pubkey: string | null = null;

  constructor(client: NIP55Client) {
    this.client = client;
  }

  isAvailable(): boolean {
    return NIP55Client.isAvailable() && this.client.isConnected();
  }

  async getPublicKey(): Promise<string> {
    if (!this.pubkey) {
      this.pubkey = await this.client.getPublicKey();
    }
    return this.pubkey;
  }

  async signEvent(event: Event): Promise<Event> {
    if (!this.isAvailable()) {
      throw new Error('NIP-55 client not connected');
    }
    
    // Convert Event to EventTemplate for signing
    const eventTemplate: EventTemplate = {
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      created_at: event.created_at,
    };
    
    return this.client.signEvent(eventTemplate);
  }

  getClient(): NIP55Client {
    return this.client;
  }
}

/**
 * Unified Signer Manager
 * Automatically selects the best available signer
 * Priority: NIP-07 > NIP-55 (Android) > NIP-46
 */
export class UnifiedSigner {
  private nip07Signer: NIP07Signer | null = null;
  private nip46Signer: NIP46Signer | null = null;
  private nip55Signer: NIP55Signer | null = null;
  private activeSigner: Signer | null = null;
  private signerType: SignerType = null;
  private initPromise: Promise<void> | null = null;

  constructor() {
    // Don't create NIP07Signer here - create it lazily only when needed
    // This prevents triggering Alby popups on page load
    // Store the promise so we can wait for initialization to complete
    this.initPromise = this.initialize();
  }

  /**
   * Wait for initialization to complete
   * Call this before checking isAvailable() to avoid race conditions
   */
  async ensureInitialized(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
    }
  }

  /**
   * Get or create NIP-07 signer (lazy initialization)
   * Only creates it if we actually need it (user didn't log in with NIP-46)
   */
  private getNIP07Signer(): NIP07Signer {
    if (!this.nip07Signer) {
      this.nip07Signer = new NIP07Signer();
    }
    return this.nip07Signer;
  }

  /**
   * Get current user's pubkey from localStorage
   * Returns null if no user is logged in
   */
  private getCurrentUserPubkey(): string | null {
    if (typeof window === 'undefined') {
      return null;
    }

    try {
      const storedUser = localStorage.getItem('nostr_user');
      if (!storedUser) {
        return null;
      }

      const userData = JSON.parse(storedUser);
      return userData.nostrPubkey || null;
    } catch (error) {
      console.warn('⚠️ UnifiedSigner: Failed to get current user pubkey:', error);
      return null;
    }
  }

  /**
   * Initialize signer - use the signer that matches the user's login choice
   * Respects what the user selected when they clicked "log in to Nostr"
   * Also checks for preferred signer if no explicit login type is set
   */
  private async initialize(): Promise<void> {
    // Get current user's pubkey for validation
    const currentUserPubkey = this.getCurrentUserPubkey();
    
    // Get the login type the user chose FIRST - before any NIP-07 checks
    let userLoginType: 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null = null;
    if (typeof window !== 'undefined') {
      userLoginType = localStorage.getItem('nostr_login_type') as 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null;
    }

    // If no explicit login type, check for preferred signer
    if (!userLoginType && currentUserPubkey) {
      const preferredSigner = getPreferredSigner(currentUserPubkey);
      if (preferredSigner) {
        userLoginType = preferredSigner;
        console.log(`✅ UnifiedSigner: Using preferred signer: ${preferredSigner}`);
      }
    }

    // CRITICAL: If user logged in with NIP-46 or nsecBunker, skip ALL NIP-07 checks to prevent Alby popups
    if (userLoginType === 'nip46' || userLoginType === 'nsecbunker') {
      // User logged in with NIP-46/nsecBunker - use that, don't check NIP-07 at all
      // Always pass current user pubkey to ensure we only load connections for this user
      const savedConnection = loadNIP46Connection(currentUserPubkey || undefined);
      
      if (savedConnection) {
        // Validate that the connection matches the current user
        if (currentUserPubkey && savedConnection.pubkey && savedConnection.pubkey !== currentUserPubkey) {
          console.warn(`⚠️ UnifiedSigner: Stored connection is for different user (stored: ${savedConnection.pubkey.slice(0, 16)}..., current: ${currentUserPubkey.slice(0, 16)}...). Clearing stale connection.`);
          clearNIP46Connection();
          return;
        }

        try {
          const client = new NIP46Client();
          // Pass saved pubkey to connect() so it's included in the connection object from the start
          // This allows authenticate() to skip the connect request if we're already authenticated
          await client.connect(savedConnection.signerUrl, savedConnection.token, false, savedConnection.pubkey, savedConnection.signerAppPubkey, savedConnection.relays);
          
          // authenticate() will now see the pubkey and skip the connect request
          await client.authenticate();
          
          this.nip46Signer = new NIP46Signer(client);
          this.activeSigner = this.nip46Signer;
          // Detect nsecBunker by checking if signerUrl is a bunker:// URI or if login type is nsecbunker
          const isNsecBunker = userLoginType === 'nsecbunker' || savedConnection.signerUrl.includes('bunker://');
          this.signerType = isNsecBunker ? 'nsecbunker' : 'nip46';
          console.log(`✅ UnifiedSigner: Using ${isNsecBunker ? 'nsecBunker' : 'NIP-46'} remote signer (user chose ${userLoginType} login - skipping NIP-07 checks)`);
          return;
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          console.warn('⚠️ UnifiedSigner: Failed to restore NIP-46/nsecBunker connection:', error);

          // Only clear the saved connection for authentication / pubkey mismatch
          // errors (stale connection that can never work again).  Do NOT clear for
          // temporary relay errors — the saved credentials are still valid and the
          // next ensureSignerAvailable() / restoreNIP46Connection() call can retry.
          const isStaleConnectionError =
            errorMessage.includes('Signer public key not available') ||
            errorMessage.includes('different app pubkey') ||
            errorMessage.includes('p tag');

          if (isStaleConnectionError) {
            console.warn('⚠️ UnifiedSigner: Detected stale NIP-46/nsecBunker connection. Clearing saved connection. Please reconnect with a fresh QR code.');
            clearNIP46Connection();
          } else {
            console.warn('⚠️ UnifiedSigner: Relay connection error (not clearing saved connection — credentials still valid for retry)');
          }

          // Don't fall through - user chose NIP-46/nsecBunker, so don't try NIP-07
          return;
        }
      } else {
        console.warn(`⚠️ UnifiedSigner: User chose ${userLoginType} login but no saved connection found`);
        return;
      }
    }

    // User didn't choose NIP-46, so we can check other signers
    if (userLoginType === 'extension') {
      // User logged in with NIP-07 extension (Alby) - use that
      const nip07 = this.getNIP07Signer();
      if (nip07.isAvailable()) {
        this.activeSigner = nip07;
        this.signerType = 'nip07';
        console.log('✅ UnifiedSigner: Using NIP-07 extension (user chose extension login)');
        return;
      } else {
        console.warn('⚠️ UnifiedSigner: User chose extension login but NIP-07 extension is not available');
        // Fall through to try other signers as fallback
      }
    } else if (userLoginType === 'nip55') {
      // User logged in with NIP-55 (Android) - this requires explicit connection
      // NIP-55 connections are session-based, so we can't restore them automatically

      // IMPORTANT: Check if user is on iOS - NIP-55 doesn't work on iOS
      if (isIOS()) {
        console.warn('⚠️ UnifiedSigner: User chose NIP-55 login but iOS is not supported. Attempting to use NIP-46/nsecBunker fallback...');
        // Try to use NIP-46/nsecBunker if available (user might have connected via NIP-46)
        const savedConnection = loadNIP46Connection(currentUserPubkey || undefined);
        if (savedConnection) {
          // Validate connection matches current user
          if (currentUserPubkey && savedConnection.pubkey && savedConnection.pubkey !== currentUserPubkey) {
            console.warn('⚠️ UnifiedSigner: Stored connection is for different user. Clearing stale connection.');
            clearNIP46Connection();
          } else {
            try {
              const client = new NIP46Client();
              await client.connect(savedConnection.signerUrl, savedConnection.token, false, savedConnection.pubkey, savedConnection.signerAppPubkey, savedConnection.relays);
              await client.authenticate();

              this.nip46Signer = new NIP46Signer(client);
              this.activeSigner = this.nip46Signer;
              const isNsecBunker = savedConnection.signerUrl.includes('bunker://');
              this.signerType = isNsecBunker ? 'nsecbunker' : 'nip46';
              console.log(`✅ UnifiedSigner: Using ${isNsecBunker ? 'nsecBunker' : 'NIP-46'} remote signer (iOS fallback from NIP-55)`);
              return;
            } catch (error) {
              console.warn('⚠️ UnifiedSigner: Failed to use NIP-46/nsecBunker fallback on iOS:', error);
              clearNIP46Connection();
            }
          }
        }
        console.warn('⚠️ UnifiedSigner: No NIP-46/nsecBunker connection available for iOS fallback');
        // Fall through to try other signers
      } else {
        // The user will be prompted to reconnect when they try to perform an action (like boosting)
        console.log('ℹ️ UnifiedSigner: User chose NIP-55 login, but NIP-55 requires explicit connection per session');
      }
      // Fall through to try other signers as fallback
    } else if (userLoginType === 'nip05') {
      // User logged in with NIP-05 - check if they have a NIP-07 extension for signing
      // NIP-05 is just an identifier, but the user might have Primal, Alby, or another extension
      const nip07 = this.getNIP07Signer();
      if (nip07.isAvailable()) {
        this.activeSigner = nip07;
        this.signerType = 'nip07';
        console.log('✅ UnifiedSigner: Using NIP-07 extension for signing (user logged in with NIP-05)');
        return;
      }
      // No NIP-07 extension available - read-only mode
      console.log('ℹ️ UnifiedSigner: User chose NIP-05 login (no NIP-07 extension available, read-only mode)');
      return;
    }

    // Fallback: If user's chosen signer is not available, try others in priority order
    // This handles cases where the user's choice is unavailable (e.g., extension disabled)
    // BUT: We already handled NIP-46 above, so we won't get here if user chose NIP-46
    
    // Try NIP-07 extension first (most common fallback)
    const nip07 = this.getNIP07Signer();
    if (nip07.isAvailable()) {
      this.activeSigner = nip07;
      this.signerType = 'nip07';
      console.log('✅ UnifiedSigner: Using NIP-07 extension (fallback)');
      return;
    }

    // Try NIP-46/nsecBunker connection (if available) as last resort
    // Only load if we have a current user pubkey to validate against
    if (currentUserPubkey) {
      const savedConnection = loadNIP46Connection(currentUserPubkey);
      if (savedConnection) {
        // Validate connection matches current user
        if (savedConnection.pubkey && savedConnection.pubkey !== currentUserPubkey) {
          console.warn('⚠️ UnifiedSigner: Stored connection is for different user. Clearing stale connection.');
          clearNIP46Connection();
        } else {
          try {
            const client = new NIP46Client();
            await client.connect(savedConnection.signerUrl, savedConnection.token, false, savedConnection.pubkey, savedConnection.signerAppPubkey, savedConnection.relays);
            await client.authenticate();
            
            this.nip46Signer = new NIP46Signer(client);
            this.activeSigner = this.nip46Signer;
            const isNsecBunker = savedConnection.signerUrl.includes('bunker://');
            this.signerType = isNsecBunker ? 'nsecbunker' : 'nip46';
            console.log(`✅ UnifiedSigner: Using ${isNsecBunker ? 'nsecBunker' : 'NIP-46'} remote signer (fallback)`);
            return;
          } catch (error) {
            console.warn('⚠️ UnifiedSigner: Failed to restore NIP-46/nsecBunker connection:', error);
            clearNIP46Connection();
          }
        }
      }
    }

    // No signer available
    console.log('ℹ️ UnifiedSigner: No signer available');
  }

  /**
   * Reinitialize signer (useful after connection changes)
   * Updates initPromise so ensureInitialized() callers see the new result
   */
  async reinitialize(): Promise<void> {
    this.initPromise = this.initialize();
    await this.initPromise;
  }

  /**
   * Set NIP-46 signer
   */
  async setNIP46Signer(client: NIP46Client): Promise<void> {
    await client.authenticate();
    this.nip46Signer = new NIP46Signer(client);
    
    // Check what login type the user chose
    let userLoginType: 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null = null;
    if (typeof window !== 'undefined') {
      userLoginType = localStorage.getItem('nostr_login_type') as 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null;
    }
    
    // Detect if this is nsecBunker by checking the connection URL
    const isNsecBunker = userLoginType === 'nsecbunker' || (client.getConnection()?.signerUrl?.includes('bunker://') ?? false);
    
    // Use NIP-46/nsecBunker if:
    // 1. User logged in with NIP-46/nsecBunker, OR
    // 2. User didn't choose extension login and NIP-07 is not available
    const nip07 = (userLoginType !== 'nip46' && userLoginType !== 'nsecbunker') ? this.getNIP07Signer() : null;
    if (userLoginType === 'nip46' || userLoginType === 'nsecbunker' || (userLoginType !== 'extension' && (!nip07 || !nip07.isAvailable()) && !this.nip55Signer)) {
      this.activeSigner = this.nip46Signer;
      this.signerType = isNsecBunker ? 'nsecbunker' : 'nip46';
      console.log(`✅ UnifiedSigner: Switched to ${isNsecBunker ? 'nsecBunker' : 'NIP-46'} remote signer` + ((userLoginType === 'nip46' || userLoginType === 'nsecbunker') ? ` (user chose ${userLoginType} login)` : ''));
    }
  }

  /**
   * Set NIP-55 signer
   */
  async setNIP55Signer(client: NIP55Client): Promise<void> {
    // Check if platform supports NIP-55 (Android only, not iOS)
    if (isIOS()) {
      console.warn('⚠️ UnifiedSigner: Cannot set NIP-55 signer on iOS. NIP-55 requires Android.');
      throw new Error('NIP-55 is not supported on iOS. Please use NIP-46 (Nostr Connect) instead.');
    }

    this.nip55Signer = new NIP55Signer(client);

    // Check if user logged in with NIP-46/nsecBunker - if so, don't check NIP-07
    let userLoginType: 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null = null;
    if (typeof window !== 'undefined') {
      userLoginType = localStorage.getItem('nostr_login_type') as 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null;
    }

    // NIP-55 takes priority over NIP-46/nsecBunker on Android, but NIP-07 is still preferred (unless user chose NIP-46/nsecBunker)
    const nip07 = (userLoginType !== 'nip46' && userLoginType !== 'nsecbunker') ? this.getNIP07Signer() : null;
    if (userLoginType === 'nip46' || userLoginType === 'nsecbunker' || !nip07 || !nip07.isAvailable()) {
      this.activeSigner = this.nip55Signer;
      this.signerType = 'nip55';
      console.log('✅ UnifiedSigner: Switched to NIP-55 Android signer');
    }
  }

  /**
   * Get current signer type
   */
  getSignerType(): SignerType {
    return this.signerType;
  }

  /**
   * Check if any signer is available
   */
  isAvailable(): boolean {
    return this.activeSigner !== null && this.activeSigner.isAvailable();
  }

  /**
   * Get public key from active signer
   */
  async getPublicKey(): Promise<string> {
    if (!this.activeSigner) {
      throw new Error('No signer available');
    }
    return this.activeSigner.getPublicKey();
  }

  /**
   * Sign an event using active signer
   */
  async signEvent(event: Event): Promise<Event> {
    if (!this.activeSigner) {
      throw new Error('No signer available. Please connect a Nostr extension or NIP-46 signer.');
    }
    return this.activeSigner.signEvent(event);
  }

  /**
   * Whether the active signer can do NIP-44 encrypt/decrypt.
   *
   * False for NIP-55 (intent-based, sign_event only), for a nip05 read-only
   * session, and for extensions that don't implement window.nostr.nip44.
   * UI must gate on this and hide the feature rather than fail at use time.
   */
  supportsNip44(): boolean {
    const signer = this.activeSigner;
    return !!signer && typeof signer.supportsNip44 === 'function' && signer.supportsNip44();
  }

  async nip44Encrypt(pubkey: string, plaintext: string): Promise<string> {
    if (!this.activeSigner?.nip44Encrypt) {
      throw new Error('Your signer does not support encryption (NIP-44)');
    }
    return this.activeSigner.nip44Encrypt(pubkey, plaintext);
  }

  async nip44Decrypt(pubkey: string, ciphertext: string): Promise<string> {
    if (!this.activeSigner?.nip44Decrypt) {
      throw new Error('Your signer does not support encryption (NIP-44)');
    }
    return this.activeSigner.nip44Decrypt(pubkey, ciphertext);
  }

  /**
   * Get NIP-46 client if available
   */
  getNIP46Client(): NIP46Client | null {
    return this.nip46Signer?.getClient() || null;
  }

  /**
   * Get NIP-55 client if available
   */
  getNIP55Client(): NIP55Client | null {
    return this.nip55Signer?.getClient() || null;
  }

  /**
   * Disconnect NIP-46 signer
   */
  async disconnectNIP46(): Promise<void> {
    if (this.nip46Signer) {
      await this.nip46Signer.getClient().disconnect();
      this.nip46Signer = null;
      clearNIP46Connection();
      
      // Check if user logged in with NIP-46/nsecBunker - if so, don't fall back to NIP-07 (prevents Alby popups)
      let userLoginType: 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null = null;
      if (typeof window !== 'undefined') {
        userLoginType = localStorage.getItem('nostr_login_type') as 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null;
      }

      // Only fall back to NIP-07 if user didn't explicitly choose NIP-46/nsecBunker
      if (userLoginType !== 'nip46' && userLoginType !== 'nsecbunker') {
        const nip07 = this.getNIP07Signer();
        if (nip07.isAvailable()) {
          this.activeSigner = nip07;
          this.signerType = 'nip07';
        } else if (this.nip55Signer && this.nip55Signer.isAvailable()) {
          this.activeSigner = this.nip55Signer;
          this.signerType = 'nip55';
        } else {
          this.activeSigner = null;
          this.signerType = null;
        }
      } else if (this.nip55Signer && this.nip55Signer.isAvailable()) {
        this.activeSigner = this.nip55Signer;
        this.signerType = 'nip55';
      } else {
        this.activeSigner = null;
        this.signerType = null;
      }
    }
  }

  /**
   * Disconnect NIP-55 signer
   */
  async disconnectNIP55(): Promise<void> {
    if (this.nip55Signer) {
      await this.nip55Signer.getClient().disconnect();
      this.nip55Signer = null;
      
      // Check if user logged in with NIP-46/nsecBunker - if so, prefer that over NIP-07
      let userLoginType: 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null = null;
      if (typeof window !== 'undefined') {
        userLoginType = localStorage.getItem('nostr_login_type') as 'extension' | 'nip05' | 'nip46' | 'nip55' | 'nsecbunker' | null;
      }

      // Prefer NIP-46/nsecBunker if user chose it, otherwise try NIP-07
      if ((userLoginType === 'nip46' || userLoginType === 'nsecbunker') && this.nip46Signer && this.nip46Signer.isAvailable()) {
        this.activeSigner = this.nip46Signer;
        // Detect nsecBunker type
        const connection = this.nip46Signer.getClient().getConnection();
        const isNsecBunker = userLoginType === 'nsecbunker' || connection?.signerUrl?.includes('bunker://');
        this.signerType = isNsecBunker ? 'nsecbunker' : 'nip46';
      } else if (userLoginType !== 'nip46' && userLoginType !== 'nsecbunker') {
        const nip07 = this.getNIP07Signer();
        if (nip07.isAvailable()) {
          this.activeSigner = nip07;
          this.signerType = 'nip07';
        } else if (this.nip46Signer && this.nip46Signer.isAvailable()) {
          this.activeSigner = this.nip46Signer;
          this.signerType = 'nip46';
        } else {
          this.activeSigner = null;
          this.signerType = null;
        }
      } else if (this.nip46Signer && this.nip46Signer.isAvailable()) {
        this.activeSigner = this.nip46Signer;
        this.signerType = 'nip46';
      } else {
        this.activeSigner = null;
        this.signerType = null;
      }
    }
  }
}

// Singleton instance
let unifiedSignerInstance: UnifiedSigner | null = null;

/**
 * Get the global unified signer instance
 */
export function getUnifiedSigner(): UnifiedSigner {
  if (!unifiedSignerInstance) {
    unifiedSignerInstance = new UnifiedSigner();
  }
  return unifiedSignerInstance;
}

/**
 * Reset the unified signer singleton (call on logout)
 * Disconnects NIP-46 and clears all signer state so the next
 * login starts completely fresh.
 */
export async function resetUnifiedSigner(): Promise<void> {
  if (unifiedSignerInstance) {
    try {
      await unifiedSignerInstance.disconnectNIP46();
    } catch {
      // Ignore disconnect errors during cleanup
    }
    unifiedSignerInstance = null;
  }
}

