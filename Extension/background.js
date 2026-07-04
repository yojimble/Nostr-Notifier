importScripts("nip19.js");

const RELAYS = [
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
const GIFT_WRAP_FETCH_LIMIT = 200; // no `since` bound, so cap how many the relay sends back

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
function queryRelaysFirst(filter) {
  return new Promise((resolve) => {
    let remaining = RELAYS.length;
    let settled = false;
    const finish = (events) => {
      if (settled) return;
      settled = true;
      resolve(events);
    };
    RELAYS.forEach((relay) => {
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

async function checkAccount(account) {
  const now = Math.floor(Date.now() / 1000);
  if (!account.name || now - (account.lastProfileFetch || 0) > PROFILE_REFRESH_SECONDS) {
    await fetchProfile(account);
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
    RELAYS.flatMap((relay) => [
      queryRelay(relay, mentionFilter),
      queryRelay(relay, giftWrapFilter),
    ])
  );

  const byId = new Map();
  for (const r of results) {
    if (r.status === "fulfilled") {
      for (const ev of r.value) byId.set(ev.id, ev);
    }
  }

  const seen = new Set(account.seenIds || []);
  const newIds = [...byId.keys()].filter((id) => !seen.has(id));

  if (newIds.length > 0) {
    account.unread = (account.unread || 0) + newIds.length;
  }

  let seenIds = (account.seenIds || []).concat(newIds);
  if (seenIds.length > MAX_SEEN_IDS) {
    seenIds = seenIds.slice(seenIds.length - MAX_SEEN_IDS);
  }
  account.seenIds = seenIds;
  account.lastChecked = Math.floor(Date.now() / 1000);
  return account;
}

async function checkAll() {
  const accounts = await getAccounts();
  if (accounts.length === 0) return;
  const updated = await Promise.all(accounts.map((account) => checkAccount(account)));
  await saveAccounts(updated);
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
