# Nostr Notifier

A small Chrome/Chromium browser extension that watches one or more Nostr
accounts (by `npub`) for new mentions and DMs, and shows an unread count on
the toolbar icon — without ever touching your private key.

## What it does

- Add any number of `npub1...` public keys via the popup.
- Once an hour (and any time you click the refresh button), it queries a
  set of public relays for events tagging your pubkey:
  - kind `1` — mentions/replies
  - kind `4` — legacy encrypted DMs
  - kind `1059` — NIP-17 gift-wrapped DMs
- It only detects that something arrived — it never decrypts DM content,
  and no private key is ever used or stored.
- The toolbar badge shows the total unread count across all watched
  accounts, in a colour you can customise. The popup lists each account
  with a dot that lights up when it has unread activity.

## Installing

**From a release (recommended):**

1. Download `nostr-notifier-vX.Y.Z.zip` from the [Releases](../../releases) page and unzip it.
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the unzipped folder.
5. Pin the extension (puzzle-piece icon in the toolbar → pin) so the badge is always visible.

**From source:** clone this repo and load the `Extension` folder the same way (steps 2–5 above).

## Using it

1. Click the extension icon.
2. Paste an `npub1...` into the input box and click **Add**. On first add,
   it does a backlog catch-up pull of that account's mentions/DMs (not just
   the last hour); after that it only checks for what's new since the last
   check. This isn't a guaranteed complete history — see Known limitations.
3. Repeat for each account you want watched.
4. Click the refresh icon (⟳) any time to check immediately instead of
   waiting for the hourly background check.
5. When an account has unread activity, click **Dismiss** to clear it, or
   **Dismiss all** to clear every account at once.
6. Click the settings cog to change the notification badge colour — it's
   applied to the toolbar badge and the in-popup unread indicators alike.

## Known limitations

- The relay list is hardcoded in `Extension/background.js` (`RELAYS`).
- No decryption, so DM content/sender is never shown — only "you have N
  new items."
- The first-ever check for an account isn't a guaranteed complete history:
  gift-wrapped DMs (kind `1059`) are capped at 200 events per relay, and
  mentions/legacy DMs (kinds `1` and `4`) are subject to whatever default
  limit each relay applies server-side, since no explicit cap is requested
  for those. Accounts with a very large backlog on a given relay may not
  see everything that far back.
- Chrome may unload the background service worker between checks (normal
  for Manifest V3); the hourly `chrome.alarms` timer wakes it back up
  regardless, and the badge is re-derived from storage every time the
  worker starts, so this doesn't affect correctness.

## License

See [LICENSE](LICENSE).
