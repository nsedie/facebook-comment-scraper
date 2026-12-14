if (window.__FBS_EXTENSION_LOADED__) {
  // Avoid duplicate listeners when the script is injected into an already-open tab.
} else {
  window.__FBS_EXTENSION_LOADED__ = true;

  const FBS_STATUS = {
    idle: "idle",
    loading: "loading",
    ready: "ready",
    cached: "cached",
    error: "error"
  };

  const MAX_SCROLL_PASSES = 100;
  const MAX_STALL_PASSES = 4;
  const MAX_CLICK_BATCH = 15;
  const COMMENT_REPLY_INDENT = 20;

  const state = {
    currentUrl: location.href,
    currentPostId: null,
    currentPostType: "post",
    currentCaption: "",
    currentPageOrAuthor: "",
    routeNonce: 0,
    status: FBS_STATUS.idle,
    scrapePromise: null,
    scrapeController: null,
    scrapeContext: null,
    lastResult: null,
    lastError: null,
    routeTimer: null
  };

  patchHistory();
  bootstrap();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message)
      .then((response) => sendResponse({ ok: true, ...response }))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      });

    return true;
  });

  function bootstrap() {
    resetForRouteChange();

    const onRouteMaybeChanged = () => {
      const nextRouteInfo = getCurrentRouteInfo();
      if (state.currentUrl === nextRouteInfo.url && state.currentPostId === nextRouteInfo.postId) {
        return;
      }

      clearTimeout(state.routeTimer);
      state.routeTimer = setTimeout(() => {
        resetForRouteChange({ nextRouteInfo });
      }, 400);
    };

    window.addEventListener("popstate", onRouteMaybeChanged);
    window.addEventListener("fbs-historychange", onRouteMaybeChanged);
    setInterval(onRouteMaybeChanged, 1200);
  }

  async function handleMessage(message) {
    ensureRouteState({
      startPrime: message?.type === "FBS_GET_STATE"
    });

    switch (message?.type) {
      case "FBS_GET_STATE":
        return { state: getSerializableState() };

      case "FBS_START_SCRAPE":
        return {
          result: await runScrape()
        };

      default:
        return {};
    }
  }

  function getSerializableState() {
    return {
      status: state.status,
      currentUrl: location.href,
      isEligiblePage: isEligiblePage(),
      postId: state.currentPostId,
      postType: state.currentPostType,
      lastError: state.lastError,
      lastResult: state.lastResult,
      caption: state.currentCaption,
      pageOrAuthor: state.currentPageOrAuthor
    };
  }

  function ensureRouteState({ startPrime = false } = {}) {
    const nextRouteInfo = getCurrentRouteInfo();
    if (state.currentUrl === nextRouteInfo.url && state.currentPostId === nextRouteInfo.postId) {
      return false;
    }

    resetForRouteChange({
      startPrime,
      nextRouteInfo
    });
    return true;
  }

  function resetForRouteChange({
    startPrime = true,
    nextRouteInfo = getCurrentRouteInfo()
  } = {}) {
    cancelScrape();

    state.currentUrl = nextRouteInfo.url;
    state.currentPostId = nextRouteInfo.postId;
    state.currentPostType = nextRouteInfo.postType;
    state.currentCaption = "";
    state.currentPageOrAuthor = "";
    state.routeNonce += 1;
    state.status = FBS_STATUS.idle;
    state.lastError = null;
    state.lastResult = null;
    setBadgeText("");

    const routeContext = getCurrentRouteContext();
    if (startPrime && routeContext.isEligiblePage) {
      primeRouteState(routeContext).catch((error) => {
        if (!isRouteContextCurrent(routeContext)) {
          return;
        }

        state.lastError = error instanceof Error ? error.message : String(error);
        state.status = FBS_STATUS.error;
      });
    }
  }

  function getCurrentRouteContext() {
    return {
      routeNonce: state.routeNonce,
      url: state.currentUrl,
      postId: state.currentPostId,
      postType: state.currentPostType,
      isEligiblePage: isEligiblePage()
    };
  }

  function isRouteContextCurrent(routeContext) {
    return Boolean(routeContext) &&
      routeContext.routeNonce === state.routeNonce &&
      routeContext.url === state.currentUrl &&
      routeContext.postId === state.currentPostId;
  }

  async function primeRouteState(routeContext) {
    await hydrateRouteMetadata(routeContext);
    if (!isRouteContextCurrent(routeContext)) {
      return;
    }

    const settings = await getSettings();
    const mediaKey = buildMediaKey({
      postId: state.currentPostId,
      url: routeContext.url
    });

    const cacheResponse = await sendMessage({
      type: "FBS_CACHE_GET",
      mediaKey
    });

    if (!isRouteContextCurrent(routeContext)) {
      return;
    }

    if (isUsableCacheEntry(cacheResponse?.entry)) {
      state.lastResult = cacheResponse.entry;
      state.status = FBS_STATUS.cached;
      setBadgeText(cacheResponse.entry.commentCount ?? cacheResponse.entry.comments?.length ?? "");
      return;
    }

    if (settings.autoload) {
      await runScrape({ routeContext });
    }
  }

  async function hydrateRouteMetadata(routeContext) {
    let metadata = {
      postId: routeContext.postId,
      caption: "",
      pageOrAuthor: ""
    };

    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (!isRouteContextCurrent(routeContext)) {
        return metadata;
      }

      metadata = mergeMetadata(metadata, extractRouteMetadata());
      state.currentPostId = metadata.postId ?? state.currentPostId;
      state.currentCaption = metadata.caption || state.currentCaption;
      state.currentPageOrAuthor = metadata.pageOrAuthor || state.currentPageOrAuthor;

      if (metadata.postId && metadata.pageOrAuthor) {
        break;
      }

      await sleepNoAbort(300);
    }

    return metadata;
  }

  function mergeMetadata(previous, next) {
    return {
      postId: next.postId ?? previous.postId ?? null,
      caption: next.caption || previous.caption || "",
      pageOrAuthor: next.pageOrAuthor || previous.pageOrAuthor || ""
    };
  }

  async function runScrape({ routeContext = null } = {}) {
    ensureRouteState();

    if (!isEligiblePage()) {
      throw new Error("Open a Facebook post, reel, or video before scraping comments.");
    }

    const currentRouteContext = getCurrentRouteContext();
    const effectiveRouteContext =
      routeContext && isRouteContextCurrent(routeContext) ? routeContext : currentRouteContext;

    if (state.scrapePromise) {
      if (
        state.scrapeContext &&
        state.scrapeContext.routeNonce === effectiveRouteContext.routeNonce &&
        state.scrapeContext.url === effectiveRouteContext.url
      ) {
        return state.scrapePromise;
      }

      cancelScrape();
    }

    await hydrateRouteMetadata(effectiveRouteContext);
    if (!isRouteContextCurrent(effectiveRouteContext)) {
      throw new DOMException("Scrape aborted.", "AbortError");
    }

    const controller = new AbortController();
    const signal = controller.signal;
    state.scrapeController = controller;
    state.scrapeContext = effectiveRouteContext;
    state.status = FBS_STATUS.loading;
    state.lastError = null;
    setBadgeText("...");

    const scrapePromise = (async () => {
      const settings = await getSettings();
      const result = await collectCommentsForPost({
        routeContext: effectiveRouteContext,
        signal
      });

      if (!isRouteContextCurrent(effectiveRouteContext)) {
        throw new DOMException("Scrape aborted.", "AbortError");
      }

      if (settings.highlightText) {
        flashCommentHighlights(effectiveRouteContext);
      }

      state.lastResult = result;
      state.status = FBS_STATUS.ready;
      setBadgeText(result.commentCount);

      if (settings.cache && result.complete && result.commentCount > 0) {
        await sendMessage({
          type: "FBS_CACHE_SET",
          mediaKey: buildMediaKey({
            postId: result.postId,
            url: result.url
          }),
          payload: result
        });
      }

      return result;
    })()
      .catch((error) => {
        if (error?.name !== "AbortError") {
          state.status = FBS_STATUS.error;
          state.lastError = error instanceof Error ? error.message : String(error);
          setBadgeText("ERR");
        }

        throw error;
      })
      .finally(() => {
        if (state.scrapePromise === scrapePromise) {
          state.scrapePromise = null;
        }

        if (state.scrapeController === controller) {
          state.scrapeController = null;
        }

        if (state.scrapeContext === effectiveRouteContext) {
          state.scrapeContext = null;
        }
      });

    state.scrapePromise = scrapePromise;
    return scrapePromise;
  }

  function cancelScrape() {
    if (state.scrapeController) {
      state.scrapeController.abort();
      state.scrapeController = null;
    }

    state.scrapePromise = null;
    state.scrapeContext = null;
  }

  async function collectCommentsForPost({ routeContext, signal }) {
    console.info("[FBS] Starting scrape", {
      postId: routeContext.postId,
      postType: routeContext.postType,
      url: routeContext.url
    });

    const metadata = mergeMetadata(
      {
        postId: state.currentPostId,
        caption: state.currentCaption,
        pageOrAuthor: state.currentPageOrAuthor
      },
      extractRouteMetadata()
    );

    state.currentPostId = metadata.postId ?? state.currentPostId;
    state.currentCaption = metadata.caption || state.currentCaption;
    state.currentPageOrAuthor = metadata.pageOrAuthor || state.currentPageOrAuthor;

    await ensureCommentsSurface({
      routeContext,
      signal
    });

    const domCollection = await expandAndExtractComments({
      routeContext,
      signal
    });

    return buildScrapeResult({
      postId: metadata.postId ?? routeContext.postId ?? "unknown",
      url: routeContext.url,
      postType: routeContext.postType,
      caption: metadata.caption || "",
      pageOrAuthor: metadata.pageOrAuthor || "",
      comments: domCollection.comments,
      complete: domCollection.complete,
      warning: domCollection.warning
    });
  }

  function buildScrapeResult({
    postId,
    url,
    postType,
    caption,
    pageOrAuthor,
    comments,
    complete,
    warning
  }) {
    const replyCommentCount = comments.filter((comment) => Boolean(comment.isReply)).length;
    const topLevelCommentCount = comments.length - replyCommentCount;

    return {
      postId,
      url,
      postType,
      caption,
      pageOrAuthor,
      commentCount: comments.length,
      topLevelCommentCount,
      replyCommentCount,
      complete,
      warning: warning || undefined,
      comments,
      source: "facebook-comments",
      scraperVersion: chrome.runtime.getManifest().version,
      scrapedAt: new Date().toISOString()
    };
  }

  async function ensureCommentsSurface({ routeContext, signal }) {
    const root = await waitFor(
      () => getActivePostRoot(),
      {
        timeout: 25000,
        interval: 350,
        signal,
        description: "Facebook post container"
      }
    );

    await sleep(600, signal);

    // If there is a comments sorting dropdown (e.g. "Most relevant"), attempt to click "All comments" if readily accessible
    if (dismissDiscussionOverlay(root)) await sleep(250, signal);
    await trySwitchToAllComments(root, signal);

    return root;
  }

  function dismissDiscussionOverlay(root) {
    if (!root.querySelector("[aria-label^='Comment by ' i]")) return false;
    const prompt = Array.from(document.querySelectorAll("[role='dialog']")).find(dialog =>
      dialog !== root && isVisible(dialog) && dialog.querySelector("input[type='password']") &&
      !dialog.querySelector("[aria-label^='Comment by ' i]"));
    const close = prompt?.querySelector("[role='button'][aria-label='Close' i], button[aria-label='Close' i]");
    if (!close || Array.from(prompt.querySelectorAll("input:not([type='hidden'])")).some(input => input.value)) return false;
    close.click();
    return true;
  }

  async function trySwitchToAllComments(root, signal) {
    try {
      const sortingButtons = Array.from(root.querySelectorAll("div[role='button'], span[role='button'], button"))
        .filter((btn) => isVisible(btn))
        .filter((btn) => {
          const text = cleanupText(btn.innerText || btn.textContent || "").toLowerCase();
          return text === "most relevant" || text === "top comments" || text === "newest";
        });

      if (sortingButtons.length > 0) {
        const button = sortingButtons[0];
        button.click();
        for (let i = 0; i < 10; i++) {
          await sleep(100, signal);
          const option = Array.from(document.querySelectorAll("[role='menuitem'], [role='menuitemradio'], [role='option']"))
            .find(el => isVisible(el) && /^all comments\b/i.test(el.innerText.trim()));
          if (option) { option.click(); await sleep(350, signal); return; }
        }
        if (button.getAttribute("aria-expanded") === "true") button.click();
      }
    } catch (e) {
      // Ignore filter switch errors
    }
  }

  async function expandAndExtractComments({ routeContext, signal }) {
    const records = new Map();
    function receivePage(event) {
      try {
        for (const record of JSON.parse(event.detail)) {
          if (!record.id || !record.legacy_fbid || typeof record.author?.name !== "string") continue;
          records.set(record.id, record);
          records.set(String(record.legacy_fbid), record);
        }
      } catch { /* Ignore malformed events. */ }
    }
    document.addEventListener("fbs-comment-page", receivePage);
    try {
      return await collectCommentPages(routeContext, signal, records);
    } finally {
      document.removeEventListener("fbs-comment-page", receivePage);
    }
  }

  async function collectCommentPages(routeContext, signal, records) {
    const commentsById = new Map();
    const countControl = Array.from(getActivePostRoot().querySelectorAll("button, [role='button']"))
      .find(el => isVisible(el) && /^[\d,]+ comments?$/i.test(el.innerText.trim()));
    const expectedCount = countControl ? Number(countControl.innerText.replace(/[^\d]/g, "")) : null;
    const processedScripts = new WeakSet();
    function capture(root) {
      for (const script of document.querySelectorAll('script[type="application/json"]')) {
        if (processedScripts.has(script) || !script.textContent) continue;
        processedScripts.add(script);
        if (!script.textContent.includes('"legacy_fbid"')) continue;
        try {
          indexCommentRecords(JSON.parse(script.textContent), records);
        } catch {
          // Some script elements contain partial response chunks.
        }
      }
      for (const comment of extractVisibleComments(root, records)) {
        const existing = commentsById.get(comment.commentId);
        commentsById.set(comment.commentId, existing ? mergeComment(existing, comment) : comment);
      }
    }
    let stallCount = 0;
    let paginationRetries = 0;

    for (let pass = 0; pass < MAX_SCROLL_PASSES; pass += 1) {
      throwIfAborted(signal);

      const root = getActivePostRoot() ?? document.body;
      if (dismissDiscussionOverlay(root)) await sleep(250, signal);
      const previousCount = commentsById.size;
      capture(root);
      const clickedControls = await clickLoadControls(root, signal);

      // If we clicked expand buttons, give Facebook time to complete the network request
      if (clickedControls > 0) {
        await sleep(750, signal);
      }

      if (clickedControls) capture(getActivePostRoot());
      const scrolled = await scrollCommentSurface(getActivePostRoot(), signal);
      capture(getActivePostRoot());
      const addedCount = commentsById.size - previousCount;

      if (commentsById.size > 0 && pass % 2 === 0) {
        setBadgeText(commentsById.size);
      }

      // Stall detection: only increment if nothing was clicked, no new comments added, and no scroll occurred
      if (clickedControls > 0) {
        stallCount = 0;
      } else if (addedCount > 0 || scrolled) {
        stallCount = 0;
      } else {
        stallCount += 1;
      }

      if (stallCount >= MAX_STALL_PASSES) {
        if (expectedCount !== null && commentsById.size < expectedCount && paginationRetries < 3) {
          const container = findCommentScrollContainer(getActiveCommentPane(root));
          if (container) {
            // Re-enter the pagination sentinel after a delayed or missed intersection.
            container.scrollTop = Math.max(0, container.scrollHeight - 2 * container.clientHeight);
            await sleep(700, signal);
          }
          paginationRetries++;
          stallCount = 0;
          await sleep(900, signal);
          continue;
        }
        break;
      }

      if (pass < 5 || clickedControls > 0 || addedCount > 0) {
        console.info("[FBS] Pass", {
          pass,
          clickedControls,
          scrolled,
          addedCount,
          totalCount: commentsById.size,
          stallCount
        });
      }

      await sleep(clickedControls > 0 || scrolled ? 300 : 200, signal);
    }

    const missing = expectedCount !== null && commentsById.size < expectedCount;
    const complete = stallCount >= MAX_STALL_PASSES && !missing;
    const warning = complete
      ? ""
      : missing ? `Captured ${commentsById.size} of ${expectedCount} comments and replies shown by Facebook.`
        : "Stopped after reaching the safety limit while loading more comments.";

    const result = {
      comments: finalizeComments(Array.from(commentsById.values())),
      complete,
      warning
    };

    window.__FBS_LAST_RUN__ = {
      postId: routeContext.postId,
      complete,
      warning,
      commentCount: result.comments.length
    };
    console.info("[FBS] Finished scrape", window.__FBS_LAST_RUN__);

    return result;
  }

  async function clickLoadControls(root, signal) {
    const pane = getActiveCommentPane(root);
    const searchTarget = (root && root !== document.body) ? root : pane;
    const scrollContainer = findCommentScrollContainer(pane);
    const seen = new Set();
    const now = Date.now();

    const controls = collectActionControls(searchTarget)
      .filter((control) => {
        if (seen.has(control)) {
          return false;
        }
        seen.add(control);

        // Don't re-click the same control if clicked in the last 6 seconds
        const lastClicked = Number(control.dataset?.fbsClicked || 0);
        if (lastClicked && now - lastClicked < 6000) {
          return false;
        }

        return matchesLoadControl(control);
      })
      .sort(compareByVisualOrder)
      .slice(0, MAX_CLICK_BATCH);

    let clicks = 0;
    for (const control of controls) {
      throwIfAborted(signal);
      if (!isClickable(control)) {
        continue;
      }

      control.dataset.fbsClicked = String(now);
      console.info("[FBS] Clicking load control:", cleanupText(control.innerText || control.textContent || "").slice(0, 60));
      
      if (scrollContainer) {
        const rect = control.getBoundingClientRect();
        const parentRect = scrollContainer.getBoundingClientRect();
        if (rect.bottom > parentRect.bottom) {
          scrollContainer.scrollTop += (rect.bottom - parentRect.bottom) + 50;
        } else if (rect.top < parentRect.top) {
          scrollContainer.scrollTop -= (parentRect.top - rect.top) + 50;
        }
      }
      
      triggerClick(control);
      clicks += 1;
      await sleep(120, signal);
    }

    return clicks;
  }

  function triggerClick(element) {
    if (!element) return;
    try {
      element.focus?.();
    } catch (e) {}

    const mouseOpts = { bubbles: true, cancelable: true, view: window };
    element.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
    element.dispatchEvent(new MouseEvent("mouseup", mouseOpts));
    element.click();
  }

  function matchesLoadControl(control) {
    const label = readControlLabel(control);
    if (!label || label.length > 160) {
      return false;
    }

    // Exclude basic interactive buttons
    if (/^(like|share|reply)$/i.test(label)) {
      return false;
    }
    if (/^hide\s+/i.test(label) || label.startsWith("hide ")) {
      return false;
    }
    if (label.includes("write a reply") || label.includes("write a comment") || label.includes("reply to ")) {
      return false;
    }

    // 1. Reply expansion controls
    // Matches: "View 1 reply", "View 12 replies", "See 2 replies", "Author replied · 1 reply", "1 reply", "3 replies", "Previous replies", "More replies"
    if (/\breplied(?:\s*[·•]\s*.*)?$/i.test(label) || /^view hidden comments$/i.test(label)) return true;
    if (/\brepl(?:y|ies)\b/i.test(label)) {
      if (
        /\d+\s*repl/i.test(label) ||
        /view.*repl/i.test(label) ||
        /see.*repl/i.test(label) ||
        /load.*repl/i.test(label) ||
        /previous.*repl/i.test(label) ||
        /more.*repl/i.test(label) ||
        /replied/i.test(label)
      ) {
        return true;
      }
    }

    // 2. Comments expansion controls
    // Matches: "View more comments", "View previous comments", "View 24 comments", "See more comments", "Previous comments", "Load more comments"
    if (/\bcomments?\b/i.test(label)) {
      if (
        /view.*comment/i.test(label) ||
        /see.*comment/i.test(label) ||
        /previous.*comment/i.test(label) ||
        /more.*comment/i.test(label) ||
        /load.*comment/i.test(label)
      ) {
        return true;
      }
    }

    // 3. Truncated comment text expansion
    if (/^see more$/i.test(label) || label.endsWith("see more")) {
      return true;
    }

    return false;
  }

  async function scrollCommentSurface(root, signal) {
    const pane = getActiveCommentPane(root);
    let scrolled = false;

    const scrollContainer = findCommentScrollContainer(pane);
    if (scrollContainer) {
      const prevTop = scrollContainer.scrollTop;
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
      await sleep(150, signal);
      if (Math.abs(scrollContainer.scrollTop - prevTop) > 6) {
        scrolled = true;
      }
    } else {
      const prevY = window.scrollY;
      const comments = collectCommentCandidates(pane);
      if (comments.length > 0) {
        const last = comments[comments.length - 1];
        const rect = last.getBoundingClientRect();
        if (rect.bottom > window.innerHeight) {
          window.scrollBy(0, rect.bottom - window.innerHeight + 50);
          await sleep(100, signal);
          if (Math.abs(window.scrollY - prevY) > 6) {
            scrolled = true;
          }
        }
      }
    }

    return scrolled;
  }

  function indexCommentRecords(value, records) {
    if (!value || typeof value !== "object") return;
    if (value.__typename === "Comment" && value.id && value.legacy_fbid && typeof value.body?.text === "string") {
      records.set(value.id, value);
      records.set(String(value.legacy_fbid), value);
    }
    for (const child of Object.values(value)) indexCommentRecords(child, records);
  }

  function extractVisibleComments(root, records) {
    const pane = getActiveCommentPane(root);
    const pageOrAuthor = state.currentPageOrAuthor || extractPageOrAuthor();
    const caption = state.currentCaption || extractCaption();
    const candidates = collectCommentCandidates(pane);

    const comments = candidates
      .map((element) => extractCommentData(element, pane, { pageOrAuthor, records }))
      .filter(Boolean)
      .sort((left, right) => left._top - right._top || left._left - right._left);

    return comments.filter((comment) => !isCaptionLikeComment(comment, { pageOrAuthor, caption }));
  }

  function collectCommentCandidates(root) {
    if (!root) return [];

    const candidates = new Set();

    // 1. Primary selector (Facebook comment articles & list items)
    const articles = Array.from(root.querySelectorAll(
      "div[role='article'], li[role='article'], [aria-label*='Comment by' i], [aria-label*='Reply by' i], ul[role='group'] > li, ul[role='group'] > div"
    )).filter(isVisible);

    for (const el of articles) {
      if (!el.matches("[aria-label^='Comment by ' i], [aria-label^='Reply by ' i]") &&
          el.querySelector("[aria-label^='Comment by ' i], [aria-label^='Reply by ' i]")) continue;
      candidates.add(el);
    }

    // 2. Fallback selector for replies or comments without role='article'
    const authorLinks = Array.from(root.querySelectorAll("a[role='link'], a[href]"))
      .filter((a) => isVisible(a) && isProfileLink(a));

    for (const a of authorLinks) {
      if (a.closest("[aria-label^='Comment by ' i], [aria-label^='Reply by ' i]")) continue;
      const article = a.closest("div[role='article'], li[role='article']");
      if (article) {
        // If 'a' is the PRIMARY author of this article, it's already covered
        const firstAuthor = article.querySelector("a[role='link'], a[href]");
        if (firstAuthor === a) {
          continue;
        }
      }

      // 'a' is a reply author or independent comment author
      let current = a.parentElement;
      for (let depth = 0; depth < 5 && current && current !== root; depth += 1) {
        if (current.matches("div, li") && isVisible(current)) {
          const text = extractNodeTextWithEmojis(current);
          if (text.length > 2 && text.length < 2500 && looksLikeFacebookComment(current)) {
            candidates.add(current);
            break;
          }
        }
        current = current.parentElement;
      }
    }

    return pruneCommentCandidates(Array.from(candidates));
  }

  function cleanAuthorName(name) {
    return String(name || "")
      .replace(/[\u00a0\s]+/g, " ")
      .replace(/\s+(?:about\s+)?(?:a few|an?|\d+)\s+(?:second|minute|hour|day|week|month|year)s?\s+ago.*$/i, "")
      .replace(/[\s·•\-_|]+(?:(?:a|\d+)\s+(?:second|minute|hour|day|week|month|year)s?\s+ago|\d+[smhdwy](?:\s+ago)?|just now|yesterday).*$/i, "")
      .replace(/\s+(?:(?:a|\d+)\s+(?:second|minute|hour|day|week|month|year)s?\s+ago|\d+[smhdwy](?:\s+ago)?|just now|yesterday).*$/i, "")
      .replace(/[\s·•\-_|]+$/, "")
      .trim();
  }

  function extractNodeTextWithEmojis(node) {
    if (!node) return "";
    const hasImgs = node.querySelector?.("img[alt], img[aria-label], span[role='img'][aria-label]");
    if (!hasImgs) {
      return cleanupText(node.innerText || node.textContent || "");
    }

    const replacements = [];

    // Replace actual image emojis and stickers
    const imgs = node.querySelectorAll("img[alt], img[aria-label]");
    for (const img of imgs) {
      const alt = img.getAttribute("alt") || img.getAttribute("aria-label") || "";
      if (alt && alt.trim() && !alt.toLowerCase().includes("profile picture") && !alt.toLowerCase().includes("avatar") && !img.closest("a[role='link']")) {
        const textNode = document.createTextNode(alt);
        img.replaceWith(textNode);
        replacements.push({ original: img, replacement: textNode });
      }
    }

    const roleImgs = node.querySelectorAll("span[role='img'][aria-label]");
    for (const span of roleImgs) {
      const label = span.getAttribute("aria-label") || "";
      if (label && !span.innerText?.trim()) {
        const textNode = document.createTextNode(label);
        span.replaceWith(textNode);
        replacements.push({ original: span, replacement: textNode });
      }
    }

    // Now get the innerText directly from the live node to guarantee proper block newlines
    const text = node.innerText || node.textContent || "";

    // Revert the replacements in reverse order
    for (let i = replacements.length - 1; i >= 0; i--) {
      const { original, replacement } = replacements[i];
      replacement.replaceWith(original);
    }

    return cleanupText(text);
  }

  function pruneCommentCandidates(candidates) {
    return candidates
      .slice()
      .sort((left, right) => getElementArea(left) - getElementArea(right))
      .filter((candidate, index, list) => {
        return !list.some((other, otherIndex) => otherIndex < index && other.contains(candidate));
      })
      .sort(compareByVisualOrder);
  }

  function looksLikeFacebookComment(element) {
    const text = cleanupText(element.innerText || "").toLowerCase();
    return /\b(like|reply)\b/.test(text) || /\b\d+[smhdwy]\b/.test(text) || /\b(just now|yesterday)\b/.test(text);
  }

  function isNodeInsideChildComment(node, parentComment) {
    let cur = node.parentElement;
    while (cur && cur !== parentComment) {
      if (
        cur.matches("div[role='article'], li[role='article'], ul[role='group']") ||
        cur.getAttribute?.("aria-label")?.toLowerCase().includes("comment by") ||
        cur.getAttribute?.("aria-label")?.toLowerCase().includes("reply by") ||
        cur.getAttribute?.("aria-label")?.toLowerCase().includes("replies")
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function extractCommentData(element, root, { pageOrAuthor, records }) {
    const authorInfo = extractAuthorInfo(element);
    if (!authorInfo || !authorInfo.author) {
      return null;
    }

    const timeInfo = extractPublishedTimeInfo(element);
    const ids = parseCommentLink(timeInfo.permalink);
    const explicitId = element.getAttribute("data-comment-id");
    const rowAuthor = normalizeComparableText(authorInfo.author);
    const record = [ids.replyId, explicitId, ids.commentId]
      .map((id) => records?.get(id))
      .find((item) => item && normalizeComparableText(item.author?.name) === rowAuthor &&
        !(!item.comment_direct_parent && /^reply by /i.test(element.getAttribute("aria-label") || "")));
    const attachment = record?.attachments?.[0];
    const media = attachment?.style_type_renderer?.attachment?.media;
    const attachmentText = attachment && (attachment.label || media?.label ||
      (attachment.style_list?.includes("animated_image_share") ? "[GIF]" : "[Attachment]"));
    const commentText = record?.body?.text || attachmentText || extractCleanCommentText(element, authorInfo.author);
    if (!commentText && !authorInfo.hasMediaAttachment) {
      return null;
    }

    const rect = element.getBoundingClientRect();
    const likes = extractLikesCount(element);
    const replyCountInfo = extractReplyCountInfo(element);
    const permalink = timeInfo.permalink || "";
    const parent = record?.comment_direct_parent;
    const isExplicitReply =
      Boolean(parent || ids.replyId) ||
      element.getAttribute("aria-label")?.toLowerCase().includes("reply by") ||
      Boolean(element.closest("[aria-label*='replies' i], ul[role='group']"));
    // Some reply rows link only to their parent. Keep them distinct from that parent.
    const commentId = record?.legacy_fbid || ids.replyId || explicitId ||
      (!isExplicitReply && ids.commentId) || buildFallbackId({
        author: authorInfo.author, text: commentText, publishedTime: timeInfo.publishedTime, permalink
      });

    return {
      commentId,
      parentId: records?.get(parent?.id)?.legacy_fbid || parent?.id ||
        (ids.replyId && ids.commentId !== ids.replyId ? ids.commentId : ""),
      isReply: isExplicitReply,
      author: authorInfo.author,
      authorUrl: authorInfo.authorUrl,
      text: commentText,
      _recordText: Boolean(record?.body?.text || attachmentText),
      likes,
      publishedTime: timeInfo.publishedTime,
      avatarUrl: extractAvatarUrl(element),
      permalink,
      replyCount: replyCountInfo.count,
      replyCountText: replyCountInfo.text,
      authorIsOwner: normalizeComparableText(authorInfo.author) === normalizeComparableText(pageOrAuthor),
      _left: Math.round(rect.left),
      _top: Math.round(rect.top + window.scrollY)
    };
  }

  function extractAuthorInfo(element) {
    const authorAnchors = Array.from(element.querySelectorAll("a[role='link'], a[href]"))
      .filter((a) => isVisible(a) && isProfileLink(a))
      .filter((a) => !isNodeInsideChildComment(a, element));

    const ariaLabel = element.getAttribute("aria-label") || "";
    const match = ariaLabel.match(/^(?:Comment|Reply)\s+by\s+(.+?)(?:\s+to\s+.+?'s comment\b|,|$)/i);
    let authorName = cleanAuthorName(match?.[1]);
    let authorUrl = "";

    if (authorAnchors.length > 0) {
      const anchor = authorName
        ? authorAnchors.find((link) => normalizeComparableText(link.innerText) === normalizeComparableText(authorName))
        : authorAnchors.find((link) => cleanupText(link.innerText)) || authorAnchors[0];
      if (anchor) {
        authorName ||= cleanAuthorName(anchor.innerText || anchor.textContent || "");
        authorUrl = cleanFacebookUrl(anchor.getAttribute("href") || anchor.href || "");
      }
    }

    if (!authorName) {
      const avatars = Array.from(element.querySelectorAll("image[aria-label], img[alt], img[aria-label]"))
        .filter((img) => !isNodeInsideChildComment(img, element))
        .filter((img) => !img.closest("div[dir='auto'], span[dir='auto']"));
      for (const avatar of avatars) {
        const label = avatar.getAttribute("aria-label") || avatar.getAttribute("alt") || "";
        if (label && label.length > 2 && !/^(like|reply|share|send|react|translated|top fan|author|follower)/i.test(label)) {
          authorName = cleanAuthorName(label);
          break;
        }
      }
    }

    if (authorName) {
      return {
        author: authorName,
        authorUrl,
        hasMediaAttachment: Boolean(element.querySelector("img:not([alt='']), video"))
      };
    }

    return null;
  }

  function extractCleanCommentText(element, authorName) {
    const normalAuthor = normalizeComparableText(authorName);

    // 1. Find author anchors in element
    const allProfileLinks = Array.from(element.querySelectorAll("a[role='link'], a[href]"))
      .filter((a) => isVisible(a) && isProfileLink(a));

    const primaryAuthor = allProfileLinks[0] || null;
    
    // Secondary authors are profile links that are NOT the primary author, AND are NOT mentions.
    // Mentions are usually inside the comment text container (dir='auto').
    const secondaryAuthors = allProfileLinks.slice(1).filter((a) => {
      return a.href !== primaryAuthor?.href && !a.closest("div[dir='auto'], span[dir='auto']");
    });
    
    const secondaryAuthor = secondaryAuthors.length > 0 ? secondaryAuthors[0] : null;

    const isInsidePrimaryAuthor = (node) => {
      return primaryAuthor ? (primaryAuthor === node || primaryAuthor.contains(node)) : false;
    };

    const isInsideOrAfterSecondaryAuthor = (node) => {
      if (!secondaryAuthor) return false;
      if (secondaryAuthor === node || secondaryAuthor.contains(node)) return true;
      try {
        const pos = secondaryAuthor.compareDocumentPosition(node);
        return Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING);
      } catch (e) {
        return false;
      }
    };

    const cleanResult = (text) => {
      let cleaned = cleanupText(text).replace(/^[\s·•\-_|:]+/, "").trim();
      // Strip Facebook badges that might leak into the comment text
      cleaned = cleaned.replace(/^(?:Top fan(?:\s*\+\d+)?|Author|Follower)[\s·•\-_|:]+/i, "").trim();
      return cleaned;
    };

    // 2. Query potential comment text containers
    const textContainers = Array.from(element.querySelectorAll("div[dir='auto'], span[dir='auto']"))
      .filter((node) => isVisible(node))
      .filter((node) => {
        if (isInsidePrimaryAuthor(node)) return false;
        if (isNodeInsideChildComment(node, element)) return false;
        if (isInsideOrAfterSecondaryAuthor(node)) return false;

        const text = extractNodeTextWithEmojis(node);
        if (!text) return false;

        // Skip exact author match
        if (normalAuthor && normalizeComparableText(text) === normalAuthor) return false;

        // Skip known action buttons
        if (/^(like|reply|share|edited|see more|view more replies|hide|send|react|translated|follow.*|see original.*|top fan(?:\s*\+\d+)?|author|follower)[\s·•\-_|:]*$/i.test(text)) return false;
        // Skip pure timestamps
        if (/^\d+\s*(s|m|h|d|w|sec|min|hr|day|week|month|year)s?$/i.test(text)) return false;

        return true;
      });

    // 3. Return the first valid comment text container
    for (const container of textContainers) {
      let text = extractNodeTextWithEmojis(container);
      if (!text) continue;

      // If text starts with author name (e.g. "Gyanendra Singh · 1d 👍"), strip it
      if (normalAuthor && normalizeComparableText(text).startsWith(normalAuthor)) {
        text = text.slice(authorName.length).replace(/^[\s·•\-_|:]+(?:\d+[smhdwy]\b)?[\s·•\-_|:]*/i, "").trim();
      }

      if (text && normalizeComparableText(text) !== normalAuthor) {
        const cleaned = cleanResult(text);
        if (cleaned) {
          return cleaned;
        }
      }
    }

    // 4. Fallback: line-by-line extraction from element text with emojis
    const rawLines = extractNodeTextWithEmojis(element)
      .split("\n")
      .map(cleanupText)
      .filter(Boolean);

    const bodyLines = [];
    let secAuthorName = "";
    if (secondaryAuthor) {
      secAuthorName = normalizeComparableText(cleanAuthorName(secondaryAuthor.innerText || secondaryAuthor.textContent));
    }

    for (let line of rawLines) {
      if (normalAuthor && normalizeComparableText(line).startsWith(normalAuthor)) {
        line = line.slice(authorName.length).replace(/^[\s·•\-_|:]+(?:\d+[smhdwy]\b)?[\s·•\-_|:]*/i, "").trim();
      }
      
      line = line.replace(/^[\s·•\-_|:]+/, "").trim();
      
      if (!line) continue;
      
      // Stop completely if we hit the start of a nested reply
      if (secAuthorName && normalizeComparableText(line).startsWith(secAuthorName)) {
        break;
      }
      
      if (normalAuthor && normalizeComparableText(line) === normalAuthor) continue;
      if (/^(like|reply|share|edited|see more|view more|hide|send|react|translated|follow.*|see original.*|top fan(?:\s*\+\d+)?|author|follower)[\s·•\-_|:]*$/i.test(line)) continue;
      if (/^\d+\s*(s|m|h|d|w|sec|min|hr|day|week|month|year)s?$/i.test(line)) continue;
      if (/^\d+\s+repl(?:y|ies)$/i.test(line)) continue;
      bodyLines.push(line);
    }

    return cleanResult(bodyLines.join(" "));
  }

  function extractPublishedTimeInfo(element) {
    const abbrs = Array.from(element.querySelectorAll("abbr"))
      .filter((abbr) => !isNodeInsideChildComment(abbr, element));

    const abbr = abbrs.find(isVisible);
    const timeStr = abbr?.getAttribute("title") || abbr?.textContent || "";
    if (abbr) {
      const permalink = abbr.closest("a")?.getAttribute("href") || "";
      const ids = parseCommentLink(permalink);
      if (ids.commentId || ids.replyId) {
        return { publishedTime: cleanupText(timeStr), permalink: cleanFacebookUrl(permalink) };
      }
    }

    const timeLinks = Array.from(element.querySelectorAll("a[href]"))
      .filter((a) => isVisible(a))
      .filter((a) => !isNodeInsideChildComment(a, element))
      .filter((a) => {
        const text = cleanupText(a.innerText || a.textContent || "");
        return /^\d+\s*(s|m|h|d|w|sec|min|hr|day|week|yr|year)s?$/i.test(text) ||
          /^(just now|yesterday|\w+\s+\d+)/i.test(text);
      });

    if (timeLinks.length > 0) {
      const link = timeLinks.find((candidate) => {
        const ids = parseCommentLink(candidate.href);
        return ids.replyId || ids.commentId;
      }) || timeLinks[0];
      return {
        publishedTime: cleanupText(timeStr || link.innerText || link.textContent || ""),
        permalink: cleanFacebookUrl(link.getAttribute("href") || link.href || "")
      };
    }

    return {
      publishedTime: cleanupText(timeStr),
      permalink: cleanFacebookUrl(abbr?.closest("a")?.getAttribute("href") || "")
    };
  }

  function extractLikesCount(element) {
    // Reactions are often displayed in a badge with aria-label or span
    const reactionBadge = Array.from(element.querySelectorAll("[aria-label*='reaction' i], [aria-label*='like' i], span[role='toolbar'] ~ span, div[role='button']"))
      .filter((node) => isVisible(node))
      .find((node) => {
        const text = cleanupText(node.innerText || node.textContent || "");
        return /^\d+(\.\d+)?[KMB]?$/i.test(text);
      });

    if (reactionBadge) {
      return cleanupText(reactionBadge.innerText || reactionBadge.textContent || "");
    }

    // Check lines for pure count
    const match = String(element.innerText || "").match(/\n(\d+(\.\d+)?[KMB]?)\n/);
    if (match?.[1]) {
      return match[1];
    }

    return "";
  }

  function extractReplyCountInfo(element) {
    const lines = String(element.innerText || "").split("\n").map(cleanupText);
    for (const line of lines) {
      const match = line.match(/(\d+)\s+repl(?:y|ies)/i);
      if (match) {
        return {
          count: Number(match[1]) || 0,
          text: line
        };
      }
    }

    return {
      count: 0,
      text: ""
    };
  }

  function extractAvatarUrl(element) {
    const img = element.querySelector("img[src*='fbcdn'], img[src*='scontent'], svg image");
    if (img) {
      return img.getAttribute("src") || img.getAttribute("xlink:href") || img.src || "";
    }

    const firstImg = element.querySelector("img");
    return firstImg?.src || "";
  }

  function isProfileLink(anchor) {
    const href = anchor.getAttribute("href") || anchor.href || "";
    if (!href || href === "#" || href.startsWith("javascript:")) {
      return false;
    }

    try {
      const url = new URL(href, location.origin);
      const path = url.pathname.toLowerCase();

      // Exclude generic Facebook links
      if (
        url.searchParams.has("comment_id") ||
        url.searchParams.has("reply_comment_id") ||
        path.includes("/posts/") ||
        path === "/permalink.php" ||
        path === "/story.php" ||
        path === "/" ||
        path.startsWith("/photo") ||
        path.startsWith("/watch") ||
        path.startsWith("/reel") ||
        path.startsWith("/stories") ||
        path.startsWith("/groups") ||
        path.startsWith("/events") ||
        path.startsWith("/marketplace") ||
        path.startsWith("/messages")
      ) {
        return false;
      }

      return true;
    } catch (e) {
      return false;
    }
  }

  function cleanFacebookUrl(rawUrl) {
    if (!rawUrl) return "";
    try {
      const url = new URL(rawUrl, location.origin);
      // Remove tracking query parameters
      url.searchParams.delete("__cft__[0]");
      url.searchParams.delete("__tn__");
      url.searchParams.delete("comment_tracking");
      return url.href;
    } catch (e) {
      return rawUrl;
    }
  }

  function parseCommentLink(url) {
    try {
      const parsed = new URL(url, location.origin);
      if (/(^|\.)facebook\.com$/i.test(parsed.hostname)) {
        return {
          commentId: parsed.searchParams.get("comment_id") || parsed.pathname.match(/\/posts\/\w+\/(\d+)\/?$/i)?.[1] || "",
          replyId: parsed.searchParams.get("reply_comment_id") || ""
        };
      }
    } catch (e) {
      // A malformed link has no usable identifiers.
    }
    return { commentId: "", replyId: "" };
  }

  function buildFallbackId({ author, text, publishedTime, permalink }) {
    return [
      normalizeComparableText(author),
      normalizeComparableText(publishedTime),
      normalizeComparableText(permalink),
      normalizeComparableText(text).slice(0, 100)
    ]
      .filter(Boolean)
      .join("::")
      .slice(0, 220);
  }

  function finalizeComments(comments) {
    const sorted = comments
      .slice()
      .sort((left, right) => left._top - right._top || left._left - right._left);

    if (!sorted.length) {
      return [];
    }

    const baselineLeft = Math.min(...sorted.map((comment) => comment._left));

    for (let index = 0; index < sorted.length; index += 1) {
      const comment = sorted[index];
      if (comment.parentId) {
        comment.isReply = true;
        continue;
      }
      const isIndented = comment._left >= baselineLeft + COMMENT_REPLY_INDENT;
      const isExplicitReply = Boolean(comment.isReply);

      if (isExplicitReply || isIndented) {
        const parent = findParentComment(sorted, index, isExplicitReply);
        if (parent) {
          comment.isReply = true;
          comment.parentId = parent.commentId;
        } else {
          // If we couldn't find a parent but it's an explicit reply, keep the flag but no parentId
          comment.isReply = isExplicitReply;
          comment.parentId = "";
        }
      } else {
        comment.isReply = false;
        comment.parentId = "";
      }
    }

    const repliesByParent = new Map();
    for (const comment of sorted) {
      if (comment.isReply && comment.parentId) {
        repliesByParent.set(comment.parentId, (repliesByParent.get(comment.parentId) ?? 0) + 1);
      }
    }

    return sorted.map((comment) => {
      const finalComment = {
        ...comment,
        replyCount: comment.isReply
          ? 0
          : Math.max(comment.replyCount ?? 0, repliesByParent.get(comment.commentId) ?? 0),
        replyCountText: comment.isReply
          ? ""
          : comment.replyCountText || String(Math.max(comment.replyCount ?? 0, repliesByParent.get(comment.commentId) ?? 0))
      };

      delete finalComment._left;
      delete finalComment._recordText;
      delete finalComment._top;
      return finalComment;
    });
  }

  function findParentComment(comments, index, isExplicitReply) {
    const current = comments[index];

    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const candidate = comments[cursor];
      // If it's visually indented, find the first one that is strictly to the left
      if (candidate._left <= current._left - 10) {
        return candidate;
      }
      
      // If it's explicitly marked as a reply (e.g. in Reels) but not indented, 
      // the parent is usually the nearest preceding top-level comment.
      if (isExplicitReply && !candidate.isReply) {
        return candidate;
      }
    }

    return null;
  }

  function mergeComment(existing, incoming) {
    return {
      ...existing,
      ...incoming,
      parentId: existing.parentId || incoming.parentId || "",
      isReply: Boolean(existing.isReply || incoming.isReply),
      author: existing.author || incoming.author,
      authorUrl: existing.authorUrl || incoming.authorUrl,
      _recordText: existing._recordText || incoming._recordText,
      text: incoming._recordText ? incoming.text : existing._recordText ? existing.text : pickLongerText(existing.text, incoming.text),
      likes: pickLongerText(existing.likes, incoming.likes),
      publishedTime: existing.publishedTime || incoming.publishedTime,
      avatarUrl: existing.avatarUrl || incoming.avatarUrl,
      permalink: existing.permalink || incoming.permalink,
      replyCount: Math.max(existing.replyCount ?? 0, incoming.replyCount ?? 0),
      replyCountText: pickLongerText(existing.replyCountText, incoming.replyCountText),
      authorIsOwner: Boolean(existing.authorIsOwner || incoming.authorIsOwner),
      _left: Math.min(existing._left, incoming._left),
      _top: Math.min(existing._top, incoming._top)
    };
  }

  function getActivePostRoot() {
    // Permalink pages can include other posts behind the active discussion.
    const routePath = location.pathname.replace(/\/$/, "");
    if (routePath.includes("/posts/")) {
      for (const link of document.querySelectorAll("a[href*='comment_id=']")) {
        if (link.pathname.replace(/\/$/, "") !== routePath || !isVisible(link)) continue;
        const row = link.closest("[aria-label^='Comment by ' i], [aria-label^='Reply by ' i]");
        const post = row?.parentElement?.closest("[role='article']:not([aria-label^='Comment by ' i]):not([aria-label^='Reply by ' i])");
        if (post) return post;
      }
    }
    // 1. If an overlay modal/dialog is open, that is the focused post
    const dialogs = Array.from(document.querySelectorAll("div[role='dialog']")).filter(isVisible);
    const discussion = "[aria-label^='Comment by ' i], [aria-label^='Reply by ' i]";
    const postDialog = dialogs.reverse().find((dialog) => dialog.querySelector(discussion));
    if (postDialog) return postDialog;
    if (dialogs.length && !document.querySelector(discussion)) return dialogs[0];

    // 2. Feed or permalink container
    const mainCandidates = Array.from(document.querySelectorAll("div[role='main'], main, div[role='feed'] > div, [data-pagelet*='FeedUnit' i]"))
      .filter(isVisible);

    if (mainCandidates.length > 0) {
      return mainCandidates[0];
    }

    return document.body;
  }

  function getActiveCommentPane(root) {
    if (!root) return document.body;
    if (root.matches("[role='article']")) return root;

    // Search for a dedicated comments region/list
    const commentLists = Array.from(root.querySelectorAll("ul[role='group'], [aria-label*='Comments' i], div[role='article']"))
      .filter(isVisible);

    if (commentLists.length > 0) {
      // Find parent container
      return commentLists[0].closest("div[role='region'], div[role='main'], div[role='dialog']") || root;
    }

    return root;
  }

  function findCommentScrollContainer(root) {
    if (!root) return null;

    // Fast path: find an existing comment or list and walk UP to find the scrollable container
    const sample = root.querySelector("div[role='article'], [aria-label*='Comment by' i], ul[role='group']");
    if (sample) {
      let cur = sample.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (isScrollable(cur)) {
          return cur;
        }
        if (cur === root) break;
        cur = cur.parentElement;
      }
    }

    if (isScrollable(root)) {
      return root;
    }

    // Direct children check as fallback
    const directChildren = root.querySelectorAll(":scope > div, div[role='region'], div[role='dialog']");
    for (const el of directChildren) {
      if (isVisible(el) && isScrollable(el)) {
        return el;
      }
    }

    return null;
  }

  function extractRouteMetadata() {
    return {
      postId: extractPostId(),
      caption: extractCaption(),
      pageOrAuthor: extractPageOrAuthor()
    };
  }

  function extractPostId() {
    const url = location.href;
    const match =
      url.match(/\/posts\/([a-zA-Z0-9_-]+)/i) ||
      url.match(/story_fbid=([0-9a-zA-Z_-]+)/i) ||
      url.match(/fbid=([0-9a-zA-Z_-]+)/i) ||
      url.match(/\/videos\/([0-9]+)/i) ||
      url.match(/\/reel\/([a-zA-Z0-9_-]+)/i) ||
      url.match(/\/watch\/?\?v=([0-9]+)/i);

    return match?.[1] ?? null;
  }

  function extractPageOrAuthor() {
    const ogTitle = document.querySelector("meta[property='og:title']")?.getAttribute("content") || "";
    if (ogTitle && !ogTitle.toLowerCase().includes("log in") && !ogTitle.toLowerCase().includes("facebook")) {
      return cleanupText(ogTitle);
    }

    const heading = document.querySelector("h2, h3, strong a[role='link']");
    if (heading && isVisible(heading)) {
      return cleanupText(heading.innerText || heading.textContent || "");
    }

    return "";
  }

  function extractCaption() {
    const ogDesc = document.querySelector("meta[property='og:description']")?.getAttribute("content") || "";
    if (ogDesc) {
      return cleanupText(ogDesc);
    }

    const postBody = document.querySelector("[data-ad-preview='message'], [data-ad-comet-preview='message']");
    if (postBody && isVisible(postBody)) {
      return cleanupText(postBody.innerText || postBody.textContent || "");
    }

    return "";
  }

  function isCaptionLikeComment(comment, { pageOrAuthor, caption }) {
    const normalizedCaption = normalizeComparableText(caption);
    const normalizedComment = normalizeComparableText(comment.text);
    const normalizedAuthor = normalizeComparableText(comment.author);
    const normalizedPage = normalizeComparableText(pageOrAuthor);

    if (!normalizedCaption || !normalizedComment) {
      return false;
    }

    if (normalizedAuthor === normalizedPage && normalizedCaption.includes(normalizedComment) && normalizedComment.length > 25) {
      return true;
    }

    return false;
  }

  function getCurrentRouteInfo() {
    try {
      const url = new URL(location.href);
      const isFacebook = url.hostname.includes("facebook.com");
      const path = url.pathname.toLowerCase();

      let postType = "post";
      if (path.includes("/reel")) postType = "reel";
      else if (path.includes("/watch") || path.includes("/videos")) postType = "video";
      else if (path.includes("/photo")) postType = "photo";

      const postId = extractPostId();

      return {
        url: url.href,
        postId,
        postType,
        isEligiblePage: isFacebook
      };
    } catch (error) {
      return {
        url: location.href,
        postId: null,
        postType: "post",
        isEligiblePage: false
      };
    }
  }

  function isEligiblePage() {
    return getCurrentRouteInfo().isEligiblePage;
  }

  function collectActionControls(root) {
    if (!root) return [];
    const seen = new Set();
    const result = [];

    // 1. Standard interactive controls and links
    const standardControls = root.querySelectorAll("button, [role='button'], [tabindex='0'], a[role='button'], a");
    for (const el of standardControls) {
      if (isVisible(el)) {
        seen.add(el);
        result.push(el);
      }
    }

    // 2. Also search for any span or div containing keywords like "replies", "reply", "comments"
    const textNodes = root.querySelectorAll("span, div[dir='auto']");
    for (const el of textNodes) {
      if (seen.has(el)) continue;
      if (el.childElementCount > 2) continue;
      const text = el.innerText || "";
      if (text.length >= 4 && text.length <= 70) {
        if (/(\brepl(?:y|ies)\b|\bcomments?\b|^see more$)/i.test(text)) {
          const clickable = el.closest("[role='button'], [tabindex], button, a") || el;
          if (!seen.has(clickable) && isVisible(clickable)) {
            seen.add(clickable);
            result.push(clickable);
          }
        }
      }
    }

    return result;
  }

  function readControlLabel(control) {
    return cleanupText(
      [
        control.getAttribute?.("aria-label") ?? "",
        control.getAttribute?.("title") ?? "",
        control.innerText ?? control.textContent ?? ""
      ]
        .join(" ")
        .toLowerCase()
    );
  }

  function buildMediaKey({ postId, url }) {
    if (postId) return `fb:post:${postId}`;
    try {
      const parsed = new URL(url);
      return `fb:url:${parsed.pathname}`;
    } catch (e) {
      return `fb:url:${url}`;
    }
  }

  function isUsableCacheEntry(entry) {
    return entry?.scraperVersion === chrome.runtime.getManifest().version && entry.complete &&
      Array.isArray(entry.comments) && entry.comments.length > 0;
  }

  function flashCommentHighlights(routeContext) {
    const root = getActivePostRoot() ?? document.body;
    const elements = collectCommentCandidates(root).slice(0, 60);

    for (const element of elements) {
      element.classList.add("fbs-highlight");
    }

    setTimeout(() => {
      for (const element of elements) {
        element.classList.remove("fbs-highlight");
      }
    }, 4000);
  }

  function patchHistory() {
    if (window.__FBS_HISTORY_PATCHED__) {
      return;
    }

    window.__FBS_HISTORY_PATCHED__ = true;

    for (const methodName of ["pushState", "replaceState"]) {
      const original = history[methodName];
      history[methodName] = function patchedHistoryMethod(...args) {
        const result = original.apply(this, args);
        window.dispatchEvent(new Event("fbs-historychange"));
        return result;
      };
    }
  }

  async function getSettings() {
    const response = await sendMessage({ type: "FBS_GET_SETTINGS" });
    return response?.settings ?? {
      autoload: false,
      highlightText: true,
      cache: true,
      autoClear: 200
    };
  }

  async function setBadgeText(text) {
    try {
      await sendMessage({
        type: "FBS_SET_BADGE",
        text: text ?? ""
      });
    } catch (error) {
      // Ignore badge failures
    }
  }

  async function sendMessage(payload) {
    const response = await chrome.runtime.sendMessage(payload);
    if (!response?.ok) {
      throw new Error(response?.error ?? "Unknown extension error.");
    }

    return response;
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) {
      throw new DOMException("Scrape aborted.", "AbortError");
    }
  }

  function sleepNoAbort(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);

      const onAbort = () => {
        cleanup();
        reject(new DOMException("Scrape aborted.", "AbortError"));
      };

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function waitFor(predicate, { timeout, interval, signal, description }) {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      throwIfAborted(signal);

      const value = predicate();
      if (value) {
        return value;
      }

      await sleep(interval, signal);
    }

    throw new Error(`Timed out while waiting for ${description}.`);
  }

  function getElementArea(element) {
    const rect = element.getBoundingClientRect();
    return rect.width * rect.height;
  }

  function isVisible(element) {
    if (!(element instanceof Element)) {
      return false;
    }

    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }

    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isClickable(element) {
    return Boolean(
      element &&
      typeof element.click === "function" &&
      !element.disabled &&
      isVisible(element)
    );
  }

  function isScrollable(element) {
    const style = getComputedStyle(element);
    const overflowY = style.overflowY;
    return (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      element.scrollHeight > element.clientHeight + 40;
  }

  function pickLongerText(left, right) {
    return String(left ?? "").length >= String(right ?? "").length ? left ?? "" : right ?? "";
  }

  function normalizeComparableText(value) {
    return cleanupText(String(value ?? ""))
      .toLowerCase()
      .replace(/\s+/g, " ");
  }

  function compareByVisualOrder(left, right) {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return leftRect.top - rightRect.top || leftRect.left - rightRect.left;
  }

  function cleanupText(value) {
    return String(value ?? "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+\n/g, "\n")
      .replace(/\n\s+/g, "\n")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
}
