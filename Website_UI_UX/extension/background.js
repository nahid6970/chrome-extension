const DEFAULT_SETTINGS = {
  bridgeUrl: "ws://127.0.0.1:43210/ws",
  bridgeEnabled: true,
  authToken: "",
  webhookUrl: ""
};

const RECONNECT_ALARM = "styleagent-reconnect";
const KEEPALIVE_INTERVAL_MS = 20000;

let ws = null;
let wsState = "disconnected"; // disconnected | connecting | connected
let reconnectTimer = null;
let reconnectDelayMs = 2000;
let keepaliveTimer = null;
let lastError = "";
let lastPicked = null;
let connectAttemptId = 0;

// Serializes CSS injection/removal per tab to prevent races during rapid edits.
const tabQueues = new Map();

function normalizeHost(input) {
  if (!input || typeof input !== "string") return "";
  const trimmed = input.trim();
  if (!trimmed) return "";
  try {
    const withProto = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    return new URL(withProto).host.toLowerCase();
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
  }
}

function isInjectableUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) {
    return false;
  }
  return /^(https?|file):\/\//i.test(url);
}

async function getSettings() {
  const data = await chrome.storage.local.get({ settings: DEFAULT_SETTINGS });
  return { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ settings: next });
  return next;
}

async function getAllRules() {
  const data = await chrome.storage.local.get({ rules: {} });
  return data.rules || {};
}

async function saveAllRules(rules) {
  await chrome.storage.local.set({ rules });
}

async function getRuleForHost(host) {
  const h = normalizeHost(host);
  if (!h) return null;
  const rules = await getAllRules();
  return rules[h] || null;
}

async function getInjectedMap() {
  try {
    const data = await chrome.storage.session.get({ injectedByTab: {} });
    return data.injectedByTab || {};
  } catch {
    return {};
  }
}

async function setInjectedCss(tabId, css, isPreview = false) {
  const key = String(tabId);
  const map = await getInjectedMap();
  if (css) {
    map[key] = { css, isPreview };
  } else {
    delete map[key];
  }
  try {
    await chrome.storage.session.set({ injectedByTab: map });
  } catch {
    // Ignore if session storage is unavailable.
  }
}

function runInTabQueue(tabId, fn) {
  const prev = tabQueues.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (tabQueues.get(tabId) === next) {
      tabQueues.delete(tabId);
    }
  });
  tabQueues.set(tabId, next);
  return next;
}

async function applyCssToTab(tabId, css, options = {}) {
  const { isPreview = false, skipIfSame = false } = options;
  return runInTabQueue(tabId, async () => {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      await setInjectedCss(tabId, "");
      return { applied: false, reason: "tab_not_found" };
    }
    if (!isInjectableUrl(tab.url)) {
      return { applied: false, reason: "restricted_url" };
    }

    const map = await getInjectedMap();
    const prevEntry = map[String(tabId)] || null;
    const prevCss = prevEntry ? prevEntry.css : "";
    const nextCss = typeof css === "string" ? css : "";

    if (skipIfSame && prevCss === nextCss && (!prevEntry || prevEntry.isPreview === isPreview)) {
      return { applied: true, unchanged: true };
    }

    if (prevCss) {
      try {
        await chrome.scripting.removeCSS({
          target: { tabId, allFrames: false },
          css: prevCss,
          origin: "AUTHOR"
        });
      } catch {
        // Previous document may already be gone; safe to ignore.
      }
    }

    if (nextCss.trim()) {
      try {
        await chrome.scripting.insertCSS({
          target: { tabId, allFrames: false },
          css: nextCss,
          origin: "AUTHOR"
        });
        await setInjectedCss(tabId, nextCss, isPreview);
        return { applied: true, length: nextCss.length };
      } catch (err) {
        await setInjectedCss(tabId, "");
        return { applied: false, error: err?.message || String(err) };
      }
    } else {
      await setInjectedCss(tabId, "");
      return { applied: true, cleared: true };
    }
  });
}

async function updateBadgeForTab(tab) {
  if (!tab || !tab.id) return;
  try {
    const host = normalizeHost(tab.url);
    const rule = host ? await getRuleForHost(host) : null;
    const active = Boolean(rule && rule.enabled && rule.css && rule.css.trim());
    await chrome.action.setBadgeText({ tabId: tab.id, text: active ? "CSS" : "" });
    if (active) {
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#6366f1" });
    }
  } catch {
    // Tab may have closed.
  }
}

async function syncSavedCssToTab(tabId, options = {}) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  await updateBadgeForTab(tab);
  if (!isInjectableUrl(tab.url)) return;
  const host = normalizeHost(tab.url);
  const rule = await getRuleForHost(host);
  const css = rule && rule.enabled ? rule.css : "";
  await applyCssToTab(tabId, css, { isPreview: false, skipIfSame: Boolean(options.skipIfSame) });
}

async function syncSavedCssToHost(host) {
  const targetHost = normalizeHost(host);
  if (!targetHost) return 0;
  const rule = await getRuleForHost(targetHost);
  const css = rule && rule.enabled ? rule.css : "";
  const tabs = await chrome.tabs.query({});
  let count = 0;
  for (const tab of tabs) {
    if (tab.id && normalizeHost(tab.url) === targetHost) {
      await applyCssToTab(tab.id, css, { isPreview: false });
      await updateBadgeForTab(tab);
      count += 1;
    }
  }
  return count;
}

async function resolveTab(tabId) {
  if (tabId !== undefined && tabId !== null && tabId !== "") {
    const numeric = Number(tabId);
    if (!Number.isNaN(numeric)) {
      return await chrome.tabs.get(numeric);
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active) return active;
  const [fallback] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (fallback) return fallback;
  throw new Error("No active tab found");
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { action: "ping" });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      });
      return true;
    } catch (err) {
      throw new Error(`Cannot access tab content script: ${err?.message || String(err)}`);
    }
  }
}

async function sendToTab(tabId, message) {
  const tab = await resolveTab(tabId);
  if (!isInjectableUrl(tab.url)) {
    throw new Error(`Cannot inspect restricted URL: ${tab.url}`);
  }
  await ensureContentScript(tab.id);
  const response = await chrome.tabs.sendMessage(tab.id, message);
  if (!response) {
    throw new Error("Empty response from content script");
  }
  if (response.ok === false) {
    throw new Error(response.error || "Content script error");
  }
  return response;
}

function summarizeTab(tab, rules) {
  const host = normalizeHost(tab.url);
  const rule = host ? rules[host] : null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title || "",
    url: tab.url || "",
    host,
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    injectable: isInjectableUrl(tab.url),
    hasCustomCss: Boolean(rule && rule.css && rule.css.trim()),
    cssEnabled: Boolean(rule && rule.enabled),
    cssBytes: rule && rule.css ? rule.css.length : 0
  };
}

async function saveCssRule({ host, tabId, css, enabled, mode = "replace", notes }) {
  let targetHost = normalizeHost(host);
  if (!targetHost) {
    const tab = await resolveTab(tabId);
    targetHost = normalizeHost(tab.url);
  }
  if (!targetHost) {
    throw new Error("Could not determine target host");
  }

  const rules = await getAllRules();
  const existing = rules[targetHost] || {
    host: targetHost,
    css: "",
    enabled: true,
    notes: "",
    updatedAt: new Date().toISOString()
  };

  let nextCss = typeof css === "string" ? css : existing.css;
  if (mode === "append" && typeof css === "string" && css.trim()) {
    nextCss = existing.css && existing.css.trim()
      ? `${existing.css.trimEnd()}\n\n${css.trimStart()}`
      : css;
  }

  const nextRule = {
    host: targetHost,
    css: nextCss,
    enabled: typeof enabled === "boolean" ? enabled : existing.enabled,
    notes: typeof notes === "string" ? notes : (existing.notes || ""),
    updatedAt: new Date().toISOString()
  };

  rules[targetHost] = nextRule;
  await saveAllRules(rules);
  const tabsUpdated = await syncSavedCssToHost(targetHost);

  emitBridgeEvent("css_updated", {
    host: targetHost,
    enabled: nextRule.enabled,
    cssBytes: nextRule.css.length,
    mode,
    tabsUpdated
  });

  return { rule: nextRule, tabsUpdated };
}

async function deleteCssRule({ host, tabId }) {
  let targetHost = normalizeHost(host);
  if (!targetHost) {
    const tab = await resolveTab(tabId);
    targetHost = normalizeHost(tab.url);
  }
  if (!targetHost) {
    throw new Error("Could not determine target host");
  }
  const rules = await getAllRules();
  const existed = Boolean(rules[targetHost]);
  delete rules[targetHost];
  await saveAllRules(rules);
  const tabsUpdated = await syncSavedCssToHost(targetHost);
  emitBridgeEvent("css_deleted", { host: targetHost, existed, tabsUpdated });
  return { host: targetHost, deleted: existed, tabsUpdated };
}

async function toggleCssRule({ host, tabId, enabled }) {
  let targetHost = normalizeHost(host);
  if (!targetHost) {
    const tab = await resolveTab(tabId);
    targetHost = normalizeHost(tab.url);
  }
  if (!targetHost) {
    throw new Error("Could not determine target host");
  }
  const rules = await getAllRules();
  const existing = rules[targetHost] || {
    host: targetHost,
    css: "",
    enabled: true,
    notes: "",
    updatedAt: new Date().toISOString()
  };
  existing.enabled = typeof enabled === "boolean" ? enabled : !existing.enabled;
  existing.updatedAt = new Date().toISOString();
  rules[targetHost] = existing;
  await saveAllRules(rules);
  const tabsUpdated = await syncSavedCssToHost(targetHost);
  emitBridgeEvent("css_toggled", { host: targetHost, enabled: existing.enabled, tabsUpdated });
  return { rule: existing, tabsUpdated };
}

async function handleBridgeRpc(action, params = {}) {
  switch (action) {
    case "ping": {
      return { pong: true, version: chrome.runtime.getManifest().version };
    }
    case "list_tabs": {
      const [tabs, rules] = await Promise.all([
        chrome.tabs.query({}),
        getAllRules()
      ]);
      return { tabs: tabs.map((t) => summarizeTab(t, rules)) };
    }
    case "get_page_info": {
      const tab = await resolveTab(params.tabId);
      const rules = await getAllRules();
      const summary = summarizeTab(tab, rules);
      let page = null;
      if (isInjectableUrl(tab.url)) {
        const res = await sendToTab(tab.id, { action: "getPageInfo" });
        page = res.data;
      }
      return { tab: summary, page };
    }
    case "get_dom": {
      const tab = await resolveTab(params.tabId);
      const res = await sendToTab(tab.id, {
        action: "getDom",
        params: {
          mode: params.mode || "simplified",
          selector: params.selector || "body",
          maxDepth: Number(params.maxDepth) || 6,
          maxLength: Number(params.maxLength) || 40000,
          includeClasses: params.includeClasses !== false,
          includeStyles: Boolean(params.includeStyles),
          includeRects: Boolean(params.includeRects)
        }
      });
      return {
        tabId: tab.id,
        url: tab.url,
        host: normalizeHost(tab.url),
        title: tab.title,
        ...res.data
      };
    }
    case "capture_screenshot": {
      const tab = await resolveTab(params.tabId);
      if (!tab.active && params.focus) {
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        await new Promise((r) => setTimeout(r, 150));
      } else if (!tab.active) {
        throw new Error("Target tab is not active in its window. Pass focus=true or switch to that tab.");
      }
      const format = params.format === "jpeg" ? "jpeg" : "png";
      const captureOpts = format === "jpeg"
        ? { format: "jpeg", quality: Math.min(100, Math.max(10, Number(params.quality) || 85)) }
        : { format: "png" };
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, captureOpts);
      const commaIdx = dataUrl.indexOf(",");
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
      let pageMeta = {};
      if (isInjectableUrl(tab.url)) {
        try {
          const info = await sendToTab(tab.id, { action: "getPageInfo" });
          pageMeta = {
            viewport: info.data.viewport,
            devicePixelRatio: info.data.devicePixelRatio
          };
        } catch {
          // Optional metadata.
        }
      }
      return {
        tabId: tab.id,
        url: tab.url,
        host: normalizeHost(tab.url),
        title: tab.title,
        mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
        format,
        dataUrl,
        base64,
        ...pageMeta
      };
    }
    case "get_styles": {
      const tab = await resolveTab(params.tabId);
      const res = await sendToTab(tab.id, {
        action: "getStyles",
        params: {
          selector: params.selector,
          properties: params.properties,
          limit: Number(params.limit) || 15
        }
      });
      return {
        tabId: tab.id,
        url: tab.url,
        host: normalizeHost(tab.url),
        ...res.data
      };
    }
    case "highlight": {
      const tab = await resolveTab(params.tabId);
      const res = await sendToTab(tab.id, {
        action: "highlight",
        params: {
          selector: params.selector,
          durationMs: Number(params.durationMs) || 2500
        }
      });
      return { tabId: tab.id, ...res.data };
    }
    case "inspect_point": {
      const tab = await resolveTab(params.tabId);
      const res = await sendToTab(tab.id, {
        action: "inspectPoint",
        params: {
          x: Number(params.x),
          y: Number(params.y)
        }
      });
      return { tabId: tab.id, ...res.data };
    }
    case "get_css": {
      let targetHost = normalizeHost(params.host);
      if (!targetHost) {
        const tab = await resolveTab(params.tabId);
        targetHost = normalizeHost(tab.url);
      }
      const rule = await getRuleForHost(targetHost);
      return {
        host: targetHost,
        exists: Boolean(rule),
        rule: rule || { host: targetHost, css: "", enabled: true, notes: "", updatedAt: null }
      };
    }
    case "get_all_css": {
      const rules = await getAllRules();
      return { rules, count: Object.keys(rules).length };
    }
    case "save_css": {
      return await saveCssRule(params);
    }
    case "preview_css": {
      const tab = await resolveTab(params.tabId);
      if (params.revert) {
        await syncSavedCssToTab(tab.id, { skipIfSame: false });
        return { tabId: tab.id, host: normalizeHost(tab.url), reverted: true };
      }
      const result = await applyCssToTab(tab.id, String(params.css || ""), { isPreview: true });
      return { tabId: tab.id, host: normalizeHost(tab.url), preview: true, ...result };
    }
    case "delete_css": {
      return await deleteCssRule(params);
    }
    case "toggle_css": {
      return await toggleCssRule(params);
    }
    case "export_css": {
      const rules = await getAllRules();
      return { exportedAt: new Date().toISOString(), version: 1, rules };
    }
    case "import_css": {
      const incoming = params.rules && typeof params.rules === "object" ? params.rules : {};
      const merge = params.merge !== false;
      const current = merge ? await getAllRules() : {};
      let imported = 0;
      for (const [rawHost, rule] of Object.entries(incoming)) {
        const h = normalizeHost(rawHost);
        if (!h || !rule || typeof rule !== "object") continue;
        current[h] = {
          host: h,
          css: typeof rule.css === "string" ? rule.css : "",
          enabled: rule.enabled !== false,
          notes: typeof rule.notes === "string" ? rule.notes : "",
          updatedAt: new Date().toISOString()
        };
        imported += 1;
      }
      await saveAllRules(current);
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (tab.id) await syncSavedCssToTab(tab.id);
      }
      return { imported, total: Object.keys(current).length };
    }
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

function sendBridgeJson(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function emitBridgeEvent(event, data = {}) {
  sendBridgeJson({ type: "event", event, timestamp: new Date().toISOString(), data });
}

function stopKeepalive() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    sendBridgeJson({ type: "ping", ts: Date.now() });
  }, KEEPALIVE_INTERVAL_MS);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(15000, Math.round(reconnectDelayMs * 1.6));
}

function disconnectBridge() {
  connectAttemptId += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopKeepalive();
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close();
    } catch {
      // Ignore close errors.
    }
  }
  wsState = "disconnected";
}

function buildWsUrl(baseUrl, authToken) {
  const url = new URL(baseUrl);
  if (authToken) {
    url.searchParams.set("token", authToken);
  }
  return url.toString();
}

function buildHealthUrl(baseUrl) {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/api/status";
  url.search = "";
  return url.toString();
}

async function probeBridgeHealth(baseUrl, authToken) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    const resp = await fetch(buildHealthUrl(baseUrl), {
      method: "GET",
      headers,
      signal: controller.signal
    });
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, error: `Bridge auth token mismatch (HTTP ${resp.status})` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "Bridge offline (run: python bridge/server.py)" };
  } finally {
    clearTimeout(timeout);
  }
}

async function connectBridge(force = false) {
  const settings = await getSettings();
  if (!settings.bridgeEnabled && !force) {
    disconnectBridge();
    return;
  }
  if (!force && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  disconnectBridge();
  const attemptId = connectAttemptId;

  const baseUrl = settings.bridgeUrl || DEFAULT_SETTINGS.bridgeUrl;
  const authToken = settings.authToken || "";

  let targetUrl;
  try {
    targetUrl = buildWsUrl(baseUrl, authToken);
  } catch (err) {
    lastError = `Invalid bridge URL: ${err?.message || String(err)}`;
    wsState = "disconnected";
    return;
  }

  wsState = "connecting";
  const health = await probeBridgeHealth(baseUrl, authToken);
  if (attemptId !== connectAttemptId) return;
  if (!health.ok) {
    lastError = health.error;
    wsState = "disconnected";
    if (settings.bridgeEnabled) scheduleReconnect();
    return;
  }

  try {
    const socket = new WebSocket(targetUrl);
    ws = socket;

    socket.onopen = async () => {
      if (ws !== socket) return;
      wsState = "connected";
      lastError = "";
      reconnectDelayMs = 2000;
      startKeepalive();

      let activeTab = null;
      try {
        const tab = await resolveTab();
        const rules = await getAllRules();
        activeTab = summarizeTab(tab, rules);
      } catch {
        // Optional.
      }
      sendBridgeJson({
        type: "hello",
        version: chrome.runtime.getManifest().version,
        activeTab,
        webhookUrl: settings.webhookUrl || ""
      });
    };

    socket.onmessage = async (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === "pong" || msg.type === "welcome") return;
      if (msg.type === "ping") {
        sendBridgeJson({ type: "pong", ts: Date.now() });
        return;
      }
      if (msg.id && msg.action) {
        try {
          const data = await handleBridgeRpc(msg.action, msg.params || {});
          sendBridgeJson({ id: msg.id, ok: true, data });
        } catch (err) {
          sendBridgeJson({ id: msg.id, ok: false, error: err?.message || String(err) });
        }
      }
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      lastError = "Bridge unreachable (is bridge/server.py running?)";
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      wsState = "disconnected";
      stopKeepalive();
      getSettings().then((s) => {
        if (s.bridgeEnabled) scheduleReconnect();
      });
    };
  } catch (err) {
    ws = null;
    wsState = "disconnected";
    lastError = err?.message || String(err);
    scheduleReconnect();
  }
}

// Keep alarm active for reliable MV3 reconnects.
function ensureReconnectAlarm() {
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener(async () => {
  ensureReconnectAlarm();
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id) await syncSavedCssToTab(tab.id);
  }
  connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  ensureReconnectAlarm();
  connectBridge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    connectBridge();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" && (changeInfo.url || tab.url)) {
    // New navigation cleared previous document stylesheets.
    await setInjectedCss(tabId, "");
    await syncSavedCssToTab(tabId);
  } else if (changeInfo.status === "complete") {
    await syncSavedCssToTab(tabId, { skipIfSame: true });
    if (tab.active) {
      const rules = await getAllRules();
      emitBridgeEvent("tab_updated", summarizeTab(tab, rules));
    }
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await updateBadgeForTab(tab);
    const rules = await getAllRules();
    emitBridgeEvent("tab_activated", summarizeTab(tab, rules));
  } catch {
    // Tab may already be closed.
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  setInjectedCss(tabId, "");
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case "pageReady": {
          if (sender.tab && sender.tab.id) {
            await setInjectedCss(sender.tab.id, "");
            await syncSavedCssToTab(sender.tab.id);
          }
          sendResponse({ ok: true });
          break;
        }
        case "elementPicked": {
          lastPicked = {
            ...message.data,
            tabId: sender.tab?.id || null,
            url: sender.tab?.url || message.data?.url || "",
            host: normalizeHost(sender.tab?.url || message.data?.url || ""),
            pickedAt: new Date().toISOString()
          };
          await chrome.storage.local.set({ lastPicked });
          emitBridgeEvent("element_picked", lastPicked);
          sendResponse({ ok: true });
          break;
        }
        case "getPopupState": {
          const settings = await getSettings();
          const rules = await getAllRules();
          const storedPicked = lastPicked || (await chrome.storage.local.get({ lastPicked: null })).lastPicked;
          sendResponse({
            ok: true,
            wsState,
            lastError,
            settings,
            rules,
            lastPicked: storedPicked
          });
          break;
        }
        case "saveCss": {
          const result = await saveCssRule(message.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "previewCss": {
          const result = await handleBridgeRpc("preview_css", message.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "deleteCss": {
          const result = await deleteCssRule(message.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "toggleCss": {
          const result = await toggleCssRule(message.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "saveSettings": {
          const next = await saveSettings(message.payload || {});
          if (typeof message.payload?.webhookUrl === "string") {
            sendBridgeJson({ type: "config_webhook", webhookUrl: next.webhookUrl });
          }
          if (next.bridgeEnabled) {
            await connectBridge(true);
          } else {
            disconnectBridge();
          }
          sendResponse({ ok: true, settings: next, wsState, lastError });
          break;
        }
        case "reconnectBridge": {
          await connectBridge(true);
          sendResponse({ ok: true, wsState, lastError });
          break;
        }
        case "startPicker": {
          const tab = await resolveTab(message.tabId);
          await sendToTab(tab.id, { action: "startPicker" });
          sendResponse({ ok: true });
          break;
        }
        case "highlight": {
          const result = await handleBridgeRpc("highlight", message.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "exportCss": {
          const result = await handleBridgeRpc("export_css", {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "importCss": {
          const result = await handleBridgeRpc("import_css", message.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});

// Initial bootstrap on service worker wake.
ensureReconnectAlarm();
connectBridge();