const SNIPPETS = {
  dark: `/* Quick dark inversion */
html {
  filter: invert(0.92) hue-rotate(180deg);
}
img, video, picture, canvas, svg image {
  filter: invert(1) hue-rotate(180deg);
}`,
  font: `/* Clean readable typography */
body, p, li, input, button, textarea {
  font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif !important;
  -webkit-font-smoothing: antialiased;
}`,
  scrollbar: `/* Minimal scrollbar */
*::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}
*::-webkit-scrollbar-thumb {
  background: rgba(148, 163, 184, 0.4);
  border-radius: 999px;
}
*::-webkit-scrollbar-track {
  background: transparent;
}`,
  radius: `/* Softer rounded surfaces */
article, section, .card, button, input, select, textarea {
  border-radius: 10px !important;
}`,
  reading: `/* Comfortable reading width */
main, article {
  max-width: 820px !important;
  margin-left: auto !important;
  margin-right: auto !important;
  line-height: 1.65 !important;
}`
};

let currentTabId = null;
let currentHost = "";
let isInjectable = true;
let isPopout = false;
let stateRules = {};
let stateSettings = {};
let lastPicked = null;
let previewTimer = null;
let toastTimer = null;

const $ = (id) => document.getElementById(id);

function normalizeHost(input) {
  if (!input) return "";
  try {
    const u = input.includes("://") ? input : `https://${input}`;
    return new URL(u).host.toLowerCase();
  } catch {
    return String(input).replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
  }
}

function sendMsg(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!res || res.ok === false) {
        reject(new Error(res?.error || "Request failed"));
        return;
      }
      resolve(res);
    });
  });
}

function showToast(text, duration = 2000) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), duration);
}

function updateAgentStatus(wsState, errorMsg) {
  const pill = $("agentPill");
  const text = $("agentPillText");
  pill.classList.remove("connected", "connecting", "offline");
  if (wsState === "connected") {
    pill.classList.add("connected");
    text.textContent = "Agent On";
  } else if (wsState === "connecting") {
    pill.classList.add("connecting");
    text.textContent = "Linking";
  } else {
    pill.classList.add("offline");
    text.textContent = "Offline";
  }
  const errEl = $("bridgeError");
  if (errorMsg && wsState !== "connected") {
    errEl.textContent = errorMsg;
    errEl.classList.remove("hidden");
  } else {
    errEl.classList.add("hidden");
  }
}

function updateCssCount() {
  $("cssCount").textContent = `${$("cssEditor").value.length} chars`;
}

function loadHostIntoEditor(host) {
  currentHost = normalizeHost(host);
  $("hostBadge").textContent = currentHost || "restricted";
  $("hostBadge").title = currentHost || "No editable site";

  const rule = stateRules[currentHost];
  $("cssEditor").value = rule?.css || "";
  $("siteToggle").checked = rule ? Boolean(rule.enabled) : true;
  updateCssCount();
}

function renderPicked() {
  if (!lastPicked || !lastPicked.selector) {
    $("pickedCard").classList.add("hidden");
    $("noPickedMsg").classList.remove("hidden");
    return;
  }
  $("pickedCard").classList.remove("hidden");
  $("noPickedMsg").classList.add("hidden");
  $("quickSelector").value = lastPicked.selector;
  const dims = lastPicked.rect ? `${lastPicked.rect.width}×${lastPicked.rect.height}` : "";
  const fs = lastPicked.computed?.fontSize || "";
  const col = lastPicked.computed?.color || "";
  const bg = lastPicked.computed?.backgroundColor || "";
  $("pickedMeta").textContent = `<${lastPicked.tag}> ${dims}  font: ${fs}\ncolor: ${col}  bg: ${bg}`;
}

function renderSitesList() {
  const container = $("sitesList");
  container.textContent = "";
  const filter = $("siteSearch").value.trim().toLowerCase();
  const entries = Object.values(stateRules)
    .filter((r) => !filter || r.host.toLowerCase().includes(filter))
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = filter ? "No saved sites match your filter." : "No saved site styles yet.";
    container.appendChild(empty);
    return;
  }

  for (const rule of entries) {
    const row = document.createElement("div");
    row.className = "site-row";

    const info = document.createElement("div");
    info.className = "site-info";
    info.addEventListener("click", () => {
      loadHostIntoEditor(rule.host);
      switchTab("css");
    });

    const hostEl = document.createElement("div");
    hostEl.className = "site-host";
    hostEl.textContent = rule.host;

    const metaEl = document.createElement("div");
    metaEl.className = "site-meta";
    metaEl.textContent = `${(rule.css || "").length} chars • ${rule.enabled ? "Enabled" : "Disabled"}`;

    info.appendChild(hostEl);
    info.appendChild(metaEl);

    const actions = document.createElement("div");
    actions.className = "site-actions";

    const sw = document.createElement("label");
    sw.className = "switch";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(rule.enabled);
    cb.addEventListener("change", async () => {
      const res = await sendMsg({
        type: "toggleCss",
        payload: { host: rule.host, enabled: cb.checked }
      });
      stateRules[rule.host] = res.rule;
      if (rule.host === currentHost) {
        $("siteToggle").checked = res.rule.enabled;
      }
      renderSitesList();
      showToast(`${rule.host} ${res.rule.enabled ? "enabled" : "disabled"}`);
    });
    const sl = document.createElement("span");
    sl.className = "slider";
    sw.appendChild(cb);
    sw.appendChild(sl);

    const del = document.createElement("button");
    del.className = "btn danger";
    del.textContent = "×";
    del.title = `Delete CSS for ${rule.host}`;
    del.style.padding = "3px 8px";
    del.addEventListener("click", async () => {
      await sendMsg({ type: "deleteCss", payload: { host: rule.host } });
      delete stateRules[rule.host];
      if (rule.host === currentHost) {
        $("cssEditor").value = "";
        updateCssCount();
      }
      renderSitesList();
      showToast(`Deleted ${rule.host}`);
    });

    actions.appendChild(sw);
    actions.appendChild(del);
    row.appendChild(info);
    row.appendChild(actions);
    container.appendChild(row);
  }
}

function switchTab(name) {
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === name);
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${name}`);
  });
  if (name === "sites") renderSitesList();
  if (name === "inspect") renderPicked();
}

function scheduleLivePreview() {
  if (!$("livePreviewToggle").checked || !isInjectable || !currentHost) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    try {
      await sendMsg({
        type: "previewCss",
        payload: { tabId: currentTabId, css: $("cssEditor").value }
      });
    } catch {
      // Ignore transient preview errors on restricted/closed tabs.
    }
  }, 160);
}

async function saveCurrentCss() {
  if (!currentHost) {
    showToast("No editable website selected");
    return;
  }
  const css = $("cssEditor").value;
  const enabled = $("siteToggle").checked;
  const res = await sendMsg({
    type: "saveCss",
    payload: { host: currentHost, tabId: currentTabId, css, enabled, mode: "replace" }
  });
  stateRules[currentHost] = res.rule;
  renderSitesList();
  showToast(`Saved & applied to ${currentHost}`);
}

function bridgeHttpBase() {
  const wsUrl = $("bridgeUrl").value.trim() || "ws://127.0.0.1:43210/ws";
  try {
    const u = new URL(wsUrl);
    const proto = u.protocol === "wss:" ? "https:" : "http:";
    return `${proto}//${u.host}`;
  } catch {
    return "http://127.0.0.1:43210";
  }
}

function bindEvents() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("popoutBtn").addEventListener("click", () => {
    const url = chrome.runtime.getURL(
      `popup.html?popout=1&tabId=${encodeURIComponent(currentTabId || "")}&host=${encodeURIComponent(currentHost || "")}`
    );
    chrome.tabs.create({ url });
    window.close();
  });

  $("siteToggle").addEventListener("change", async () => {
    if (!currentHost) return;
    try {
      const res = await sendMsg({
        type: "toggleCss",
        payload: { host: currentHost, tabId: currentTabId, enabled: $("siteToggle").checked }
      });
      stateRules[currentHost] = res.rule;
      showToast(res.rule.enabled ? "Custom CSS enabled" : "Custom CSS disabled");
    } catch (err) {
      showToast(err.message);
    }
  });

  const editor = $("cssEditor");
  editor.addEventListener("input", () => {
    updateCssCount();
    scheduleLivePreview();
  });
  editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      editor.value = `${editor.value.slice(0, start)}  ${editor.value.slice(end)}`;
      editor.selectionStart = editor.selectionEnd = start + 2;
      updateCssCount();
      scheduleLivePreview();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveCurrentCss().catch((err) => showToast(err.message));
    }
  });

  document.querySelectorAll("[data-snippet]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const snippet = SNIPPETS[chip.dataset.snippet];
      if (!snippet) return;
      const cur = editor.value.trimEnd();
      editor.value = cur ? `${cur}\n\n${snippet}\n` : `${snippet}\n`;
      updateCssCount();
      scheduleLivePreview();
      showToast(`Inserted ${chip.textContent} snippet`);
    });
  });

  $("saveCssBtn").addEventListener("click", () => {
    saveCurrentCss().catch((err) => showToast(err.message));
  });

  $("revertCssBtn").addEventListener("click", async () => {
    loadHostIntoEditor(currentHost);
    if (isInjectable && currentTabId) {
      try {
        await sendMsg({ type: "previewCss", payload: { tabId: currentTabId, revert: true } });
      } catch {
        // Ignore.
      }
    }
    showToast("Reverted to saved CSS");
  });

  $("deleteCssBtn").addEventListener("click", async () => {
    if (!currentHost) return;
    await sendMsg({ type: "deleteCss", payload: { host: currentHost, tabId: currentTabId } });
    delete stateRules[currentHost];
    editor.value = "";
    updateCssCount();
    renderSitesList();
    showToast(`Deleted CSS for ${currentHost}`);
  });

  $("pickElementBtn").addEventListener("click", async () => {
    try {
      await sendMsg({ type: "startPicker", tabId: currentTabId });
      if (!isPopout) {
        window.close();
      } else {
        showToast("Picker activated on target tab");
      }
    } catch (err) {
      showToast(err.message, 3000);
    }
  });

  $("highlightPickedBtn").addEventListener("click", async () => {
    const sel = $("quickSelector").value.trim();
    if (!sel) return;
    try {
      const res = await sendMsg({
        type: "highlight",
        payload: { tabId: currentTabId, selector: sel, durationMs: 2500 }
      });
      showToast(`Highlighted ${res.matched} element(s)`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $("appendQuickRuleBtn").addEventListener("click", async () => {
    const sel = $("quickSelector").value.trim();
    if (!sel) {
      showToast("Enter a CSS selector first");
      return;
    }
    const decls = [];
    if ($("bHide").checked) {
      decls.push("  display: none !important;");
    } else {
      decls.push(`  color: ${$("bColor").value} !important;`);
      decls.push(`  background-color: ${$("bBg").value} !important;`);
      if ($("bFontSize").value) decls.push(`  font-size: ${$("bFontSize").value}px !important;`);
      if ($("bRadius").value !== "") decls.push(`  border-radius: ${$("bRadius").value}px !important;`);
      if ($("bPadding").value.trim()) decls.push(`  padding: ${$("bPadding").value.trim()} !important;`);
    }
    const block = `${sel} {\n${decls.join("\n")}\n}`;
    const cur = $("cssEditor").value.trimEnd();
    $("cssEditor").value = cur ? `${cur}\n\n${block}\n` : `${block}\n`;
    updateCssCount();
    switchTab("css");
    await saveCurrentCss();
  });

  $("siteSearch").addEventListener("input", renderSitesList);

  $("exportBtn").addEventListener("click", async () => {
    const data = await sendMsg({ type: "exportCss" });
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "styleagent-rules.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported styleagent-rules.json");
  });

  $("importBtn").addEventListener("click", () => $("importFile").click());
  $("importFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const rules = parsed.rules || parsed;
      const res = await sendMsg({ type: "importCss", payload: { rules, merge: true } });
      const fresh = await sendMsg({ type: "getPopupState" });
      stateRules = fresh.rules || {};
      loadHostIntoEditor(currentHost);
      renderSitesList();
      showToast(`Imported ${res.imported} site rule(s)`);
    } catch (err) {
      showToast(`Import failed: ${err.message}`, 3500);
    } finally {
      e.target.value = "";
    }
  });

  $("saveAgentBtn").addEventListener("click", async () => {
    try {
      const res = await sendMsg({
        type: "saveSettings",
        payload: {
          bridgeUrl: $("bridgeUrl").value.trim() || "ws://127.0.0.1:43210/ws",
          bridgeEnabled: $("bridgeEnabled").checked,
          authToken: $("authToken").value.trim(),
          webhookUrl: $("webhookUrl").value.trim()
        }
      });
      stateSettings = res.settings;
      updateAgentStatus(res.wsState, res.lastError);
      showToast("Bridge settings saved");
      setTimeout(refreshStatusOnly, 600);
    } catch (err) {
      showToast(err.message);
    }
  });

  $("reconnectBtn").addEventListener("click", async () => {
    const res = await sendMsg({ type: "reconnectBridge" });
    updateAgentStatus(res.wsState, res.lastError);
    setTimeout(refreshStatusOnly, 600);
    showToast("Reconnecting...");
  });

  $("copyBaseUrlBtn").addEventListener("click", async () => {
    const base = bridgeHttpBase();
    try {
      await navigator.clipboard.writeText(base);
      showToast(`Copied ${base}`);
    } catch {
      showToast(base);
    }
  });
}

async function refreshStatusOnly() {
  try {
    const state = await sendMsg({ type: "getPopupState" });
    updateAgentStatus(state.wsState, state.lastError);
  } catch {
    // Ignore.
  }
}

async function init() {
  const params = new URLSearchParams(location.search);
  isPopout = params.get("popout") === "1";
  if (isPopout) {
    document.body.classList.add("popout");
    $("popoutBtn").classList.add("hidden");
  }

  bindEvents();

  const state = await sendMsg({ type: "getPopupState" });
  stateRules = state.rules || {};
  stateSettings = state.settings || {};
  lastPicked = state.lastPicked || null;

  $("bridgeUrl").value = stateSettings.bridgeUrl || "ws://127.0.0.1:43210/ws";
  $("bridgeEnabled").checked = stateSettings.bridgeEnabled !== false;
  $("authToken").value = stateSettings.authToken || "";
  $("webhookUrl").value = stateSettings.webhookUrl || "";
  updateAgentStatus(state.wsState, state.lastError);

  const paramTabId = params.get("tabId");
  const paramHost = params.get("host");

  if (paramHost) {
    currentTabId = paramTabId ? Number(paramTabId) : null;
    loadHostIntoEditor(paramHost);
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      currentTabId = tab.id;
      isInjectable = /^(https?|file):\/\//i.test(tab.url || "") &&
        !/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(tab.url || "");
      if (!isInjectable) {
        $("restrictedNotice").classList.remove("hidden");
      }
      loadHostIntoEditor(tab.url);
    }
  }

  renderPicked();
  renderSitesList();
  setInterval(refreshStatusOnly, 2500);
}

init().catch((err) => showToast(err.message, 4000));