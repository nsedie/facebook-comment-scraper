const elements = {
  pageStatus: document.getElementById("page-status"),
  statusValue: document.getElementById("status-value"),
  countValue: document.getElementById("count-value"),
  scrapeButton: document.getElementById("scrape-button"),
  copyJson: document.getElementById("copy-json"),
  copyCsv: document.getElementById("copy-csv"),
  downloadJson: document.getElementById("download-json"),
  downloadCsv: document.getElementById("download-csv"),
  downloadXlsx: document.getElementById("download-xlsx"),
  autoload: document.getElementById("autoload"),
  cache: document.getElementById("cache"),
  highlightText: document.getElementById("highlightText"),
  autoClear: document.getElementById("autoClear"),
  clearCache: document.getElementById("clear-cache")
};

let activeTabId = null;
let lastResult = null;

const EXPORT_COLUMNS = [
  { key: "postId", label: "postId" },
  { key: "postUrl", label: "postUrl" },
  { key: "postType", label: "postType" },
  { key: "pageOrAuthor", label: "pageOrAuthor" },
  { key: "caption", label: "caption" },
  { key: "commentId", label: "commentId" },
  { key: "parentId", label: "parentId" },
  { key: "isReply", label: "isReply" },
  { key: "replyCount", label: "replyCount" },
  { key: "replyCountText", label: "replyCountText" },
  { key: "author", label: "author" },
  { key: "authorUrl", label: "authorUrl" },
  { key: "text", label: "text" },
  { key: "likes", label: "likes" },
  { key: "publishedTime", label: "publishedTime" },
  { key: "permalink", label: "permalink" },
  { key: "avatarUrl", label: "avatarUrl" },
  { key: "authorIsOwner", label: "authorIsOwner" }
];

initialize().catch((error) => {
  renderStatus("Error");
  elements.pageStatus.textContent = error instanceof Error ? error.message : String(error);
});

async function initialize() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  activeTabId = tab?.id ?? null;

  const settingsResponse = await chrome.runtime.sendMessage({
    type: "FBS_GET_SETTINGS"
  });

  if (!settingsResponse?.ok) {
    throw new Error(settingsResponse?.error ?? "Could not load extension settings.");
  }

  hydrateSettings(settingsResponse.settings);
  bindEvents();

  if (!Number.isInteger(activeTabId)) {
    renderEmptyState("No active tab found.");
    return;
  }

  const pageState = await requestPageState();
  renderPageState(pageState);
}

function bindEvents() {
  elements.scrapeButton.addEventListener("click", onScrapeClick);
  elements.copyJson.addEventListener("click", () => runAction(() => copyCurrent("json")));
  elements.copyCsv.addEventListener("click", () => runAction(() => copyCurrent("csv")));
  elements.downloadJson.addEventListener("click", () => runAction(() => downloadCurrent("json")));
  elements.downloadCsv.addEventListener("click", () => runAction(() => downloadCurrent("csv")));
  elements.downloadXlsx.addEventListener("click", () => runAction(() => downloadCurrent("xlsx")));
  elements.clearCache.addEventListener("click", () => runAction(onClearCacheClick));

  for (const key of ["autoload", "cache", "highlightText", "autoClear"]) {
    elements[key].addEventListener("change", () => runAction(saveSettings));
  }
}

async function onScrapeClick() {
  if (!Number.isInteger(activeTabId)) {
    renderEmptyState("Open a Facebook post, reel, or video first.");
    return;
  }

  renderStatus("Loading");
  elements.pageStatus.textContent = "Scraping comments from the current Facebook post...";

  try {
    const response = await chrome.tabs.sendMessage(activeTabId, {
      type: "FBS_START_SCRAPE"
    });

    if (!response?.ok) {
      throw new Error(response?.error ?? "Failed to scrape comments.");
    }

    lastResult = response.result;
    renderResult(response.result);
  } catch (error) {
    renderStatus("Error");
    elements.pageStatus.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function onClearCacheClick() {
  const response = await chrome.runtime.sendMessage({
    type: "FBS_CACHE_CLEAR"
  });

  if (!response?.ok) {
    throw new Error(response?.error ?? "Could not clear the cache.");
  }

  elements.pageStatus.textContent = "Cached results cleared.";
}

async function requestPageState() {
  try {
    const response = await chrome.tabs.sendMessage(activeTabId, {
      type: "FBS_GET_STATE"
    });

    if (!response?.ok) {
      throw new Error(response?.error ?? "Could not read the current page state.");
    }

    return response.state;
  } catch (error) {
    return {
      isEligiblePage: false,
      status: "idle",
      lastError: null,
      lastResult: null,
      caption: "",
      pageOrAuthor: ""
    };
  }
}

function renderPageState(pageState) {
  if (!pageState?.isEligiblePage) {
    renderEmptyState("Open a Facebook post, reel, or video to scrape comments.");
    return;
  }

  lastResult = pageState.lastResult ?? null;
  elements.pageStatus.textContent = pageState.pageOrAuthor
    ? `Ready on: ${pageState.pageOrAuthor}`
    : "Ready on the current Facebook post.";

  renderStatus(titleCase(pageState.status ?? "idle"));
  elements.countValue.textContent = String(
    pageState.lastResult?.commentCount ?? pageState.lastResult?.comments?.length ?? 0
  );

  if (pageState.lastError && pageState.status === "error") {
    elements.pageStatus.textContent = pageState.lastError;
    return;
  }

  if (pageState.lastResult) {
    elements.pageStatus.textContent = formatResultSummary(pageState.lastResult);
  }
}

function renderResult(result) {
  lastResult = result;
  renderStatus(result.complete === false ? "Partial" : "Ready");
  elements.countValue.textContent = String(result.commentCount ?? 0);
  elements.pageStatus.textContent = formatResultSummary(result);
}

function renderEmptyState(message) {
  elements.pageStatus.textContent = message;
  renderStatus("Idle");
  elements.countValue.textContent = "0";
}

function renderStatus(value) {
  elements.statusValue.textContent = value;
}

function runAction(action) {
  Promise.resolve()
    .then(action)
    .catch((error) => {
      renderStatus("Error");
      elements.pageStatus.textContent = error instanceof Error ? error.message : String(error);
    });
}

function hydrateSettings(settings) {
  elements.autoload.checked = Boolean(settings.autoload);
  elements.cache.checked = Boolean(settings.cache);
  elements.highlightText.checked = Boolean(settings.highlightText);
  elements.autoClear.value = String(settings.autoClear ?? 200);
}

async function saveSettings() {
  const response = await chrome.runtime.sendMessage({
    type: "FBS_UPDATE_SETTINGS",
    body: {
      autoload: elements.autoload.checked,
      cache: elements.cache.checked,
      highlightText: elements.highlightText.checked,
      autoClear: Number(elements.autoClear.value)
    }
  });

  if (!response?.ok) {
    throw new Error(response?.error ?? "Could not save settings.");
  }
}

async function copyCurrent(format) {
  const result = await ensureResult();
  const payload = format === "csv" ? serializeCsv(result) : serializeJson(result);
  await navigator.clipboard.writeText(payload);
  elements.pageStatus.textContent = `Copied ${format.toUpperCase()} to clipboard.`;
}

async function downloadCurrent(format) {
  const result = await ensureResult();
  if (format === "xlsx") {
    await downloadXlsx(result);
    return;
  }

  const payload =
    format === "csv" ? serializeCsv(result, { utf8Bom: true }) : serializeJson(result);
  const mimeType = format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8";
  const blob = new Blob([payload], { type: mimeType });
  const url = URL.createObjectURL(blob);

  try {
    await chrome.downloads.download({
      url,
      filename: buildFilename(result, format),
      saveAs: true
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function ensureResult() {
  if (lastResult) {
    return lastResult;
  }

  const pageState = await requestPageState();
  if (pageState?.lastResult) {
    lastResult = pageState.lastResult;
    return lastResult;
  }

  throw new Error("No scraped comments available yet.");
}

function serializeJson(result) {
  return JSON.stringify(result, null, 2);
}

function serializeCsv(result, { utf8Bom = false } = {}) {
  const rows = buildExportRows(result);
  const csvRows = [
    EXPORT_COLUMNS.map((column) => column.label),
    ...rows.map((row) => EXPORT_COLUMNS.map((column) => row[column.key]))
  ];
  const csv = csvRows.map((row) => row.map(escapeCsv).join(",")).join("\r\n");

  return utf8Bom ? `\uFEFF${csv}` : csv;
}

async function downloadXlsx(result) {
  const xlsx = globalThis.XLSX;
  if (!xlsx?.utils) {
    throw new Error("The XLSX export library is not available.");
  }

  const rows = buildExportRows(result);
  const worksheet = xlsx.utils.aoa_to_sheet([
    EXPORT_COLUMNS.map((column) => column.label),
    ...rows.map((row) => EXPORT_COLUMNS.map((column) => row[column.key]))
  ]);
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, worksheet, "Comments");

  const payload = xlsx.write(workbook, {
    bookType: "xlsx",
    type: "array",
    compression: true
  });
  const blob = new Blob([payload], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
  const url = URL.createObjectURL(blob);

  try {
    await chrome.downloads.download({
      url,
      filename: buildFilename(result, "xlsx"),
      saveAs: true
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function escapeCsv(value) {
  const stringValue = String(value ?? "");
  return `"${stringValue.replace(/"/g, '""')}"`;
}

function buildExportRows(result) {
  return (result.comments ?? []).map((comment) => ({
    postId: result.postId ?? "",
    postUrl: result.url ?? "",
    postType: result.postType ?? "post",
    pageOrAuthor: result.pageOrAuthor ?? "",
    caption: result.caption ?? "",
    commentId: comment.commentId ?? "",
    parentId: comment.parentId ?? "",
    isReply: String(Boolean(comment.isReply)),
    replyCount: comment.replyCount ?? "",
    replyCountText: comment.replyCountText ?? "",
    author: comment.author ?? "",
    authorUrl: comment.authorUrl ?? "",
    text: comment.text ?? "",
    likes: comment.likes ?? "",
    publishedTime: comment.publishedTime ?? "",
    permalink: comment.permalink ?? "",
    avatarUrl: comment.avatarUrl ?? "",
    authorIsOwner: String(Boolean(comment.authorIsOwner))
  }));
}

function buildFilename(result, format) {
  const slug = (result.pageOrAuthor || result.postId || "facebook-comments")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

  return `${slug || "facebook-comments"}.${format}`;
}

function titleCase(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatResultSummary(result) {
  const total = Number(result.commentCount ?? result.comments?.length ?? 0);
  const topLevel = Number(result.topLevelCommentCount ?? total);
  const replies = Number(result.replyCommentCount ?? Math.max(0, total - topLevel));
  const handle = result.pageOrAuthor ? ` on ${result.pageOrAuthor}` : "";
  const completeness = result.complete === false ? " (partial)" : "";

  return `Scraped ${total} comments (${topLevel} top-level + ${replies} replies)${completeness}${handle}`;
}
