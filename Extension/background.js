importScripts("nip19.js");

// Starting point for every account. Each account's own published relay lists
// (NIP-65 / NIP-17) get merged on top of these — see fetchRelayList.
const DEFAULT_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.nostr.band",
  "wss://relay.primal.net",
  "wss://nostr.wine",
];

const ALARM_NAME = "nostrCheck";
const CHECK_PERIOD_MINUTES = 60;
const LOOKBACK_SECONDS = 90 * 60; // overlap window so a slightly-late alarm never misses events
const RELAY_TIMEOUT_MS = 8000;
const MAX_SEEN_IDS = 500; // per account, oldest dropped first
const PROFILE_REFRESH_SECONDS = 24 * 60 * 60;
const RELAY_LIST_REFRESH_SECONDS = 24 * 60 * 60;
const MUTE_LIST_REFRESH_SECONDS = 6 * 60 * 60; // shorter: muting is an "act now" gesture
const MAX_RELAYS_PER_ACCOUNT = 12; // each relay costs 2 sockets per check
const GIFT_WRAP_FETCH_LIMIT = 200; // no `since` bound, so cap how many the relay sends back
// Mentions (1), legacy DMs (4), gift-wrapped DMs (1059). Excludes reactions
// (7), reposts (6/16), and everything else, even if a relay sends them anyway.
const ALLOWED_KINDS = new Set([1, 4, 1059]);

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: CHECK_PERIOD_MINUTES });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: CHECK_PERIOD_MINUTES });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) checkAll();
});

// The service worker's badge state resets whenever it's freshly loaded
// (reload, browser restart, idle respawn). Re-derive it from storage every
// time this script runs so the badge never goes stale/blank on its own.
getAccounts().then(updateBadge);

const DEFAULT_BADGE_COLOR = "#dd3333";

async function getAccounts() {
  const { accounts } = await chrome.storage.local.get({ accounts: [] });
  return accounts;
}

async function getBadgeColor() {
  const { badgeColor } = await chrome.storage.local.get({ badgeColor: DEFAULT_BADGE_COLOR });
  return badgeColor;
}

async function saveAccounts(accounts) {
  await chrome.storage.local.set({ accounts });
  await updateBadge(accounts);
}

async function updateBadge(accounts) {
  const total = accounts.reduce((sum, a) => sum + (a.unread || 0), 0);
  chrome.action.setBadgeText({ text: total > 0 ? String(total) : "" });
  chrome.action.setBadgeBackgroundColor({ color: await getBadgeColor() });
}

// Queries one relay with an arbitrary NIP-01 filter and resolves with the matching events.
function queryRelay(relayUrl, filter) {
  return new Promise((resolve) => {
    const events = [];
    const subId = "nn_" + Math.random().toString(36).slice(2);
    let settled = false;
    let ws;

    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        ws && ws.close();
      } catch (_) {}
      resolve(events);
    };

    const timeout = setTimeout(finish, RELAY_TIMEOUT_MS);

    try {
      ws = new WebSocket(relayUrl);
    } catch (_) {
      clearTimeout(timeout);
      finish();
      return;
    }

    ws.onopen = () => {
      ws.send(JSON.stringify(["REQ", subId, filter]));
    };

    ws.onmessage = (msg) => {
      let data;
      try {
        data = JSON.parse(msg.data);
      } catch (_) {
        return;
      }
      if (data[0] === "EVENT" && data[1] === subId) {
        events.push(data[2]);
      } else if (data[0] === "EOSE" && data[1] === subId) {
        clearTimeout(timeout);
        finish();
      } else if (data[0] === "CLOSED" && data[1] === subId) {
        // The relay is refusing this subscription outright — most often
        // "auth-required" from a relay that only serves DMs to an
        // authenticated recipient (NIP-42). We have no private key, so we
        // can never satisfy that. Give up immediately instead of sitting on
        // the socket for the full RELAY_TIMEOUT_MS.
        clearTimeout(timeout);
        finish();
      }
    };

    ws.onerror = () => {
      clearTimeout(timeout);
      finish();
    };
    ws.onclose = () => {
      clearTimeout(timeout);
      finish();
    };
  });
}

// Queries all relays in parallel but resolves as soon as the first one
// reports a non-empty result, instead of waiting for every relay to settle.
function queryRelaysFirst(filter, relays = DEFAULT_RELAYS) {
  return new Promise((resolve) => {
    let remaining = relays.length;
    let settled = false;
    const finish = (events) => {
      if (settled) return;
      settled = true;
      resolve(events);
    };
    relays.forEach((relay) => {
      queryRelay(relay, filter).then((events) => {
        remaining--;
        if (events.length > 0) finish(events);
        else if (remaining === 0) finish([]);
      });
    });
  });
}

// Fetches kind-0 profile metadata for an account and fills in account.name.
async function fetchProfile(account) {
  const filter = { kinds: [0], authors: [account.hex], limit: 1 };
  const events = await queryRelaysFirst(filter);

  let newest = null;
  for (const ev of events) {
    if (!newest || ev.created_at > newest.created_at) newest = ev;
  }

  if (newest) {
    try {
      const meta = JSON.parse(newest.content);
      account.name = meta.display_name || meta.name || null;
    } catch (_) {
      // malformed metadata content, leave name as-is
    }
  }
  account.lastProfileFetch = Math.floor(Date.now() / 1000);
  return account;
}

// Replaceable events (kinds 10000/10002/10050) exist in one copy per author,
// but relays fall out of sync and a stale copy is worse than useless for a
// mute list. Ask every relay and keep the newest version of each kind.
async function fetchNewestReplaceable(kinds, hex, relays) {
  const results = await Promise.allSettled(
    relays.map((relay) => queryRelay(relay, { kinds, authors: [hex] }))
  );

  const newestByKind = new Map();
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const ev of r.value) {
      if (!kinds.includes(ev.kind) || ev.pubkey !== hex) continue;
      const best = newestByKind.get(ev.kind);
      if (!best || ev.created_at > best.created_at) newestByKind.set(ev.kind, ev);
    }
  }
  return newestByKind;
}

// Relay lists are user-authored and routinely contain typos and junk
// ("wss://wss/nos.lol"), which would otherwise burn a socket and a timeout
// on every single check. Keep only well-formed ws(s) URLs with a real host.
function normalizeRelayUrl(raw) {
  if (typeof raw !== "string") return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch (_) {
    return null;
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") return null;
  if (!url.hostname.includes(".") && url.hostname !== "localhost") return null;
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}`;
}

// Merges the account's own published relay lists into the defaults:
//   kind 10002 (NIP-65) — where they read and write general activity
//   kind 10050 (NIP-17) — where they receive gift-wrapped DMs
// Both markers of a 10002 entry are kept: a notifier wants maximum coverage,
// and mentions turn up on an account's write relays as often as its read ones.
async function fetchRelayList(account) {
  const newest = await fetchNewestReplaceable([10002, 10050], account.hex, DEFAULT_RELAYS);

  const declared = [];
  const nip65 = newest.get(10002);
  if (nip65) {
    for (const t of nip65.tags) {
      if (t[0] === "r" && t[1]) declared.push(t[1]);
    }
  }
  const dmInbox = newest.get(10050);
  if (dmInbox) {
    for (const t of dmInbox.tags) {
      if (t[0] === "relay" && t[1]) declared.push(t[1]);
    }
  }

  // Defaults first so they survive the MAX_RELAYS_PER_ACCOUNT cap — they're
  // the ones known to answer unauthenticated queries.
  const merged = [];
  const seen = new Set();
  for (const raw of [...DEFAULT_RELAYS, ...declared]) {
    const url = normalizeRelayUrl(raw);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    merged.push(url);
  }

  account.relays = merged.slice(0, MAX_RELAYS_PER_ACCOUNT);
  account.lastRelayFetch = Math.floor(Date.now() / 1000);
  return account;
}

// Fetches the account's kind-10000 mute list (NIP-51).
//
// Only *public* mutes can be honored. NIP-51 lets a client put mutes in the
// event's `tags` (public) or NIP-04-encrypted into `content` (private), and
// most clients default to private. Decrypting those needs the account's
// private key, which this extension deliberately never holds — so an account
// whose mutes are all private will see no filtering here at all.
async function fetchMuteList(account) {
  const newest = await fetchNewestReplaceable([10000], account.hex, relaysFor(account));
  const muteList = newest.get(10000);

  const muted = [];
  if (muteList) {
    for (const t of muteList.tags) {
      if (t[0] === "p" && typeof t[1] === "string") muted.push(t[1].toLowerCase());
    }
  }

  account.mutedPubkeys = muted;
  account.lastMuteFetch = Math.floor(Date.now() / 1000);
  return account;
}

function relaysFor(account) {
  return account.relays && account.relays.length ? account.relays : DEFAULT_RELAYS;
}

// A kind-1 note with no "e" tags is a fresh top-level mention, always
// relevant. A kind-1 note with "e" tags is a reply inside a thread, and
// NIP-10 threads commonly "p"-tag every participant even when the reply is
// actually addressed to just one of them. By convention the last "p" tag is
// the direct reply target, so only count it if that's this account.
function isDirectlyAddressed(ev, hex) {
  if (ev.kind !== 1) return true;
  const hasReplyContext = ev.tags.some((t) => t[0] === "e");
  if (!hasReplyContext) return true;
  const pTags = ev.tags.filter((t) => t[0] === "p").map((t) => t[1]);
  return pTags.length > 0 && pTags[pTags.length - 1] === hex;
}

async function checkAccount(account) {
  const now = Math.floor(Date.now() / 1000);
  if (!account.name || now - (account.lastProfileFetch || 0) > PROFILE_REFRESH_SECONDS) {
    await fetchProfile(account);
  }
  // Relays first: the mute list is fetched from the account's own relays.
  if (!account.relays || now - (account.lastRelayFetch || 0) > RELAY_LIST_REFRESH_SECONDS) {
    await fetchRelayList(account);
  }
  if (!account.mutedPubkeys || now - (account.lastMuteFetch || 0) > MUTE_LIST_REFRESH_SECONDS) {
    await fetchMuteList(account);
  }

  // First-ever check for this account: pull its entire history. Every
  // check after that only needs to look back to the last successful check.
  const since = account.lastChecked ? account.lastChecked - LOOKBACK_SECONDS : 0;

  // Mentions (kind 1) and legacy DMs (kind 4) carry a real created_at, so an
  // incremental `since` filter is safe. Gift-wrapped DMs (kind 1059, NIP-59)
  // deliberately randomize created_at up to ~2 days into the past to avoid
  // timing analysis, so a `since` cutoff can cause relays to silently omit
  // a wrap that actually just arrived. Fetch those with no time bound at
  // all and rely purely on seenIds for dedup instead.
  const mentionFilter = { kinds: [1, 4], "#p": [account.hex], since };
  const giftWrapFilter = { kinds: [1059], "#p": [account.hex], limit: GIFT_WRAP_FETCH_LIMIT };

  const results = await Promise.allSettled(
    relaysFor(account).flatMap((relay) => [
      queryRelay(relay, mentionFilter),
      queryRelay(relay, giftWrapFilter),
    ])
  );

  // Some relays don't strictly honor the `kinds` filter, so re-check it here
  // rather than trusting whatever comes back (e.g. reactions leaking in).
  const byId = new Map();
  for (const r of results) {
    if (r.status === "fulfilled") {
      for (const ev of r.value) {
        if (ALLOWED_KINDS.has(ev.kind)) byId.set(ev.id, ev);
      }
    }
  }

  // Muted authors are dropped outright rather than recorded in seenIds: the
  // filter is re-applied on every check anyway, and leaving them out means
  // un-muting someone later surfaces their activity again instead of having
  // silently swallowed it. Note this can't touch gift-wrapped DMs (kind
  // 1059) — those carry a throwaway pubkey, so the real sender is unknowable
  // without the private key.
  // Normalized on read as well as on write: hex casing is not guaranteed, and
  // an account stored before fetchMuteList started lowercasing still works.
  const muted = new Set((account.mutedPubkeys || []).map((pk) => String(pk).toLowerCase()));
  const visible = [...byId.values()].filter((ev) => !muted.has((ev.pubkey || "").toLowerCase()));

  const seen = new Set(account.seenIds || []);
  const newEvents = visible.filter((ev) => !seen.has(ev.id));
  const newIds = newEvents.map((ev) => ev.id);

  // Returned as a delta rather than folded into account.unread here. This
  // function runs for many seconds of relay I/O, and the caller has to apply
  // the result to whatever the stored count is *now* — see checkAll.
  account.newCount = newEvents.filter((ev) => isDirectlyAddressed(ev, account.hex)).length;

  let seenIds = (account.seenIds || []).concat(newIds);
  if (seenIds.length > MAX_SEEN_IDS) {
    seenIds = seenIds.slice(seenIds.length - MAX_SEEN_IDS);
  }
  account.seenIds = seenIds;
  account.lastChecked = Math.floor(Date.now() / 1000);
  return account;
}

// Fields checkAccount is authoritative for. Everything else on the stored
// account (notably `unread`) belongs to whoever touched storage last.
const CHECK_RESULT_FIELDS = [
  "name",
  "lastProfileFetch",
  "relays",
  "lastRelayFetch",
  "mutedPubkeys",
  "lastMuteFetch",
  "seenIds",
  "lastChecked",
];

async function checkAll() {
  const accounts = await getAccounts();
  if (accounts.length === 0) return;

  // Work on copies: the stored objects must not be mutated in place, because
  // storage is re-read below and the two versions have to stay distinct.
  const checked = await Promise.all(
    accounts.map((account) => checkAccount({ ...account }))
  );

  // A check spends 8+ seconds on relay I/O, and a Dismiss can land at any
  // point in that window. Writing back the snapshot we started from would
  // silently resurrect the count the user just cleared, so re-read storage
  // and apply the new-event delta on top of the current value instead.
  const current = await getAccounts();
  const byNpub = new Map(checked.map((account) => [account.npub, account]));

  const merged = current.map((account) => {
    const result = byNpub.get(account.npub);
    if (!result) return account; // added while the check was running
    const updated = { ...account };
    for (const field of CHECK_RESULT_FIELDS) updated[field] = result[field];
    updated.unread = (account.unread || 0) + result.newCount;
    return updated;
  });

  await saveAccounts(merged);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      await handleMessage(msg, sendResponse);
    } catch (err) {
      sendResponse({ error: String((err && err.message) || err), accounts: await getAccounts() });
    }
  })();
  return true; // keep the message channel open for the async response
});

async function handleMessage(msg, sendResponse) {
  if (msg.type === "getState") {
    sendResponse({ accounts: await getAccounts(), badgeColor: await getBadgeColor() });
  } else if (msg.type === "setBadgeColor") {
    await chrome.storage.local.set({ badgeColor: msg.color });
    await updateBadge(await getAccounts());
    sendResponse({ ok: true });
  } else if (msg.type === "addNpub") {
    const hex = npubToHex(msg.npub.trim());
    if (!hex) {
      sendResponse({ error: "That doesn't look like a valid npub." });
      return;
    }
    const accounts = await getAccounts();
    if (accounts.some((a) => a.npub === msg.npub.trim())) {
      sendResponse({ error: "That npub is already being watched." });
      return;
    }
    const newAccount = {
      npub: msg.npub.trim(),
      hex,
      addedAt: Math.floor(Date.now() / 1000),
      unread: 0,
      seenIds: [],
      lastChecked: 0,
      name: null,
      lastProfileFetch: 0,
      relays: null,
      lastRelayFetch: 0,
      mutedPubkeys: null,
      lastMuteFetch: 0,
    };
    await fetchProfile(newAccount);
    accounts.push(newAccount);
    await saveAccounts(accounts);
    sendResponse({ accounts });
    checkAll();
  } else if (msg.type === "removeNpub") {
    let accounts = await getAccounts();
    accounts = accounts.filter((a) => a.npub !== msg.npub);
    await saveAccounts(accounts);
    sendResponse({ accounts });
  } else if (msg.type === "markRead") {
    const accounts = await getAccounts();
    const account = accounts.find((a) => a.npub === msg.npub);
    if (account) account.unread = 0;
    await saveAccounts(accounts);
    sendResponse({ accounts });
  } else if (msg.type === "markAllRead") {
    const accounts = await getAccounts();
    for (const account of accounts) account.unread = 0;
    await saveAccounts(accounts);
    sendResponse({ accounts });
  } else if (msg.type === "checkNow") {
    await checkAll();
    sendResponse({ accounts: await getAccounts() });
  }
}
