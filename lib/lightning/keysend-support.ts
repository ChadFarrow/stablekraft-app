/**
 * Does the wallet say that its `keysend()` works? `methods` is what its `getInfo()` lists: an extension says
 * `keysend`. A wallet over Nostr Wallet Connect says `pay_keysend`, and the wallet library hands that on as
 * `payKeysend`. `multiKeysend` is no answer: `keysend()` sends `pay_keysend`, which such a wallet may refuse.
 */
export function advertisesKeysend(methods: readonly string[]): boolean {
  return methods.includes('keysend') || methods.includes('payKeysend');
}
