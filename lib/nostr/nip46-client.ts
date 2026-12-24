/**
 * NIP-46 (Remote Signing) Client
 * Implements client-side protocol for communicating with remote signers like Amber
 * 
 * Protocol: https://github.com/nostr-protocol/nips/blob/master/46.md
 */

import { Event, getEventHash, EventTemplate, finalizeEvent, verifyEvent } from 'nostr-tools';
import { nip44 } from 'nostr-tools';
import { paceRequest } from './nip46-pacing';
import { PAIRING_LIMIT_MS, accountKey, OldSignInError, readSignerEvent, SignerAccountError, SignerKeyError, WrongSignerError, type SignerMessage } from './nip46-pairing';
import { NostrClient } from './client';
import { RelayManager } from './relay';
import { SignerRelays, SignerRequestError, refusedRequestError, replyOutgrowsRequest } from './nip46-relays';
import { saveNIP46Connection, renewNIP46Connection, getOrCreateAppKeyPair, NIP46Connection, ensureAppKeysLoaded } from './nip46-storage';
import { publicKeyToNpub, hexToBytes } from './keys';
import { isIOS } from '@/lib/utils/device';

/**
 * Parse bunker:// URI to extract connection information
 * Format: bunker://<pubkey>?relay=<relay_url>&relay=<relay_url2>&secret=<optional_secret>
 * @param uri - The bunker:// URI string
 * @returns Parsed connection info with pubkey, relay URLs, and optional secret
 */
export interface BunkerConnectionInfo {
  pubkey: string;
  relays: string[];
  secret?: string; // Optional per NIP-46 spec
}

export function parseBunkerUri(uri: string): BunkerConnectionInfo {
  if (!uri.startsWith('bunker://')) {
    throw new Error('Invalid bunker:// URI format - must start with bunker://');
  }

  // Remove bunker:// prefix
  const withoutScheme = uri.substring(9);
  
  // Split on ? to separate pubkey from query params
  const [pubkeyPart, queryString] = withoutScheme.split('?');
  
  if (!pubkeyPart || pubkeyPart.length !== 64) {
    throw new Error('Invalid bunker:// URI - pubkey must be 64 hex characters');
  }

  const pubkey = pubkeyPart;
  const relays: string[] = [];
  let secret: string | undefined = undefined;

  // Parse query parameters
  if (queryString) {
    const params = new URLSearchParams(queryString);

    // Get all relay parameters (can be multiple)
    params.getAll('relay').forEach(relay => {
      if (relay) {
        relays.push(decodeURIComponent(relay));
      }
    });

    // Get secret parameter (optional per NIP-46 spec)
    const secretParam = params.get('secret');
    if (secretParam) {
      secret = decodeURIComponent(secretParam);
    }
  } else {
    throw new Error('Invalid bunker:// URI - query parameters are required');
  }

  if (relays.length === 0) {
    throw new Error('Invalid bunker:// URI - at least one relay URL is required');
  }

  return {
    pubkey,
    relays,
    secret,
  };
}

// NIP46Connection is now exported from nip46-storage.ts to avoid circular dependency

export interface NIP46Request {
  id: string;
  method: string;
  params: any[];
}

export interface NIP46Response {
  id: string;
  result?: any;
  error?: {
    code: number;
    message: string;
  };
}

/** `unproven`: an answer came without the secret of the link, and the link stays open. `expired`: the link is closed. */
export type PairingNotice = 'unproven' | 'expired';

export class NIP46Client {
  // Debug logging - only active when localStorage flag is set
  // Enable with: localStorage.setItem('nip46_debug', 'true')
  private static DEBUG = typeof window !== 'undefined' && localStorage.getItem('nip46_debug') === 'true';
  private debugLog(...args: any[]) {
    if (NIP46Client.DEBUG) console.log(...args);
  }

  // iOS Safari kills WebSocket connections after ~30 seconds when backgrounded
  // Use shorter threshold for iOS to detect stale connections faster
  private static readonly IOS_STALE_THRESHOLD_MS = 15000; // 15 seconds
  private static readonly DEFAULT_STALE_THRESHOLD_MS = 60000; // 60 seconds

  private connection: NIP46Connection | null = null;
  private pendingRequests: Map<string, { method: string; resolve: (value: any) => void; reject: (error: Error) => void; startTime?: number; statusInterval?: NodeJS.Timeout; timeout?: NodeJS.Timeout }> = new Map();
  private relayClient: NostrClient | null = null;
  private relaySubscription: (() => void) | null = null;
  private signerRelays: SignerRelays | null = null; // The sockets and subscriptions of the current connection
  private pairingEndsAt = 0; // While there is no signer key: until when the link may be answered
  private pairingTimer: ReturnType<typeof setTimeout> | null = null;
  private onConnectionCallback: ((pubkey: string) => void) | null = null;
  private onPairingNoticeCallback: ((notice: PairingNotice) => void) | null = null;
  private eventCounter: number = 0; // Track total events received
  private lastEventTime: number = 0; // Track when last event was received
  private lastRequestTime: Map<string, number> = new Map(); // Track last request time per method for rate limiting
  // Adaptive rate limiting: tracks actual signer response times
  private avgResponseTimeMs: number = 2000; // Start conservative
  private readonly MIN_RATE_LIMIT_MS = 500;  // Floor for fast signers (e.g., Primal with Full trust)
  private readonly MAX_RATE_LIMIT_MS = 2000; // Cap for slow signers
  private rateLimitedRelays: Map<string, { until: number; backoffMs: number }> = new Map(); // Track rate-limited relays with backoff
  private readonly RATE_LIMIT_BACKOFF_BASE_MS = 60000; // Start with 1 minute backoff
  private readonly RATE_LIMIT_BACKOFF_MAX_MS = 600000; // Max 10 minutes backoff
  private pendingRequestCleanupInterval: NodeJS.Timeout | null = null; // Periodic cleanup for orphaned requests

  /**
   * Connect to a NIP-46 signer
   * @param signerUrl - WebSocket URL of the signer, relay URL, or bunker:// URI
   * @param token - Connection token (nsecBunker token or secret)
   * @param connectImmediately - Whether to connect immediately (default: false, wait for signer to initiate)
   * @param signerPubkey - Optional signer pubkey (for bunker:// connections, extracted from URI)
   * @param relays - Every relay the signer listens on, `signerUrl` first (default: `signerUrl` alone)
   */
  async connect(signerUrl: string, token: string, connectImmediately: boolean = false, signerPubkey?: string, signerAppPubkey?: string, relays?: string[]): Promise<void> {
    if (this.connection && this.connection.connected) {
      await this.disconnect();
    }

    this.eventCounter = 0;
    this.endPairing();

    // Detect URI scheme: bunker:// vs nostrconnect:// vs direct URL
    if (signerUrl.startsWith('bunker://')) {
      this.debugLog('🔌 NIP-46: Detected bunker:// URI, parsing for nsecbunker connection');
      return this.connectBunker(signerUrl);
    } else if (signerUrl.startsWith('nostrconnect://')) {
      this.debugLog('🔌 NIP-46: Detected nostrconnect:// URI, using relay-based connection');
      // Extract relay URL from nostrconnect:// URI if needed
      // For now, assume signerUrl is already the relay URL
      // Pass signerPubkey if provided (for restoring saved connections)
      return this.connectNostrConnect(signerUrl, token, signerPubkey, signerAppPubkey);
    } else {
      // Direct URL connection (existing logic)
      return this.connectDirect(signerUrl, token, connectImmediately, signerPubkey, signerAppPubkey, relays);
    }
  }

  /** The account of a restored sign-in. The signer must name this one and no other. */
  private expectedAccount: string | undefined;

  /**
   * Connect again from a saved connection: same signer key, same account, no new pairing.
   * `account` is the one that is signed in, for a connection that was saved without it.
   */
  async restore(saved: NIP46Connection, account: string | null | undefined = saved.pubkey): Promise<void> {
    if (!saved.signerUrl.startsWith('bunker://') && !saved.signerAppPubkey && !saved.pubkey) {
      throw new Error('The saved sign-in does not name its signer. Please sign in again.');
    }
    this.expectedAccount = account || saved.pubkey || undefined;
    await this.connect(saved.signerUrl, saved.token, false, saved.pubkey, saved.signerAppPubkey, saved.relays);
    // Kept when a bunker:// handshake of this load failed too: its link still names the same key.
    if (this.connection && saved.proven) this.connection.proven = true;
  }

  /**
   * After a restore: the saved connection gets a new 7 days when its signer answers for this
   * account. A bunker:// signer just did. Any other restore opened the relay and asked nobody,
   * so ask now. The page does not wait for it: a signer app on a phone may sleep.
   */
  async renewIfAnswered(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    if (!connection.signerUrl.startsWith('bunker://')) {
      if (!this.signerRelays?.alive) return;
      const account = await this.sendRequest('get_public_key', []).then(accountKey).catch(() => null);
      if (account !== connection.pubkey) return;
    }
    renewNIP46Connection(connection);
  }

  /** A signature of this account also says that its signer is in use: one that slept at the page load answers only now. */
  private inUse(event: Event): Event {
    if (this.connection && event.pubkey === this.connection.pubkey && verifyEvent(event)) renewNIP46Connection(this.connection);
    return event;
  }

  /** Open a pairing for `token`, until the signer returns it or the time is up. */
  private startPairing(token: string): void {
    if (!token) throw new Error('This connection link has no secret, so the signer cannot be recognised. Make a new link.');
    this.pairingEndsAt = Date.now() + PAIRING_LIMIT_MS;
    this.pairingTimer = setTimeout(() => {
      const notify = this.onPairingNoticeCallback;
      void this.disconnect().finally(() => notify?.('expired'));
    }, PAIRING_LIMIT_MS);
  }

  private endPairing(): void {
    this.pairingEndsAt = 0;
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    this.pairingTimer = null;
  }

  /** The signer named the account. Every way in comes through here. */
  private signedInAs(result: unknown): string {
    if (!this.connection) throw new Error('Not connected');
    const pubkey = accountKey(result);
    if (this.expectedAccount && pubkey !== this.expectedAccount) throw new SignerAccountError();
    this.connection.pubkey = pubkey;
    this.connection.connected = true;
    this.connection.connectedAt = Date.now();
    // The link names the signer's key. A nostrconnect:// pairing is proved in finishPairing only:
    // a saved connection must not prove itself by asking the key it was saved with.
    if (this.connection.signerUrl.startsWith('bunker://')) this.connection.proven = true;
    return pubkey;
  }

  /**
   * Get the actual relay URL from the connection
   * For bunker:// connections, use relayUrl if available, otherwise parse from signerUrl
   */
  private getRelayUrl(): string {
    if (!this.connection) {
      throw new Error('No connection configured');
    }
    
    // If relayUrl is stored separately (for bunker:// connections), use it
    const storedRelayUrl = (this.connection as any).relayUrl;
    if (storedRelayUrl) {
      // Validate it's a valid WebSocket URL
      if (storedRelayUrl.startsWith('wss://')) {
        return storedRelayUrl;
      }
      // If it's a bunker:// URI, we need to parse it (shouldn't happen, but handle it)
      if (storedRelayUrl.startsWith('bunker://')) {
        console.warn('⚠️ NIP-46: relayUrl field contains bunker:// URI, parsing...');
        // Fall through to parsing logic below
      } else {
        console.error('❌ NIP-46: Invalid relayUrl format:', storedRelayUrl);
        throw new Error(`Invalid relayUrl format: ${storedRelayUrl}. Expected wss:// URL.`);
      }
    }
    
    // If signerUrl is a bunker:// URI, parse it to get the relay URL
    if (this.connection.signerUrl?.startsWith('bunker://')) {
      try {
        const bunkerInfo = parseBunkerUri(this.connection.signerUrl);
        const relayUrl = bunkerInfo.relays[0];
        if (relayUrl && relayUrl.startsWith('wss://')) {
          // Store it for future use
          (this.connection as any).relayUrl = relayUrl;
          this.debugLog('✅ NIP-46: Parsed and stored relay URL from bunker:// URI:', relayUrl);
          return relayUrl;
        }
        throw new Error('No valid relay URL found in bunker:// URI');
      } catch (err) {
        console.error('❌ NIP-46: Failed to parse bunker:// URI to get relay URL:', err);
        throw new Error(`Failed to get relay URL from bunker:// URI: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    
    // Otherwise, assume signerUrl is the relay URL (for non-bunker connections)
    // But validate it's a valid WebSocket URL
    if (this.connection.signerUrl && this.connection.signerUrl.startsWith('wss://')) {
      return this.connection.signerUrl;
    }

    // If signerUrl is a nostrconnect:// URI, extract relay from query params
    // Primal and other NIP-46 signers use: nostrconnect://<pubkey>?relay=wss://...
    if (this.connection.signerUrl?.startsWith('nostrconnect://')) {
      try {
        const url = new URL(this.connection.signerUrl.replace('nostrconnect://', 'http://'));
        const relayParam = url.searchParams.get('relay');
        if (relayParam) {
          const relayUrl = decodeURIComponent(relayParam);
          if (relayUrl.startsWith('wss://')) {
            // Store it for future use so we don't re-parse every time
            (this.connection as any).relayUrl = relayUrl;
            return relayUrl;
          }
        }
      } catch (err) {
        console.error('❌ NIP-46: Failed to parse nostrconnect:// URI to get relay URL:', err);
      }
      throw new Error(`Failed to extract relay URL from nostrconnect:// URI`);
    }

    // Last resort: if signerUrl is a bunker:// URI but we got here, something went wrong
    if (this.connection.signerUrl?.startsWith('bunker://')) {
      // Try one more time to parse it
      try {
        const bunkerInfo = parseBunkerUri(this.connection.signerUrl);
        const relayUrl = bunkerInfo.relays[0];
        if (relayUrl && relayUrl.startsWith('wss://')) {
          // Store it for future use
          (this.connection as any).relayUrl = relayUrl;
          this.debugLog('✅ NIP-46: Last resort - parsed and stored relay URL from bunker:// URI:', relayUrl);
          return relayUrl;
        }
      } catch (err) {
        console.error('❌ NIP-46: Failed to parse bunker:// URI as last resort:', err);
      }
      throw new Error(`Failed to extract relay URL from bunker:// URI: ${this.connection.signerUrl}`);
    }

    throw new Error(`Invalid relay URL: ${this.connection.signerUrl}. Expected wss://, nostrconnect://, or bunker:// URI.`);
  }

  /**
   * Connect using bunker:// URI (relay-based for mobile signers like Aegis)
   */
  private async connectBunker(bunkerUri: string): Promise<void> {
    // The app keys are encrypted at rest; load them before anything reads one
    // (lib/nostr/nip46-app-keys.ts: "not loaded" must never become a new key).
    await ensureAppKeysLoaded();
    // Clear rate limits for fresh connection attempt
    this.lastRequestTime.clear();
    this.debugLog('🔄 NIP-46: Cleared rate limits for fresh bunker connection');

    try {
      const bunkerInfo = parseBunkerUri(bunkerUri);
      this.debugLog('🔌 NIP-46: Parsed bunker:// URI:', {
        pubkey: bunkerInfo.pubkey.slice(0, 16) + '...',
        relayCount: bunkerInfo.relays.length,
        relays: bunkerInfo.relays,
        hasSecret: !!bunkerInfo.secret,
      });

      // Amber embeds multiple relays in its bunker:// URIs. Use ALL of them
      // for subscribe/publish so that if one relay is blocked (e.g. Firefox
      // blocks relay.primal.net) the connection still succeeds via another.
      const allBunkerRelays = bunkerInfo.relays;
      const primaryRelayUrl = allBunkerRelays[0];

      // Store connection info
      // Note: bunkerInfo.pubkey is the signer app's pubkey, not the user's Nostr account pubkey
      // We'll get the user's pubkey later via get_public_key request
      this.connection = {
        signerUrl: bunkerUri, // Store original bunker:// URI for restoration
        token: bunkerInfo.secret || '', // Use empty string if no secret provided
        pubkey: '', // Will be fetched via get_public_key
        connected: false,
        signerAppPubkey: bunkerInfo.pubkey, // Store signer app pubkey separately for targeting messages
        relayUrl: primaryRelayUrl, // Store primary relay URL for getRelayUrl()
        relays: allBunkerRelays, // Store ALL relays for subscribe/publish
      } as any;

      // Warn about secretless bunker URIs (Aegis-style) — these require
      // manual approval in the signer app and are slower to connect.
      if (!bunkerInfo.secret) {
        console.warn('⚠️ NIP-46: Bunker URI has no secret= parameter. The signer will need to manually approve the connection request.');
      }

      // Use relay-based connection (not direct WebSocket) for mobile signers
      this.debugLog('🔌 NIP-46: Connecting via relay for mobile signer:', allBunkerRelays);
      this.debugLog('🔌 NIP-46: Signer app pubkey:', bunkerInfo.pubkey.slice(0, 16) + '...');

      // Connects ALL bunker relays in parallel, subscribes on each, and succeeds if ANY opens.
      await this.startRelayConnection(primaryRelayUrl);

      // Log the app pubkey we're using so user can compare with signer
      const currentAppKeyPair = getOrCreateAppKeyPair();
      this.debugLog('🔑 NIP-46: Our app pubkey:', currentAppKeyPair.publicKey);

      // Track events received after this point
      const eventsBeforeConnect = this.eventCounter;

      // For bunker:// URIs, the CLIENT should initiate by sending a 'connect' request
      this.debugLog('📤 NIP-46: Sending connect request to signer (bunker:// flow)...');
      try {
        const appKeyPair = getOrCreateAppKeyPair();
        const appPubkey = appKeyPair.publicKey;

        const permissions = 'sign_event:22242,sign_event:1,sign_event:7,get_public_key';
        const connectParams = bunkerInfo.secret
          ? [appPubkey, bunkerInfo.secret, permissions]
          : [appPubkey, '', permissions];

        this.debugLog('📤 NIP-46: Connect params:', {
          appPubkey: appPubkey.slice(0, 16) + '...',
          hasSecret: !!bunkerInfo.secret,
          signerPubkey: bunkerInfo.pubkey.slice(0, 16) + '...',
          relays: allBunkerRelays,
        });

        // For secretless bunker URIs, use a shorter fail-fast timeout (25s)
        // since the signer must manually approve — if it doesn't respond
        // quickly, something is wrong.
        const connectTimeout = bunkerInfo.secret ? undefined : 25000;
        const connectPromise = this.sendRequest('connect', connectParams);

        let response: any;
        if (connectTimeout) {
          response = await Promise.race([
            connectPromise,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error(
                `Bunker connection timed out after ${connectTimeout / 1000}s. ` +
                `This bunker URI has no secret= parameter — the signer app must manually approve. ` +
                `Check your signer for a pending connection request.`
              )), connectTimeout)
            ),
          ]);
        } else {
          response = await connectPromise;
        }
        this.debugLog('✅ NIP-46: Connect request acknowledged by signer:', response);

        // Mark as connected after successful connect
        if (this.connection) {
          this.connection.connected = true;
          this.connection.connectedAt = Date.now();
        }

        // After connect succeeds, immediately fetch the user's pubkey
        this.debugLog('📤 NIP-46: Now requesting user pubkey via get_public_key...');
        try {
          this.signedInAs(await this.sendRequest('get_public_key', []));
        } catch (pubkeyError) {
          if (pubkeyError instanceof WrongSignerError) throw pubkeyError;
          console.warn('⚠️ NIP-46: Failed to get pubkey after connect:', pubkeyError);
        }
      } catch (connectError) {
        if (connectError instanceof WrongSignerError) throw connectError;
        console.warn('⚠️ NIP-46: Connect request failed or timed out:', connectError);

        const eventsAfterConnect = this.eventCounter;
        const eventsReceived = eventsAfterConnect - eventsBeforeConnect;
        const postConnectRelays = this.relayClient?.getConnectedRelays?.() || [];
        this.debugLog('📊 NIP-46: Post-connect diagnostics:', {
          eventsReceivedDuringConnect: eventsReceived,
          relaysStillConnected: postConnectRelays,
          lastEventTime: this.lastEventTime > 0 ? `${Math.floor((Date.now() - this.lastEventTime) / 1000)}s ago` : 'never',
        });

        if (postConnectRelays.length === 0) {
          console.warn('⚠️ NIP-46: All bunker relays disconnected during connect request!');
        }

        // Don't throw - the signer might still respond to get_public_key
      }
    } catch (error) {
      if (error instanceof WrongSignerError) {
        await this.disconnect().catch(() => {}); // Nothing may use this client
        throw error;
      }
      console.error('❌ NIP-46: Failed to parse bunker:// URI:', error);
      throw new Error(`Failed to parse bunker:// URI: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Connect using nostrconnect:// URI (relay-based)
   */
  private async connectNostrConnect(nostrConnectUri: string, token: string, savedPubkey?: string, savedSignerAppPubkey?: string): Promise<void> {
    // For nostrconnect://, we need to extract the relay URL
    // The URI format is: nostrconnect://<pubkey>?relay=<relay_url>&secret=<secret>
    // For now, we'll use the existing relay-based connection logic
    // The signerUrl parameter should already be the relay URL
    this.connection = {
      signerUrl: nostrConnectUri, // Will be parsed in startRelayConnection if needed
      token,
      pubkey: savedPubkey, // Include saved pubkey if provided (for restoring connections)
      // CRITICAL: Don't set connected=true immediately - wait for relay to actually connect
      // The authenticate() method will verify the connection is still active
      connected: false, // Will be set to true after relay connects and we verify it's active
      connectedAt: undefined, // Will be set after successful authentication
      // The signer's own key from the saved session (requests are sealed to it). A session
      // saved without one was always addressed by the account's key.
      signerAppPubkey: savedSignerAppPubkey || savedPubkey,
    };
    if (!this.connection.signerAppPubkey) this.startPairing(token);

    if (savedPubkey) {
      this.debugLog('✅ NIP-46: Restoring connection with saved user pubkey:', savedPubkey.slice(0, 16) + '...');
      this.debugLog('ℹ️ NIP-46: Connection will be verified after relay connects');
    }

    // Extract relay URL from URI if it's a full nostrconnect:// URI
    let relayUrl = nostrConnectUri;
    if (nostrConnectUri.startsWith('nostrconnect://')) {
      try {
        const url = new URL(nostrConnectUri.replace('nostrconnect://', 'http://'));
        const relayParam = url.searchParams.get('relay');
        if (relayParam) {
          relayUrl = decodeURIComponent(relayParam);
        }
      } catch (err) {
        console.warn('⚠️ NIP-46: Failed to parse nostrconnect:// URI, using as-is:', err);
      }
    }

    // Store the extracted relay URL on the connection so getRelayUrl() can find it
    // Without this, getRelayUrl() can't resolve nostrconnect:// URIs and all
    // downstream relay checks (isConnected, ensureSubscription, sendRequest) fail
    if (relayUrl.startsWith('wss://') && this.connection) {
      (this.connection as any).relayUrl = relayUrl;
    }

    return this.startRelayConnection(relayUrl);
  }

  /**
   * Connect using direct URL (existing logic)
   */
  private async connectDirect(signerUrl: string, token: string, connectImmediately: boolean, signerPubkey?: string, signerAppPubkey?: string, relays?: string[]): Promise<void> {
    this.connection = {
      signerUrl,
      token,
      pubkey: signerPubkey,
      connected: false,
      relays,
      signerAppPubkey: signerAppPubkey || signerPubkey, // As in connectNostrConnect
    };
    if (!this.connection.signerAppPubkey) this.startPairing(token);

    // If connectImmediately is true, treat this as a relay-based connection
    // (client-initiated nostrconnect:// flow)
    if (connectImmediately && signerUrl.startsWith('wss://')) {
      // Start listening for connection events on the relay
      return this.startRelayConnection(signerUrl);
    }

    return Promise.resolve();
  }

  /**
   * Start listening for NIP-46 connection events on a relay
   * @param relayUrl - Relay URL to listen on
   */
  private async startRelayConnection(relayUrl: string): Promise<void> {
    if (!this.connection) {
      throw new Error('No connection configured');
    }
    await ensureAppKeysLoaded();
    
    // CRITICAL: Ensure we're using a valid WebSocket URL, not a bunker:// URI
    // If relayUrl is a bunker:// URI, extract the actual relay URL
    if (relayUrl.startsWith('bunker://')) {
      console.warn('⚠️ NIP-46: startRelayConnection received bunker:// URI, extracting relay URL...');
      relayUrl = this.getRelayUrl(); // This will parse and return the actual wss:// URL
    }
    
    // Validate it's a valid WebSocket URL
    if (!relayUrl.startsWith('wss://')) {
      throw new Error(`Invalid relay URL passed to startRelayConnection: ${relayUrl}. Expected wss:// URL.`);
    }

    // Clean up any existing relay subscription first
    if (this.relaySubscription) {
      this.debugLog('🧹 NIP-46: Cleaning up existing relay subscription');
      try {
        this.relaySubscription();
        this.relaySubscription = null;
      } catch (err) {
        console.warn('Failed to cleanup existing subscription:', err);
      }
    }

    // Clean up existing relay client if any
    if (this.relayClient) {
      this.debugLog('🧹 NIP-46: Disconnecting existing relay client');
      try {
        await this.relayClient.disconnect();
      } catch (err) {
        console.warn('Failed to disconnect existing relay client:', err);
      }
    }

    const client = new NostrClient([relayUrl]);
    this.relayClient = client;

    // Get the app's persistent key pair (encrypted at rest, loaded above). The old
    // fallback to a plain private key in sessionStorage is gone: nothing writes one now.
    let connectionInfo: any = null;
    let appPubkey: string;
    let appPrivateKey: string;
    
    if (typeof window !== 'undefined') {
      const keyPair = getOrCreateAppKeyPair();
      appPubkey = keyPair.publicKey;
      appPrivateKey = keyPair.privateKey;
      connectionInfo = {
        publicKey: appPubkey,
        privateKey: appPrivateKey,
      };
      this.debugLog('✅ NIP-46: Using persistent app key pair for connection');
    } else {
      throw new Error('Cannot access localStorage on server');
    }
    
    if (!connectionInfo || !appPubkey || !appPrivateKey) {
      throw new Error('No valid app key pair found');
    }

    // Every signer tags its answers with this app's key, so nothing else is asked for.
    const filters = [{ kinds: [24133], '#p': [appPubkey] }];
    const subscribeTo = (relay: string) => client.subscribe({
      relays: [relay],
      filters,
      onEvent: (event: Event) => this.handleSignerEvent(event, { publicKey: appPubkey, privateKey: appPrivateKey }),
      onError: (error) => {
        console.error('❌ NIP-46: Relay subscription error:', relay, error);
      },
    });

    const signerRelays = new SignerRelays(client, this.connection.relays?.length ? this.connection.relays : [relayUrl], subscribeTo);
    this.signerRelays = signerRelays;
    this.relaySubscription = () => signerRelays.close();
    await signerRelays.listenOnAny();
    if (!signerRelays.alive) {
      console.error('❌ NIP-46: Failed to connect to any relay of the signer:', signerRelays.urls);
      throw new Error(`Failed to connect to relay ${signerRelays.urls.join(', ')}. It may be offline or unreachable. Try regenerating your bunker:// URI in your signer app (Aegis/Amber) with a different relay like wss://nos.lol or wss://relay.damus.io`);
    }

    this.debugLog('✅ NIP-46: Listening for the signer on:', signerRelays.urls);

    // Start periodic cleanup for orphaned pending requests
    this.startPendingRequestCleanup();

    // For bunker:// URIs (Aegis, nsecbunker), the connect request is sent in connectBunker()
    // For nostrconnect:// URIs, wait for the signer to initiate the connection
    if (this.connection.signerAppPubkey && !this.connection.pubkey) {
      this.debugLog('🔑 NIP-46: Bunker connection - subscription ready, connect request will be sent by connectBunker()');
    } else if (!this.connection.pubkey) {
      this.debugLog('⏳ NIP-46: Waiting for signer to initiate connection (nostrconnect:// flow)...');
    }
  }

  /** A request, sealed for the signer's key and tagged with it. */
  private createNIP46RequestEvent(request: NIP46Request, signerPubkey: string, appPrivateKey: string): Event {
    const secretKey = hexToBytes(appPrivateKey);
    const template: EventTemplate = {
      kind: 24133,
      tags: [['p', signerPubkey]],
      content: nip44.encrypt(JSON.stringify(request), nip44.getConversationKey(secretKey, signerPubkey)),
      created_at: Math.floor(Date.now() / 1000),
    };
    return finalizeEvent(template, secretKey);
  }

  /**
   * One event from a relay of the signer. `readSignerEvent` decides whether it counts; every
   * answer comes once per relay, and the second copy finds nothing left to settle.
   */
  private handleSignerEvent(event: Event, app: { publicKey: string; privateKey: string }): void {
    if (!this.connection) return;
    const read = readSignerEvent(event, {
      app,
      signer: this.connection.signerAppPubkey,
      secret: this.connection.token,
      pairingEndsAt: this.pairingEndsAt,
    });
    this.debugLog('📨 NIP-46: Event from relay:', event.id.slice(0, 16), read.is);
    if (read.is === 'ignored') return;

    if (read.is !== 'other-key') {
      this.eventCounter++;
      this.lastEventTime = Date.now();
      if (typeof window !== 'undefined') (window as any).__NIP46_EVENT_COUNT__ = this.eventCounter;
    }

    if (read.is === 'unproven') {
      console.warn('⚠️ NIP-46: A signer answered without the secret of this link. The link stays open.');
      this.onPairingNoticeCallback?.('unproven');
    } else if (read.is === 'paired') {
      void this.finishPairing(read.signer);
    } else if (read.is === 'answer') {
      this.settleRequest(read.message);
    } else if (read.message.id && this.pendingRequests.get(read.message.id)?.method === 'connect') {
      // The request is sealed for the key of the bunker:// link, so whoever knows its id holds that
      // key and answers with another one. Say so now; the sign-in would only run into its time limit.
      this.settleRequest({ id: read.message.id, error: new SignerKeyError() });
    }
  }

  /** The link is answered: from here on only this key is the signer. Ask it which account it holds. */
  private async finishPairing(signer: string): Promise<void> {
    const connection = this.connection!;
    this.endPairing();
    connection.signerAppPubkey = signer;
    connection.connected = true;
    try {
      const account = await this.sendRequest('get_public_key', []);
      if (this.connection !== connection) return; // Closed, or another sign-in took its place
      const pubkey = this.signedInAs(account);
      connection.proven = true;
      saveNIP46Connection(connection);
      const callback = this.onConnectionCallback;
      this.onConnectionCallback = null;
      callback?.(pubkey);
    } catch (err) {
      console.error('❌ NIP-46: Failed to get public key after connect:', err);
    }
  }

  /** Settle the request that this answer names. An answer to no open request changes nothing. */
  private settleRequest({ id, result, error }: SignerMessage): void {
    const pending = id ? this.pendingRequests.get(id) : undefined;
    if (!id || !pending) return;
    this.pendingRequests.delete(id);
    clearInterval(pending.statusInterval);
    clearTimeout(pending.timeout);

    // Adaptive rate limiting: update average response time
    if (pending.startTime) {
      this.avgResponseTimeMs = Math.max(
        this.MIN_RATE_LIMIT_MS,
        Math.min(this.MAX_RATE_LIMIT_MS, (this.avgResponseTimeMs + Date.now() - pending.startTime) / 2)
      );
    }

    if (error instanceof SignerKeyError) return pending.reject(error);
    if (error) {
      const { message, code } = typeof error === 'object' ? (error as { message?: string; code?: number }) : { message: String(error), code: undefined };
      // Amber says this when the connection is approved already: a success.
      if (pending.method === 'connect' && String(message).toLowerCase().includes('already connected')) return pending.resolve('ack');
      console.error('❌ NIP-46: Error in response:', error);
      return pending.reject(new Error(`NIP-46 error: ${message || JSON.stringify(error)} (code: ${code || 'unknown'})`));
    }
    if (result === undefined) return pending.reject(new Error('Response result is undefined - no signature received from signer'));
    pending.resolve(result);
  }

  /**
   * Set callback for when connection is established
   */
  setOnConnection(callback: (pubkey: string) => void): void {
    this.onConnectionCallback = callback;
  }

  /** Told when an open pairing needs the user's attention: see `PairingNotice`. */
  setOnPairingNotice(callback: (notice: PairingNotice) => void): void {
    this.onPairingNoticeCallback = callback;
  }

  /**
   * Get the time of the last received event
   * Used by visibility change handlers to check connection staleness
   */
  getLastEventTime(): number {
    return this.lastEventTime;
  }

  /**
   * Check if the connection is stale and reconnect if needed
   * Called proactively when the app returns from background (visibility change)
   * @param isIOS - Whether the device is iOS (uses shorter threshold)
   * @returns true if reconnection was performed
   */
  async checkAndReconnectIfNeeded(_isIOS: boolean = false): Promise<boolean> {
    try {
      // A link that is closed stays closed.
      if (!this.connection?.signerAppPubkey && !this.pairingEndsAt) return false;
      const relayUrl = this.getRelayUrl();
      if (!relayUrl || !relayUrl.startsWith('wss://')) return false;

      // Check actual WebSocket state (getConnectedRelays now filters by relay.connected)
      if (this.signerRelays?.alive) {
        // WebSocket is alive — no reconnection needed
        return false;
      }

      // WebSocket is dead — full reconnect required (relay + subscription)
      this.debugLog('🔄 NIP-46: Relay WebSocket dead on visibility change, reconnecting');
      await this.startRelayConnection(relayUrl);
      this.lastEventTime = Date.now();
      this.debugLog('✅ NIP-46: Proactive reconnection successful');
      return true;
    } catch (err) {
      console.error('❌ NIP-46: Proactive reconnection failed:', err);
    }

    return false;
  }

  /**
   * Send a request to the signer
   */
  private async sendRequest(method: string, params: any[]): Promise<any> {
    if (!this.relayClient || !this.connection) {
      throw new Error('Not connected to a signer. Please try connecting again.');
    }
    if (!this.connection.signerAppPubkey) {
      throw new Error('The signer has not answered the connection link yet.');
    }
    return this.sendRelayRequest(method, params, this.connection.signerAppPubkey);
  }

  /**
   * Check if an error is a rate limit error
   */
  private isRateLimitError(error: string | Error): boolean {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const lowerMessage = errorMessage.toLowerCase();
    return (
      lowerMessage.includes('429') ||
      lowerMessage.includes('rate limit') ||
      lowerMessage.includes('rate-limit') ||
      lowerMessage.includes('too many requests') ||
      lowerMessage.includes('quota exceeded') ||
      lowerMessage.includes('throttled') ||
      lowerMessage.includes('slow down')
    );
  }

  /**
   * Send a request via relay (for relay-based NIP-46 connections)
   */
  private async sendRelayRequest(method: string, params: any[], signerPubkey: string): Promise<any> {
    if (!this.relayClient || !this.connection) {
      throw new Error('Relay client not initialized');
    }
    await ensureAppKeysLoaded();

    // Get the app's persistent key pair (encrypted at rest, loaded above).
    let connectionInfo: any = null;
    let appPubkey: string;
    
    if (typeof window !== 'undefined') {
      const keyPair = getOrCreateAppKeyPair();
      appPubkey = keyPair.publicKey;
      connectionInfo = {
        publicKey: appPubkey,
        privateKey: keyPair.privateKey,
      };
    } else {
      throw new Error('Cannot access localStorage on server');
    }
    
    if (!connectionInfo || !appPubkey) {
      throw new Error('No valid app key pair found');
    }

    // Ensure relay is still connected - reconnect if needed (before creating Promise)
    try {
      const relayManager = (this.relayClient as any).relayManager;
      if (relayManager) {
        let relayUrl = this.getRelayUrl();
        // Debug: Log what we're checking
        this.debugLog('🔍 NIP-46: Checking relay connection status:', {
          relayUrl: relayUrl,
          signerUrl: this.connection.signerUrl,
          hasRelayUrlField: !!(this.connection as any).relayUrl,
          relayUrlField: (this.connection as any).relayUrl,
        });
        
        // CRITICAL: Double-check that relayUrl is valid - if getRelayUrl() somehow returned bunker://, fix it
        if (relayUrl.startsWith('bunker://')) {
          console.error('❌ NIP-46: getRelayUrl() returned bunker:// URI! This should never happen. Attempting to fix...');
          // Try to get relayUrl from connection object directly
          const storedRelayUrl = (this.connection as any).relayUrl;
          if (storedRelayUrl && storedRelayUrl.startsWith('wss://')) {
            relayUrl = storedRelayUrl;
            this.debugLog('✅ NIP-46: Fixed relayUrl from connection object:', relayUrl);
          } else {
            // Parse from signerUrl
            try {
              const bunkerInfo = parseBunkerUri(this.connection.signerUrl);
              relayUrl = bunkerInfo.relays[0];
              // Store it for future use
              (this.connection as any).relayUrl = relayUrl;
              this.debugLog('✅ NIP-46: Fixed relayUrl by parsing bunker:// URI:', relayUrl);
            } catch (parseErr) {
              throw new Error(`Failed to extract relay URL from bunker:// URI: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
            }
          }
        }
        
        // Final validation
        if (!relayUrl.startsWith('wss://')) {
          throw new Error(`Invalid relay URL: ${relayUrl}. Expected wss:// URL.`);
        }
        
        if (this.signerRelays?.alive) {
          // One relay is enough to go on, but a request may need the other: bring it back first.
          await this.signerRelays.listen();
        } else {
          this.debugLog('⚠️ NIP-46: Relay WebSocket is dead, reconnecting:', {
            relayUrl: relayUrl,
          });
          await this.startRelayConnection(relayUrl);
          // Update lastEventTime after successful reconnection
          this.lastEventTime = Date.now();
        }
      }
    } catch (reconnectErr) {
      console.error('❌ NIP-46: Failed to reconnect to relay:', reconnectErr);
      throw new Error('Failed to connect to relay. Please try again.');
    }

    // Create NIP-46 request event (kind 24133)
    const id = `${Date.now()}-${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const request: NIP46Request = {
      id,
      method,
      params,
    };

    this.debugLog('📤 NIP-46: Creating relay request:', {
      method,
      requestId: id,
      requestIdType: typeof id,
      requestIdLength: id.length,
      requestIdPreview: id.substring(0, 50) + '...',
      signerPubkey: signerPubkey.slice(0, 16) + '...',
      appPubkey: appPubkey.slice(0, 16) + '...',
      pendingRequestsCount: this.pendingRequests.size,
      fullRequest: JSON.stringify(request, null, 2),
      note: 'This ID will be used to match the response. Make sure response.id matches exactly.',
    });

    // Adaptive pacing: requests of one method go at least one window apart
    // (500–2000ms, from the signer's measured response time). A request that
    // comes too soon WAITS for its slot — it used to throw, which failed the
    // list publish of every heart tap and every Private-mode sync. The slot is
    // reserved before the wait, so callers that queue up go in order. `connect`
    // is never paced. See lib/nostr/nip46-pacing.ts.
    const currentRateLimit = Math.max(this.MIN_RATE_LIMIT_MS, Math.min(this.MAX_RATE_LIMIT_MS, this.avgResponseTimeMs));
    const { sendAt, waitMs } = paceRequest({
      method,
      now: Date.now(),
      last: this.lastRequestTime.get(method),
      limitMs: currentRateLimit,
    });
    this.lastRequestTime.set(method, sendAt);
    if (waitMs > 0) {
      this.debugLog(`⏳ NIP-46: ${method} waits ${waitMs}ms for its slot (adaptive limit ${currentRateLimit}ms)`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    // For relay-based requests, we need to wait for the response event
    // This is a simplified implementation - in production, you'd want to
    // properly handle the request/response cycle via relay events
    return new Promise((resolve, reject) => {
      const startTime = Date.now();
      const pendingRequest: { method: string; resolve: (value: any) => void; reject: (error: Error) => void; startTime?: number; statusInterval?: NodeJS.Timeout; timeout?: NodeJS.Timeout } = { 
        method,
        resolve, 
        reject,
        startTime,
      };
      this.pendingRequests.set(id, pendingRequest);

      this.debugLog('⏳ NIP-46: Waiting for response to request:', {
        requestId: id,
        method,
        totalPendingRequests: this.pendingRequests.size,
        eventsReceivedSoFar: this.eventCounter,
        lastEventReceived: this.lastEventTime > 0 ? `${Math.floor((Date.now() - this.lastEventTime) / 1000)}s ago` : 'never',
      });

      // Set up periodic status logging while waiting
      const statusInterval = setInterval(() => {
        const elapsed = Date.now() - startTime;
        if (elapsed > 10000 && elapsed % 30000 < 1000) { // Log every 30 seconds after 10 seconds
          this.debugLog('⏳ NIP-46: Still waiting for response...', {
            requestId: id,
            method,
            elapsedSeconds: Math.floor(elapsed / 1000),
            eventsReceivedTotal: this.eventCounter,
            lastEventReceived: this.lastEventTime > 0 ? `${Math.floor((Date.now() - this.lastEventTime) / 1000)}s ago` : 'never',
            pendingRequestsCount: this.pendingRequests.size,
            subscriptionActive: !!this.relaySubscription,
            relayUrl: this.connection?.signerUrl,
            warning: this.eventCounter === 0 
              ? '⚠️ No events received at all - subscription might not be working'
              : this.lastEventTime > 0 && Date.now() - this.lastEventTime > 60000
              ? '⚠️ No events received in last 60s - relay might be disconnected'
              : undefined,
          });
        }
      }, 1000);
      
      // Store interval and timeout for cleanup
      pendingRequest.statusInterval = statusInterval;

      // Timeout after 120 seconds for relay requests (Amber can be slow to respond, especially on mobile)
      // Relay-based communication can be slower
      const timeout = setTimeout(() => {
        clearInterval(statusInterval);
        if (this.pendingRequests.has(id)) {
          const timeSinceLastEvent = this.lastEventTime > 0 ? Math.floor((Date.now() - this.lastEventTime) / 1000) : -1;
          const hasRecentEvents = timeSinceLastEvent >= 0 && timeSinceLastEvent < 60;
          
          console.error('❌ NIP-46: Request timeout:', {
            requestId: id,
            method,
            timeoutMs: 120000, // 120 seconds - Amber can take time to respond, especially on mobile
            pendingRequestsCount: this.pendingRequests.size,
            allPendingIds: Array.from(this.pendingRequests.keys()),
            eventsReceivedTotal: this.eventCounter,
            lastEventReceived: timeSinceLastEvent >= 0 ? `${timeSinceLastEvent}s ago` : 'never',
            subscriptionActive: !!this.relaySubscription,
            connectionState: {
              hasConnection: !!this.connection,
              connected: this.connection?.connected,
              hasPubkey: !!this.connection?.pubkey,
              pubkeyPreview: this.connection?.pubkey?.slice(0, 16) + '...',
              relays: this.signerRelays?.urls, // not signerUrl: a bunker:// URI carries its secret
            },
          });
          
          // Provide specific troubleshooting based on the situation
          let troubleshootingTips = '';
          if (!hasRecentEvents && this.eventCounter === 0) {
            troubleshootingTips = '\n\n🔍 TROUBLESHOOTING:\n' +
              '  • No events received at all - relay subscription might not be working\n' +
              '  • Check if Amber is connected to the same relays\n' +
              '  • Verify relay connectivity (wss://relay.damus.io, etc.)';
          } else if (!hasRecentEvents) {
            troubleshootingTips = '\n\n🔍 TROUBLESHOOTING:\n' +
              '  • No events received in the last 60+ seconds - relay might be disconnected\n' +
              '  • Amber might not be connected to any of the relays we published to\n' +
              '  • Check Amber\'s relay connection status in the app';
          } else if (method === 'sign_event') {
            troubleshootingTips = '\n\n🔍 TROUBLESHOOTING:\n' +
              '  • Check your phone - did Amber show a notification/prompt?\n' +
              '  • If no prompt: Amber might not be subscribed to events from your app\n' +
              '  • If prompt appeared but timed out: Amber might be waiting for approval\n' +
              '  • Check Amber\'s "Recent Requests" or activity log\n' +
              '  • Verify Amber is connected to at least one of these relays:\n' +
              '    - wss://relay.damus.io\n' +
              '    - wss://nostr.oxtr.dev\n' +
              '    - wss://theforest.nostr1.com\n' +
              '    - wss://relay.primal.net\n' +
              '  • If it keeps failing, sign in again with a new connection link';
          }
          
          this.pendingRequests.delete(id);
          // Over one relay, an answer that is too large for it looks like silence from here.
          const requestBytes = new TextEncoder().encode(JSON.stringify(request)).length;
          const answerRefused = this.signerRelays?.urls.length === 1 && replyOutgrowsRequest(requestBytes);
          reject(new SignerRequestError(
            answerRefused ? 'too-large' : 'no-answer',
            `Request timeout: ${method} - No response received from signer after 120 seconds.${troubleshootingTips}\n\n` +
            `Request ID: ${id}\n` +
            `Events received: ${this.eventCounter} total, last event ${timeSinceLastEvent >= 0 ? timeSinceLastEvent + 's ago' : 'never'}\n` +
            `Subscription active: ${!!this.relaySubscription}`
          ));
        }
      }, 120000); // 120 seconds - Amber can take time to respond, especially on mobile
      
      // Store timeout reference for cleanup if response arrives
      pendingRequest.timeout = timeout;

      const requestEvent = this.createNIP46RequestEvent(request, signerPubkey, connectionInfo.privateKey);

      this.debugLog('📤 NIP-46: Publishing request event:', {
        eventId: requestEvent.id.slice(0, 16) + '...',
        eventPubkey: requestEvent.pubkey.slice(0, 16) + '...',
        requestId: id,
        method,
        tags: requestEvent.tags,
        tagsDetail: requestEvent.tags.map(tag => ({
          type: tag[0],
          value: tag[1]?.slice(0, 16) + '...',
          fullTag: tag,
        })),
        contentPreview: requestEvent.content.substring(0, 100),
        fullContent: requestEvent.content,
        relays: this.getRelayUrls(),
      });
      
      // Publish the request event
      if (!this.connection) {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(new Error('Connection not initialized'));
        return;
      }

      // Check if relay client exists
      if (!this.relayClient) {
        console.error('❌ NIP-46: Relay client is null, cannot publish');
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(new Error('Relay client not connected. Please try connecting again.'));
        return;
      }

      // Double-check relay connection before publishing
      // Note: We can't use await here since we're in a Promise constructor
      // The connection check was already done before creating this Promise
      // If connection fails during publish, the retry logic will handle it
      
      // Publish with retry logic
      const attemptPublish = async (attempt: number = 1): Promise<void> => {
        // Ensure connection still exists
        if (!this.connection) {
          clearTimeout(timeout);
          clearInterval(statusInterval);
          this.pendingRequests.delete(id);
          reject(new Error('Connection lost during publish attempt'));
          return;
        }
        
        try {
          // Ensure connection still exists (TypeScript guard)
          if (!this.connection) {
            clearTimeout(timeout);
            clearInterval(statusInterval);
            this.pendingRequests.delete(id);
            reject(new Error('Connection lost during relay selection'));
            return;
          }
          
          // CRITICAL: Get the actual relay URL (not bunker:// URI)
          // For bunker:// connections, signerUrl is the bunker:// URI, not the relay URL
          // We need to use getRelayUrl() to get the actual wss:// URL
          let primaryRelay = this.getRelayUrl();
          
          // CRITICAL SAFETY CHECK: Ensure primaryRelay is never a bunker:// URI
          if (primaryRelay.startsWith('bunker://')) {
            console.error('❌ NIP-46: getRelayUrl() returned bunker:// URI! This should never happen. Attempting to fix...');
            // Try to get relayUrl from connection object directly
            const storedRelayUrl = (this.connection as any).relayUrl;
            if (storedRelayUrl && storedRelayUrl.startsWith('wss://')) {
              primaryRelay = storedRelayUrl;
              this.debugLog('✅ NIP-46: Fixed primaryRelay from connection object:', primaryRelay);
            } else {
              // Parse from signerUrl as last resort
              try {
                const bunkerInfo = parseBunkerUri(this.connection.signerUrl);
                primaryRelay = bunkerInfo.relays[0];
                this.debugLog('✅ NIP-46: Fixed primaryRelay by parsing bunker:// URI:', primaryRelay);
              } catch (parseErr) {
                throw new Error(`Failed to extract relay URL from bunker:// URI: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
              }
            }
          }
          
          // Final validation
          if (!primaryRelay.startsWith('wss://') && !primaryRelay.startsWith('ws://')) {
            throw new Error(`Invalid primaryRelay URL: ${primaryRelay}. Expected wss:// or ws:// URL.`);
          }
          
          // The signer listens on these relays and on no others, so a relay outside them
          // that takes the request proves nothing: do not add public backups here.
          const signerRelays = this.signerRelays?.urls ?? [primaryRelay];
          let publishRelays = signerRelays;

          // Remove duplicates
          publishRelays = Array.from(new Set(publishRelays));
          
          this.debugLog(`📤 NIP-46: Publishing request to relays (primary: ${primaryRelay}):`, {
            primaryRelay,
            totalRelays: publishRelays.length,
            relays: publishRelays,
            note: 'Primary relay is the one in the QR code - Amber will listen here',
          });
          
          // Filter out rate-limited relays and reorder to prioritize non-rate-limited ones
          const now = Date.now();
          publishRelays = publishRelays.filter(relay => {
            const rateLimitInfo = this.rateLimitedRelays.get(relay);
            if (!rateLimitInfo) return true;
            
            // Check if backoff period has expired
            if (now >= rateLimitInfo.until) {
              // Backoff expired, remove from rate-limited list
              this.rateLimitedRelays.delete(relay);
              this.debugLog(`✅ NIP-46: Rate limit backoff expired for ${relay}, re-enabling`);
              return true;
            }
            
            // Still rate-limited, skip this relay
            const remainingMs = rateLimitInfo.until - now;
            this.debugLog(`⏸️ NIP-46: Skipping rate-limited relay ${relay} (backoff expires in ${Math.ceil(remainingMs / 1000)}s)`);
            return false;
          });
          
          // Reorder: put primary relay first, then non-rate-limited relays
          // This ensures we prioritize the primary relay (the one in QR code) and working relays
          publishRelays.sort((a, b) => {
            if (a === primaryRelay) return -1;
            if (b === primaryRelay) return 1;
            // Move Damus to the end if it's not the primary relay (it's often rate-limited)
            if (a === 'wss://relay.damus.io' && a !== primaryRelay) return 1;
            if (b === 'wss://relay.damus.io' && b !== primaryRelay) return -1;
            return 0;
          });
          
          // Log which relay is primary
          this.debugLog(`📤 NIP-46: Primary relay (from QR code): ${primaryRelay}`);
          if (publishRelays[0] !== primaryRelay) {
            console.warn(`⚠️ NIP-46: Primary relay is not first in publish list! Primary: ${primaryRelay}, First: ${publishRelays[0]}`);
          }
          
          if (publishRelays.length === 0) {
            // All relays are rate-limited, use them anyway but log a warning
            console.warn('⚠️ NIP-46: All relays are rate-limited, attempting anyway...');
            publishRelays = signerRelays;
          }
          
          // CRITICAL SAFETY CHECK: Ensure all relay URLs are valid wss:// URLs, not bunker:// URIs
          const invalidRelays = publishRelays.filter(relay => !relay.startsWith('wss://') && !relay.startsWith('ws://'));
          if (invalidRelays.length > 0) {
            console.error('❌ NIP-46: Invalid relay URLs detected in publishRelays!', {
              invalidRelays,
              allRelays: publishRelays,
              primaryRelay,
            });
            // Fix invalid relays by using getRelayUrl() or parsing bunker:// URIs
            publishRelays = publishRelays.map(relay => {
              if (relay.startsWith('bunker://')) {
                console.warn(`⚠️ NIP-46: Found bunker:// URI in publishRelays, fixing: ${relay}`);
                const fixedRelay = this.getRelayUrl();
                this.debugLog(`✅ NIP-46: Fixed relay URL: ${relay} -> ${fixedRelay}`);
                return fixedRelay;
              }
              if (!relay.startsWith('wss://') && !relay.startsWith('ws://')) {
                console.error(`❌ NIP-46: Invalid relay URL format: ${relay}`);
                // Use primaryRelay as fallback
                return primaryRelay;
              }
              return relay;
            });
            // Remove duplicates after fixing
            publishRelays = Array.from(new Set(publishRelays));
            this.debugLog('✅ NIP-46: Fixed publishRelays:', publishRelays);
          }
          
          this.debugLog('📡 NIP-46: Publishing to relays:', {
            primaryRelay: primaryRelay,
            totalRelays: publishRelays.length,
            relays: publishRelays,
            note: `Primary relay (${primaryRelay}) is the one in the QR code - Amber will listen here.`,
          });
          
          const results = await this.relayClient!.publishTo(requestEvent, publishRelays);
          
          // Log which relays successfully received the event
          const successfulRelays = results
            .map((result, index) => ({ result, relay: publishRelays[index] }))
            .filter(({ result }) => result.status === 'fulfilled')
            .map(({ relay }) => relay);
          
          const failedRelays = results
            .map((result, index) => ({ result, relay: publishRelays[index] }))
            .filter((item): item is { result: PromiseRejectedResult; relay: string } => item.result.status === 'rejected')
            .map(({ relay, result }) => ({ relay, error: result.reason instanceof Error ? result.reason.message : String(result.reason) }));
          
          // Check for rate limit errors and add relays to backoff list
          failedRelays.forEach(({ relay, error }) => {
            const isRateLimit = this.isRateLimitError(error);
            if (isRateLimit) {
              const existingBackoff = this.rateLimitedRelays.get(relay);
              // Exponential backoff: double the backoff time each time
              const backoffMs = existingBackoff 
                ? Math.min(existingBackoff.backoffMs * 2, this.RATE_LIMIT_BACKOFF_MAX_MS)
                : this.RATE_LIMIT_BACKOFF_BASE_MS;
              
              const until = now + backoffMs;
              this.rateLimitedRelays.set(relay, { until, backoffMs });
              
              console.warn(`🚫 NIP-46: Rate limit detected for ${relay}, backing off for ${Math.ceil(backoffMs / 1000)}s (until ${new Date(until).toLocaleTimeString()})`);
            }
          });
          
          if (successfulRelays.length > 0) {
            this.debugLog('✅ NIP-46: Event successfully published to relays:', successfulRelays);
            // Clear rate limit backoff for successfully published relays (they're working again)
            successfulRelays.forEach(relay => {
              if (this.rateLimitedRelays.has(relay)) {
                this.rateLimitedRelays.delete(relay);
                this.debugLog(`✅ NIP-46: Cleared rate limit backoff for ${relay} (publish succeeded)`);
              }
            });
          }
          if (failedRelays.length > 0) {
            const rateLimitedCount = failedRelays.filter(({ error }) => this.isRateLimitError(error)).length;
            if (rateLimitedCount > 0) {
              console.warn(`⚠️ NIP-46: Failed to publish to ${failedRelays.length} relay(s) (${rateLimitedCount} rate-limited):`, failedRelays);
            } else {
              console.warn('⚠️ NIP-46: Failed to publish to some relays:', failedRelays);
            }
          }
          

          this.debugLog('✅ NIP-46: Request event published:', {
            requestId: id,
            method,
            attempt,
            publishResults: results.map(r => ({
              status: r.status,
              value: r.status === 'fulfilled' ? 'published' : (r.reason instanceof Error ? r.reason.message : String(r.reason)),
            })),
            eventId: requestEvent.id.slice(0, 16) + '...',
            eventTags: requestEvent.tags,
            eventTagsDetail: requestEvent.tags.map(tag => ({
              type: tag[0],
              value: tag[1]?.slice(0, 16) + '...',
              fullTag: tag,
            })),
            relayUrl: this.connection?.signerUrl,
            eventPubkey: requestEvent.pubkey.slice(0, 16) + '...',
            subscriptionActive: !!this.relaySubscription,
            pendingRequestsCount: this.pendingRequests.size,
            waitingForResponse: true,
          });
          
          // For sign_event requests, provide additional guidance
          if (method === 'sign_event') {
            this.debugLog('📱 NIP-46: Sign event request published to multiple relays. Important notes:');
            this.debugLog('   1. Event published to relays:', publishRelays);
            this.debugLog('   2. Successfully published to:', successfulRelays.length, 'relays');
            this.debugLog('   3. Failed to publish to:', failedRelays.length, 'relays');
            this.debugLog('   4. Event ID:', requestEvent.id);
            this.debugLog('   5. Event pubkey (your app):', requestEvent.pubkey);
            this.debugLog('   6. Event tags:', JSON.stringify(requestEvent.tags, null, 2));
            this.debugLog('   7. Request ID (for matching response):', id);
            this.debugLog('   8. ⚠️ CRITICAL: Signer must be subscribed to events with:');
            this.debugLog('      - kind: 24133');
            this.debugLog('      - #p tag matching signer\'s pubkey:', signerPubkey ? signerPubkey : 'N/A');
            this.debugLog('   9. Check signer app on your phone RIGHT NOW:');
            this.debugLog('      - Open signer app (Amber/Aegis/etc)');
            this.debugLog('      - Check for notifications');
            this.debugLog('      - Look for approval prompts');
            this.debugLog('      - Check "Recent Requests" or activity log');
            this.debugLog('   10. If signer doesn\'t show anything:');
            this.debugLog('      - Signer might not be connected to any of these relays:', successfulRelays.join(', '));
            this.debugLog('      - Signer might not be subscribed to events tagged with its pubkey');
            this.debugLog('      - Check signer\'s relay connection status');
            this.debugLog('   11. We\'re waiting for a response event with request ID:', id);
            this.debugLog('   12. Response should come within 120 seconds if signer received and processed the request');
          }
          
          // Log a reminder about what we're waiting for
          this.debugLog('⏳ NIP-46: Now waiting for response event with matching request ID:', {
            requestId: id,
            method,
            expectedResponseFormat: 'Event with kind 24133, content containing { id: "' + id + '", result: "..." }',
            subscriptionFilters: 'Listening for kind 24133 events',
            note: 'If no response is received, check: 1) Amber is connected to the same relay, 2) Amber has approved the connection, 3) Relay is working correctly',
          });
          
          // Check if at least one relay accepted the event
          const hasSuccess = results.some(r => r.status === 'fulfilled');
          if (!hasSuccess) {
            // Check if it's a connection issue
            const isConnectionError = results.some(r => 
              r.status === 'rejected' && 
              (r.reason instanceof Error && (
                r.reason.name === 'SendingOnClosedConnection' ||
                r.reason.message?.includes('closed') ||
                r.reason.message?.includes('timeout')
              ))
            );
            
            if (isConnectionError && attempt < 2 && this.connection) {
              // Retry once after reconnecting
              this.debugLog(`🔄 NIP-46: Connection error detected, retrying (attempt ${attempt + 1}/2)...`);
              try {
                await this.startRelayConnection(this.getRelayUrl());
                await new Promise(resolve => setTimeout(resolve, 2000)); // Wait for reconnection
                return attemptPublish(attempt + 1);
              } catch (reconnectErr) {
                console.error('❌ NIP-46: Failed to reconnect for retry:', reconnectErr);
              }
            }
            
            console.error('❌ NIP-46: Failed to publish to any relay:', results);
            console.error('❌ NIP-46: Relay connection may be closed. Error details:', {
              results: results.map(r => ({
                status: r.status,
                reason: r.status === 'rejected' ? (r.reason instanceof Error ? r.reason.message : String(r.reason)) : 'N/A',
              })),
            });
            clearTimeout(timeout);
            clearInterval(statusInterval);
            this.pendingRequests.delete(id);
            reject(refusedRequestError(failedRelays.map(({ error }) => error), signerRelays.length));
            return;
          }
        } catch (err) {
          const isConnectionError = err instanceof Error && (
            err.name === 'SendingOnClosedConnection' ||
            err.message?.includes('closed') ||
            err.message?.includes('timeout')
          );
          
          if (isConnectionError && attempt < 2 && this.connection) {
            // Retry once after reconnecting
            this.debugLog(`🔄 NIP-46: Connection error caught, retrying (attempt ${attempt + 1}/2)...`);
            try {
              await this.startRelayConnection(this.getRelayUrl());
              await new Promise(resolve => setTimeout(resolve, 2000)); // Wait for reconnection
              return attemptPublish(attempt + 1);
            } catch (reconnectErr) {
              console.error('❌ NIP-46: Failed to reconnect for retry:', reconnectErr);
            }
          }
          
          console.error('❌ NIP-46: Failed to publish request event:', err);
          console.error('❌ NIP-46: Publish error details:', {
            errorName: err instanceof Error ? err.name : 'Unknown',
            errorMessage: err instanceof Error ? err.message : String(err),
            errorStack: err instanceof Error ? err.stack : 'N/A',
            attempt,
          });
          clearTimeout(timeout);
          this.pendingRequests.delete(id);
          const errorMessage = err instanceof Error 
            ? (err.name === 'SendingOnClosedConnection' 
                ? 'Relay connection is closed. Please try connecting again.'
                : err.message)
            : 'Unknown error';
          reject(new Error(`Failed to publish request: ${errorMessage}`));
        }
      };
      
      // Start the publish attempt
      attemptPublish().catch(err => {
        // This should already be handled in attemptPublish, but just in case
        console.error('❌ NIP-46: Unexpected error in publish attempt:', err);
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(err);
      });

      // The response will be handled by handleRelayEvent when we receive it
      // We store the pending request so it can be resolved when the response arrives
    });
  }

  /**
   * Authenticate with the signer
   */
  async authenticate(): Promise<string> {
    if (!this.connection) {
      throw new Error('Not connected');
    }
    await ensureAppKeysLoaded();

    // If we have a saved pubkey (from restored connection), ensure relay is ready
    // We'll verify the pubkey when we actually need to use it (e.g., when signing)
    // This avoids timeouts when restoring connections
    if (this.connection.pubkey) {
      this.debugLog('✅ NIP-46: Found saved user pubkey, ensuring relay is ready (will verify on first use)');
      this.debugLog('✅ NIP-46: Using saved user pubkey (not app pubkey):', this.connection.pubkey.slice(0, 16) + '...');
      
      // For relay-based connections, ensure the relay client is initialized and connected
      const relayUrl = this.getRelayUrl();
      if (relayUrl && relayUrl.startsWith('wss://')) {
        // If relay client doesn't exist yet, wait for it to be initialized
        // This can happen if authenticate() is called before startRelayConnection() completes
        if (!this.relayClient) {
          this.debugLog('⏳ NIP-46: Relay client not initialized yet, waiting for connection setup...');
          // Wait up to 5 seconds for relay client to be initialized
          for (let i = 0; i < 50; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
            if (this.relayClient) {
              this.debugLog('✅ NIP-46: Relay client initialized');
              break;
            }
          }
          
          // If still not initialized, try to initialize it now
          if (!this.relayClient) {
            this.debugLog('⚠️ NIP-46: Relay client still not initialized, initializing now...');
            await this.startRelayConnection(relayUrl);
          }
        }
        
        // Now ensure relay is connected — check actual WebSocket state, not just
        // the relayClient object.  iOS Safari kills WebSockets when the PWA is
        // backgrounded; the relayClient object survives but its socket is CLOSED.
        // In that case we must call startRelayConnection() to create a fresh socket.
        if (this.relayClient) {
          let relayAlive = this.signerRelays?.alive === true;

          if (!relayAlive) {
            this.debugLog('⏳ NIP-46: Relay not connected, waiting briefly before forcing reconnect...');
            // Give the existing socket a short chance (e.g. reconnect in progress)
            for (let i = 0; i < 15; i++) {
              await new Promise(resolve => setTimeout(resolve, 100));
              if (this.signerRelays?.alive) {
                relayAlive = true;
                this.debugLog('✅ NIP-46: Relay reconnected on its own');
                break;
              }
            }

            // If still dead after 1.5 s, force a fresh relay connection
            if (!relayAlive) {
              this.debugLog('⚠️ NIP-46: Relay WebSocket is dead, forcing reconnection...');
              try {
                await this.startRelayConnection(relayUrl);
                this.debugLog('✅ NIP-46: Relay reconnected via startRelayConnection');
              } catch (reconnectErr) {
                console.warn('⚠️ NIP-46: Failed to force-reconnect relay in authenticate():', reconnectErr);
                // Don't throw — let the caller decide what to do when
                // isConnected() returns false after we set connected=true below.
              }
            }
          }
        }
      }
      
      this.connection.connected = true;
      this.connection.connectedAt = Date.now();
      return this.connection.pubkey;
    }

    // CRITICAL: For client-initiated connections (nostrconnect://), do NOT send connect requests
    // According to NIP-46 spec, in client-initiated flow:
    // 1. Client generates nostrconnect:// URI and shows QR code
    // 2. Remote-signer (Amber) scans QR code
    // 3. Amber sends a connect RESPONSE to the client
    // 4. Client receives response and gets signer's pubkey from event author
    //
    // The client should NEVER send connect requests - only wait for Amber's response
    // Reference: https://github.com/nostr-protocol/nips/blob/master/46.md

    // Check if this is a nostrconnect:// (client-initiated) connection
    // For bunker:// URIs, we know the signer's key and should send connect request
    // For nostrconnect://, we don't know it and should wait for response
    if (!this.connection.signerAppPubkey) {
      this.debugLog('⏳ NIP-46: Client-initiated connection (nostrconnect://) - waiting for signer to send connect response...');
      this.debugLog('ℹ️ NIP-46: Client does NOT send connect requests per NIP-46 spec');
      this.debugLog('ℹ️ NIP-46: Please ensure the signer has scanned the QR code and is connected');

      // Wait for connection to be established by Amber/Aegis
      // handleSignerEvent takes the signer's connect response and sets pubkey
      const maxWaitTime = 120000; // 120 seconds (mobile signers can take time to respond)
      const checkInterval = 500; // Check every 500ms
      const startTime = Date.now();

      while (!this.connection.pubkey && (this.pairingEndsAt || this.connection.signerAppPubkey) && (Date.now() - startTime) < maxWaitTime) {
        await new Promise(resolve => setTimeout(resolve, checkInterval));

        // Log progress every 15 seconds
        const elapsed = Date.now() - startTime;
        if (elapsed > 0 && elapsed % 15000 < 500) {
          this.debugLog(`⏳ NIP-46: Still waiting for signer response... (${Math.floor(elapsed / 1000)}s elapsed)`);
        }

        // Check if connection was established
        if (this.connection.pubkey) {
          this.debugLog('✅ NIP-46: Connection established by signer, pubkey:', this.connection.pubkey.slice(0, 16) + '...');
          return this.connection.pubkey;
        }
      }

      // Timeout - connection not established
      throw new Error(
        'Connection timeout: Signer did not respond within 120 seconds.\n' +
        'Please ensure:\n' +
        '1. The signer (Aegis/Amber) is running and has approved the connection\n' +
        '2. The signer is connected to the relay specified in the connection string\n' +
        '3. The relay is accessible from both your app and the signer'
      );
    }

    // For bunker:// (remote-signer-initiated) connections
    // Per NIP-46 spec and nostrify implementation:
    // 1. Send a 'connect' request with [appPubkey, secret] as params
    // 2. Signer responds with 'ack' if secret matches
    // 3. Then call 'get_public_key' to get user's npub
    this.debugLog('🔑 NIP-46: Bunker connection - sending connect request to signer...', {
      hasToken: !!this.connection.token,
      relayUrl: this.getRelayUrl(),
      signerPubkey: this.connection.signerAppPubkey.slice(0, 16) + '...',
    });

    // Get app pubkey for connect request params
    const { getOrCreateAppKeyPair } = await import('./nip46-storage');
    const appKeyPair = getOrCreateAppKeyPair();
    const appPubkey = appKeyPair.publicKey;

    try {
      // Step 1: Send connect request with [appPubkey, secret]
      // This is how the signer knows to show a notification to approve the connection
      const connectParams = [appPubkey];
      if (this.connection.token) {
        connectParams.push(this.connection.token);
      }

      this.debugLog('📤 NIP-46: Sending connect request with params:', {
        appPubkey: appPubkey.slice(0, 16) + '...',
        hasSecret: !!this.connection.token,
      });

      const connectResult = await this.sendRequest('connect', connectParams);
      this.debugLog('✅ NIP-46: Connect request acknowledged:', connectResult);

      // Step 2: Get the user's public key
      return this.signedInAs(await this.sendRequest('get_public_key', []));
    } catch (error) {
      if (error instanceof WrongSignerError) throw error;
      const errorMessage = error instanceof Error ? error.message : String(error);

      // Provide helpful error message
      throw new Error(
        `Bunker connection failed: ${errorMessage}\n\n` +
        'Please check:\n' +
        '1. Your signer is running and connected to the relay: ' + this.getRelayUrl() + '\n' +
        '2. You approved the connection request, if your signer shows one\n' +
        '3. The bunker:// link is new. A link can work only once and only for a short time, so you may need to make a new link in your signer'
      );
    }
  }

  /**
   * Get public key from signer
   */
  async getPublicKey(): Promise<string> {
    if (this.connection?.pubkey && (this.connection.connected || !this.relayClient)) {
      return this.connection.pubkey;
    }
    // The account's key, which is not the signer's own key for every signer (Amber, Primal).
    return this.signedInAs(await this.sendRequest('get_public_key', []));
  }

  /**
   * Send a NIP-46 `ping` request with a short timeout to verify the signer
   * is actually reachable end-to-end (not just that our relay socket is up).
   *
   * Resolves on any response — including an error like "unknown method" —
   * because any reply proves the signer received the event and processed it.
   * Rejects only on timeout, so callers can fail fast (~5s) instead of
   * waiting the full 120s sign_event timeout when the signer is offline
   * (e.g. Primal was killed by iOS and hasn't reconnected its own relay
   * subscription).
   */
  async pingSigner(timeoutMs: number = 5000): Promise<void> {
    const timeoutPromise = new Promise<void>((_, reject) => {
      setTimeout(() => reject(new Error(`Signer ping timeout after ${timeoutMs}ms`)), timeoutMs);
    });
    const pingPromise = this.sendRequest('ping', []).then(
      () => undefined,
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('timeout')) {
          throw err;
        }
        // Non-timeout errors (e.g. "unknown method") still prove reachability.
        return undefined;
      },
    );
    await Promise.race([pingPromise, timeoutPromise]);
  }

  /**
   * Ensure the relay subscription is active before signing.
   * iOS Safari kills WebSocket connections after ~30s of backgrounding.
   * When the WebSocket dies, the Nostr subscription (REQ) dies with it.
   * RelayManager.isConnected() now checks actual WebSocket state, so we
   * can reliably detect dead connections and re-establish everything.
   */
  private async ensureSubscription(): Promise<void> {
    if (!this.relayClient || !this.connection) return;

    try {
      const relayUrl = this.getRelayUrl();
      if (!relayUrl || relayUrl.startsWith('bunker://')) return;

      // Check if the relay WebSocket is actually alive (not just if the object exists)
      if (!this.signerRelays?.alive) {
        // WebSocket is dead (iOS backgrounding, network change, etc.)
        // Need full reconnection: new relay client + new subscription
        console.warn('⚠️ NIP-46: Relay WebSocket is dead, re-establishing connection and subscription for signing');
        await this.startRelayConnection(relayUrl);
      }
    } catch (err) {
      // CRITICAL: Propagate relay reconnection errors instead of swallowing them.
      // If the relay is dead and reconnection fails, signing will hang for 120s
      // waiting for a response that never comes (causing the app to appear frozen).
      // Better to fail fast with a clear error so the user sees it immediately.
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('❌ NIP-46: Relay reconnection failed in ensureSubscription:', errorMsg);
      throw new Error(`Relay connection lost and reconnection failed: ${errorMsg}. Please try again.`);
    }
  }

  /**
   * Sign an event using the remote signer
   */
  /**
   * Shared preamble for any remote request: connected, pubkey known, and the
   * relay subscription live. iOS PWA kills WebSockets when backgrounded and the
   * REQ is lost on reconnect, so responses would never arrive without this.
   */
  private async ensureReadyForRequest(): Promise<void> {
    if (!this.connection?.connected) {
      await this.authenticate();
    }
    if (!this.connection?.pubkey) {
      await this.getPublicKey();
    }
    if (!this.connection?.pubkey) {
      throw new Error('Signer public key not available. Please wait for the connection to be established.');
    }
    await this.ensureSubscription();
  }

  /**
   * NIP-44 encrypt via the remote signer.
   *
   * Replies resolve by request id (`settleRequest`). A signer that changes the id fails by
   * timing out, rather than resolving with the wrong payload.
   */
  async nip44Encrypt(pubkey: string, plaintext: string): Promise<string> {
    await this.ensureReadyForRequest();
    const result = await this.sendRequest('nip44_encrypt', [pubkey, plaintext]);
    if (typeof result !== 'string' || !result) {
      throw new Error('Signer returned no ciphertext for nip44_encrypt');
    }
    return result;
  }

  /** NIP-44 decrypt via the remote signer. See nip44Encrypt for routing notes. */
  async nip44Decrypt(pubkey: string, ciphertext: string): Promise<string> {
    await this.ensureReadyForRequest();
    const result = await this.sendRequest('nip44_decrypt', [pubkey, ciphertext]);
    if (typeof result !== 'string') {
      throw new Error('Signer returned no plaintext for nip44_decrypt');
    }
    return result;
  }

  async signEvent(event: Event): Promise<Event> {
    this.debugLog('🔵 [NIP46-SIGN] signEvent called - starting signature request');

    if (!this.connection?.connected) {
      this.debugLog('⚠️ [NIP46-SIGN] Connection not marked as connected, calling authenticate()');
      await this.authenticate();
    }

    // Get pubkey if not already available
    if (!this.connection?.pubkey) {
      this.debugLog('⚠️ [NIP46-SIGN] Pubkey not available, calling getPublicKey()');
      await this.getPublicKey();
    } else {
      this.debugLog('✅ [NIP46-SIGN] Pubkey already available, skipping getPublicKey()');
    }

    // Validate we have the pubkey
    if (!this.connection?.pubkey) {
      throw new Error('Signer public key not available. Please wait for the connection to be established.');
    }

    // CRITICAL: Ensure relay subscription is active before signing.
    // iOS PWA kills WebSockets when backgrounded; relay may auto-reconnect
    // but the Nostr subscription (REQ) is lost, so responses never arrive.
    await this.ensureSubscription();

    const signerPubkey = this.connection.pubkey;
    this.debugLog('✅ [NIP46-SIGN] Proceeding with signEvent - pubkey confirmed:', signerPubkey.slice(0, 16) + '...');

    // CRITICAL: Verify we're using the user's pubkey, not Amber's pubkey
    console.log(`[NIP46-SIGN] Using pubkey for signing: ${signerPubkey.slice(0, 16)}...`);
    try {
      const npub = publicKeyToNpub(signerPubkey);
      console.log(`[NIP46-SIGN] Pubkey converts to npub: ${npub}`);
    } catch (e) {
      console.log(`[NIP46-SIGN] Failed to convert pubkey to npub:`, e);
    }

    // Prepare event for signing (without id and sig, but with pubkey for hash calculation)
    const eventToSign = {
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      created_at: event.created_at,
      pubkey: signerPubkey,
    };

    // Request signature from signer (send without pubkey as per NIP-46 spec)
    // CRITICAL: Ensure all required fields are present and valid to prevent Amber crashes
    const eventForSigner = {
      kind: event.kind,
      tags: Array.isArray(event.tags) ? event.tags : [],
      content: typeof event.content === 'string' ? event.content : '',
      created_at: typeof event.created_at === 'number' ? event.created_at : Math.floor(Date.now() / 1000),
    };

    // Validate event structure before sending (to prevent Amber crashes)
    if (typeof eventForSigner.kind !== 'number' || eventForSigner.kind < 0) {
      throw new Error(`Invalid event kind: ${eventForSigner.kind}. Must be a non-negative number.`);
    }
    if (!Array.isArray(eventForSigner.tags)) {
      throw new Error('Invalid event tags: must be an array');
    }
    if (typeof eventForSigner.content !== 'string') {
      throw new Error('Invalid event content: must be a string');
    }
    if (typeof eventForSigner.created_at !== 'number' || eventForSigner.created_at <= 0) {
      throw new Error(`Invalid event created_at: ${eventForSigner.created_at}. Must be a positive Unix timestamp.`);
    }

    this.debugLog('✍️ NIP-46: Requesting signature for event:', {
      kind: eventForSigner.kind,
      tags: eventForSigner.tags,
      tagsCount: eventForSigner.tags.length,
      tagsDetail: eventForSigner.tags.map((tag, i) => ({
        index: i,
        type: tag[0],
        value: tag[1]?.slice(0, 32) + (tag[1]?.length > 32 ? '...' : ''),
        fullTag: tag,
      })),
      content: eventForSigner.content,
      contentLength: eventForSigner.content.length,
      createdAt: eventForSigner.created_at,
      pubkey: signerPubkey.slice(0, 16) + '...',
      note: 'This is the event structure being sent to Amber for signing. Compare with working app examples.',
    });

    this.debugLog('📱 NIP-46: Sending sign_event request to signer. Check your phone for:');
    this.debugLog('   1. Notification from signer app');
    this.debugLog('   2. Approval prompt in signer (if set to manual)');
    this.debugLog('   3. Event is being published to multiple relays (see logs above)');
    this.debugLog('   4. ⚠️ If signer crashes, the event format might be incompatible - try a different event kind');
    this.debugLog('   5. If you don\'t see a prompt, check:');
    this.debugLog('      - Signer is connected to at least one of the relays we published to');
    this.debugLog('      - Signer notification permissions are enabled');
    this.debugLog('      - Signer is not auto-approving (check settings)');
    this.debugLog('   6. The working app prompts every time - if ours doesn\'t, events may not be reaching signer');

    // Log the exact JSON being sent to help debug
    const eventJson = JSON.stringify(eventForSigner);
    this.debugLog('📋 NIP-46: Exact event JSON being sent to signer:', eventJson);
    this.debugLog('📋 NIP-46: This will be sent as sign_event([eventJson]) to signer via NIP-46');

    // Log connection details for bunker debugging
    const bunkerRelayUrl = (this.connection as any)?.relayUrl;
    this.debugLog('🔌 NIP-46: Sign request connection details:', {
      bunkerRelayUrl,
      signerUrl: this.connection?.signerUrl?.slice(0, 50) + '...',
      connectedRelays: this.relayClient?.getConnectedRelays?.() || [],
      lastEventTime: this.lastEventTime > 0 ? `${Math.floor((Date.now() - this.lastEventTime) / 1000)}s ago` : 'never',
      eventCounter: this.eventCounter,
    });

    const signatureResponse = await this.sendRequest('sign_event', [eventJson]);

    this.debugLog('🔍 NIP-46: Raw signature response:', {
      type: typeof signatureResponse,
      isString: typeof signatureResponse === 'string',
      isObject: typeof signatureResponse === 'object',
      length: typeof signatureResponse === 'string' ? signatureResponse.length : 'N/A',
      value: typeof signatureResponse === 'string' 
        ? signatureResponse.slice(0, 100) + '...' 
        : JSON.stringify(signatureResponse).slice(0, 200),
      firstChar: typeof signatureResponse === 'string' ? signatureResponse[0] : 'N/A',
      startsWithBrace: typeof signatureResponse === 'string' ? signatureResponse.trim().startsWith('{') : false,
    });

    // Handle different response formats
    // Signer may return:
    // 1. Just the signature (64-char hex string)
    // 2. A full signed event JSON string (Amber's format)
    // 3. An object with sig/signature field
    let signature: string;
    let fullSignedEvent: any = null;
    
    if (typeof signatureResponse === 'string') {
      // Check if it's a JSON string containing a full event (Amber's format)
      // Amber returns the full signed event as a JSON string in the result field
      const trimmed = signatureResponse.trim();
      const isLongJsonString = trimmed.startsWith('{') && trimmed.length > 100;
      
      this.debugLog('🔍 NIP-46: Checking if response is JSON event string:', {
        length: trimmed.length,
        startsWithBrace: trimmed.startsWith('{'),
        firstChars: trimmed.slice(0, 50),
        shouldParse: isLongJsonString,
        willAttemptParse: isLongJsonString,
      });
      
      if (isLongJsonString) {
        try {
          const parsed = JSON.parse(trimmed);
          // Check if it looks like a full event (has id, sig, pubkey, kind, etc.)
          if (parsed && typeof parsed === 'object' && 'sig' in parsed && 'id' in parsed && 'kind' in parsed) {
            this.debugLog('✅ NIP-46: Signer returned a full signed event JSON string');
            this.debugLog('✅ NIP-46: Parsed full event structure:', {
              hasId: !!parsed.id,
              hasSig: !!parsed.sig,
              hasKind: !!parsed.kind,
              hasPubkey: !!parsed.pubkey,
              id: parsed.id?.slice(0, 16) + '...',
              kind: parsed.kind,
              sigLength: parsed.sig?.length,
              sigPreview: parsed.sig?.slice(0, 16) + '...',
            });
            fullSignedEvent = parsed;
            signature = parsed.sig;
            this.debugLog('✅ NIP-46: Extracted signature from full event:', {
              eventId: parsed.id?.slice(0, 16) + '...',
              signatureLength: signature?.length,
              signaturePreview: signature?.slice(0, 16) + '...',
            });
          } else {
            this.debugLog('⚠️ NIP-46: String looks like JSON but not a full event, treating as signature');
            signature = signatureResponse;
          }
        } catch (e) {
          this.debugLog('⚠️ NIP-46: Failed to parse as JSON, treating as signature string:', e instanceof Error ? e.message : String(e));
          // Not valid JSON, treat as signature string
          signature = signatureResponse;
        }
      } else {
        // Short string, likely just the signature
        signature = signatureResponse;
      }
    } else if (signatureResponse && typeof signatureResponse === 'object') {
      // Some implementations might return { sig: "..." } or { signature: "..." }
      if ('sig' in signatureResponse && typeof signatureResponse.sig === 'string') {
        signature = signatureResponse.sig;
        // Check if it's a full event object
        if ('id' in signatureResponse && 'kind' in signatureResponse) {
          fullSignedEvent = signatureResponse;
        }
      } else if ('signature' in signatureResponse && typeof signatureResponse.signature === 'string') {
        signature = signatureResponse.signature;
      } else if (Array.isArray(signatureResponse) && signatureResponse.length > 0 && typeof signatureResponse[0] === 'string') {
        signature = signatureResponse[0];
      } else {
        console.error('❌ NIP-46: Signature response is an object but no valid signature field found:', signatureResponse);
        throw new Error('Invalid signature format received from signer');
      }
    } else {
      console.error('❌ NIP-46: Invalid signature received:', {
        type: typeof signatureResponse,
        value: signatureResponse,
      });
      throw new Error('Invalid signature received from signer');
    }

    // Validate signature format (should be 64 character hex string)
    if (!signature || typeof signature !== 'string' || signature.length === 0) {
      console.error('❌ NIP-46: Signature is empty or not a string:', signature);
      throw new Error('Invalid signature received from signer: signature is empty');
    }

    // Normalize signature (remove any whitespace)
    signature = signature.trim();

    // If we got a full signed event from signer, validate and use it directly
    if (fullSignedEvent && fullSignedEvent.id && fullSignedEvent.sig && fullSignedEvent.kind) {
      this.debugLog('✅ NIP-46: Using full signed event from signer (early return):', {
        id: fullSignedEvent.id.slice(0, 16) + '...',
        kind: fullSignedEvent.kind,
        hasSig: !!fullSignedEvent.sig,
        sigLength: fullSignedEvent.sig.length,
        sigPreview: fullSignedEvent.sig.slice(0, 16) + '...',
        fullEvent: fullSignedEvent,
      });

      // Validate the event structure
      if (fullSignedEvent.sig && typeof fullSignedEvent.sig === 'string' && fullSignedEvent.sig.length >= 64 && /^[a-f0-9]+$/i.test(fullSignedEvent.sig)) {
        this.debugLog('✅ NIP-46: Full event signature is valid, returning complete event from signer');
        return this.inUse(fullSignedEvent as Event);
      } else {
        console.warn('⚠️ NIP-46: Full event from signer has invalid signature, falling back to reconstruction:', {
          sigLength: fullSignedEvent.sig?.length,
          sigType: typeof fullSignedEvent.sig,
          sigPreview: fullSignedEvent.sig?.slice(0, 32),
        });
      }
    } else {
      this.debugLog('ℹ️ NIP-46: No full signed event detected, will reconstruct from signature:', {
        hasFullSignedEvent: !!fullSignedEvent,
        hasId: !!fullSignedEvent?.id,
        hasSig: !!fullSignedEvent?.sig,
        hasKind: !!fullSignedEvent?.kind,
      });
    }

    if (signature.length < 64) {
      console.error('❌ NIP-46: Signature too short:', {
        length: signature.length,
        preview: signature.slice(0, 32),
      });
      throw new Error(`Invalid signature received from signer: signature too short (${signature.length} chars, expected 64+)`);
    }

    this.debugLog('✅ NIP-46: Received and validated signature:', {
      length: signature.length,
      preview: signature.slice(0, 16) + '...',
    });

    // Calculate event ID (requires pubkey)
    const id = getEventHash(eventToSign);

    // Return complete signed event
    const signedEvent = {
      ...eventToSign,
      id,
      pubkey: signerPubkey,
      sig: signature,
    };

    this.debugLog('✅ NIP-46: Constructed signed event - Final event structure:', {
      id: signedEvent.id,
      kind: signedEvent.kind,
      pubkey: signedEvent.pubkey,
      tags: signedEvent.tags,
      tagsCount: signedEvent.tags.length,
      tagsDetail: signedEvent.tags.map((tag, i) => ({
        index: i,
        type: tag[0],
        value: tag[1]?.slice(0, 32) + (tag[1]?.length > 32 ? '...' : ''),
        fullTag: tag,
      })),
      content: signedEvent.content,
      contentLength: signedEvent.content.length,
      created_at: signedEvent.created_at,
      sig: signedEvent.sig,
      fullEvent: signedEvent,
      note: 'Compare this structure with working app examples (like the kind 30315 event you showed) to ensure format matches.',
    });

    return this.inUse(signedEvent);
  }

  /**
   * Start periodic cleanup for orphaned pending requests
   * Removes requests older than 120 seconds that were never resolved
   */
  private startPendingRequestCleanup(): void {
    // Don't start multiple cleanup intervals
    if (this.pendingRequestCleanupInterval) return;

    this.pendingRequestCleanupInterval = setInterval(() => {
      const now = Date.now();
      for (const [id, pending] of this.pendingRequests.entries()) {
        const startTime = (pending as any).startTime || 0;
        if (startTime > 0 && now - startTime > 120000) {
          this.pendingRequests.delete(id);
          // Clear any associated timers
          if ((pending as any).statusInterval) clearInterval((pending as any).statusInterval);
          if ((pending as any).timeout) clearTimeout((pending as any).timeout);
          pending.reject(new Error('Request expired (cleanup)'));
          this.debugLog(`🧹 NIP-46: Cleaned up orphaned ${pending.method} request ${id}`);
        }
      }
    }, 60000);
  }

  /**
   * Stop pending request cleanup
   */
  private stopPendingRequestCleanup(): void {
    if (this.pendingRequestCleanupInterval) {
      clearInterval(this.pendingRequestCleanupInterval);
      this.pendingRequestCleanupInterval = null;
    }
  }

  /**
   * Disconnect from signer
   */
  async disconnect(): Promise<void> {
    this.endPairing();
    this.stopPendingRequestCleanup();

    // Unsubscribe from relay
    if (this.relaySubscription) {
      this.relaySubscription();
      this.relaySubscription = null;
    }

    if (this.relayClient) {
      await this.relayClient.disconnect();
      this.relayClient = null;
    }

    // Reject all pending requests
    Array.from(this.pendingRequests.entries()).forEach(([id, { reject }]) => {
      reject(new Error('Connection closed'));
    });
    this.pendingRequests.clear();

    if (this.connection) {
      this.connection.connected = false;
    }

    this.onConnectionCallback = null;
    this.onPairingNoticeCallback = null;
  }

  /** The relays of the signer, for a message. Never show `signerUrl`: a bunker:// link carries its secret. */
  getRelayUrls(): string[] {
    return this.signerRelays?.urls ?? [];
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    // For relay-based connections, also check if relay is actually connected
    // This is important for iOS Safari which kills WebSocket connections when backgrounded
    if (this.relayClient && this.connection?.connected) {
      if (!this.signerRelays?.alive) {
        this.debugLog('⚠️ NIP-46: Relay connection lost (iOS background?), marking as disconnected');
        // Don't update the flag here - let the reconnection logic handle it
        return false;
      }
    }

    return this.connection?.connected === true;
  }

  /**
   * Get connection info
   */
  getConnection(): NIP46Connection | null {
    return this.connection;
  }

  /**
   * Get public key from connection
   */
  getPubkey(): string | undefined {
    return this.connection?.pubkey;
  }
}

/**
 * The client of a saved sign-in, connected and proved to hold `account`. Every restore
 * comes through here: one that fails leaves no client with open sockets behind, and one
 * without `proven` is refused, unless its `bunker://` signer answers now. One that works starts
 * the 7 days of the saved connection again (renewNIP46Connection).
 */
export async function restoreSigner(saved: NIP46Connection, account: string | null | undefined): Promise<NIP46Client> {
  if (!saved.proven && !saved.signerUrl.startsWith('bunker://')) throw new OldSignInError();
  const client = new NIP46Client();
  try {
    await client.restore(saved, account);
    await client.authenticate();
    if (!client.getConnection()?.proven) throw new OldSignInError();
    void client.renewIfAnswered();
    return client;
  } catch (error) {
    await client.disconnect().catch(() => {});
    throw error;
  }
}
