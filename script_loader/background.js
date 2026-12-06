const DEFAULT_FALLBACK_SETTINGS = {
  localServerUrl: 'http://192.168.0.101:5000/',
  siteUrl: 'https://nahid6970.github.io/db/5000_myhome/myhome',
  mode: 'local'
};

const CONVEX_URL = 'https://joyous-stingray-672.convex.cloud';
const CONVEX_EXTENSION_NAME = 'script_loader';

async function convexFetch(type, path, args) {
  const response = await fetch(`${CONVEX_URL}/api/${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, args, format: 'json' })
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Convex HTTP error (${response.status}): ${details}`);
  }

  const result = await response.json();
  if (result?.status === 'error' || result?.errorMessage !== undefined) {
    throw new Error(result.errorMessage || 'Convex returned an error.');
  }
  return result.value;
}

async function saveSettingsToConvex(data) {
  try {
    const result = await convexFetch('mutation', 'functions:save', {
      extensionName: CONVEX_EXTENSION_NAME,
      data
    });
    return { success: true, result };
  } catch (error) {
    console.error('[Convex Backup] Save failed:', error);
    return { success: false, error: error.message };
  }
}

async function loadSettingsFromConvex() {
  try {
    const data = await convexFetch('query', 'functions:get', {
      extensionName: CONVEX_EXTENSION_NAME
    });
    return { success: true, data };
  } catch (error) {
    console.error('[Convex Backup] Restore failed:', error);
    return { success: false, error: error.message };
  }
}

const NEW_TAB_URLS = new Set([
  'chrome://newtab/',
  'chrome://new-tab-page/',
  'about:newtab'
]);
const CHROME_NEW_TAB_URL = 'chrome://newtab/';

function normalizeUrl(url) {
  if (!url) {
    return '';
  }

  return url.trim();
}

function toFileUrl(input) {
  const raw = normalizeUrl(input);
  if (!raw) {
    return '';
  }

  if (raw.startsWith('file:///')) {
    return raw;
  }

  if (/^[a-zA-Z]:[\\/]/.test(raw)) {
    const normalizedPath = raw.replace(/\\/g, '/');
    return `file:///${encodeURI(normalizedPath)}`;
  }

  return '';
}

function getFallbackSettings(result) {
  return {
    localServerUrl: normalizeUrl(result.fallbackSettings?.localServerUrl) || DEFAULT_FALLBACK_SETTINGS.localServerUrl,
    siteUrl: normalizeUrl(result.fallbackSettings?.siteUrl) || DEFAULT_FALLBACK_SETTINGS.siteUrl,
    mode: ['local', 'site', 'chrome'].includes(result.fallbackSettings?.mode)
      ? result.fallbackSettings.mode
      : DEFAULT_FALLBACK_SETTINGS.mode
  };
}

function getModeTargetUrl(fallbackSettings) {
  if (fallbackSettings.mode === 'site') {
    return fallbackSettings.siteUrl;
  }

  if (fallbackSettings.mode === 'chrome') {
    return CHROME_NEW_TAB_URL;
  }

  return fallbackSettings.localServerUrl;
}

function redirectToModeTarget(tabId, fallbackSettings, reason) {
  const targetUrl = getModeTargetUrl(fallbackSettings);
  console.log(reason, targetUrl);
  chrome.tabs.update(tabId, { url: targetUrl });
}

function handleNewTabRedirect(tab) {
  const candidateUrl = tab.pendingUrl || tab.url || '';

  if (!NEW_TAB_URLS.has(candidateUrl)) {
    return;
  }

  chrome.storage.local.get(['enabledScripts', 'fallbackSettings'], (result) => {
    const enabledScripts = result.enabledScripts || {};
    const fallbackSettings = getFallbackSettings(result);

    if (!enabledScripts['user_scripts/local_server_fallback.js']) {
      return;
    }

    if (fallbackSettings.mode === 'chrome') {
      return;
    }

    redirectToModeTarget(tab.id, fallbackSettings, 'Redirecting new tab using fallback mode:');
  });
}

// Listen for tab updates
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Handle local server fallback redirection
  if (changeInfo.status === 'complete' && tab.url) {
    chrome.storage.local.get(['enabledScripts', 'fallbackSettings'], (result) => {
      const enabledScripts = result.enabledScripts || {};
      const fallbackSettings = getFallbackSettings(result);
      const localServerUrl = fallbackSettings.localServerUrl;
      
      // Check if local server fallback script is enabled
      if (enabledScripts['user_scripts/local_server_fallback.js'] && 
          localServerUrl &&
          tab.url.startsWith(localServerUrl)) {
        if (fallbackSettings.mode === 'site' || fallbackSettings.mode === 'chrome') {
          redirectToModeTarget(tabId, fallbackSettings, 'Fallback mode bypassing local server, redirecting to:');
          return;
        }
        
        // Check if this is a Chrome error page
        chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: () => {
            return document.title.includes("This site can't be reached") || 
                   document.title.includes("ERR_") ||
                   document.body.innerText.includes("ERR_CONNECTION_REFUSED");
          }
        }).then((results) => {
          if (results && results[0] && results[0].result) {
            redirectToModeTarget(tabId, { ...fallbackSettings, mode: 'site' }, 'Local server unavailable, redirecting to fallback:');
          }
        }).catch(() => {
          // If we can't execute script (likely an error page), redirect anyway
          redirectToModeTarget(tabId, { ...fallbackSettings, mode: 'site' }, 'Cannot execute script on error page, redirecting to fallback:');
        });
      }
    });
  }

  if (changeInfo.status === 'complete' && tab.url && (tab.url.startsWith('http') || tab.url.startsWith('file:'))) {
    // Get enabled scripts from storage
    chrome.storage.local.get(['enabledScripts'], (result) => {
      const enabledScripts = result.enabledScripts || {};
      
      console.log('Tab updated:', tab.url);
      console.log('Enabled scripts:', enabledScripts);

      // Inject each enabled script (except the fallback script which is handled above)
      for (const scriptPath in enabledScripts) {
        if (enabledScripts[scriptPath] && scriptPath !== 'user_scripts/local_server_fallback.js') {
          console.log(`Injecting script: ${scriptPath}`);
          
          chrome.scripting.executeScript({
            target: { tabId: tabId },
            files: [scriptPath]
          }).then(() => {
            console.log(`Successfully injected: ${scriptPath}`);
          }).catch(err => {
            console.error(`Failed to inject ${scriptPath}:`, err);
          });
        }
      }
    });
  }
});

// Listen for extension installation
chrome.runtime.onInstalled.addListener(() => {
  console.log('Script Manager Extension installed');
  chrome.storage.local.get(['fallbackSettings'], (result) => {
    if (!result.fallbackSettings) {
      chrome.storage.local.set({ fallbackSettings: DEFAULT_FALLBACK_SETTINGS });
    }
  });
});

chrome.tabs.onCreated.addListener((tab) => {
  handleNewTabRedirect(tab);
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'reveal-in-explorer') return;

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    const url = tab?.url || '';
    if (!url.startsWith('file:///')) {
      console.log('[Reveal In Explorer] Not a file:// page, ignoring:', url);
      return;
    }

    chrome.runtime.sendNativeMessage(
      'com.delta.reveal_explorer',
      { url },
      (response) => {
        const err = chrome.runtime.lastError;
        if (err || (response && !response.ok)) {
          console.error('[Reveal In Explorer] Failed:', err?.message || response?.error);
        }
      }
    );
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'OPEN_LINK_NEW_TAB') {
    let url;
    try {
      url = new URL(message.url);
    } catch {
      sendResponse({ ok: false, error: 'Invalid link URL.' });
      return;
    }

    if (!['http:', 'https:', 'file:'].includes(url.protocol)) {
      sendResponse({ ok: false, error: 'Unsupported link protocol.' });
      return;
    }

    chrome.tabs.create({ url: url.href }, () => {
      const error = chrome.runtime.lastError;
      sendResponse({ ok: !error, error: error?.message });
    });
    return true;
  }

  if (message?.action === 'saveToConvex') {
    saveSettingsToConvex(message.data).then(sendResponse);
    return true;
  }

  if (message?.action === 'loadFromConvex') {
    loadSettingsFromConvex().then(sendResponse);
    return true;
  }

  if (message?.type === 'LAUNCH_YT_ANALYZER') {
    chrome.runtime.sendNativeMessage(
      'com.delta.yt_analyzer',
      { url: message.url },
      (response) => {
        const err = chrome.runtime.lastError;
        sendResponse({ ok: !err, error: err?.message });
      }
    );
    return true; // async
  }

  if (message?.type === 'REVEAL_IN_EXPLORER') {
    chrome.runtime.sendNativeMessage(
      'com.delta.reveal_explorer',
      { url: message.url },
      (response) => {
        const err = chrome.runtime.lastError;
        sendResponse({ ok: !err, error: err?.message || response?.error });
      }
    );
    return true; // async
  }

  if (message?.type !== 'OPEN_LOCAL_FILE') {
    return;
  }

  const url = toFileUrl(message.url);
  if (!url) {
    sendResponse({ ok: false, error: 'Provide a Windows path like C:\\folder\\file.pdf or a file:/// URL.' });
    return;
  }

  chrome.tabs.create({ url }, () => {
    const error = chrome.runtime.lastError;
    if (error) {
      sendResponse({ ok: false, error: error.message });
      return;
    }

    sendResponse({ ok: true });
  });

  return true;
});

// Optional: Listen for storage changes to debug
chrome.storage.onChanged.addListener((changes, namespace) => {
  console.log('Storage changed:', changes);
});
