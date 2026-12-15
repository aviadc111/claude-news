/* Claude News service worker: offline shell + push notifications. */
const CACHE = "claude-news-v122";
const STATE = "claude-news-state";          // small notes shared with the page; kept across updates
const SHELL = ["./", "./index.html", "./config.js", "./manifest.webmanifest",
               "./icons/icon-192.png", "./icons/icon-512.png", "./icons/logo.svg"];

// ---- tiny IndexedDB store shared with the page ---------------------------
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("claude-news", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("messages")) {
        db.createObjectStore("messages", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function storeMessage(msg) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("messages", "readwrite");
      tx.objectStore("messages").put(msg);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* storage unavailable - the notification still shows */ }
}

// Every message deletes itself 48 hours after it was sent: from the app's store, and from
// the phone's notification list where the phone allows it.
const KEEP_MS = 48 * 3600 * 1000;
async function pruneOld() {
  const cutoff = Date.now() - KEEP_MS;
  try {
    const db = await openDB();
    await new Promise((resolve) => {
      const tx = db.transaction("messages", "readwrite");
      const store = tx.objectStore("messages");
      const req = store.getAll();
      req.onsuccess = () => req.result.forEach((m) => { if (m.time < cutoff) store.delete(m.id); });
      tx.oncomplete = resolve; tx.onerror = resolve;
    });
  } catch (e) { /* storage unavailable */ }
  try {
    const shown = await self.registration.getNotifications();
    shown.forEach((n) => { const t = (n.data && n.data.time) || n.timestamp; if (t && t < cutoff) n.close(); });
  } catch (e) { /* not supported here */ }
}

// ---- lifecycle ------------------------------------------------------------
self.addEventListener("install", (event) => {
  // straight from the server, past the phone's own short-lived copies: a new version's page must be the new one
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE && k !== STATE).map((k) => caches.delete(k)));
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    clients.forEach((c) => c.postMessage({ type: "updated", cache: CACHE }));
  })());
});

// The page itself: the copy kept on the phone, at once, so the opening animation is on the screen
// from the first moment instead of an empty screen while the page comes over the internet (v10.4;
// until then it was network first). The newest page is fetched behind it and kept for the next
// start. A new version still arrives by itself: every version changes this file, the phone sees
// that, installs the new worker with the new page (see "install"), and the app loads again.
// Live data (data/...): network first, the kept copy when offline.
// Other same-origin files: cache first, refreshed in the background. Everything else untouched.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== "GET") return;
  const isPage = event.request.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("index.html");
  const isData = url.pathname.includes("/data/") && !url.pathname.endsWith("tickers.txt");     // the big ticker list is fine from cache
  const work = caches.open(CACHE).then(async (cache) => {
    // the app page is one page whatever follows the "?" (a tapped notification adds ?tab=...)
    const key = event.request.mode === "navigate" ? url.origin + url.pathname : event.request;
    const cached = await cache.match(key);
    const req = isPage || isData ? new Request(url.href, { cache: "no-cache", credentials: "same-origin" }) : event.request;
    let kept = Promise.resolve();
    const network = fetch(req).then((res) => {
      if (res && res.ok) kept = cache.put(key, res.clone()).catch(() => {});
      return res;
    }).catch(() => cached);
    return { answer: isData ? network : (cached || network), behind: network.then(() => kept) };
  });
  event.respondWith(work.then((w) => w.answer));
  event.waitUntil(work.then((w) => w.behind).catch(() => {}));      // the worker stays alive until the download behind the answer is kept
});

// ---- push -----------------------------------------------------------------
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (e) { data = { title: "Claude News", body: event.data ? event.data.text() : "" }; }
  const time = data.time ? new Date(data.time).getTime() : Date.now();
  const msg = {
    id: "push-" + time + "-" + Math.random().toString(36).slice(2, 8),
    time, received: Date.now(), title: data.title || "Claude News", body: data.body || "",
    project: data.project || "General", url: data.url || "",
  };
  // A question from Claude carries what the app needs to send the answer back (see "answering Claude" in the page).
  if (data.ask && typeof data.ask.id === "string" && typeof data.ask.key === "string") msg.ask = data.ask;
  if (typeof data.q === "string" && data.q.length < 40) msg.q = data.q;      // a question without an answer box: its id, so the app can drop it once it was answered at the PC
  // A self-deleting message, a "ping" (a new app version, Claude waiting for an answer), belongs
  // to no category. It is kept apart ("__pings") until the app shows it in full in the middle of
  // the screen; closing that deletes it. Its link carries "sys=1".
  const ephemeral = !!data.ephemeral || /[?&]sys=1\b/.test(msg.url);
  // From the Phone chat on the PC ("Claude phone needs your answer"): only a notification, kept
  // nowhere. A tap on it opens the chat; the note "__chat-ask" tells the page which one to watch.
  const toChat = !!data.chat;
  event.waitUntil((async () => {
    // The key of the chat with Claude on the PC arrives this way, once: encrypted for this phone
    // by the push itself. It is kept for the page ("__chatkey") and is not a ping.
    // A visit alert from the user's websites carries the key that signs visitor names (v12.3), kept
    // for the page ("__visitkey"); the alert itself is a normal message.
    if (data.visitKey && typeof data.visitKey.key === "string" && typeof data.visitKey.url === "string") {
      try { await (await caches.open(STATE)).put(stateUrl("__visitkey"), asJson({ key: data.visitKey.key, url: data.visitKey.url })); } catch (e) { /* the next alert brings it again */ }
    }
    if (data.chatKey && typeof data.chatKey.key === "string") {
      try { await (await caches.open(STATE)).put(stateUrl("__chatkey"), asJson({ id: String(data.chatKey.id || ""), key: data.chatKey.key })); } catch (e) { /* the app asks again */ }
    } else if (toChat) {
      try {
        (await self.registration.getNotifications()).forEach((n) => { if (n.data && n.data.chat) n.close(); });      // one at a time: the newest
        await (await caches.open(STATE)).put(stateUrl("__chat-ask"), asJson({ id: msg.id, time: Date.now() }));
      } catch (e) { /* the notification itself still shows */ }
    } else if (ephemeral) await keepPing(msg); else await storeMessage(msg);
    await self.registration.showNotification(msg.title, {
      body: msg.body,
      icon: "./icons/icon-192.png",
      badge: "./icons/icon-192.png",
      tag: msg.id,
      data: { url: msg.url, project: ephemeral || toChat ? "" : msg.project, time: msg.time, ephemeral, chat: toChat },
    });
    await pruneOld();
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    clients.forEach((c) => c.postMessage(toChat ? { type: "chat-ask", id: msg.id } : ephemeral ? { type: "ping", id: msg.id } : { type: "new-message", message: msg }));
    await tapLog(toChat ? `a notification from the Phone chat arrived, ${clients.length} app window(s)`
      : ephemeral ? `a self-deleting message arrived, ${clients.length} app window(s)` : `a message from ${msg.project} arrived, ${clients.length} app window(s)`);
  })());
});

// A tapped notification opens the app on the category (tab) its message belongs to.
// iPhones are unreliable here (the tap event may not arrive, messages to the page get lost,
// the address given to openWindow is ignored), so the category travels several ways: a note
// the page reads when it comes to the front, a direct message to an open page, and ?tab=...
// on the address. The page also works it out by itself when none of these arrive.
const stateUrl = (name) => new URL(name, self.registration.scope).href;
const asJson = (value) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
async function tapLog(text) {
  try {
    const cache = await caches.open(STATE);
    const r = await cache.match(stateUrl("__taplog"));
    const log = r ? await r.json() : [];
    log.push({ t: Date.now(), who: "worker " + CACHE.replace("claude-news-", ""), text });
    await cache.put(stateUrl("__taplog"), asJson(log.slice(-40)));
  } catch (e) { /* the log is only a diary */ }
}
async function getMessage(id) {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const req = db.transaction("messages").objectStore("messages").get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (e) { return null; }
}
// The pings that wait to be shown in the app: at most 10, none older than 48 hours.
async function keepPing(msg) {
  try {
    const cache = await caches.open(STATE);
    const r = await cache.match(stateUrl("__pings"));
    const list = (r ? await r.json() : []).filter((p) => p && Date.now() - p.time < 48 * 3600000);
    const ping = { id: msg.id, time: msg.time, received: msg.received, title: msg.title, body: msg.body, project: msg.project };     // project: the category it opens in
    if (msg.ask) ping.ask = msg.ask;                       // a question: the app shows an answer box in the ping
    if (msg.q) ping.q = msg.q;
    list.push(ping);
    await cache.put(stateUrl("__pings"), asJson(list.slice(-10)));
  } catch (e) { /* the notification itself still shows */ }
}
self.addEventListener("notificationclick", (event) => {
  const n = event.notification;
  n.close();
  const d = n.data || {};
  const scope = self.registration.scope;
  event.waitUntil((async () => {
    let project = d.project || "";
    if (d.chat) {                                            // from the Phone chat: the app opens the chat
      try { await (await caches.open(STATE)).put(stateUrl("__chat-ask"), asJson({ id: n.tag || "", time: Date.now(), tapped: Date.now() })); } catch (e) { /* other ways remain */ }
    }
    if (!project && n.tag && !d.ephemeral && !d.chat) { const m = await getMessage(n.tag); project = (m && m.project) || ""; }
    if (project) {
      try { await (await caches.open(STATE)).put(stateUrl("__open-tab"), asJson({ project, id: n.tag || "", time: Date.now() })); } catch (e) { /* other ways remain */ }
    }
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    await tapLog(`the phone reported a tap on a message from ${project || "?"}, ${clients.length} app window(s)`);
    for (const c of clients) {
      if ("focus" in c) {
        if (project) c.postMessage({ type: "open-tab", project, id: n.tag || "" });
        if (d.ephemeral) c.postMessage({ type: "open-ping", id: n.tag || "" });
        if (d.chat) c.postMessage({ type: "open-chat" });
        try { await c.focus(); } catch (e) { /* the phone brings the app forward itself */ }
        return;
      }
    }
    try { await self.clients.openWindow(d.ephemeral || d.chat ? scope :(d.url || (project ? scope + "?tab=" + encodeURIComponent(project) : scope))); }
    catch (e) { await tapLog("could not open the app window: " + (e && e.message || e)); }
  })());
});
