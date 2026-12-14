const DEFAULT_SETTINGS = {
  autoload: false,
  highlightText: true,
  cache: true,
  autoClear: 200
};

const DB_NAME = "IDB_FBS";
const STORE_NAME = "STORE_CACHE_FBS";
const DB_VERSION = 1;

let dbPromise;

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(DEFAULT_SETTINGS);
  await chrome.storage.local.set({
    ...DEFAULT_SETTINGS,
    ...existing
  });

  const tabs = await chrome.tabs.query({
    url: [
      "https://www.facebook.com/*",
      "https://web.facebook.com/*",
      "https://m.facebook.com/*"
    ]
  });

  await Promise.all(
    tabs
      .filter((tab) => Number.isInteger(tab.id))
      .map(async (tab) => {
        try {
          await chrome.scripting.insertCSS({
            target: { tabId: tab.id },
            files: ["content-scripts/style.css"]
          });
        } catch (error) {
          // Ignore tabs that are not ready for injection yet.
        }

        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["content-scripts/facebook-scraper.js"]
          });
        } catch (error) {
          // Ignore tabs where manual injection fails during install.
        }
      })
  );
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((response) => sendResponse({ ok: true, ...response }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    });

  return true;
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "FBS_GET_SETTINGS":
      return { settings: await getSettings() };

    case "FBS_UPDATE_SETTINGS":
      return { settings: await updateSettings(message.body ?? {}) };

    case "FBS_SET_BADGE":
      await setBadge(sender?.tab?.id, message.text);
      return {};

    case "FBS_CACHE_GET":
      return {
        entry: message.mediaKey ? await getCacheEntry(message.mediaKey) : null
      };

    case "FBS_CACHE_SET":
      if (message.mediaKey && message.payload) {
        await putCacheEntry(message.mediaKey, message.payload);
      }
      return {};

    case "FBS_CACHE_CLEAR":
      await clearCache();
      return {};

    default:
      return {};
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...stored
  };
}

async function updateSettings(partialSettings) {
  const nextSettings = {
    ...(await getSettings()),
    ...sanitizeSettings(partialSettings)
  };

  await chrome.storage.local.set(nextSettings);
  return nextSettings;
}

function sanitizeSettings(input) {
  const next = {};

  if (typeof input.autoload === "boolean") {
    next.autoload = input.autoload;
  }

  if (typeof input.highlightText === "boolean") {
    next.highlightText = input.highlightText;
  }

  if (typeof input.cache === "boolean") {
    next.cache = input.cache;
  }

  if (Number.isFinite(input.autoClear)) {
    next.autoClear = Math.max(25, Math.round(input.autoClear));
  }

  return next;
}

async function setBadge(tabId, text = "") {
  if (!Number.isInteger(tabId)) {
    return;
  }

  await chrome.action.setBadgeText({
    tabId,
    text: text ? String(text).slice(0, 4) : ""
  });
  await chrome.action.setBadgeBackgroundColor({
    tabId,
    color: "#1877F2"
  });
}

async function openDatabase() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME, { keyPath: "mediaKey" });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  return dbPromise;
}

async function getCacheEntry(mediaKey) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).get(mediaKey);

    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

async function putCacheEntry(mediaKey, payload) {
  const settings = await getSettings();
  if (!settings.cache) {
    return;
  }

  await maybeClearCache(settings.autoClear);

  const database = await openDatabase();
  const record = {
    ...payload,
    mediaKey,
    cachedAt: new Date().toISOString()
  };

  await new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const request = transaction.objectStore(STORE_NAME).put(record);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? request.error);
    transaction.onabort = () => reject(transaction.error ?? request.error);
  });
}

async function maybeClearCache(limitMb) {
  if (!navigator.storage?.estimate) {
    return;
  }

  const limitBytes = Math.max(25, Number(limitMb) || DEFAULT_SETTINGS.autoClear) * 1_000_000;
  const estimate = await navigator.storage.estimate();
  if ((estimate?.usage ?? 0) < limitBytes) {
    return;
  }

  await clearCache();
}

async function clearCache() {
  const database = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const request = transaction.objectStore(STORE_NAME).clear();

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? request.error);
    transaction.onabort = () => reject(transaction.error ?? request.error);
  });
}
