# Facebook Comment Scraper

Export comments and threaded replies from an open Facebook post, reel, or video. The Chrome extension includes the comment text, author, timestamp, permalink, reaction count, and parent comment ID when Facebook supplies them.

## Install in Chrome

1. Open the [latest release](https://github.com/nsedie/facebook-comment-scraper/releases/latest). Under **Assets**, download the ZIP whose name starts with `facebook-comment-scraper-v` and extract it to a folder you’ll keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select the extracted folder containing `manifest.json`.
4. Refresh any Facebook tabs that were already open.

## Export a discussion

Open a single Facebook post, reel, or video. Click the extension icon and choose **Scrape current post**. Keep the tab on that discussion while the extension loads comments and expands replies.

Choose **Download XLSX** for Excel, **Download CSV UTF-8** for a text table, or **Download JSON** for the full result. You can also copy CSV or JSON to the clipboard. To follow a thread, match each reply’s `parentId` to its parent’s `commentId`.

The extension reads the discussion rendered in the tab and matches rows with comment data Facebook sends as more pages load. Results depend on what Facebook makes available to the current viewer. **Partial** means the scraper reached its loading limit or collected fewer rows than the exact count it found on the page. Some pages omit that count.

## Local data

The popup lets you manage automatic scraping, highlighting and local caching. Choose **Clear cached results** to remove saved results from the extension’s cache. Downloaded files are stored separately.

The bundled [SheetJS library](vendor/SheetJS-LICENSE.txt) handles Excel exports.
