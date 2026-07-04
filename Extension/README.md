# Nostr Notifier (Chrome extension, v0.1)

Watches any number of Nostr accounts (by npub) for new mentions and DMs, and
lights up a badge dot on the toolbar icon when something new arrives.

## What it does

- Add one or more `npub1...` public keys via the popup.
- Every hour (configurable in `background.js`), it queries a default set of
  public relays for:
  - kind `1` events tagging your pubkey (mentions/replies)
  - kind `4` events tagging your pubkey (legacy encrypted DMs)
  - kind `1059` events tagging your pubkey (NIP-17 gift-wrapped DMs)
- No private keys are ever used or stored — this only detects *that*
  something arrived, using public metadata. It does not decrypt DM content.
- The toolbar badge shows the total unread count across all watched
  accounts. Click the icon to see which accounts have new activity and mark
  them read.

## Loading it in Chrome

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select this `Extension` folder
5. Pin the extension (puzzle-piece icon in the toolbar → pin) so the badge
   is always visible

## Using it

1. Click the extension icon
2. Paste an `npub1...` into the input box and click **Add**
3. Repeat for each account you want watched
4. Click the refresh icon (⟳) any time to check immediately instead of
   waiting for the hourly alarm
5. When a dot lights up next to an account, click **Dismiss** to clear it
   (or **Dismiss all** to clear every account at once)

## Known limitations (v0.1)

- Relay list is hardcoded in `background.js` (`RELAYS`) — edit that array to
  add/remove relays.
- No decryption, so DM content/sender is never shown, only "you have N new
  items."
- The first check for a newly-added account does a backlog catch-up, but
  it's not a guaranteed complete history: gift-wrapped DMs (kind `1059`)
  are capped at 200 per relay, and mentions/legacy DMs (kinds `1`/`4`) are
  subject to each relay's own default limit. Very large backlogs may not
  be fully retrieved.
- Chrome may unload the background service worker between checks (normal
  for Manifest V3) — the hourly `chrome.alarms` timer wakes it back up
  regardless, so this doesn't affect correctness.
- Not yet tested on Kiwi Browser (Android) — should work as-is since Kiwi
  supports the same Chromium extension APIs, but hasn't been verified.
