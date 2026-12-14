// Observe completed comment pages requested by Facebook's own controls.
(() => {
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    if (typeof body === "string" || body instanceof URLSearchParams) {
      const name = new URLSearchParams(body).get("fb_api_req_friendly_name") || "";
      if (/^(?:CommentsListComponentsPaginationQuery|Depth\d+CommentsListPaginationQuery)$/.test(name)) {
        this.addEventListener("load", publishComments, { once: true });
      }
    }
    return send.apply(this, arguments);
  };

  function publishComments() {
    if (this.status !== 200 || !this.responseURL || new URL(this.responseURL).origin !== location.origin) return;
    if (this.responseType && this.responseType !== "text") return;
    const records = [];
    for (const line of this.responseText.split("\n")) {
      if (!line.includes('"legacy_fbid"')) continue;
      try {
        JSON.parse(line, (key, value) => {
          if (value?.__typename === "Comment" && value.legacy_fbid && value.author?.name) {
            records.push({
              id: value.id, legacy_fbid: value.legacy_fbid, author: { name: value.author.name },
              body: value.body, comment_direct_parent: value.comment_direct_parent && { id: value.comment_direct_parent.id },
              attachments: (value.attachments || []).map(a => ({
                style_list: a.style_list, label: a.style_type_renderer?.attachment?.media?.label
              }))
            });
          }
          return value;
        });
      } catch { /* Ignore incomplete stream chunks. */ }
    }
    if (records.length) document.dispatchEvent(new CustomEvent("fbs-comment-page", { detail: JSON.stringify(records) }));
  }
})();
