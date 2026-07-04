const addForm = document.getElementById("addForm");
const npubInput = document.getElementById("npubInput");
const errorMsg = document.getElementById("errorMsg");
const accountList = document.getElementById("accountList");
const emptyMsg = document.getElementById("emptyMsg");
const statusMsg = document.getElementById("statusMsg");
const checkNowBtn = document.getElementById("checkNow");
const dismissAllBtn = document.getElementById("dismissAll");
const settingsBtn = document.getElementById("settingsBtn");
const settingsPanel = document.getElementById("settingsPanel");
const badgeColorInput = document.getElementById("badgeColorInput");
const DEFAULT_BADGE_COLOR = "#dd3333";

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function shorten(npub) {
  return npub.length > 20 ? npub.slice(0, 10) + "…" + npub.slice(-6) : npub;
}

function render(accounts) {
  accountList.innerHTML = "";
  emptyMsg.style.display = accounts.length === 0 ? "block" : "none";

  for (const account of accounts) {
    const li = document.createElement("li");

    const dot = document.createElement("span");
    dot.className = "dot" + (account.unread > 0 ? " lit" : "");

    const npubSpan = document.createElement("span");
    npubSpan.className = "npub";
    npubSpan.textContent = account.name || shorten(account.npub);
    npubSpan.title = account.name ? `${account.name}\n${account.npub}` : account.npub;

    const count = document.createElement("span");
    count.className = "unreadCount";
    count.textContent = account.unread > 0 ? String(account.unread) : "";

    const markRead = document.createElement("button");
    markRead.className = "markRead";
    markRead.textContent = "Dismiss";
    markRead.disabled = !(account.unread > 0);
    markRead.addEventListener("click", async () => {
      const res = await send({ type: "markRead", npub: account.npub });
      render(res.accounts);
    });

    const removeBtn = document.createElement("button");
    removeBtn.className = "removeBtn";
    removeBtn.textContent = "✕";
    removeBtn.title = "Stop watching this account";
    removeBtn.addEventListener("click", async () => {
      const res = await send({ type: "removeNpub", npub: account.npub });
      render(res.accounts);
    });

    li.append(dot, npubSpan, count, markRead, removeBtn);
    accountList.appendChild(li);
  }
}

addForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorMsg.textContent = "";
  const npub = npubInput.value.trim();
  if (!npub) return;
  const res = await send({ type: "addNpub", npub });
  if (res.error) {
    errorMsg.textContent = res.error;
    return;
  }
  npubInput.value = "";
  render(res.accounts);
});

dismissAllBtn.addEventListener("click", async () => {
  const res = await send({ type: "markAllRead" });
  render(res.accounts);
});

settingsBtn.addEventListener("click", () => {
  settingsPanel.classList.toggle("hidden");
});

function applyBadgeColor(color) {
  document.documentElement.style.setProperty("--badge-color", color);
}

badgeColorInput.addEventListener("input", async () => {
  applyBadgeColor(badgeColorInput.value);
  await send({ type: "setBadgeColor", color: badgeColorInput.value });
});

checkNowBtn.addEventListener("click", async () => {
  checkNowBtn.classList.add("spinning");
  statusMsg.textContent = "Checking…";
  const res = await send({ type: "checkNow" });
  checkNowBtn.classList.remove("spinning");
  statusMsg.textContent = "Checked just now";
  render(res.accounts);
});

(async () => {
  const res = await send({ type: "getState" });
  render(res.accounts);
  const color = res.badgeColor || DEFAULT_BADGE_COLOR;
  badgeColorInput.value = color;
  applyBadgeColor(color);
})();
