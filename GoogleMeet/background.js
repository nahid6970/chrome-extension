// Configure this with the Convex deployment URL used by the extension workspace.
const CONVEX_URL = 'https://joyous-stingray-672.convex.cloud';
const EXTENSION_NAME = 'google_meet_timesheet';
const MAX_MEETINGS = 5000;

let stateQueue = Promise.resolve();

function runExclusive(task) {
  const next = stateQueue.then(task, task);
  stateQueue = next.catch(() => {});
  return next;
}

function getMeetingKey(urlString) {
  if (!urlString) return null;
  try {
    const url = new URL(urlString);
    if (!/^meet\.google\.com$/i.test(url.hostname)) return null;
    const codeMatch = url.pathname.match(/\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i);
    if (codeMatch) return codeMatch[1].toLowerCase();
    const lookupMatch = url.pathname.match(/\/lookup\/([^/]+)\/?$/i);
    if (lookupMatch) return `lookup:${lookupMatch[1].toLowerCase()}`;
    return null;
  } catch {
    return null;
  }
}

function getFallbackName(urlString, tabTitle = '') {
  const cleanedTitle = (tabTitle || '').replace(/\s*[-–|]\s*Google Meet\s*$/i, '').trim();
  if (cleanedTitle && !/^meet\s*[-–|]/i.test(cleanedTitle) && !/^google meet$/i.test(cleanedTitle)) {
    return cleanedTitle;
  }
  const key = getMeetingKey(urlString);
  if (key && !key.startsWith('lookup:')) return `Google Meet (${key})`;
  return 'Google Meet';
}

function isStoppedForMeeting(stoppedTabs, tabKey, meetingKey) {
  const entry = stoppedTabs[tabKey];
  if (!entry) return false;
  if (entry === true) return true;
  return Boolean(meetingKey) && entry === meetingKey;
}

async function readState() {
  return chrome.storage.local.get({ meetings: [], activeMeetings: {}, stoppedTabs: {} });
}

async function saveState(meetings, activeMeetings) {
  await chrome.storage.local.set({ meetings, activeMeetings });
}

async function saveFullState(meetings, activeMeetings, stoppedTabs) {
  await chrome.storage.local.set({ meetings, activeMeetings, stoppedTabs });
}

function collapseOverlappingSessions(meetings) {
  const sorted = [...meetings].sort((a, b) => a.startedAt - b.startedAt);
  const result = [];
  for (const meeting of sorted) {
    const prior = result.find((item) => {
      if (!item.meetingUrl || item.meetingUrl !== meeting.meetingUrl) return false;
      const gap = Math.max(item.startedAt, meeting.startedAt) - Math.min(item.endedAt, meeting.endedAt);
      return gap <= 15000;
    });
    if (prior) {
      prior.startedAt = Math.min(prior.startedAt, meeting.startedAt);
      prior.endedAt = Math.max(prior.endedAt, meeting.endedAt);
      prior.durationMs = prior.endedAt - prior.startedAt;
    } else {
      result.push({ ...meeting });
    }
  }
  return result.sort((a, b) => b.startedAt - a.startedAt);
}

async function syncMeetings(meetings) {
  if (!CONVEX_URL || CONVEX_URL.includes('YOUR_CONVEX_URL')) return { success: false, error: 'Configure the Convex URL in background.js.' };
  try {
    const response = await fetch(`${CONVEX_URL}/api/mutation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'functions:save', args: { extensionName: EXTENSION_NAME, data: { meetings } }, format: 'json' })
    });
    if (!response.ok) throw new Error(`Convex HTTP ${response.status}: ${await response.text()}`);
    const result = await response.json();
    if (result.status === 'error' || result.errorMessage) throw new Error(result.errorMessage || 'Convex error');
    await chrome.storage.local.set({ lastSyncedAt: Date.now(), syncError: '' });
    return { success: true };
  } catch (error) {
    await chrome.storage.local.set({ syncError: error.message });
    return { success: false, error: error.message };
  }
}

async function finalizeUnlocked(tabId, endedAt = Date.now()) {
  const { meetings, activeMeetings } = await readState();
  const session = activeMeetings[String(tabId)];
  if (!session) return false;
  const endTime = Math.max(endedAt, session.startedAt);
  const record = {
    id: session.id,
    meetingName: session.meetingName,
    meetingUrl: session.meetingUrl,
    startedAt: session.startedAt,
    endedAt: endTime,
    durationMs: endTime - session.startedAt
  };
  delete activeMeetings[String(tabId)];
  meetings.unshift(record);
  const normalizedMeetings = collapseOverlappingSessions(meetings).slice(0, MAX_MEETINGS);
  await saveState(normalizedMeetings, activeMeetings);
  await syncMeetings(normalizedMeetings);
  return true;
}

function finalize(tabId, endedAt = Date.now()) {
  return runExclusive(() => finalizeUnlocked(tabId, endedAt));
}

async function startOrUpdateUnlocked(tabId, { name, url, observedAt = Date.now(), tabTitle = '' }) {
  const meetingKey = getMeetingKey(url);
  if (!meetingKey) return { started: false, stopped: false };

  const { meetings, activeMeetings, stoppedTabs } = await readState();
  const key = String(tabId);
  if (isStoppedForMeeting(stoppedTabs, key, meetingKey)) {
    return { started: false, stopped: true };
  }

  // If the same tab switched to a different meeting room, finalize the old one first.
  const existing = activeMeetings[key];
  const existingKey = existing ? getMeetingKey(existing.meetingUrl) : null;
  if (existing && existingKey && existingKey !== meetingKey) {
    const endTime = Math.max(observedAt, existing.startedAt);
    meetings.unshift({
      id: existing.id,
      meetingName: existing.meetingName,
      meetingUrl: existing.meetingUrl,
      startedAt: existing.startedAt,
      endedAt: endTime,
      durationMs: endTime - existing.startedAt
    });
    const normalized = collapseOverlappingSessions(meetings).slice(0, MAX_MEETINGS);
    delete stoppedTabs[key];
    activeMeetings[key] = {
      id: crypto.randomUUID(),
      meetingName: name || getFallbackName(url, tabTitle),
      meetingUrl: url || '',
      startedAt: observedAt
    };
    await saveFullState(normalized, activeMeetings, stoppedTabs);
    await syncMeetings(normalized);
    return { started: true, stopped: false };
  }

  const nextName = name || (existing?.meetingName && existing.meetingName !== 'Google Meet' ? existing.meetingName : '') || getFallbackName(url, tabTitle);
  activeMeetings[key] = existing ? {
    ...existing,
    meetingName: nextName,
    meetingUrl: url || existing.meetingUrl
  } : {
    id: crypto.randomUUID(),
    meetingName: nextName,
    meetingUrl: url || '',
    startedAt: observedAt
  };
  await saveState(meetings, activeMeetings);
  return { started: true, stopped: false };
}

function syncTabState(tab) {
  if (!tab || !Number.isInteger(tab.id)) return Promise.resolve();
  return runExclusive(async () => {
    const key = String(tab.id);
    const meetingKey = getMeetingKey(tab.url);
    if (meetingKey) {
      await startOrUpdateUnlocked(tab.id, {
        url: tab.url,
        tabTitle: tab.title || '',
        observedAt: Date.now()
      });
      return;
    }

    const { stoppedTabs } = await readState();
    if (stoppedTabs[key]) {
      delete stoppedTabs[key];
      await chrome.storage.local.set({ stoppedTabs });
    }
    await finalizeUnlocked(tab.id, Date.now());
  });
}

function reconcileOpenTabs() {
  return runExclusive(async () => {
    const { meetings, activeMeetings, stoppedTabs } = await readState();
    const tabs = await chrome.tabs.query({});
    const openMeetTabs = new Map();
    for (const tab of tabs) {
      if (Number.isInteger(tab.id) && getMeetingKey(tab.url)) {
        openMeetTabs.set(String(tab.id), tab);
      }
    }

    let finalizedAny = false;
    let changed = false;
    const now = Date.now();

    for (const key of Object.keys(activeMeetings)) {
      if (!openMeetTabs.has(key)) {
        const session = activeMeetings[key];
        meetings.unshift({
          ...session,
          endedAt: Math.max(now, session.startedAt),
          durationMs: Math.max(0, now - session.startedAt)
        });
        delete activeMeetings[key];
        delete stoppedTabs[key];
        finalizedAny = true;
        changed = true;
      }
    }

    for (const [key, tab] of openMeetTabs.entries()) {
      const meetingKey = getMeetingKey(tab.url);
      if (isStoppedForMeeting(stoppedTabs, key, meetingKey)) continue;
      if (!activeMeetings[key]) {
        activeMeetings[key] = {
          id: crypto.randomUUID(),
          meetingName: getFallbackName(tab.url, tab.title || ''),
          meetingUrl: tab.url || '',
          startedAt: now
        };
        changed = true;
      }
    }

    if (changed) {
      const normalized = finalizedAny
        ? collapseOverlappingSessions(meetings).slice(0, MAX_MEETINGS)
        : meetings;
      await saveFullState(normalized, activeMeetings, stoppedTabs);
      if (finalizedAny) await syncMeetings(normalized);
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    const tabId = sender.tab?.id;
    if (message.action === 'meetingState' && tabId !== undefined) {
      const result = await runExclusive(async () => {
        if (message.active) {
          return startOrUpdateUnlocked(tabId, {
            name: message.name,
            url: message.url || sender.tab?.url || '',
            observedAt: message.observedAt || Date.now(),
            tabTitle: sender.tab?.title || ''
          });
        }
        await finalizeUnlocked(tabId, message.observedAt);
        return { started: false, stopped: false };
      });
      sendResponse({ success: true, ...result });
    } else if (message.action === 'stopMeeting' && Number.isInteger(message.tabId)) {
      await runExclusive(async () => {
        const { activeMeetings, stoppedTabs } = await readState();
        const key = String(message.tabId);
        const session = activeMeetings[key];
        stoppedTabs[key] = getMeetingKey(session?.meetingUrl) || true;
        await chrome.storage.local.set({ stoppedTabs });
        await finalizeUnlocked(message.tabId);
      });
      sendResponse({ success: true });
    } else if (message.action === 'meetingTabClosing' && tabId !== undefined) {
      await finalize(tabId, message.observedAt);
      sendResponse({ success: true });
    } else if (message.action === 'syncNow') {
      const { meetings } = await readState();
      sendResponse(await syncMeetings(meetings));
    } else if (message.action === 'restoreFromConvex') {
      try {
        const response = await fetch(`${CONVEX_URL}/api/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'functions:get', args: { extensionName: EXTENSION_NAME }, format: 'json' })
        });
        if (!response.ok) throw new Error(`Convex HTTP ${response.status}: ${await response.text()}`);
        const result = await response.json();
        if (result.status === 'error' || result.errorMessage) throw new Error(result.errorMessage || 'Convex error');
        const remote = result.value?.meetings;
        if (Array.isArray(remote)) {
          await runExclusive(async () => {
            const { activeMeetings } = await readState();
            await saveState(remote, activeMeetings);
          });
        }
        sendResponse({ success: true, count: Array.isArray(remote) ? remote.length : 0 });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
    }
  })().catch((error) => sendResponse({ success: false, error: error.message }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  runExclusive(async () => {
    const { stoppedTabs } = await readState();
    delete stoppedTabs[String(tabId)];
    await chrome.storage.local.set({ stoppedTabs });
    await finalizeUnlocked(tabId);
  }).catch(console.error);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    syncTabState(tab).catch(console.error);
  }
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then((tab) => syncTabState(tab)).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => { reconcileOpenTabs().catch(console.error); });
chrome.runtime.onInstalled.addListener(() => { reconcileOpenTabs().catch(console.error); });
reconcileOpenTabs().catch(console.error);
