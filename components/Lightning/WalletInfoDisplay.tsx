'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useDialogFocus } from '@/hooks/useDialogFocus';
import { useBitcoinConnect } from './BitcoinConnectProvider';
import { Wallet, RefreshCw, Copy, ExternalLink, Check, Plus, X, CheckCircle, Info } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import {
  formatBalance,
  getWalletExternalUrl,
  getProviderColors,
} from '@/lib/lightning/wallet-detection';

interface WalletInfoDisplayProps {
  variant?: 'compact' | 'full' | 'card';
  showBalance?: boolean;
  showAddress?: boolean;
  showExternalLink?: boolean;
  className?: string;
}

export function WalletInfoDisplay({
  variant = 'compact',
  showBalance = true,
  showAddress = true,
  showExternalLink = true,
  className = '',
}: WalletInfoDisplayProps) {
  const {
    isConnected,
    walletInfo,
    balance,
    isBalanceLoading,
    refreshBalance,
    walletProviderType,
    makeInvoice,
  } = useBitcoinConnect();

  const [copied, setCopied] = useState(false);
  const [showReceive, setShowReceive] = useState(false);
  const [receiveAmount, setReceiveAmount] = useState('');
  const [invoice, setInvoice] = useState<string | null>(null);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [invoiceCopied, setInvoiceCopied] = useState(false);
  const [isPaid, setIsPaid] = useState(false);
  const [initialBalance, setInitialBalance] = useState<number | null>(null);
  const pollIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // Poll for payment when invoice is generated
  useEffect(() => {
    if (!invoice || !initialBalance || isPaid) {
      return;
    }

    // Poll balance every 3 seconds to detect payment
    pollIntervalRef.current = setInterval(async () => {
      await refreshBalance();
    }, 3000);

    return () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
    };
  }, [invoice, initialBalance, isPaid, refreshBalance]);

  // Detect payment by balance increase
  useEffect(() => {
    if (invoice && initialBalance !== null && balance !== null && balance > initialBalance) {
      // Payment detected!
      setIsPaid(true);

      // Stop polling
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }

      // Auto-close after showing confirmation
      setTimeout(() => {
        handleCloseReceive();
      }, 2500);
    }
  }, [balance, initialBalance, invoice]);

  const handleCloseReceive = () => {
    // Stop polling
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
    setShowReceive(false);
    setReceiveAmount('');
    setInvoice(null);
    setInvoiceError(null);
    setIsPaid(false);
    setInitialBalance(null);
  };

  // The amount field takes the focus by the hook and not by autoFocus: that runs first, and the hook
  // would then take the field itself for the opener.
  const receiveRef = useRef<HTMLDivElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const receiveKeys = useDialogFocus(showReceive && isConnected && !!walletInfo, receiveRef, {
    onClose: handleCloseReceive,
    initialFocusRef: amountRef,
  });
  // The next step takes the pressed button away, and the focus with it.
  useEffect(() => {
    if (showReceive && !receiveRef.current?.contains(document.activeElement)) {
      receiveRef.current?.focus({ preventScroll: true });
    }
    // Only a new step inside the open dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoice, isPaid, isGenerating]);

  if (!isConnected || !walletInfo) return null;

  const colors = getProviderColors(walletProviderType);
  const externalUrl = getWalletExternalUrl(walletProviderType);

  // Get provider logo URL
  const getProviderLogo = () => {
    if (walletProviderType === 'coinos') {
      return '/coinos-logo.png';
    }
    return null;
  };
  const providerLogo = getProviderLogo();

  // NWC-type connections (Alby Hub, Alby, generic NWC) may be scoped to an
  // isolated sub-account (balance = sub-account only) or a full-access app
  // connection (balance = entire node). The displayed balance depends on the
  // NWC URL used. Show a hint so users aren't confused when they see their
  // full hub total instead of a sub-account balance.
  const isNwcLike =
    walletProviderType === 'alby-hub' ||
    walletProviderType === 'alby' ||
    walletProviderType === 'nwc';
  const balanceHint =
    'For NWC wallets this shows whatever balance the NWC connection is scoped to. Alby Hub: an isolated sub-wallet\'s NWC URL shows the sub-wallet balance; a hub-wide URL (including AlbyGo\'s automatic pairing) shows your full node balance. To see a single sub-wallet, pair it from inside that sub-wallet\'s screen in AlbyGo, or generate the NWC URL from the Alby Hub web admin.';

  const handleCopyAddress = async () => {
    if (walletInfo.lightningAddress) {
      try {
        await navigator.clipboard.writeText(walletInfo.lightningAddress);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch (error) {
        console.error('Failed to copy:', error);
      }
    }
  };

  const handleRefreshBalance = async () => {
    await refreshBalance();
  };

  const handleGenerateInvoice = async () => {
    const amount = parseInt(receiveAmount, 10);
    if (!amount || amount <= 0) {
      setInvoiceError('Please enter a valid amount');
      return;
    }

    setIsGenerating(true);
    setInvoiceError(null);
    setInvoice(null);
    setIsPaid(false);

    // Store current balance to detect payment
    setInitialBalance(balance);

    const result = await makeInvoice(amount);

    if (result.error) {
      setInvoiceError(result.error);
    } else if (result.invoice) {
      setInvoice(result.invoice);
    }

    setIsGenerating(false);
  };

  const handleCopyInvoice = async () => {
    if (invoice) {
      try {
        await navigator.clipboard.writeText(invoice);
        setInvoiceCopied(true);
        setTimeout(() => setInvoiceCopied(false), 2000);
      } catch (error) {
        console.error('Failed to copy invoice:', error);
      }
    }
  };

  // Compact variant - for inline display in buttons/headers
  if (variant === 'compact') {
    return (
      <div className={`flex items-center gap-2 text-sm ${className}`}>
        <span className={`font-medium ${colors.primary}`}>
          {walletInfo.providerName}
        </span>
        {showBalance && walletInfo.supportsBalance && balance !== null && (
          <span className="text-yellow-400 font-mono">
            {isBalanceLoading ? '...' : formatBalance(balance)}
          </span>
        )}
      </div>
    );
  }

  // Full variant - for dropdown menus
  if (variant === 'full') {
    return (
      <div className={`space-y-3 ${className}`}>
        {/* Provider Info */}
        <div className="flex items-center gap-3">
          {providerLogo ? (
            <img
              src={providerLogo}
              alt={walletInfo.providerName}
              className="w-10 h-10 rounded-lg"
            />
          ) : (
            <div
              className={`w-10 h-10 rounded-full flex items-center justify-center ${colors.bg}`}
            >
              <Wallet className="w-5 h-5 text-white" />
            </div>
          )}
          <div className="flex-1 min-w-0">
            <h3 className={`font-semibold ${colors.primary}`}>
              {walletInfo.providerName}
            </h3>
          </div>
        </div>

        {/* Balance */}
        {showBalance && walletInfo.supportsBalance && (
          <div className="bg-gray-800/50 rounded-lg p-3">
            <div className="flex items-center justify-between mb-1">
              <div className="flex items-center gap-1.5">
                <span className="text-gray-400 text-sm">Balance</span>
                {isNwcLike && (
                  <span
                    className="inline-flex cursor-help"
                    aria-label="Balance info"
                    title={balanceHint}
                  >
                    <Info className="w-3.5 h-3.5 text-gray-500" />
                  </span>
                )}
              </div>
              <button
                onClick={handleRefreshBalance}
                disabled={isBalanceLoading}
                className="text-gray-400 hover:text-white transition-colors p-1 rounded"
                title="Refresh balance"
              >
                <RefreshCw
                  className={`w-4 h-4 ${isBalanceLoading ? 'animate-spin' : ''}`}
                />
              </button>
            </div>
            <div className="text-xl font-bold text-yellow-400 font-mono">
              {balance !== null ? formatBalance(balance) : '---'}
            </div>
          </div>
        )}

        {/* Fund Wallet Button */}
        <button
          onClick={() => setShowReceive(true)}
          className="w-full flex items-center justify-center gap-2 bg-green-600 hover:bg-green-700 text-white py-2 px-3 rounded-lg text-sm font-medium transition-colors"
        >
          <Plus className="w-4 h-4" />
          Fund Wallet
        </button>

        {/* Fund Wallet Modal */}
        {showReceive && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm"
            onClick={handleCloseReceive}
          >
            <div
              ref={receiveRef}
              role="dialog"
              aria-modal="true"
              aria-label="Fund Wallet"
              tabIndex={-1}
              onKeyDown={receiveKeys.onKeyDown}
              className="focus:outline-none bg-gray-900 rounded-xl p-4 sm:p-6 w-[calc(100vw-32px)] max-w-sm border border-gray-700 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              {isPaid ? (
                /* Payment Confirmed */
                <div className="text-center py-8 space-y-4">
                  <div className="flex justify-center">
                    <CheckCircle className="w-16 h-16 text-green-500" />
                  </div>
                  <h3 className="text-xl font-semibold text-white">Payment Received!</h3>
                  <p className="text-green-400 font-medium text-lg">
                    +{parseInt(receiveAmount).toLocaleString()} sats
                  </p>
                  <p className="text-gray-400 text-sm">
                    Your wallet has been funded
                  </p>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-lg font-semibold text-white">Fund Wallet</h3>
                    <button
                      aria-label="Close"
                      onClick={handleCloseReceive}
                      className="text-gray-400 hover:text-white transition-colors p-1 rounded-lg hover:bg-gray-800"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {!invoice ? (
                    <div className="space-y-4">
                      <div>
                        <label htmlFor="sk-fund-amount" className="block text-gray-400 text-sm mb-2">Amount (sats)</label>
                        <input
                          id="sk-fund-amount"
                          ref={amountRef}
                          type="number"
                          value={receiveAmount}
                          onChange={(e) => setReceiveAmount(e.target.value)}
                          placeholder="Enter amount"
                          className="w-full bg-gray-800 text-white rounded-lg px-4 py-3 text-lg focus:outline-none focus:ring-2 focus:ring-green-500 border border-gray-700"
                          onKeyDown={(e) => e.key === 'Enter' && handleGenerateInvoice()}
                        />
                      </div>
                      {invoiceError && (
                        <p className="text-red-400 text-sm">{invoiceError}</p>
                      )}
                      <button
                        onClick={handleGenerateInvoice}
                        disabled={isGenerating || !receiveAmount}
                        className="w-full py-3 bg-green-600 text-white rounded-lg font-medium hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {isGenerating ? 'Generating...' : 'Create Invoice'}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      <div className="flex justify-center bg-white p-3 sm:p-5 rounded-lg">
                        <QRCodeSVG value={invoice} size={220} className="w-full max-w-[220px] sm:max-w-[260px] h-auto" />
                      </div>
                      <p className="text-center text-white font-medium">
                        {parseInt(receiveAmount).toLocaleString()} sats
                      </p>
                      {/* Prominent Copy Button for mobile */}
                      <button
                        onClick={handleCopyInvoice}
                        className="w-full flex items-center justify-center gap-2 py-3 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 transition-colors"
                      >
                        {invoiceCopied ? (
                          <>
                            <Check className="w-5 h-5" />
                            Copied!
                          </>
                        ) : (
                          <>
                            <Copy className="w-5 h-5" />
                            Copy Invoice
                          </>
                        )}
                      </button>
                      <p className="text-gray-400 text-sm text-center">
                        Scan QR or copy invoice to fund your wallet
                      </p>
                      <button
                        onClick={() => {
                          setInvoice(null);
                          setReceiveAmount('');
                          setIsPaid(false);
                          setInitialBalance(balance);
                        }}
                        className="w-full py-2 text-gray-400 hover:text-white text-sm underline transition-colors"
                      >
                        Create new invoice
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* Lightning Address */}
        {showAddress && walletInfo.lightningAddress && (
          <div className="bg-gray-800/50 rounded-lg p-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-gray-400 text-sm">Lightning Address</span>
              <button
                onClick={handleCopyAddress}
                className="text-gray-400 hover:text-white transition-colors p-1 rounded"
                title={copied ? 'Copied!' : 'Copy address'}
              >
                {copied ? (
                  <Check className="w-4 h-4 text-green-400" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
              </button>
            </div>
            <div className="text-white font-mono text-sm break-all">
              {walletInfo.lightningAddress}
            </div>
            <p className="text-gray-500 text-xs mt-1">(inferred from alias)</p>
          </div>
        )}

        {/* External Link */}
        {showExternalLink && externalUrl && (
          <a
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`flex items-center gap-2 ${colors.primary} hover:opacity-80 text-sm transition-opacity`}
          >
            <ExternalLink className="w-4 h-4" />
            Open {walletInfo.providerName} Wallet
          </a>
        )}
      </div>
    );
  }

  // Card variant - for settings pages
  return (
    <div
      className={`bg-gray-800/50 backdrop-blur-sm rounded-lg p-4 border border-gray-700/50 ${className}`}
    >
      {/* Header */}
      <div className="flex items-center gap-3 mb-4">
        {providerLogo ? (
          <img
            src={providerLogo}
            alt={walletInfo.providerName}
            className="w-12 h-12 rounded-lg"
          />
        ) : (
          <div
            className={`w-12 h-12 rounded-full flex items-center justify-center ${colors.bg}`}
          >
            <Wallet className="w-6 h-6 text-white" />
          </div>
        )}
        <div className="flex-1 min-w-0">
          <h3 className={`font-semibold text-lg ${colors.primary}`}>
            {walletInfo.providerName}
          </h3>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="grid gap-3">
        {/* Balance */}
        {showBalance && walletInfo.supportsBalance && (
          <div className="bg-gray-900/50 rounded-lg p-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="flex items-center gap-1.5">
                  <span className="text-gray-400 text-sm">Balance</span>
                  {isNwcLike && (
                    <span
                      className="inline-flex cursor-help"
                      aria-label="Balance info"
                      title={balanceHint}
                    >
                      <Info className="w-3.5 h-3.5 text-gray-500" />
                    </span>
                  )}
                </div>
                <div className="text-2xl font-bold text-yellow-400 font-mono">
                  {balance !== null ? formatBalance(balance) : '---'}
                </div>
              </div>
              <button
                onClick={handleRefreshBalance}
                disabled={isBalanceLoading}
                className="text-gray-400 hover:text-white transition-colors p-2 rounded-lg hover:bg-gray-700/50"
                title="Refresh balance"
              >
                <RefreshCw
                  className={`w-5 h-5 ${isBalanceLoading ? 'animate-spin' : ''}`}
                />
              </button>
            </div>
          </div>
        )}

        {/* Lightning Address */}
        {showAddress && walletInfo.lightningAddress && (
          <div className="bg-gray-900/50 rounded-lg p-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-gray-400 text-sm">Lightning Address</span>
              <button
                onClick={handleCopyAddress}
                className="text-gray-400 hover:text-white transition-colors p-1 rounded"
                title={copied ? 'Copied!' : 'Copy address'}
              >
                {copied ? (
                  <Check className="w-4 h-4 text-green-400" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
              </button>
            </div>
            <div className="text-white font-mono text-sm break-all">
              {walletInfo.lightningAddress}
            </div>
            <p className="text-gray-500 text-xs mt-1">(inferred from alias)</p>
          </div>
        )}
      </div>

      {/* External Link */}
      {externalUrl && (
        <a
          href={externalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={`flex items-center justify-center gap-2 ${colors.primary} hover:opacity-80 text-sm transition-opacity mt-4 py-2 px-4 rounded-lg border border-current`}
        >
          <ExternalLink className="w-4 h-4" />
          Open {walletInfo.providerName} Wallet
        </a>
      )}
    </div>
  );
}

export default WalletInfoDisplay;
