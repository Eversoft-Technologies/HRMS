/**
 * HRMS Employee Chat — inline page module (v2)
 * =============================================================================
 * Renders INSIDE the `/employees/chat` route (into <div id="hrms-chat-page">)
 * exactly like the other employee sections (Attendance, Check-In/Out, Task
 * Tracker, Work Submissions) — NOT as a floating popup/overlay.
 *
 * Real data (no dummy content):
 *   • current user  → localStorage "hrms_session"  ({ email, name/fullName })
 *   • contacts      → GET  /api/chat/contacts?email=<me>
 *   • rooms         → GET  /api/chat/rooms?email=<me>
 *   • messages      → GET  /api/chat/messages/<roomId>?email=<me>
 *   • meetings      → GET  /api/chat/meetings?room_id=<roomId>
 *   • send message  → WebSocket ws(s)://<host>/ws/chat/<roomId>/  (REST fallback
 *                     POST /api/chat/messages/<roomId>)
 *   • new direct    → POST /api/chat/rooms  { type:'direct',  members, created_by }
 *   • new channel   → POST /api/chat/rooms  { type:'channel', name, members, created_by }
 *   • schedule mtg  → POST /api/chat/meetings { room_id, title, scheduled_at, ... }
 *
 * Two sidebar tabs: "Direct" (1:1) and "Channels" (groups). Auth headers are
 * attached automatically by hrms-actor.js.
 *
 * Public entry point: window.__hrmsOpenChat()  (called by the React route).
 */
(function (global) {
  "use strict";

  var PAGE_ID = "hrms-chat-page";
  var ROOT_ID = "hcx-root";

  // ───────────────────────────────────────────── state
  // Messages kept in the DOM when a conversation opens, and how many more
  // each "Show earlier messages" click adds.
  var MSG_WINDOW = 60;
  var MSG_PAGE = 100;

  var state = {
    me: { email: "", name: "" },
    contacts: [],
    rooms: [],
    tab: "direct", // "direct" | "channels"
    search: "",
    activeRoomId: null,
    activeRoom: null,
    messages: [],
    meetings: [],
    knownIds: null, // Set of rendered message ids
    pending: [], // optimistic messages awaiting server echo
    ws: null,
    wsRoomId: null,
    pollTimer: null,
    loadingContacts: false,
    contactsLoaded: false,   // first contacts load finished (ok or failed) — ?profile= links wait for it
    pcard: null,             // open contact card { el, opener, onKey, onDown }
    pcardShut: null,         // { opener, at }: lets a 2nd click on the same avatar close the card
    loadingRooms: false,
    booted: false,
    editingId: null,
    recog: null,
    listening: false,
    dictBase: "",
    msgSearch: { q: "", matches: [], idx: -1 },
    replyingTo: null,
    unreadOnly: false,   // sidebar "Unread" filter
    threads: [],         // Threads tab (GET /api/chat/threads)
    threadsLoaded: false,
    myPins: [],
    myPinsLoaded: false,
    mentionPick: null,   // @mention popover: {start, items, idx}
    mentions: {},        // name -> email picked in the composer
    pendingOpen: null,   // {thread|msg} to open after the room's messages load
    deepLinked: false,
    pendingFile: null, // { file, dataUrl } staged in the composer, sent on Send
    toolsOpen: false,  // composer "^" tools menu open?
    camStream: null,   // active getUserMedia stream while the camera is open
    onlineByEmail: {}, // email -> true when that person is currently checked in
    msgCache: {},      // roomId -> last message list seen, so reopening is instant
    showCount: 60,     // how many of the newest messages are in the DOM (see renderMessages)
    keepScroll: false, // next renderMessages() must not jump to the bottom
    forceBottom: false,// next renderMessages() must end at the bottom (open / own send)
    prefetchAt: {},    // roomId -> when we last prefetched it (hover / touch)
    remForm: null,     // Create / Edit Reminder overlay view-model (see openReminderForm)
    remView: null,     // ⏰ Reminders view view-model (see openReminders)
    remDue: 0,         // due reminders: badge on the ⏰ Reminders row
    remCountAt: 0,     // when the badge count was last fetched (at most once a minute)
    remCountSeq: 0,
  };

  // ───────────────────────────────────────────── helpers: session / api
  function getSession() {
    try {
      var s = JSON.parse(localStorage.getItem("hrms_session") || "null");
      if (!s) return { email: "", name: "" };
      return { email: (s.email || "").trim(), name: s.name || s.fullName || "" };
    } catch (_) {
      return { email: "", name: "" };
    }
  }

  function apiGet(path) {
    return fetch(path, { headers: { Accept: "application/json" } }).then(function (r) {
      if (!r.ok) { var e = new Error("GET " + path + " → " + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }

  // A conversation that was deleted (404) or that you were removed from (403)
  // must stop being polled — otherwise every open tab hits it every 5 s for
  // as long as it stays open. Drop it and say why. Returns true when handled.
  function roomGone(roomId, err) {
    if (!err || (err.status !== 404 && err.status !== 403)) return false;
    delete state.msgCache[roomId];
    delete state.prefetchAt[roomId];
    removeRoomFromState(roomId);
    if (String(state.activeRoomId) === String(roomId)) {
      closeActiveRoom();
      var main = state.root && state.root.querySelector('[data-role="main"]');
      if (main) {
        main.innerHTML = '<div class="hcx-welcome"><div class="ic">' + ICON.chat + "</div>" +
          "<h3>This conversation is no longer available</h3>" +
          "<p>It was deleted, or you were removed from it. Pick another conversation on the left.</p></div>";
      }
    } else {
      renderList();
    }
    return true;
  }

  function apiPost(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r
        .json()
        .catch(function () { return {}; })
        .then(function (data) {
          if (!r.ok) throw new Error((data && data.message) || "POST " + path + " → " + r.status);
          return data;
        });
    });
  }

  // ───────────────────────────────────────────── helpers: misc
  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  // Escape, then turn URLs into clickable links (used for message bodies).
  function linkify(str) {
    var safe = esc(str);
    return safe.replace(/(https?:\/\/[^\s<]+)/g, function (url) {
      // An HRMS profile link (same origin only) gets a marker so a click opens the contact card.
      var pe = profileEmailFromUrl(url);
      var extra = pe ? ' data-email="' + esc(pe) + '"' : "";
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer" class="hcx-link' + (pe ? " hcx-plink" : "") + '"' + extra + ">" + url + "</a>";
    });
  }

  function initials(name) {
    var n = (name || "").trim();
    if (!n) return "?";
    var parts = n.split(/\s+/);
    var s = parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "");
    return s.toUpperCase();
  }

  var AVATAR_COLORS = [
    "#2563eb", "#7c3aed", "#db2777", "#ea580c", "#16a34a",
    "#0891b2", "#9333ea", "#dc2626", "#0d9488", "#4f46e5",
  ];
  function colorFor(key) {
    var s = String(key || "");
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  // Is this person currently online (checked in)? Falls back to false.
  function isOnline(email) {
    return !!(email && state.onlineByEmail[String(email).toLowerCase()]);
  }

  // Small presence dot rendered at the corner of an avatar.
  /* The person's status (Available / Busy / In Break / …) from the shared
     presence snapshot (hrms-status.js); Online/Offline only as a fallback. */
  function statusOf(email) {
    var P = window.__hrmsPresence;
    if (P && email) { try { var g = P.get(email); if (g) return g; } catch (_) {} }
    return isOnline(email) ? { label: "Online", color: "#22c55e" } : { label: "Offline", color: "#9ca3af" };
  }
  function presenceDot(email) {
    if (!email) return "";
    var s = statusOf(email);
    return '<span class="hcx-dot ' + (isOnline(email) ? "on" : "off") + '" data-hcx-email="' + esc(email) +
      '" style="background:' + esc(s.color) + '" title="' + esc(s.label) + '"></span>';
  }
  window.addEventListener("hrmsPresenceUpdated", function () {
    Array.prototype.forEach.call(document.querySelectorAll(".hcx-dot[data-hcx-email]"), function (el) {
      var s = statusOf(el.getAttribute("data-hcx-email"));
      el.style.background = s.color; el.title = s.label;
    });
    try { refreshHeaderPresence(); } catch (_) {}
  });

  // attrs (optional): extra attributes, already escaped — e.g. profileAttrs() to open the contact card.
  function avatarHTML(name, key, pic, cls, email, attrs) {
    cls = cls || "";
    attrs = attrs || "";
    var dot = presenceDot(email);
    if (pic) {
      return '<span class="hcx-av ' + cls + '"' + attrs + '><img src="' + esc(pic) + '" alt="">' + dot + "</span>";
    }
    return (
      '<span class="hcx-av ' + cls + '"' + attrs + ' style="background:' + colorFor(key || name) + '">' +
      esc(initials(name)) + dot +
      "</span>"
    );
  }

  function fmtTime(iso) {
    return fmtTimeOf(parseDate(iso));
  }

  function fmtTimeOf(d) {
    if (!d) return "";
    return d.toLocaleTimeString('en-US', { hour: "2-digit", minute: "2-digit" });
  }

  function dayLabelOf(d) {
    if (!d) return "";
    var today = new Date();
    var y = new Date();
    y.setDate(today.getDate() - 1);
    function same(a, b) {
      return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    }
    if (same(d, today)) return "Today";
    if (same(d, y)) return "Yesterday";
    return d.toLocaleDateString('en-US', { day: "numeric", month: "short", year: "numeric" });
  }

  function parseDate(iso) {
    if (!iso) return null;
    var d = new Date(iso);
    if (isNaN(d.getTime())) {
      // Fallback for "YYYY-MM-DD HH:MM:SS"
      d = new Date(String(iso).replace(" ", "T"));
    }
    return isNaN(d.getTime()) ? null : d;
  }

  function dayLabel(iso) {
    var d = parseDate(iso);
    if (!d) return "";
    var today = new Date();
    var y = new Date();
    y.setDate(today.getDate() - 1);
    function same(a, b) {
      return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    }
    if (same(d, today)) return "Today";
    if (same(d, y)) return "Yesterday";
    return d.toLocaleDateString('en-US', { day: "numeric", month: "short", year: "numeric" });
  }

  function relTime(iso) {
    var d = parseDate(iso);
    if (!d) return "";
    var now = new Date();
    var diff = (now - d) / 1000;
    if (diff < 60) return "now";
    if (diff < 3600) return Math.floor(diff / 60) + "m";
    if (same(d, now)) return d.toLocaleTimeString('en-US', { hour: "2-digit", minute: "2-digit" });
    var y = new Date();
    y.setDate(now.getDate() - 1);
    if (same(d, y)) return "Yesterday";
    return d.toLocaleDateString('en-US', { day: "numeric", month: "short" });
    function same(a, b) {
      return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    }
  }

  // ───────────────────────────────────────────── icons
  var ICON = {
    navPin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6l-1 6 4 4H6l4-4-1-6z"/><line x1="12" y1="13" x2="12" y2="21"/></svg>',
    navChat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16v12H8l-4 4z"/><line x1="8" y1="9" x2="16" y2="9"/><line x1="8" y1="12" x2="13" y2="12"/></svg>',
    navHash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3.5" y="3.5" width="17" height="17" rx="3"/><line x1="10" y1="7" x2="9" y2="17"/><line x1="15" y1="7" x2="14" y2="17"/><line x1="7" y1="10" x2="17" y2="10"/><line x1="7" y1="14" x2="17" y2="14"/></svg>',
    navThread: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16v11h-9l-4 4v-4H4z"/><line x1="8" y1="8.5" x2="16" y2="8.5"/><line x1="8" y1="11.5" x2="16" y2="11.5"/></svg>',
    navPeople: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.3-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14.6c2.6.2 4.4 1.9 5 4.9"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="M16 10l6-3v10l-6-3z"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
    hash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    // Read receipt: a clean WhatsApp-style single (delivered) and double (read)
    // tick. The double tick is two aligned checks — no overlapping/skewed look.
    check2: '<svg viewBox="0 0 18 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 6.6 L4.3 9.8 L10.6 2.4"/><path d="M7.1 6.6 L10.4 9.8 L16.7 2.4"/></svg>',
    check1: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 6.6 L4.3 9.8 L10.6 2.4"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    attach: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>',
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
    people: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
    reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14l-1.6-2.1a2 2 0 0 1-.4-1.2V8a2 2 0 0 0-2-2H9a2 2 0 0 0-2 2v5.7a2 2 0 0 1-.4 1.2L5 17z"/></svg>',
    pinFill: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 2v2l1 1v6l2 3v2h-6v5l-1 1-1-1v-5H5v-2l2-3V5l1-1V2h8z"/></svg>',
    printer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 3 18 3 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="7"/></svg>',
    bellOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.7 21a2 2 0 0 1-3.4 0"/><path d="M18.6 13A17 17 0 0 1 18 8a6 6 0 0 0-9.3-5"/><path d="M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
    chevR: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>',
    common: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="12" r="6"/><circle cx="15" cy="12" r="6"/></svg>',
    // Starred messages: outline and filled star; the colour comes from CSS.
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><polygon points="12 2.5 14.9 8.6 21.5 9.4 16.6 13.9 17.9 20.5 12 17.2 6.1 20.5 7.4 13.9 2.5 9.4 9.1 8.6 12 2.5"/></svg>',
    starFill: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round"><polygon points="12 2.5 14.9 8.6 21.5 9.4 16.6 13.9 17.9 20.5 12 17.2 6.1 20.5 7.4 13.9 2.5 9.4 9.1 8.6 12 2.5"/></svg>',
    // Chevron used by the composer "tools" (^) button — points up when closed.
    caretUp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>',
    caretDown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
    smile: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
    paperclip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
    // View Media Files window
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    music: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="8 5 19 12 8 19 8 5"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    goto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    // Reminders (⋯ → Set Reminder, ⏰ Reminders view)
    alarm: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><polyline points="12 9 12 13 14.5 15"/><path d="M5 3 2 6"/><path d="M22 6l-3-3"/><path d="M6.4 19.2 4 21"/><path d="M17.6 19.2 20 21"/></svg>',
    at: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94"/></svg>',
  };

  // Languages offered by the Translate tool (code → label). Must match the
  // CHAT_TRANSLATE_LANGS map in api/views.py.
  var TRANSLATE_LANGS = [
    { code: "en", label: "English" },
    { code: "hi", label: "Hindi" },
    { code: "te", label: "Telugu" },
    { code: "ta", label: "Tamil" },
    { code: "kn", label: "Kannada" },
    { code: "ml", label: "Malayalam" },
    { code: "es", label: "Spanish" },
    { code: "fr", label: "French" },
    { code: "de", label: "German" },
  ];

  // A small, dependency-free set of common emojis for the picker.
  var EMOJI_SET = [
    "😀","😃","😄","😁","😆","😅","😂","🤣","😊","😇","🙂","🙃","😉","😌","😍","🥰",
    "😘","😗","😙","😚","😋","😛","😝","😜","🤪","🤨","🧐","🤓","😎","🥳","🤩","😏",
    "😒","😞","😔","😟","😕","🙁","😣","😖","😫","😩","🥺","😢","😭","😤","😠","😡",
    "🤬","🤯","😳","🥵","🥶","😱","😨","😰","😥","😓","🤗","🤔","🤭","🤫","🫡","🤥",
    "😴","😪","😵","🤐","🥴","🤢","🤮","🤧","😷","🤒","🤕","👍","👎","👌","🤌","✌️",
    "🤞","🫶","🤝","🙏","👏","🙌","👋","💪","🔥","✨","🎉","🎊","❤️","🧡","💛","💚",
    "💙","💜","🖤","🤍","💯","✅","❌","❓","❗","⚠️","👀","💡","📌","📎","⭐","🚀",
  ];

  // ───────────────────────────────────────────── styles
  function injectStyles() {
    // Remove any legacy stylesheet from the old popup build.
    var old = document.getElementById("hrms-chat-styles");
    if (old) old.remove();
    if (document.getElementById("hcx-styles")) return;
    var RX = "#" + ROOT_ID + " ";   // selector prefix for the reminder rules
    var css = [
      "#" + PAGE_ID + "{position:relative;overflow:hidden;}",
      // Palette is bound to the app's own theme tokens (--accent, --surface,
      // --bg…) so the chat matches the rest of the site automatically in BOTH
      // light and dark — the app sets data-theme on <html> and these vars
      // cascade in. Hard-coded values are only fallbacks if the app CSS is
      // missing. --hcx-pattern is the faint texture drawn on the message area.
      "#" + ROOT_ID + "{",
      "  --hcx-primary:var(--accent,#2f6fe0);--hcx-primary-2:var(--accent2,#7c5cfc);",
      "  --hcx-bg:var(--bg2,#f2f5fa);--hcx-surface:var(--surface,#ffffff);",
      "  --hcx-border:var(--border2,#e5e7eb);--hcx-text:var(--text,#0f172a);",
      "  --hcx-muted:var(--text3,#64748b);--hcx-hover:var(--bg3,#f1f5f9);",
      "  --hcx-danger:var(--danger,#ef4444);",
      "  --hcx-sent:linear-gradient(135deg,var(--accent,#2f6fe0) 0%,var(--accent2,#7c5cfc) 100%);--hcx-radius:14px;",
      "  --hcx-pattern:rgba(47,111,224,.06);",
      "  --hcx-glow1:rgba(47,111,224,.18);--hcx-glow2:rgba(124,92,252,.16);--hcx-glow3:rgba(22,184,148,.11);",
      "  --hcx-wash-a:rgba(255,255,255,.32);--hcx-wash-b:rgba(47,111,224,.06);",
      "  --hcx-font:Arial,'Helvetica Neue',Helvetica,'Segoe UI',system-ui,sans-serif;",
      "  position:absolute;inset:0;display:flex;background:var(--hcx-bg);color:var(--hcx-text);",
      "  font-family:var(--hcx-font);-webkit-font-smoothing:antialiased;",
      "}",
      // Only the texture tint needs a per-theme tweak; everything else follows
      // the app tokens above.
      '[data-theme="dark"] #' + ROOT_ID + "{--hcx-line:var(--border2);--hcx-glow1:rgba(79,142,247,.24);--hcx-glow2:rgba(124,92,252,.24);--hcx-glow3:rgba(34,211,165,.14);--hcx-wash-a:rgba(255,255,255,.03);--hcx-wash-b:rgba(2,6,23,.38);}",
      "#" + ROOT_ID + " *{box-sizing:border-box;}",

      // sidebar
      // Width is driven by --hcx-side-w so the drag handle can resize it (the
      // mobile media query still overrides to full-width).
      "#" + ROOT_ID + " .hcx-side{width:var(--hcx-side-w,330px);min-width:var(--hcx-side-w,330px);background:var(--hcx-surface);border-right:1px solid var(--hcx-border);display:flex;flex-direction:column;}",
      // Drag handle between the list and the conversation.
      "#" + ROOT_ID + " .hcx-resizer{flex:0 0 6px;width:6px;cursor:col-resize;position:relative;z-index:16;background:transparent;touch-action:none;}",
      "#" + ROOT_ID + " .hcx-resizer::before{content:'';position:absolute;top:0;bottom:0;left:50%;transform:translateX(-50%);width:2px;background:var(--hcx-border);transition:background .15s,width .15s;}",
      "#" + ROOT_ID + " .hcx-resizer:hover::before,#" + ROOT_ID + " .hcx-resizer.dragging::before{background:var(--hcx-primary);width:3px;}",
      "#" + ROOT_ID + " .hcx-resizer::after{content:'';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:4px;height:34px;border-radius:3px;background:var(--hcx-border);opacity:0;transition:opacity .15s;}",
      "#" + ROOT_ID + " .hcx-resizer:hover::after,#" + ROOT_ID + " .hcx-resizer.dragging::after{opacity:1;background:var(--hcx-primary);}",
      "#" + ROOT_ID + ".hcx-resizing{cursor:col-resize;user-select:none;}",
      "#" + ROOT_ID + " .hcx-side-top{padding:16px 16px 10px;border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-title{display:flex;align-items:center;gap:10px;}",
      "#" + ROOT_ID + " .hcx-title .hcx-logo{width:34px;height:34px;border-radius:9px;background:var(--hcx-sent);display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-title .hcx-logo svg{width:18px;height:18px;color:#fff;}",
      "#" + ROOT_ID + " .hcx-title h2{font-size:16px;font-weight:700;margin:0;letter-spacing:-.2px;}",
      "#" + ROOT_ID + " .hcx-title p{font-size:11.5px;color:var(--hcx-muted);margin:1px 0 0;}",
      "#" + ROOT_ID + " .hcx-newbtn{margin-left:auto;width:34px;height:34px;border-radius:9px;border:none;background:var(--hcx-primary);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-newbtn svg{width:18px;height:18px;}",
      "#" + ROOT_ID + " .hcx-exitbtn{width:34px;height:34px;border-radius:9px;border:1px solid var(--hcx-border);background:var(--hcx-hover);color:var(--hcx-text);cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-exitbtn:hover{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-exitbtn svg{width:18px;height:18px;}",
      "#" + ROOT_ID + " .hcx-tabs{display:flex;gap:6px;margin-top:12px;}",
      "#" + ROOT_ID + " .hcx-tab{flex:1;padding:8px;border:none;background:transparent;color:var(--hcx-muted);font-family:inherit;font-size:13px;font-weight:600;border-radius:9px;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;}",
      "#" + ROOT_ID + " .hcx-tab svg{width:15px;height:15px;}",
      "#" + ROOT_ID + " .hcx-tab.on{background:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-bnav{display:flex;border-top:1px solid var(--hcx-border);background:var(--hcx-surface);padding:4px 4px 6px;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab{flex:1;flex-direction:column;gap:3px;padding:7px 2px 5px;border-radius:8px;font-size:11px;font-weight:500;color:var(--hcx-muted);background:transparent;position:relative;min-width:0;}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab svg{width:20px;height:20px;}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab:hover{background:var(--hcx-hover);color:var(--hcx-text,inherit);}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab.on{background:rgba(37,99,235,.12);color:var(--hcx-primary);font-weight:600;}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab .ic{position:relative;display:inline-flex;}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab .dot{position:absolute;top:-3px;right:-6px;min-width:9px;height:9px;padding:0 3px;border-radius:99px;background:#ef4444;border:2px solid var(--hcx-surface);box-sizing:content-box;color:#fff;font-size:9px;line-height:9px;font-weight:700;text-align:center;}",
      "#" + ROOT_ID + " .hcx-bnav .hcx-tab .lb{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}",
      "#" + ROOT_ID + " .hcx-filters{display:flex;align-items:center;gap:6px;padding:10px 14px 8px;}",
      "#" + ROOT_ID + " .hcx-chip{border:1px solid var(--hcx-line,#e2e8f0);background:transparent;color:var(--hcx-muted);border-radius:99px;padding:3px 10px;font:600 11.5px inherit;font-family:inherit;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-chip.on{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-chip.ghost{margin-left:auto;}",
      "#" + ROOT_ID + " .hcx-trow{display:block;padding:10px 14px;border-bottom:1px solid var(--hcx-line,#eef2f7);cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-trow:hover{background:var(--hcx-hover,rgba(37,99,235,.06));}",
      "#" + ROOT_ID + " .hcx-trow .room{font-size:11px;font-weight:700;color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-trow .txt{font-size:12.5px;margin:2px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-trow .meta{font-size:11px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-dmbtn{border:1px solid var(--hcx-primary);color:var(--hcx-primary);background:transparent;border-radius:7px;padding:3px 9px;font:600 11.5px inherit;font-family:inherit;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-reacts{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-reacts{justify-content:flex-end;}",
      "#" + ROOT_ID + " .hcx-react{border:1px solid var(--hcx-line,#e2e8f0);background:var(--hcx-surface,#fff);color:var(--hcx-text,#0f172a);border-radius:99px;padding:1px 8px;font-size:12px;cursor:pointer;line-height:20px;}",
      "#" + ROOT_ID + " .hcx-react.mine{border-color:var(--hcx-primary);background:rgba(37,99,235,.12);}",
      "#" + ROOT_ID + " .hcx-threadlink{display:inline-block;margin-top:4px;border:none;background:transparent;color:var(--hcx-primary);font:600 11.5px inherit;font-family:inherit;cursor:pointer;padding:0;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-threadlink{color:inherit;opacity:.9;text-decoration:underline;}",
      "#" + ROOT_ID + " .hcx-reactpop{position:absolute;z-index:40;display:flex;gap:2px;padding:4px;border-radius:12px;background:var(--hcx-surface,#fff);border:1px solid var(--hcx-line,#e2e8f0);box-shadow:0 8px 24px rgba(0,0,0,.18);}",
      "#" + ROOT_ID + " .hcx-reactpop button{border:none;background:transparent;font-size:18px;width:32px;height:32px;border-radius:8px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-reactpop button:hover{background:rgba(37,99,235,.1);}",
      // Star picker: one row of 5 coloured stars with labels underneath (Cliq-style).
      "#" + ROOT_ID + " .hcx-starpop{position:absolute;z-index:40;padding:4px;border-radius:12px;background:var(--hcx-surface,#fff);border:1px solid var(--hcx-line,#e2e8f0);box-shadow:0 8px 24px rgba(0,0,0,.18);}",
      // Contact card (Cliq-style). z-index 80: above the ⋯ menu, modals (View Media Files) and the reminder overlay.
      "#" + ROOT_ID + " [data-act=\"profile\"]{cursor:pointer;}",
      "#" + ROOT_ID + " [data-act=\"profile\"]:focus-visible{outline:2px solid var(--hcx-primary);outline-offset:2px;border-radius:6px;}",
      "#" + ROOT_ID + " .hcx-pcard{position:absolute;z-index:80;width:320px;max-width:calc(100% - 16px);padding:16px;border-radius:14px;background:var(--hcx-surface);color:var(--hcx-text);border:1px solid var(--hcx-border);box-shadow:0 16px 40px rgba(0,0,0,.28);font-family:var(--hcx-font);}",
      "#" + ROOT_ID + " .hcx-pcard .pc-top{display:flex;align-items:center;gap:12px;padding-right:22px;}",
      "#" + ROOT_ID + " .hcx-pcard .hcx-av.pc-av{width:56px;height:56px;font-size:18px;flex:none;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-who{min-width:0;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-name{font-size:16px;font-weight:700;word-break:break-word;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-sub{font-size:12.5px;color:var(--hcx-muted);margin-top:3px;word-break:break-word;}",
      "#" + ROOT_ID + " .hcx-pcard.na .pc-name{font-size:14px;padding-right:22px;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-mail{display:flex;align-items:center;gap:4px;margin-top:12px;font-size:13px;word-break:break-all;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--hcx-muted);cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-icon:hover{background:var(--hcx-hover);color:var(--hcx-text);}",
      "#" + ROOT_ID + " .hcx-pcard .pc-icon svg{width:15px;height:15px;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-x{position:absolute;top:8px;right:8px;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-st{display:flex;align-items:center;gap:7px;margin-top:6px;font-size:12.5px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-pcard .pc-sd{width:8px;height:8px;border-radius:50%;background:#9ca3af;flex:none;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-sd.on{background:#22c55e;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-acts{display:flex;gap:8px;margin-top:14px;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-btn{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:8px 10px;border-radius:9px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font:600 13px var(--hcx-font);cursor:pointer;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-btn:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-pcard .pc-btn.primary{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-pcard .pc-btn svg{width:15px;height:15px;}",
      "#" + ROOT_ID + " .hcx-pcard button:focus-visible{outline:2px solid var(--hcx-primary);outline-offset:2px;}",
      // Phone width: a centred sheet across the screen (beats the inline left/top set by JS).
      "@media (max-width:600px){#" + ROOT_ID + " .hcx-pcard{left:12px !important;right:12px;top:50% !important;width:auto;max-width:none;transform:translateY(-50%);}}",
      // Profile link preview inside a message bubble (received = neutral, sent = on the blue bubble).
      "#" + ROOT_ID + " .hcx-lp{display:flex;align-items:center;gap:10px;margin-top:8px;padding:8px 10px;max-width:320px;box-sizing:border-box;border-radius:10px;background:var(--hcx-hover);border:1px solid var(--hcx-border);border-left:3px solid var(--hcx-primary);color:var(--hcx-text);}",
      "#" + ROOT_ID + " .hcx-lp .hcx-av.lp-av{width:36px;height:36px;font-size:13px;flex:none;}",
      "#" + ROOT_ID + " .hcx-lp .lp-who{flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-lp .lp-name{font-size:13.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-lp .lp-sub{font-size:12px;color:var(--hcx-muted);margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-lp .lp-btn{flex:none;padding:5px 10px;border-radius:8px;border:1px solid var(--hcx-primary);background:transparent;color:var(--hcx-primary);font:600 12px var(--hcx-font);cursor:pointer;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-lp .lp-btn:hover{background:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-lp .lp-btn:focus-visible{outline:2px solid var(--hcx-primary);outline-offset:2px;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-lp{background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.3);border-left-color:#fff;color:#fff;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-lp .lp-sub{color:rgba(255,255,255,.82);}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-lp .lp-btn{border-color:rgba(255,255,255,.85);color:#fff;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-lp .lp-btn:hover{background:#fff;color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-lp .lp-btn:focus-visible{outline-color:#fff;}",
      "@media (max-width:600px){#" + ROOT_ID + " .hcx-lp{max-width:100%;padding:7px 8px;gap:8px;}#" + ROOT_ID + " .hcx-lp .lp-btn{padding:4px 8px;font-size:11.5px;}}",
      "#" + ROOT_ID + " .hcx-starpop .row{display:flex;}",
      "#" + ROOT_ID + " .hcx-starpop .row button{display:flex;flex-direction:column;align-items:center;gap:3px;border:none;background:transparent;color:var(--hcx-text);font-weight:500;font-size:11.5px;font-family:inherit;padding:6px 9px;border-radius:8px;cursor:pointer;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-starpop .row button + button{border-left:1px solid var(--hcx-line,#eef2f7);border-radius:0;}",
      "#" + ROOT_ID + " .hcx-starpop .row button:hover{background:var(--hcx-hover,rgba(37,99,235,.08));}",
      "#" + ROOT_ID + " .hcx-starpop .row button.on{background:rgba(37,99,235,.12);font-weight:700;}",
      "#" + ROOT_ID + " .hcx-starpop .row svg{width:18px;height:18px;}",
      "#" + ROOT_ID + " .hcx-starpop .rm{display:block;width:100%;border:none;border-top:1px solid var(--hcx-line,#eef2f7);background:transparent;color:#ef4444;font-weight:600;font-size:11.5px;font-family:inherit;padding:6px 0 3px;margin-top:3px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-starpop .rm:hover{text-decoration:underline;}",
      "#" + ROOT_ID + " .hcx-mention{font-weight:700;color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-mention{color:inherit;text-decoration:underline;}",
      "#" + ROOT_ID + " .hcx-mention.me{background:rgba(234,179,8,.25);border-radius:4px;padding:0 2px;}",
      "#" + ROOT_ID + " .hcx-mentionpop{position:absolute;left:12px;bottom:100%;margin-bottom:6px;z-index:40;min-width:220px;max-width:320px;background:var(--hcx-surface,#fff);border:1px solid var(--hcx-line,#e2e8f0);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:4px;}",
      "#" + ROOT_ID + " .hcx-mentionpop button{display:flex;width:100%;align-items:center;gap:8px;border:none;background:transparent;padding:6px 8px;border-radius:7px;cursor:pointer;font:13px inherit;font-family:inherit;color:inherit;text-align:left;}",
      "#" + ROOT_ID + " .hcx-mentionpop button.on,#" + ROOT_ID + " .hcx-mentionpop button:hover{background:rgba(37,99,235,.1);}",
      "#" + ROOT_ID + " .hcx-mentionpop small{color:var(--hcx-muted);font-size:11px;}",
      "#" + ROOT_ID + " .hcx-inbar{position:relative;}",
      "#" + ROOT_ID + " .hcx-thread-parent{padding:10px 12px;border-radius:10px;background:rgba(37,99,235,.06);margin-bottom:10px;}",
      "#" + ROOT_ID + " .hcx-thread-item{padding:8px 0;border-bottom:1px solid var(--hcx-line,#eef2f7);font-size:13px;}",
      "#" + ROOT_ID + " .hcx-thread-item b{font-size:12px;}",
      "#" + ROOT_ID + " .hcx-thread-item small,#" + ROOT_ID + " .hcx-thread-parent small{color:var(--hcx-muted);font-size:11px;margin-left:6px;}",
      "#" + ROOT_ID + " .hcx-check{display:flex;gap:8px;align-items:flex-start;font-size:13px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-searchwrap{padding:10px 14px;border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-searchbox{position:relative;display:flex;align-items:center;}",
      "#" + ROOT_ID + " .hcx-searchbox svg{position:absolute;left:11px;width:15px;height:15px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-searchbox input{width:100%;padding:8px 12px 8px 34px;border:1.5px solid var(--hcx-border);border-radius:10px;background:var(--hcx-bg);color:var(--hcx-text);font-family:inherit;font-size:13px;outline:none;}",
      "#" + ROOT_ID + " .hcx-searchbox input:focus{border-color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-list{flex:1;overflow-y:auto;padding:6px;}",
      "#" + ROOT_ID + " .hcx-row{display:flex;align-items:center;gap:11px;padding:9px 10px;border-radius:11px;cursor:pointer;position:relative;}",
      "#" + ROOT_ID + " .hcx-row:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-row.on{background:rgba(37,99,235,.12);}",
      "#" + ROOT_ID + " .hcx-row .hcx-rn{font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      "#" + ROOT_ID + " .hcx-row .hcx-rl{font-size:12px;color:var(--hcx-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;}",
      "#" + ROOT_ID + " .hcx-row .hcx-mid{flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-row .hcx-right{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-row .hcx-rt{font-size:11px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-badge{min-width:18px;height:18px;padding:0 5px;border-radius:99px;background:var(--hcx-primary);color:#fff;font-size:10.5px;font-weight:700;display:flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-empty{padding:26px 16px;text-align:center;color:var(--hcx-muted);font-size:13px;}",
      "#" + ROOT_ID + " .hcx-more{display:block;margin:4px auto 10px;padding:6px 14px;border-radius:999px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-muted);font:inherit;font-size:12px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-more:hover{color:var(--hcx-text);background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-empty small{display:block;margin-top:4px;font-size:12px;opacity:.8;}",

      // avatar
      "#" + ROOT_ID + " .hcx-av{width:42px;height:42px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-size:14px;font-weight:700;flex-shrink:0;position:relative;}",
      "#" + ROOT_ID + " .hcx-av img{width:100%;height:100%;object-fit:cover;border-radius:50%;display:block;}",
      "#" + ROOT_ID + " .hcx-av.sm{width:32px;height:32px;font-size:12px;}",
      "#" + ROOT_ID + " .hcx-av.lg{width:40px;height:40px;font-size:14px;}",
      "#" + ROOT_ID + " .hcx-av.ch{background:var(--hcx-sent)!important;}",
      // Presence dot: green when checked-in (online), gray (#666) when offline.
      "#" + ROOT_ID + " .hcx-dot{position:absolute;bottom:-1px;right:-1px;width:12px;height:12px;border-radius:50%;box-shadow:0 0 0 2px var(--hcx-surface);box-sizing:border-box;}",
      "#" + ROOT_ID + " .hcx-dot.on{background:#22c55e;box-shadow:0 0 0 2px var(--hcx-surface),0 0 5px rgba(34,197,94,.85);}",
      "#" + ROOT_ID + " .hcx-dot.off{background:#666;}",
      "#" + ROOT_ID + " .hcx-av.sm .hcx-dot{width:10px;height:10px;}",
      "#" + ROOT_ID + " .hcx-av.ch svg{width:20px;height:20px;color:#fff;}",

      // main panel
      // Smooth branded gradient wash behind the conversation — large, softly
      // blended accent glows plus a gentle diagonal tint for depth. Pure CSS
      // (no image), fixed to the panel so it stays put while messages scroll.
      "#" + ROOT_ID + " .hcx-main{flex:1;display:flex;flex-direction:column;min-width:0;background-color:var(--hcx-bg);background-image:radial-gradient(120% 85% at 0% 0%,var(--hcx-glow1),transparent 55%),radial-gradient(110% 80% at 100% 4%,var(--hcx-glow2),transparent 55%),radial-gradient(130% 95% at 50% 118%,var(--hcx-glow3),transparent 60%),linear-gradient(155deg,var(--hcx-wash-a),transparent 55%,var(--hcx-wash-b));background-repeat:no-repeat;}",
      "#" + ROOT_ID + " .hcx-head{display:flex;align-items:center;gap:12px;padding:12px 18px;min-height:64px;background:var(--hcx-surface);border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-head .hcx-hn{font-size:15px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      "#" + ROOT_ID + " .hcx-head .hcx-hm{font-size:12px;color:var(--hcx-muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:52vw;}",
      "#" + ROOT_ID + " .hcx-head .hcx-hinfo{flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-hbtn{display:flex;align-items:center;gap:6px;height:36px;padding:0 12px;border-radius:9px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-hbtn:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-hbtn svg{width:16px;height:16px;}",
      "#" + ROOT_ID + " .hcx-hbtn.primary{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-iconbtn{width:36px;height:36px;border-radius:9px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-muted);cursor:pointer;display:none;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-iconbtn svg{width:18px;height:18px;}",
      "#" + ROOT_ID + " .hcx-hicon{width:38px;height:38px;border-radius:9px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-muted);cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-hicon:hover{background:var(--hcx-hover);color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-hicon svg{width:17px;height:17px;}",
      "#" + ROOT_ID + " .hcx-menuwrap{position:relative;}",
      "#" + ROOT_ID + " .hcx-menu{position:absolute;top:44px;right:0;min-width:180px;background:var(--hcx-surface);border:1px solid var(--hcx-border);border-radius:11px;box-shadow:0 12px 32px rgba(0,0,0,.18);padding:6px;z-index:50;}",
      "#" + ROOT_ID + " .hcx-menu button{display:flex;align-items:center;gap:9px;width:100%;padding:9px 10px;border:none;background:transparent;color:var(--hcx-text);font-family:inherit;font-size:13px;font-weight:600;text-align:left;border-radius:8px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-menu button:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-menu button.danger{color:var(--hcx-danger,#ef4444);}",
      "#" + ROOT_ID + " .hcx-menu button svg{width:15px;height:15px;}",
      // Zoho Cliq-style room ⋯ menu: section headings (.hcx-msec) + icon tiles (.hcx-mi).
      "#" + ROOT_ID + " .hcx-menu.cliq{min-width:270px;padding:8px 6px;max-height:calc(100vh - 90px);overflow-y:auto;}",
      "#" + ROOT_ID + " .hcx-menu.cliq button{gap:12px;padding:6px 10px;font-weight:500;font-size:14px;}",
      "#" + ROOT_ID + " .hcx-msec{display:flex;align-items:center;gap:10px;padding:8px 10px 4px;font-size:11.5px;font-weight:600;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-msec::after{content:'';flex:1;height:1px;background:var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-mi{width:34px;height:34px;border-radius:9px;background:var(--hcx-hover);color:var(--hcx-muted);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-menu.cliq .hcx-mi svg{width:17px;height:17px;}",
      "#" + ROOT_ID + " .hcx-menu.cliq button.danger .hcx-mi{color:var(--hcx-danger,#ef4444);}",
      "#" + ROOT_ID + " .hcx-menu.cliq .hcx-chev{margin-left:auto;display:inline-flex;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-menu.cliq .hcx-chev svg{width:15px;height:15px;}",
      // Thin line between the sections and Channel settings / Delete / Leave.
      "#" + ROOT_ID + " .hcx-menu.cliq .hcx-mdiv{height:1px;background:var(--hcx-border);margin:6px 4px;}",
      "#" + ROOT_ID + " .hcx-ci{display:inline-flex;vertical-align:middle;margin-right:4px;opacity:.7;}",
      "#" + ROOT_ID + " .hcx-ci svg{width:12px;height:12px;}",
      // in-conversation search bar
      "#" + ROOT_ID + " .hcx-searchbar{display:flex;align-items:center;gap:8px;padding:8px 16px;background:var(--hcx-surface);border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-searchbar .si{display:flex;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-searchbar .si svg{width:16px;height:16px;}",
      "#" + ROOT_ID + " .hcx-searchbar input{flex:1;border:none;background:transparent;outline:none;font-family:inherit;font-size:13.5px;color:var(--hcx-text);}",
      "#" + ROOT_ID + " .hcx-search-count{font-size:12px;color:var(--hcx-muted);white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-search-nav{width:28px;height:28px;border:none;background:transparent;color:var(--hcx-muted);cursor:pointer;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:15px;}",
      "#" + ROOT_ID + " .hcx-search-nav:hover{background:var(--hcx-hover);color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-search-nav svg{width:14px;height:14px;}",
      // mic recording state
      "#" + ROOT_ID + " .hcx-attachbtn.rec{background:#fee2e2;color:#ef4444;animation:hcx-pulse 1.2s infinite;}",
      '[data-theme="dark"] #' + ROOT_ID + " .hcx-attachbtn.rec{background:#7f1d1d;color:#fecaca;}",
      "@keyframes hcx-pulse{0%,100%{opacity:1}50%{opacity:.55}}",
      // search match highlight
      "#" + ROOT_ID + " .hcx-msg.match .hcx-bubble{outline:2px solid rgba(37,99,235,.35);}",
      "#" + ROOT_ID + " .hcx-msg.match-current .hcx-bubble{outline:2px solid var(--hcx-primary);box-shadow:0 0 0 4px rgba(37,99,235,.18);}",
      "#" + ROOT_ID + " .hcx-msg.jump-flash .hcx-bubble{animation:hcx-flash 1.2s ease;}",
      "@keyframes hcx-flash{0%,100%{box-shadow:none}30%{box-shadow:0 0 0 4px rgba(37,99,235,.28)}}",
      // pinned strip
      "#" + ROOT_ID + " .hcx-pins{background:var(--hcx-surface);border-bottom:1px solid var(--hcx-border);padding:6px 12px;display:flex;flex-direction:column;gap:4px;max-height:120px;overflow-y:auto;overscroll-behavior:contain;}",
      "#" + ROOT_ID + " .hcx-pins::-webkit-scrollbar{width:6px;}",
      "#" + ROOT_ID + " .hcx-pins::-webkit-scrollbar-thumb{background:var(--hcx-border);border-radius:3px;}",
      "#" + ROOT_ID + " .hcx-pins{scrollbar-width:thin;}",
      "#" + ROOT_ID + " .hcx-pin-row{display:flex;align-items:center;gap:9px;padding:6px 8px;border-radius:8px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-pin-row:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-pin-row .pi{color:var(--hcx-primary);display:flex;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-pin-row .pi svg{width:14px;height:14px;}",
      "#" + ROOT_ID + " .hcx-pin-row .pm{flex:1;min-width:0;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-pin-row .pm b{color:var(--hcx-primary);font-weight:700;}",
      "#" + ROOT_ID + " .hcx-pin-row .px{width:24px;height:24px;border:none;background:transparent;color:var(--hcx-muted);border-radius:6px;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-pin-row .px:hover{background:var(--hcx-hover);color:var(--hcx-danger,#ef4444);}",
      "#" + ROOT_ID + " .hcx-pin-row .px svg{width:13px;height:13px;}",
      "#" + ROOT_ID + " .hcx-pinnedtag{display:inline-flex;opacity:.75;}",
      "#" + ROOT_ID + " .hcx-pinnedtag svg{width:12px;height:12px;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-pinnedtag{color:rgba(255,255,255,.85);}",
      // reply quote inside a bubble
      "#" + ROOT_ID + " .hcx-quote{border-left:3px solid var(--hcx-primary);background:rgba(0,0,0,.05);border-radius:6px;padding:5px 8px;margin-bottom:5px;cursor:pointer;max-width:100%;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-quote{background:rgba(255,255,255,.16);border-left-color:rgba(255,255,255,.85);}",
      "#" + ROOT_ID + " .hcx-quote .qn{font-size:11.5px;font-weight:700;color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-quote .qn{color:#fff;}",
      "#" + ROOT_ID + " .hcx-quote .qt{font-size:12px;opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:230px;}",
      // reply compose bar
      "#" + ROOT_ID + " .hcx-replybar{display:flex;align-items:center;gap:10px;padding:8px 18px;background:var(--hcx-surface);border-top:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-replybar .rb-l{width:3px;align-self:stretch;background:var(--hcx-primary);border-radius:2px;}",
      "#" + ROOT_ID + " .hcx-replybar .rb-mid{flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-replybar .rb-n{font-size:12px;font-weight:700;color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-replybar .rb-t{font-size:12.5px;color:var(--hcx-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-replybar .rb-x{width:28px;height:28px;border:none;background:transparent;color:var(--hcx-muted);border-radius:7px;cursor:pointer;display:flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-replybar .rb-x:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-replybar .rb-x svg{width:15px;height:15px;}",

      // meetings strip
      "#" + ROOT_ID + " .hcx-mtg-strip{padding:10px 18px;background:var(--hcx-surface);border-bottom:1px solid var(--hcx-border);display:flex;flex-direction:column;gap:8px;}",
      "#" + ROOT_ID + " .hcx-mtg-card{display:flex;align-items:center;gap:10px;padding:9px 12px;border:1px solid var(--hcx-border);border-radius:11px;background:var(--hcx-bg);}",
      "#" + ROOT_ID + " .hcx-mtg-card .hcx-mtg-ic{width:34px;height:34px;border-radius:9px;background:rgba(37,99,235,.12);color:var(--hcx-primary);display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-mtg-card .hcx-mtg-ic svg{width:17px;height:17px;}",
      "#" + ROOT_ID + " .hcx-mtg-t{font-size:13px;font-weight:700;}",
      "#" + ROOT_ID + " .hcx-mtg-s{font-size:12px;color:var(--hcx-muted);margin-top:1px;}",
      "#" + ROOT_ID + " .hcx-join{margin-left:auto;height:32px;padding:0 14px;border-radius:8px;border:none;background:var(--hcx-primary);color:#fff;font-family:inherit;font-size:12.5px;font-weight:700;cursor:pointer;display:flex;align-items:center;gap:6px;text-decoration:none;}",
      "#" + ROOT_ID + " .hcx-join svg{width:14px;height:14px;}",
      "#" + ROOT_ID + " .hcx-mtg-x{width:30px;height:30px;border:none;background:transparent;color:var(--hcx-muted);cursor:pointer;border-radius:8px;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-left:6px;}",
      "#" + ROOT_ID + " .hcx-mtg-x:hover{background:var(--hcx-hover);color:var(--hcx-danger,#ef4444);}",
      "#" + ROOT_ID + " .hcx-mtg-x svg{width:15px;height:15px;}",

      // chat area
      // Message area gets a very light dot-grid texture (pure CSS radial
      // gradients — no image download) that reads subtly on both themes.
      // Fully transparent — the smooth gradient wash lives on .hcx-main and
      // shows through here. No texture/dots.
      "#" + ROOT_ID + " .hcx-area{flex:1;overflow-y:auto;padding:20px 22px 8px;display:flex;flex-direction:column;gap:3px;background:transparent;}",
      "#" + ROOT_ID + " .hcx-sep{display:flex;align-items:center;gap:10px;margin:12px 0 8px;}",
      "#" + ROOT_ID + " .hcx-sep .l{flex:1;height:1px;background:var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-sep .t{font-size:11.5px;font-weight:600;color:var(--hcx-muted);background:var(--hcx-bg);padding:2px 10px;border:1px solid var(--hcx-border);border-radius:99px;}",
      "#" + ROOT_ID + " .hcx-msg{display:flex;align-items:flex-end;gap:8px;max-width:74%;}",
      "#" + ROOT_ID + " .hcx-msg.sent{align-self:flex-end;flex-direction:row-reverse;}",
      "#" + ROOT_ID + " .hcx-msg.recv{align-self:flex-start;}",
      "#" + ROOT_ID + " .hcx-msg.cons{margin-top:-1px;}",
      "#" + ROOT_ID + " .hcx-msg.cons .hcx-av{visibility:hidden;}",
      "#" + ROOT_ID + " .hcx-bubble{padding:9px 13px;border-radius:16px;font-size:13.5px;line-height:1.5;background:var(--hcx-surface);box-shadow:0 1px 2px rgba(0,0,0,.06);word-break:break-word;position:relative;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-bubble{background:var(--hcx-sent);color:#fff;border-bottom-right-radius:5px;}",
      "#" + ROOT_ID + " .hcx-msg.recv .hcx-bubble{border-bottom-left-radius:5px;}",
      "#" + ROOT_ID + " .hcx-sender{font-size:11.5px;font-weight:700;color:var(--hcx-primary);margin-bottom:2px;}",
      "#" + ROOT_ID + " .hcx-meta{display:flex;align-items:center;gap:5px;justify-content:flex-end;margin-top:3px;}",
      "#" + ROOT_ID + " .hcx-meta .tm{font-size:10.5px;opacity:.72;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-meta .tm{color:rgba(255,255,255,.85);}",
      "#" + ROOT_ID + " .hcx-meta svg{width:14px;height:14px;}",
      // Star button next to the time: outline shows on hover, filled stays when starred.
      "#" + ROOT_ID + " .hcx-starbtn{visibility:hidden;width:16px;height:16px;padding:0;border:none;border-radius:50%;background:transparent;color:inherit;opacity:.75;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-msg:hover .hcx-starbtn,#" + ROOT_ID + " .hcx-starbtn:focus-visible,#" + ROOT_ID + " .hcx-starbtn.on{visibility:visible;}",
      "#" + ROOT_ID + " .hcx-starbtn:hover{opacity:1;}",
      "#" + ROOT_ID + " .hcx-starbtn.on{opacity:1;}",
      "#" + ROOT_ID + " .hcx-meta .hcx-starbtn svg{width:12px;height:12px;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-starbtn.on{background:#fff;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-starbtn.on svg{width:11px;height:11px;}",
      // Starred messages popup
      "#" + ROOT_ID + " .hcx-modal.hcx-starmodal{max-width:720px;height:80%;}",
      "#" + ROOT_ID + " .hcx-starmodal .hcx-modal-b{padding:0;flex:1;}",
      "#" + ROOT_ID + " .hcx-startabs{display:flex;flex-wrap:wrap;gap:6px;padding:10px 18px 0;}",
      "#" + ROOT_ID + " .hcx-startabs .hcx-chip{display:inline-flex;align-items:center;gap:4px;}",
      "#" + ROOT_ID + " .hcx-startabs .hcx-chip svg{width:12px;height:12px;}",
      "#" + ROOT_ID + " .hcx-startabs .hcx-chip.on svg{filter:drop-shadow(0 0 1px #fff);}",
      "#" + ROOT_ID + " .hcx-startools{display:flex;align-items:center;gap:8px;padding:10px 18px;border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-startools .hcx-input{flex:1;padding:7px 11px;}",
      "#" + ROOT_ID + " .hcx-starrow{display:flex !important;gap:10px;align-items:flex-start;}",
      "#" + ROOT_ID + " .hcx-starrow .lead{display:flex;flex-direction:column;align-items:center;gap:4px;flex:none;}",
      "#" + ROOT_ID + " .hcx-starrow .lead svg{width:13px;height:13px;}",
      "#" + ROOT_ID + " .hcx-starrow .body{flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-starrow .who{font-size:12.5px;font-weight:700;color:var(--hcx-text);}",
      "#" + ROOT_ID + " .hcx-starrow .who small{font-weight:400;color:var(--hcx-muted);margin-left:8px;font-size:11px;}",
      "#" + ROOT_ID + " .hcx-starrow .hcx-mini{flex:none;align-self:center;}",
      // View Media Files window (⋯ → Information → View Media Files)
      "#" + ROOT_ID + " .hcx-modal.hcx-mediamodal{max-width:1100px;width:94%;height:88%;max-height:88%;position:relative;outline:none;}",
      "#" + ROOT_ID + " .hcx-mediamodal .hcx-modal-h{gap:10px;padding:12px 16px;flex-wrap:wrap;}",
      "#" + ROOT_ID + " .hcx-mediamodal .hcx-modal-h h3{flex:none;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-mtabs{display:flex;gap:4px;flex:1;justify-content:center;flex-wrap:wrap;}",
      "#" + ROOT_ID + " .hcx-mtab{border:none;background:transparent;color:var(--hcx-muted);font-weight:600;font-size:13px;font-family:inherit;padding:7px 12px;border-radius:8px;cursor:pointer;border-bottom:2px solid transparent;}",
      "#" + ROOT_ID + " .hcx-mtab:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mtab.on{color:var(--hcx-primary);border-bottom-color:var(--hcx-primary);border-radius:8px 8px 0 0;}",
      "@media (max-width:600px){#" + ROOT_ID + " .hcx-mtabs{order:3;flex:1 0 100%;flex-wrap:nowrap;justify-content:flex-start;overflow-x:auto;}#" + ROOT_ID + " .hcx-mtab{flex:none;}#" + ROOT_ID + " .hcx-mediamodal .hcx-modal-x{margin-left:auto;}}",
      "#" + ROOT_ID + " .hcx-mtools{display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--hcx-border);flex-wrap:wrap;}",
      "#" + ROOT_ID + " .hcx-mtools .sp{flex:1;}",
      "#" + ROOT_ID + " .hcx-mtbtn{height:32px;display:inline-flex;align-items:center;gap:6px;padding:0 10px;border-radius:8px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font-weight:500;font-size:12.5px;font-family:inherit;cursor:pointer;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-mtbtn:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mtbtn.on{border-color:var(--hcx-primary);color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-mtbtn svg{width:15px;height:15px;flex:none;}",
      "#" + ROOT_ID + " .hcx-mtbtn b{font-weight:600;}",
      "#" + ROOT_ID + " .hcx-msearch{display:inline-flex;align-items:center;gap:4px;height:32px;border:1.5px solid var(--hcx-primary);border-radius:8px;padding:0 4px 0 9px;background:var(--hcx-bg);}",
      "#" + ROOT_ID + " .hcx-msearch svg{width:14px;height:14px;color:var(--hcx-muted);flex:none;}",
      "#" + ROOT_ID + " .hcx-msearch input{border:none;outline:none;background:transparent;color:var(--hcx-text);font-family:inherit;font-size:12.5px;width:200px;}",
      "#" + ROOT_ID + " .hcx-msearch button{border:none;background:transparent;color:var(--hcx-muted);cursor:pointer;width:24px;height:24px;display:flex;align-items:center;justify-content:center;border-radius:6px;}",
      "#" + ROOT_ID + " .hcx-msearch button:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mbody{flex:1;overflow-y:auto;padding:4px 16px 16px;}",
      "#" + ROOT_ID + " .hcx-mmonth{font-size:12.5px;font-weight:700;color:var(--hcx-muted);margin:14px 0 8px;}",
      "#" + ROOT_ID + " .hcx-mgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;}",
      "#" + ROOT_ID + " .hcx-mitem{position:relative;cursor:pointer;outline:none;}",
      "#" + ROOT_ID + " .hcx-mitem:focus-visible{box-shadow:0 0 0 2px var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-mtile{height:130px;border-radius:10px;overflow:hidden;border:1px solid var(--hcx-border);background:var(--hcx-bg);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:0;}",
      "#" + ROOT_ID + " .hcx-mtile > img,#" + ROOT_ID + " .hcx-mtile > video{width:100%;height:100%;object-fit:cover;display:block;background:#000;}",
      "#" + ROOT_ID + " .hcx-mtile .ic{width:38px;height:38px;color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-mtile .ic svg{width:38px;height:38px;}",
      "#" + ROOT_ID + " .hcx-mtile .nm{font-size:12px;font-weight:600;color:var(--hcx-text);max-width:90%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-mtile .sz{font-size:11px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-mtile.lnk{align-items:flex-start;justify-content:flex-start;padding:12px;}",
      "#" + ROOT_ID + " .hcx-mtile.lnk .ic{width:28px;height:28px;}",
      "#" + ROOT_ID + " .hcx-mtile.lnk .ic svg{width:24px;height:24px;}",
      "#" + ROOT_ID + " .hcx-murl{font-size:12px;color:var(--hcx-primary);word-break:break-all;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;text-decoration:none;}",
      "#" + ROOT_ID + " .hcx-murl:hover{text-decoration:underline;}",
      "#" + ROOT_ID + " .hcx-mplay{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:40px;height:40px;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;display:flex;align-items:center;justify-content:center;pointer-events:none;}",
      "#" + ROOT_ID + " .hcx-mplay svg{width:18px;height:18px;margin-left:2px;}",
      "#" + ROOT_ID + " .hcx-mhover{position:absolute;top:6px;left:6px;right:6px;display:flex;align-items:center;gap:4px;visibility:hidden;opacity:0;transition:opacity .12s;}",
      "#" + ROOT_ID + " .hcx-mitem:hover .hcx-mhover,#" + ROOT_ID + " .hcx-mitem:focus-within .hcx-mhover,#" + ROOT_ID + " .hcx-mitem.popon .hcx-mhover{visibility:visible;opacity:1;}",
      "#" + ROOT_ID + " .hcx-mhover .sp{flex:1;}",
      "#" + ROOT_ID + " .hcx-mhover .hcx-av{width:24px;height:24px;font-size:9.5px;box-shadow:0 0 0 2px #fff;}",
      "#" + ROOT_ID + " .hcx-mact{width:28px;height:28px;border-radius:7px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;text-decoration:none;}",
      "#" + ROOT_ID + " .hcx-mact:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mact svg{width:15px;height:15px;}",
      "#" + ROOT_ID + " .hcx-mlist{display:flex;flex-direction:column;}",
      "#" + ROOT_ID + " .hcx-mrow{display:flex;align-items:center;gap:12px;padding:8px 10px;border-radius:8px;}",
      "#" + ROOT_ID + " .hcx-mrow:hover,#" + ROOT_ID + " .hcx-mrow:focus-within{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mrow .th{width:44px;height:44px;border-radius:8px;overflow:hidden;flex:none;background:var(--hcx-bg);border:1px solid var(--hcx-border);display:flex;align-items:center;justify-content:center;color:var(--hcx-primary);position:relative;}",
      "#" + ROOT_ID + " .hcx-mrow .th img,#" + ROOT_ID + " .hcx-mrow .th video{width:100%;height:100%;object-fit:cover;display:block;}",
      "#" + ROOT_ID + " .hcx-mrow .th svg{width:22px;height:22px;}",
      "#" + ROOT_ID + " .hcx-mrow .th .hcx-mplay{width:22px;height:22px;}",
      "#" + ROOT_ID + " .hcx-mrow .th .hcx-mplay svg{width:11px;height:11px;}",
      "#" + ROOT_ID + " .hcx-mrow .nm{flex:1;min-width:0;font-size:13px;font-weight:600;color:var(--hcx-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-mrow .nm .hcx-murl{display:inline;font-weight:500;}",
      "#" + ROOT_ID + " .hcx-mrow .sz{width:80px;flex:none;font-size:12px;color:var(--hcx-muted);text-align:right;}",
      "#" + ROOT_ID + " .hcx-mrow .when{width:170px;flex:none;font-size:12px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-mrow .hcx-av{width:26px;height:26px;font-size:10px;flex:none;}",
      "#" + ROOT_ID + " .hcx-mrow .acts{display:flex;gap:4px;width:64px;justify-content:flex-end;visibility:hidden;}",
      "#" + ROOT_ID + " .hcx-mrow:hover .acts,#" + ROOT_ID + " .hcx-mrow:focus-within .acts,#" + ROOT_ID + " .hcx-mrow.popon .acts{visibility:visible;}",
      "#" + ROOT_ID + " .hcx-mpop{position:absolute;z-index:5;min-width:180px;max-height:320px;overflow-y:auto;padding:4px;border-radius:10px;background:var(--hcx-surface);border:1px solid var(--hcx-border);box-shadow:0 10px 28px rgba(0,0,0,.2);}",
      "#" + ROOT_ID + " .hcx-mpop button.opt{display:flex;align-items:center;gap:9px;width:100%;border:none;background:transparent;color:var(--hcx-text);font-weight:500;font-size:12.5px;font-family:inherit;padding:7px 10px;border-radius:7px;cursor:pointer;text-align:left;}",
      "#" + ROOT_ID + " .hcx-mpop button.opt:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mpop button.opt.on{color:var(--hcx-primary);font-weight:700;}",
      "#" + ROOT_ID + " .hcx-mpop button.opt.danger{color:#ef4444;}",
      "#" + ROOT_ID + " .hcx-mpop button.opt svg{width:15px;height:15px;flex:none;}",
      "#" + ROOT_ID + " .hcx-mpop button.opt .hcx-av{width:22px;height:22px;font-size:9px;}",
      "#" + ROOT_ID + " .hcx-mpop .pane{padding:6px 10px 8px;display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-mpop .pane input{padding:6px 8px;border:1.5px solid var(--hcx-border);border-radius:8px;background:var(--hcx-bg);color:var(--hcx-text);font-family:inherit;font-size:12.5px;}",
      "#" + ROOT_ID + " .hcx-mpop .pane .err{color:#ef4444;}",
      "#" + ROOT_ID + " .hcx-mpop .pane .hcx-mini{align-self:flex-end;}",
      "#" + ROOT_ID + " .hcx-mmore{text-align:center;padding:12px;font-size:12px;color:var(--hcx-muted);}",
      // Media viewer: dark overlay above the media window. Clicks inside do NOT close it.
      "#" + ROOT_ID + " .hcx-mviewer{position:absolute;inset:0;z-index:70;background:rgba(0,0,0,.88);display:flex;flex-direction:column;color:#fff;outline:none;}",
      "#" + ROOT_ID + " .hcx-mviewer .vh{display:flex;align-items:center;gap:10px;padding:10px 14px;}",
      "#" + ROOT_ID + " .hcx-mviewer .vh .t{flex:1;min-width:0;font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-mviewer .vh .t small{display:block;font-weight:400;opacity:.7;font-size:11.5px;}",
      "#" + ROOT_ID + " .hcx-mviewer .vbtn{width:36px;height:36px;border-radius:8px;border:none;background:rgba(255,255,255,.12);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;text-decoration:none;}",
      "#" + ROOT_ID + " .hcx-mviewer .vbtn:hover{background:rgba(255,255,255,.22);}",
      "#" + ROOT_ID + " .hcx-mviewer .vbtn svg{width:18px;height:18px;}",
      "#" + ROOT_ID + " .hcx-mviewer .vb{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:0 20px 20px;}",
      "#" + ROOT_ID + " .hcx-mviewer .vb img,#" + ROOT_ID + " .hcx-mviewer .vb video{max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;}",
      "#" + ROOT_ID + " .hcx-mviewer .vb iframe{width:100%;height:100%;border:none;background:#fff;border-radius:6px;}",
      "#" + ROOT_ID + " .hcx-mviewer .vcard{display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;}",
      "#" + ROOT_ID + " .hcx-mviewer .vcard .big svg{width:72px;height:72px;opacity:.85;}",
      "#" + ROOT_ID + " .hcx-mviewer .vcard .nm{font-size:15px;font-weight:600;word-break:break-all;}",
      "#" + ROOT_ID + " .hcx-mviewer .vcard .sub{font-size:12.5px;opacity:.7;}",
      "#" + ROOT_ID + " .hcx-mviewer .vcard audio{width:min(420px,80vw);}",
      "#" + ROOT_ID + " .hcx-tick{color:rgba(255,255,255,.85);display:inline-flex;align-items:center;margin-left:3px;}",
      "#" + ROOT_ID + " .hcx-tick svg{height:11px;width:auto;display:block;}",
      "#" + ROOT_ID + " .hcx-tick.read{color:#bfe0ff;}",
      // Teams-style "Seen" indicator (eye + label) shown on your own read messages.
      "#" + ROOT_ID + " .hcx-seen{display:inline-flex;align-items:center;gap:3px;margin-left:4px;color:#bfe0ff;}",
      "#" + ROOT_ID + " .hcx-seen svg{width:13px;height:13px;display:block;}",
      "#" + ROOT_ID + " .hcx-seen-t{font-size:10.5px;font-weight:600;letter-spacing:.2px;}",
      "#" + ROOT_ID + " .hcx-link{color:inherit;text-decoration:underline;font-weight:600;}",
      "#" + ROOT_ID + " .hcx-msg.recv .hcx-link{color:var(--hcx-primary);}",

      // input
      // extra right padding keeps the send button clear of the global
      // floating Live-Interviews pill + AI button in the bottom-right corner.
      "#" + ROOT_ID + " .hcx-inbar{padding:12px 92px 16px 18px;background:var(--hcx-surface);border-top:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-inwrap{display:flex;align-items:flex-end;gap:10px;background:var(--hcx-bg);border:1.5px solid var(--hcx-border);border-radius:14px;padding:7px 7px 7px 14px;}",
      "#" + ROOT_ID + " .hcx-inwrap:focus-within{border-color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-inwrap textarea{flex:1;border:none;background:transparent;resize:none;outline:none;font-family:inherit;font-size:13.5px;color:var(--hcx-text);max-height:130px;min-height:22px;line-height:1.5;padding:2px 0;}",
      "#" + ROOT_ID + " .hcx-attachbtn{width:36px;height:36px;border-radius:9px;border:none;background:transparent;color:var(--hcx-muted);cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-attachbtn:hover{background:var(--hcx-hover);color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-attachbtn svg{width:19px;height:19px;}",
      // message actions (edit / delete) — shown on hover of own messages
      "#" + ROOT_ID + " .hcx-actions{display:none;align-items:center;gap:2px;align-self:center;}",
      "#" + ROOT_ID + " .hcx-msg:hover .hcx-actions{display:flex;}",
      "#" + ROOT_ID + " .hcx-actbtn{width:26px;height:26px;border-radius:7px;border:none;background:transparent;color:var(--hcx-muted);cursor:pointer;display:flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-actbtn:hover{background:var(--hcx-hover);color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-actbtn.danger:hover{color:var(--hcx-danger,#ef4444);}",
      "#" + ROOT_ID + " .hcx-actbtn svg{width:14px;height:14px;}",
      "#" + ROOT_ID + " .hcx-edited{font-size:10px;opacity:.7;font-style:italic;margin-right:2px;}",
      "#" + ROOT_ID + " .hcx-bubble.deleted{background:transparent!important;box-shadow:none;border:1px dashed var(--hcx-border);color:var(--hcx-muted)!important;font-style:italic;}",
      // sent bubbles are white-on-gradient by default; force muted colour so the
      // deleted placeholder is readable in light theme too.
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-bubble.deleted{color:var(--hcx-muted)!important;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-bubble.deleted .tm{color:var(--hcx-muted)!important;}",
      // attachments
      "#" + ROOT_ID + " .hcx-att-img{display:block;max-width:260px;max-height:260px;border-radius:10px;margin-bottom:5px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-att-video{display:block;max-width:320px;max-height:280px;border-radius:10px;margin-bottom:5px;background:#000;}",
      "#" + ROOT_ID + " .hcx-att-audio{display:block;width:260px;max-width:100%;margin-bottom:5px;}",
      "#" + ROOT_ID + " .hcx-att-file{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:10px;background:rgba(0,0,0,.06);margin-bottom:4px;text-decoration:none;color:inherit;max-width:280px;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-att-file{background:rgba(255,255,255,.18);}",
      "#" + ROOT_ID + " .hcx-att-file .fi{width:34px;height:34px;border-radius:8px;background:rgba(0,0,0,.08);display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-msg.sent .hcx-att-file .fi{background:rgba(255,255,255,.25);}",
      "#" + ROOT_ID + " .hcx-att-file .fi svg{width:17px;height:17px;}",
      "#" + ROOT_ID + " .hcx-att-file .fn{font-size:12.5px;font-weight:600;word-break:break-word;flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-att-file .dl{flex-shrink:0;opacity:.8;}",
      "#" + ROOT_ID + " .hcx-att-file .dl svg{width:15px;height:15px;}",
      // inline edit editor
      "#" + ROOT_ID + " .hcx-editwrap{display:flex;flex-direction:column;gap:6px;min-width:220px;}",
      "#" + ROOT_ID + " .hcx-editwrap textarea{width:100%;border:1.5px solid var(--hcx-border);border-radius:9px;background:var(--hcx-surface);color:var(--hcx-text);font-family:inherit;font-size:13.5px;padding:8px 10px;resize:vertical;min-height:44px;outline:none;}",
      "#" + ROOT_ID + " .hcx-editrow{display:flex;gap:8px;justify-content:flex-end;}",
      "#" + ROOT_ID + " .hcx-editrow button{height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-editrow button.primary{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      // lightbox for images
      "#" + ROOT_ID + " .hcx-lightbox{position:absolute;inset:0;background:rgba(0,0,0,.8);display:flex;align-items:center;justify-content:center;z-index:60;padding:24px;cursor:zoom-out;}",
      "#" + ROOT_ID + " .hcx-lightbox img{max-width:100%;max-height:100%;border-radius:10px;}",
      "#" + ROOT_ID + " .hcx-sendbtn{width:38px;height:38px;border-radius:10px;border:none;cursor:pointer;background:var(--hcx-sent);display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-sendbtn svg{width:17px;height:17px;color:#fff;}",
      "#" + ROOT_ID + " .hcx-sendbtn:disabled{opacity:.5;cursor:default;}",
      // ---- composer tools (^) menu + emoji/translate popovers ----
      "#" + ROOT_ID + " .hcx-toolswrap{position:relative;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-attachbtn.on{background:var(--hcx-hover);color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-toolsmenu{position:absolute;left:0;bottom:46px;z-index:40;background:var(--hcx-surface);border:1px solid var(--hcx-border);border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:6px;min-width:184px;display:flex;flex-direction:column;gap:2px;transform-origin:bottom left;animation:hcx-pop .13s ease-out;}",
      "@keyframes hcx-pop{from{opacity:0;transform:translateY(8px) scale(.97);}to{opacity:1;transform:translateY(0) scale(1);}}",
      "#" + ROOT_ID + " .hcx-toolsmenu button{display:flex;align-items:center;gap:11px;width:100%;border:none;background:transparent;color:var(--hcx-text);font-family:inherit;font-size:13.5px;padding:9px 11px;border-radius:9px;cursor:pointer;text-align:left;}",
      "#" + ROOT_ID + " .hcx-toolsmenu button:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-toolsmenu button svg{width:18px;height:18px;color:var(--hcx-primary);flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-pop{position:absolute;left:0;bottom:46px;z-index:41;background:var(--hcx-surface);border:1px solid var(--hcx-border);border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:8px;animation:hcx-pop .13s ease-out;}",
      "#" + ROOT_ID + " .hcx-langpop{min-width:170px;display:flex;flex-direction:column;gap:1px;max-height:240px;overflow-y:auto;}",
      "#" + ROOT_ID + " .hcx-langpop .lh{font-size:11px;font-weight:700;color:var(--hcx-muted);padding:4px 8px 6px;text-transform:uppercase;letter-spacing:.4px;}",
      "#" + ROOT_ID + " .hcx-langpop button{display:block;width:100%;border:none;background:transparent;color:var(--hcx-text);font-family:inherit;font-size:13px;padding:8px 10px;border-radius:8px;cursor:pointer;text-align:left;}",
      "#" + ROOT_ID + " .hcx-langpop button:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-langpop button:disabled{opacity:.55;cursor:default;}",
      "#" + ROOT_ID + " .hcx-emojipop{width:288px;}",
      "#" + ROOT_ID + " .hcx-emojigrid{display:grid;grid-template-columns:repeat(8,1fr);gap:2px;max-height:210px;overflow-y:auto;}",
      "#" + ROOT_ID + " .hcx-emojigrid button{border:none;background:transparent;font-size:20px;line-height:1;padding:5px 0;border-radius:7px;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-emojigrid button:hover{background:var(--hcx-hover);}",
      // ---- staged attachment preview inside the composer ----
      "#" + ROOT_ID + " .hcx-attpreview{display:flex;align-items:center;gap:10px;margin:0 0 8px;padding:8px 10px;background:var(--hcx-bg);border:1px solid var(--hcx-border);border-radius:10px;}",
      "#" + ROOT_ID + " .hcx-attpreview img{width:40px;height:40px;object-fit:cover;border-radius:7px;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-attpreview .ai{width:38px;height:38px;border-radius:7px;background:var(--hcx-hover);display:flex;align-items:center;justify-content:center;color:var(--hcx-primary);flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-attpreview .an{flex:1;min-width:0;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-attpreview .as{font-size:11px;color:var(--hcx-muted);}",
      "#" + ROOT_ID + " .hcx-attpreview .ax{width:26px;height:26px;border:none;background:transparent;color:var(--hcx-muted);border-radius:7px;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-attpreview .ax:hover{background:var(--hcx-hover);color:var(--hcx-danger,#ef4444);}",
      "#" + ROOT_ID + " .hcx-attpreview .ax svg{width:14px;height:14px;}",
      // ---- camera capture modal ----
      "#" + ROOT_ID + " .hcx-cammodal{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:20px;}",
      "#" + ROOT_ID + " .hcx-camcard{background:var(--hcx-surface);border-radius:16px;padding:16px;max-width:520px;width:100%;display:flex;flex-direction:column;gap:12px;}",
      "#" + ROOT_ID + " .hcx-camcard video,#" + ROOT_ID + " .hcx-camcard canvas{width:100%;border-radius:12px;background:#000;max-height:56vh;}",
      "#" + ROOT_ID + " .hcx-camrow{display:flex;gap:10px;justify-content:flex-end;}",
      "#" + ROOT_ID + " .hcx-camrow button{border:none;border-radius:10px;padding:9px 16px;font-family:inherit;font-size:13.5px;font-weight:600;cursor:pointer;}",
      "#" + ROOT_ID + " .hcx-camrow .ghost{background:var(--hcx-hover);color:var(--hcx-text);}",
      "#" + ROOT_ID + " .hcx-camrow .primary{background:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-camerr{color:var(--hcx-danger,#ef4444);font-size:13px;text-align:center;padding:10px;}",

      // welcome / empty conversation
      "#" + ROOT_ID + " .hcx-welcome{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:var(--hcx-muted);text-align:center;padding:20px;}",
      "#" + ROOT_ID + " .hcx-welcome .ic{width:76px;height:76px;border-radius:22px;background:rgba(37,99,235,.1);color:var(--hcx-primary);display:flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-welcome .ic svg{width:36px;height:36px;}",
      "#" + ROOT_ID + " .hcx-welcome h3{margin:0;font-size:17px;color:var(--hcx-text);}",
      "#" + ROOT_ID + " .hcx-welcome p{margin:0;font-size:13.5px;max-width:320px;line-height:1.5;}",

      // modal (scoped inside the chat section, not a page-wide popup)
      "#" + ROOT_ID + " .hcx-modal-bg{position:absolute;inset:0;background:rgba(15,23,42,.5);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;z-index:40;padding:20px;}",
      "#" + ROOT_ID + " .hcx-modal{width:100%;max-width:460px;max-height:88%;overflow:hidden;background:var(--hcx-surface);border-radius:16px;box-shadow:0 24px 60px rgba(0,0,0,.3);display:flex;flex-direction:column;}",
      "#" + ROOT_ID + " .hcx-modal-h{display:flex;align-items:center;padding:16px 18px;border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-modal-h h3{margin:0;font-size:15.5px;font-weight:700;flex:1;}",
      "#" + ROOT_ID + " .hcx-modal-x{width:32px;height:32px;border:none;background:transparent;color:var(--hcx-muted);cursor:pointer;border-radius:8px;display:flex;align-items:center;justify-content:center;}",
      "#" + ROOT_ID + " .hcx-modal-x:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-modal-x svg{width:18px;height:18px;}",
      "#" + ROOT_ID + " .hcx-modal-b{padding:16px 18px;overflow-y:auto;}",
      "#" + ROOT_ID + " .hcx-modal-f{padding:14px 18px;border-top:1px solid var(--hcx-border);display:flex;gap:10px;justify-content:flex-end;}",
      "#" + ROOT_ID + " .hcx-field{margin-bottom:14px;}",
      "#" + ROOT_ID + " .hcx-field label{display:block;font-size:12.5px;font-weight:600;color:var(--hcx-muted);margin-bottom:6px;}",
      "#" + ROOT_ID + " .hcx-input{width:100%;padding:10px 12px;border:1.5px solid var(--hcx-border);border-radius:10px;background:var(--hcx-bg);color:var(--hcx-text);font-family:inherit;font-size:13.5px;outline:none;}",
      "#" + ROOT_ID + " .hcx-input:focus{border-color:var(--hcx-primary);}",
      "#" + ROOT_ID + " textarea.hcx-input{resize:vertical;min-height:64px;}",
      "#" + ROOT_ID + " .hcx-2col{display:flex;gap:10px;}",
      "#" + ROOT_ID + " .hcx-2col > *{flex:1;}",
      "#" + ROOT_ID + " .hcx-btn{height:38px;padding:0 16px;border-radius:10px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font-family:inherit;font-size:13.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;}",
      "#" + ROOT_ID + " .hcx-btn svg{width:16px;height:16px;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-btn.primary{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-btn:disabled{opacity:.55;cursor:default;}",
      "#" + ROOT_ID + " .hcx-picksearch{position:relative;display:flex;align-items:center;margin-bottom:10px;}",
      "#" + ROOT_ID + " .hcx-picksearch svg{position:absolute;left:11px;width:15px;height:15px;color:var(--hcx-muted);pointer-events:none;}",
      "#" + ROOT_ID + " .hcx-picksearch input{width:100%;padding:9px 12px 9px 34px;border:1.5px solid var(--hcx-border);border-radius:10px;background:var(--hcx-bg);color:var(--hcx-text);font-family:inherit;font-size:13px;outline:none;}",
      "#" + ROOT_ID + " .hcx-picksearch input:focus{border-color:var(--hcx-primary);}",
      "#" + ROOT_ID + " .hcx-picklist{max-height:230px;overflow-y:auto;border:1px solid var(--hcx-border);border-radius:11px;}",
      "#" + ROOT_ID + " .hcx-pick{display:flex;align-items:center;gap:11px;padding:9px 12px;cursor:pointer;border-bottom:1px solid var(--hcx-border);}",
      "#" + ROOT_ID + " .hcx-pick:last-child{border-bottom:none;}",
      "#" + ROOT_ID + " .hcx-pick:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-pick .hcx-mid{flex:1;min-width:0;}",
      "#" + ROOT_ID + " .hcx-pick .hcx-rn{font-size:13.5px;font-weight:600;color:var(--hcx-text);overflow:hidden;text-overflow:ellipsis;}",
      "#" + ROOT_ID + " .hcx-pick .hcx-rl{font-size:12px;color:var(--hcx-muted);overflow:hidden;text-overflow:ellipsis;margin-top:1px;}",
      "#" + ROOT_ID + " .hcx-pick .hcx-cbx{width:20px;height:20px;border:2px solid var(--hcx-border);border-radius:6px;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-pick.sel .hcx-cbx{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      "#" + ROOT_ID + " .hcx-pick .hcx-cbx svg{width:13px;height:13px;}",
      // members management
      "#" + ROOT_ID + " .hcx-admin-badge{display:inline-block;font-size:10px;font-weight:700;color:var(--hcx-primary);background:rgba(37,99,235,.12);padding:1px 6px;border-radius:99px;vertical-align:middle;}",
      "#" + ROOT_ID + " .hcx-mem-ctrls{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;flex-shrink:0;}",
      "#" + ROOT_ID + " .hcx-mini{height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font-family:inherit;font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap;}",
      "#" + ROOT_ID + " .hcx-mini:hover{background:var(--hcx-hover);}",
      "#" + ROOT_ID + " .hcx-mini.danger{color:#ef4444;border-color:rgba(239,68,68,.4);}",
      "#" + ROOT_ID + " .hcx-hint{font-size:12.5px;color:var(--hcx-muted);background:var(--hcx-bg);border:1px solid var(--hcx-border);border-radius:9px;padding:8px 10px;margin-bottom:12px;}",

      // ── Create Reminder overlay (⋯ → Plan → Set Reminder), like Cliq: dark
      // backdrop, white title, one white bar with ⏰ / @ / SET.
      RX + ".hcx-rem-bg{position:absolute;inset:0;z-index:45;background:rgba(15,23,42,.62);display:flex;align-items:flex-start;justify-content:center;padding:12vh 20px 20px;}",
      RX + ".hcx-rem-wrap{width:100%;max-width:760px;position:relative;}",
      RX + ".hcx-rem-title{color:#fff;font-size:22px;font-weight:600;margin:0 0 12px;display:flex;align-items:center;}",
      RX + ".hcx-rem-x{margin-left:auto;background:transparent;border:none;color:#fff;opacity:.8;width:34px;height:34px;border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center;}",
      RX + ".hcx-rem-x:hover{background:rgba(255,255,255,.14);opacity:1;}",
      RX + ".hcx-rem-x svg{width:20px;height:20px;}",
      RX + ".hcx-rem-bar{position:relative;display:flex;align-items:center;gap:8px;background:var(--hcx-surface);border-radius:12px;padding:10px 12px 10px 18px;box-shadow:0 18px 50px rgba(0,0,0,.35);}",
      RX + ".hcx-rem-text{flex:1;min-width:0;border:none;outline:none;background:transparent;color:var(--hcx-text);font-family:inherit;font-size:17px;padding:10px 0;}",
      RX + ".hcx-rem-sep{width:1px;align-self:stretch;background:var(--hcx-border);margin:0 4px;}",
      RX + ".hcx-rem-when{border:1px solid var(--hcx-border);background:var(--hcx-hover);color:var(--hcx-text);border-radius:8px;padding:6px 10px;font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;}",
      RX + ".hcx-rem-ib{position:relative;width:40px;height:40px;border-radius:9px;border:1px solid transparent;background:transparent;color:var(--hcx-text);cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;}",
      RX + ".hcx-rem-ib:hover," + RX + ".hcx-rem-ib.open{background:var(--hcx-hover);}",
      RX + ".hcx-rem-ib.has{background:var(--hcx-primary);color:#fff;}",
      RX + ".hcx-rem-ib svg{width:22px;height:22px;}",
      RX + ".hcx-rem-ib .cnt{position:absolute;top:-6px;right:-6px;min-width:14px;height:14px;padding:0 3px;border-radius:99px;background:#ef4444;color:#fff;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;border:2px solid var(--hcx-surface);box-sizing:content-box;}",
      RX + ".hcx-rem-set{height:40px;padding:0 16px;border-radius:9px;border:none;background:var(--hcx-primary);color:#fff;font-family:inherit;font-size:14px;font-weight:700;letter-spacing:.3px;cursor:pointer;flex-shrink:0;}",
      RX + ".hcx-rem-set:disabled{opacity:.45;cursor:default;}",
      RX + ".hcx-rem-chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:10px;}",
      RX + ".hcx-rem-chip{display:inline-flex;align-items:center;gap:4px;background:var(--hcx-surface);color:var(--hcx-text);border-radius:99px;padding:3px 4px 3px 10px;font-size:12.5px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.2);}",
      RX + ".hcx-rem-chip button{border:none;background:transparent;color:var(--hcx-muted);width:22px;height:22px;border-radius:50%;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;}",
      RX + ".hcx-rem-chip button:hover{background:var(--hcx-hover);color:var(--hcx-danger);}",
      RX + ".hcx-rem-chip button svg{width:12px;height:12px;}",
      RX + ".hcx-rem-for{color:rgba(255,255,255,.85);font-size:12.5px;}",
      RX + ".hcx-rem-err{margin-top:8px;color:#fff;background:rgba(185,28,28,.85);border-radius:8px;padding:7px 10px;font-size:13px;font-weight:600;}",
      RX + ".hcx-rem-err:empty{display:none;}",
      RX + ".hcx-rem-pop{position:absolute;top:calc(100% + 8px);right:0;z-index:2;width:340px;max-width:100%;background:var(--hcx-surface);color:var(--hcx-text);border:1px solid var(--hcx-border);border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.35);padding:14px;}",
      RX + ".hcx-rem-pop label{display:flex;align-items:center;gap:12px;font-size:13.5px;font-weight:700;margin-bottom:10px;}",
      RX + ".hcx-rem-pop label span{width:42px;flex-shrink:0;}",
      RX + ".hcx-rem-pop label .hcx-input{flex:1;}",
      RX + ".hcx-rem-perr{color:var(--hcx-danger);font-size:12.5px;font-weight:600;margin:-2px 0 8px;}",
      RX + ".hcx-rem-perr:empty{display:none;}",
      RX + ".hcx-rem-pf{display:flex;border-top:1px solid var(--hcx-border);margin:4px -14px -14px;}",
      RX + ".hcx-rem-pf button{flex:1;height:44px;border:none;background:transparent;font-family:inherit;font-size:14px;font-weight:600;cursor:pointer;color:var(--hcx-primary);}",
      RX + ".hcx-rem-pf button.clear{color:var(--hcx-danger);border-right:1px solid var(--hcx-border);border-radius:0 0 0 12px;}",
      RX + ".hcx-rem-pf button.save{border-radius:0 0 12px 0;}",
      RX + ".hcx-rem-pf button:hover{background:var(--hcx-hover);}",
      RX + ".hcx-rem-ph{font-size:13.5px;font-weight:700;margin:12px 0 6px;}",
      RX + ".hcx-rem-plist{max-height:300px;overflow-y:auto;margin:0 -6px;}",
      RX + ".hcx-rem-prow{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:9px;cursor:pointer;}",
      RX + ".hcx-rem-prow:hover," + RX + ".hcx-rem-prow.on{background:var(--hcx-hover);}",
      RX + ".hcx-rem-prow .hcx-mid{flex:1;min-width:0;}",
      RX + ".hcx-rem-prow .nm{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      RX + ".hcx-rem-prow .em{font-size:12px;color:var(--hcx-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      RX + ".hcx-rem-prow .ck{width:20px;height:20px;border-radius:50%;border:2px solid var(--hcx-border);display:flex;align-items:center;justify-content:center;flex-shrink:0;color:#fff;}",
      RX + ".hcx-rem-prow.sel .ck{background:var(--hcx-primary);border-color:var(--hcx-primary);}",
      RX + ".hcx-rem-prow .ck svg{width:11px;height:11px;}",
      RX + ".hcx-rem-pnote{font-size:12px;color:var(--hcx-danger);font-weight:600;margin-top:6px;}",
      RX + ".hcx-rem-pnote:empty{display:none;}",
      // ── ⏰ Reminders view (chat list → ⏰ Reminders), Cliq's For me / Assigned to others.
      RX + ".hcx-remav{background:linear-gradient(135deg,#f59e0b,#ef4444)!important;color:#fff;}",
      RX + ".hcx-remav svg{width:20px;height:20px;}",
      RX + ".hcx-remtabs{display:flex;gap:4px;padding:8px 18px 0;background:var(--hcx-surface);border-bottom:1px solid var(--hcx-border);}",
      RX + ".hcx-remtab{border:none;border-bottom:2px solid transparent;background:transparent;color:var(--hcx-muted);font-family:inherit;font-size:13.5px;font-weight:600;padding:9px 14px;border-radius:9px 9px 0 0;cursor:pointer;margin-bottom:-1px;}",
      RX + ".hcx-remtab.on{color:var(--hcx-primary);border-bottom-color:var(--hcx-primary);background:rgba(37,99,235,.1);}",
      RX + ".hcx-rembody{flex:1;overflow-y:auto;padding:16px 18px;}",
      RX + ".hcx-remsec{font-size:13px;font-weight:700;margin:4px 0 10px;}",
      RX + ".hcx-remcard{background:var(--hcx-surface);border:1px solid var(--hcx-border);border-radius:12px;padding:14px 16px;margin-bottom:12px;box-shadow:0 2px 8px rgba(15,23,42,.06);font-size:14px;line-height:1.6;}",
      RX + ".hcx-remcard .txt{font-weight:700;word-break:break-word;}",
      RX + ".hcx-remcard .sub{font-size:12.5px;color:var(--hcx-muted);display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;}",
      RX + ".hcx-remcard .acts{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:6px;}",
      RX + ".hcx-rembtn{height:32px;padding:0 12px;border-radius:7px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);font-family:inherit;font-size:13px;cursor:pointer;}",
      RX + ".hcx-rembtn:hover{background:var(--hcx-hover);border-color:var(--hcx-primary);}",
      RX + ".hcx-remlink{border:none;background:transparent;color:var(--hcx-primary);font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;padding:0;text-decoration:underline;}",
      RX + ".hcx-remday{font-size:13px;font-weight:700;margin:16px 0 2px;}",
      RX + ".hcx-remday:first-child{margin-top:4px;}",
      RX + ".hcx-remrow{display:flex;align-items:flex-start;gap:12px;padding:10px 4px;border-bottom:1px solid var(--hcx-border);}",
      RX + ".hcx-remrow .body{flex:1;min-width:0;}",
      RX + ".hcx-remrow .txt{font-size:14px;word-break:break-word;}",
      RX + ".hcx-remrow .meta{font-size:12.5px;color:var(--hcx-muted);margin-top:3px;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;}",
      RX + ".hcx-remrow .when{display:inline-flex;align-items:center;gap:4px;}",
      RX + ".hcx-remrow .when svg{width:14px;height:14px;}",
      RX + ".hcx-remrow.over .txt," + RX + ".hcx-remrow.over .when{color:var(--hcx-danger);}",
      RX + ".hcx-remrow.done .txt{text-decoration:line-through;color:var(--hcx-muted);}",
      RX + ".hcx-remrow .acts{display:flex;flex-wrap:wrap;gap:6px;flex-shrink:0;}",
      RX + ".hcx-remck{width:22px;height:22px;border-radius:50%;border:2px solid var(--hcx-primary);background:transparent;cursor:pointer;flex-shrink:0;margin-top:1px;display:flex;align-items:center;justify-content:center;color:#fff;padding:0;}",
      RX + ".hcx-remck:hover{background:rgba(37,99,235,.15);}",
      RX + ".hcx-remck.on{background:var(--hcx-primary);cursor:default;}",
      RX + ".hcx-remck svg{width:11px;height:11px;}",
      RX + ".hcx-remicon{width:22px;height:22px;flex-shrink:0;color:var(--hcx-muted);margin-top:1px;}",
      RX + ".hcx-remrow.over .hcx-remicon{color:var(--hcx-danger);}",
      RX + ".hcx-remppl{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;}",
      RX + ".hcx-remp{font-size:11.5px;font-weight:600;border-radius:99px;padding:2px 9px;background:var(--hcx-hover);color:var(--hcx-muted);}",
      RX + ".hcx-remp.ok{background:rgba(22,163,74,.14);color:#16a34a;}",
      RX + ".hcx-remnote{font-size:12.5px;color:var(--hcx-muted);margin:10px 0 0;}",
      RX + ".hcx-remfoot{display:flex;justify-content:center;padding:10px;background:var(--hcx-surface);border-top:1px solid var(--hcx-border);}",
      RX + ".hcx-remdone{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--hcx-border);background:var(--hcx-surface);color:var(--hcx-text);border-radius:10px;padding:7px 14px;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;}",
      RX + ".hcx-remdone.on{background:var(--hcx-primary);border-color:var(--hcx-primary);color:#fff;}",
      RX + ".hcx-remdone svg{width:13px;height:13px;}",

      // Touch screens (no hover): keep the outline star faintly visible so it can be tapped.
      "@media (hover: none){",
      // Reminders: bigger tap targets.
      "  " + RX + ".hcx-rembtn{height:40px;padding:0 14px;}",
      "  " + RX + ".hcx-remck{width:30px;height:30px;}",
      "  " + RX + ".hcx-remrow .acts .hcx-mini{height:36px;padding:0 12px;}",
      "  " + RX + ".hcx-rem-prow{padding:12px 10px;}",
      "  " + RX + ".hcx-rem-chip button{width:30px;height:30px;}",
      "  " + RX + ".hcx-rem-ib," + RX + ".hcx-rem-set{height:44px;}",
      "  " + RX + ".hcx-remdone{padding:10px 16px;}",
      "  #" + ROOT_ID + " .hcx-starbtn{visibility:visible;opacity:.5;}",
      // Media window: Download / ⋯ stay visible on tiles and rows so they can be tapped.
      "  #" + ROOT_ID + " .hcx-mhover{visibility:visible;opacity:1;}",
      "  #" + ROOT_ID + " .hcx-mrow .acts{visibility:visible;}",
      "}",

      // responsive
      "@media (max-width:820px){",
      "  #" + ROOT_ID + " .hcx-side{width:100%;min-width:0;position:absolute;inset:0;z-index:20;}",
      "  #" + ROOT_ID + ".show-convo .hcx-side{display:none;}",
      "  #" + ROOT_ID + " .hcx-resizer{display:none;}",
      "  #" + ROOT_ID + " .hcx-main{width:100%;}",
      "  #" + ROOT_ID + " .hcx-iconbtn.back{display:flex;}",
      "  #" + ROOT_ID + " .hcx-head .hcx-hm{max-width:60vw;}",
      "  #" + ROOT_ID + " .hcx-inbar{padding:8px 10px calc(8px + env(safe-area-inset-bottom)) 10px;}",
      "  #" + ROOT_ID + " .hcx-area{padding:14px 12px 6px;}",
      "  #" + ROOT_ID + " .hcx-inwrap{gap:4px;padding:4px 5px 4px 12px;border-radius:12px;}",
      "  #" + ROOT_ID + " .hcx-inwrap textarea{font-size:13px;min-height:20px;}",
      "  #" + ROOT_ID + " .hcx-sendbtn{width:34px;height:34px;border-radius:9px;}",
      "  #" + ROOT_ID + " .hcx-sendbtn svg{width:16px;height:16px;}",
      "  #" + ROOT_ID + " .hcx-attachbtn{width:32px;height:32px;}",
      "  #" + ROOT_ID + " .hcx-attachbtn svg{width:18px;height:18px;}",
      "  #" + ROOT_ID + " .hcx-head{padding:8px 10px;min-height:54px;gap:8px;}",
      "  #" + ROOT_ID + " .hcx-head .hcx-av.lg{width:34px;height:34px;font-size:12px;}",
      "  #" + ROOT_ID + " .hcx-head .hcx-hn{font-size:14px;}",
      "  #" + ROOT_ID + " .hcx-head .hcx-hm{max-width:42vw;font-size:11px;}",
      "  #" + ROOT_ID + " .hcx-hicon{width:34px;height:34px;flex-shrink:0;}",
      "  #" + ROOT_ID + " .hcx-hicon svg{width:16px;height:16px;}",
      "  #" + ROOT_ID + " .hcx-hbtn{font-size:0;gap:0;padding:0;width:36px;height:36px;justify-content:center;flex-shrink:0;}",
      "  #" + ROOT_ID + " .hcx-hbtn svg{width:17px;height:17px;}",
      // Reminders on a narrow screen: the bar wraps, popovers use the full width.
      "  " + RX + ".hcx-rem-bg{padding:9vh 10px 10px;}",
      "  " + RX + ".hcx-rem-title{font-size:18px;}",
      "  " + RX + ".hcx-rem-bar{flex-wrap:wrap;padding:8px 10px 8px 14px;gap:6px;}",
      "  " + RX + ".hcx-rem-text{flex-basis:100%;font-size:15px;}",
      "  " + RX + ".hcx-rem-sep{display:none;}",
      "  " + RX + ".hcx-rem-when{margin-right:auto;}",
      "  " + RX + ".hcx-rem-pop{left:0;right:0;width:auto;}",
      "  " + RX + ".hcx-remtabs{padding:6px 10px 0;}",
      "  " + RX + ".hcx-rembody{padding:12px;}",
      "}",
    ].join("\n");
    var el = document.createElement("style");
    el.id = "hcx-styles";
    el.textContent = css;
    document.head.appendChild(el);
  }

  // ───────────────────────────────────────────── mount / lifecycle
  function getPage() {
    return document.getElementById(PAGE_ID);
  }

  function boot() {
    var page = getPage();
    if (!page) return; // route not active
    injectStyles();
    state.me = getSession();

    // Already rendered into this page? keep it.
    if (page.querySelector("#" + ROOT_ID)) return;
    page.innerHTML = "";

    if (!state.me.email) {
      page.innerHTML =
        '<div style="height:100%;display:flex;align-items:center;justify-content:center;font-family:sans-serif;color:#64748b;padding:24px;text-align:center;">' +
        "<div><h3 style=\"margin:0 0 6px;color:#0f172a;\">Please sign in</h3>" +
        "<p style=\"margin:0;font-size:14px;\">Your session was not found — log in again to use chat.</p></div></div>";
      return;
    }

    // A fresh mount starts without the reminders view / overlay of an earlier one.
    state.remView = null;
    state.remForm = null;

    var root = document.createElement("div");
    root.id = ROOT_ID;
    root.innerHTML = layoutHTML();
    page.appendChild(root);
    state.root = root;

    wireEvents(root);
    initResizer(root);
    // Align the highlighted tab with the persisted state.tab. layoutHTML() always
    // marks "Direct" active, so without this the highlight can disagree with the
    // list content (e.g. showing Channels while "Direct" looks selected).
    syncTabs();
    fitLayout();
    // Re-fit a few times while the shell (top bar) finishes mounting, and on
    // every window resize.
    requestAnimationFrame(fitLayout);
    setTimeout(fitLayout, 150);
    setTimeout(fitLayout, 500);
    if (!state._fitBound) {
      state._fit = function () { fitLayout(); };
      window.addEventListener("resize", state._fit);
      state._fitBound = true;
    }
    loadContacts();
    loadRooms();
    // Keep the sidebar live: poll the room list so messages that arrive in
    // OTHER conversations (or while you're on the list) update the previews,
    // ordering and unread badges without needing a page refresh.
    if (state.roomsPollTimer) clearInterval(state.roomsPollTimer);
    state.roomsPollTimer = setInterval(refreshRooms, 5000);
    // Keep presence (online dots + Online/Offline) live.
    if (state.presenceTimer) clearInterval(state.presenceTimer);
    state.presenceTimer = setInterval(refreshPresence, 20000);
    observeUnmount(page);
    state.booted = true;
  }

  // Silent background refresh of the sidebar room list (does not touch the open
  // conversation's message state).
  // Unread badge on the main HRMS sidebar's "Employee Chat" link.
  function setNavBadge(total) {
    document.querySelectorAll('a.nav-item[href="/employees/chat"]').forEach(function (a) {
      var b = a.querySelector(".hcx-navbadge");
      if (!total) { if (b) b.remove(); return; }
      if (!b) {
        b = document.createElement("span");
        b.className = "hcx-navbadge";
        b.style.cssText = "margin-left:auto;min-width:18px;height:18px;padding:0 5px;border-radius:99px;background:var(--accent,#2f6fe0);color:#fff;font-size:10.5px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;";
        a.appendChild(b);
      }
      var txt = total > 99 ? "99+" : String(total);
      if (b.textContent !== txt) b.textContent = txt;
      b.title = total + " unread chat message" + (total === 1 ? "" : "s");
    });
  }

  function updateNavBadge() {
    if (state.rooms && state.rooms.length && state.root && state.root.isConnected) {
      setNavBadge(state.rooms.reduce(function (n, r) { return isMuted(r.id) ? n : n + (r.unread || 0); }, 0));
      return;
    }
    if (!getSession().email) { setNavBadge(0); return; }
    apiGet("/api/chat/unread").then(function (d) { setNavBadge((d && d.total) || 0); }).catch(function () {});
  }

  function refreshRooms() {
    // A bell click while the chat is open may change the URL with pushState,
    // which fires no popstate and maybe no DOM change: catch ?reminders=1 here.
    checkReminderLink();
    checkProfileLink();
    refreshReminderCount(false);   // at most once a minute
    if (state.tab === "threads") loadThreads();
    if (state.tab === "pins") loadMyPins();
    apiGet("/api/chat/rooms?email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        if (!Array.isArray(list)) return;
        state.rooms = list;
        // The room we're viewing has been read locally — keep its badge clear
        // and re-point activeRoom at the fresh object.
        if (state.activeRoomId != null) {
          var found = state.rooms.find(function (r) {
            return String(r.id) === String(state.activeRoomId);
          });
          if (found) { found.unread = 0; state.activeRoom = found; }
        }
        renderList();
        reportUnread();
      })
      .catch(function () {});
  }

  // Unread total → message sound / pop-up for other conversations (hrms-sounds.js).
  function reportUnread() {
    if (!window.__hrmsAlerts) return;
    window.__hrmsAlerts.chatUnread(state.rooms.reduce(function (n, r) { return isMuted(r.id) ? n : n + (r.unread || 0); }, 0), "chat-page");
  }
  // A message from someone else in the conversation that is open: sound only
  // when the tab is in the background (hrms-sounds.js decides).
  function reportIncoming(m) {
    if (!window.__hrmsAlerts || !m || m.sender_email === state.me.email) return;
    if (state.activeRoomId != null && isMuted(state.activeRoomId)) return;
    window.__hrmsAlerts.chatMessage(m, state.activeRoom);
  }

  // Draggable divider between the chat list and the conversation so each user
  // can size the panels to taste. The width is stored in a CSS variable on the
  // root (so the mobile media query can still force full-width) and remembered
  // in localStorage across sessions.
  var HCX_SIDE_MIN = 240;
  var HCX_SIDE_KEY = "hcx_side_w";

  function clampSideWidth(root, w) {
    var total = root.getBoundingClientRect().width || window.innerWidth;
    var max = Math.min(560, Math.round(total * 0.6));
    return Math.max(HCX_SIDE_MIN, Math.min(max, Math.round(w)));
  }

  function applySideWidth(root, w) {
    root.style.setProperty("--hcx-side-w", w + "px");
  }

  function initResizer(root) {
    var resizer = root.querySelector('[data-role="resizer"]');
    if (!resizer) return;

    // Restore a previously chosen width (clamped to the current viewport).
    var saved = parseInt(localStorage.getItem(HCX_SIDE_KEY) || "", 10);
    if (saved) applySideWidth(root, clampSideWidth(root, saved));

    var dragging = false;

    resizer.addEventListener("pointerdown", function (e) {
      if (window.innerWidth <= 820) return; // single-pane layout on mobile
      dragging = true;
      resizer.classList.add("dragging");
      root.classList.add("hcx-resizing");
      try { resizer.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });

    resizer.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      var rect = root.getBoundingClientRect();
      applySideWidth(root, clampSideWidth(root, e.clientX - rect.left));
    });

    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove("dragging");
      root.classList.remove("hcx-resizing");
      try { resizer.releasePointerCapture(e.pointerId); } catch (_) {}
      var cur = getComputedStyle(root).getPropertyValue("--hcx-side-w");
      var w = parseInt(cur, 10);
      if (w) localStorage.setItem(HCX_SIDE_KEY, String(w));
    }
    resizer.addEventListener("pointerup", endDrag);
    resizer.addEventListener("pointercancel", endDrag);

    // Double-click resets to the default width.
    resizer.addEventListener("dblclick", function () {
      root.style.removeProperty("--hcx-side-w");
      try { localStorage.removeItem(HCX_SIDE_KEY); } catch (_) {}
    });
  }

  // Pin the chat panel to the real content area: below the app top bar and to
  // the right of the nav rail — instead of the raw 100vh the route container
  // is given (which tucks the top of the chat behind the fixed top bar).
  function fitLayout() {
    var page = getPage();
    if (!page || !state.root) return;
    // Full-screen: cover the entire viewport (over the app top bar + nav rail).
    // A very high z-index keeps it above the app's fixed chrome; the in-chat
    // "Back" button is the way out.
    var s = state.root.style;
    s.position = "fixed";
    s.inset = "auto";
    s.top = "0";
    s.left = "0";
    s.right = "0";
    s.bottom = "0";
    s.width = "100vw";
    var vv = window.visualViewport;
    var vh = vv ? (vv.height + "px") : "100dvh";
    s.height = vh;
    s.top = vv ? ((vv.offsetTop || 0) + "px") : "0";
    s.zIndex = "2147483000";
    page.style.height = vh;
    page.style.overflow = "hidden";
    document.documentElement.classList.add("hcx-fullscreen");
    // Lock background scroll while the full-screen chat is up.
    document.body.style.overflow = "hidden";
    if (vv && !state._vvBound) {
      state._vvBound = true;
      vv.addEventListener("resize", syncViewport);
      vv.addEventListener("scroll", syncViewport);
    }
  }

  // Keep the full-screen chat matched to the *visible* viewport so the composer
  // stays above the on-screen keyboard on mobile (visualViewport shrinks when
  // the keyboard opens; 100vh does not).
  function syncViewport() {
    if (!state.root || !document.documentElement.classList.contains("hcx-fullscreen")) return;
    var vv = window.visualViewport;
    if (!vv) return;
    state.root.style.height = vv.height + "px";
    state.root.style.top = (vv.offsetTop || 0) + "px";
    var pg = getPage(); if (pg) pg.style.height = vv.height + "px";
  }

  // Leave the full-screen chat and return to the rest of the app. Restore the
  // chrome we suppressed first, then step back in the SPA history (falling back
  // to the app root if there's nowhere to go back to). The unmount observer
  // handles WebSocket/timer teardown once the route actually changes.
  function exitChat() {
    document.documentElement.classList.remove("hcx-fullscreen");
    document.body.style.overflow = "";
    var page = getPage();
    if (page) { page.style.height = ""; page.style.overflow = ""; }
    try {
      if (window.history && window.history.length > 1) {
        window.history.back();
        // Safety net: if the SPA didn't navigate (still on the chat route after
        // a moment), go to the app root explicitly.
        setTimeout(function () {
          if (getPage()) window.location.assign("/");
        }, 400);
        return;
      }
    } catch (_) {}
    window.location.assign("/");
  }

  // When the route changes the React app removes #hrms-chat-page. Detect that
  // and clean up the WebSocket / timers.
  function observeUnmount(page) {
    var obs = new MutationObserver(function () {
      if (!document.body.contains(page)) {
        teardownWS();
        if (state.listening) stopDictation();
        // Restore the app chrome / background scroll we suppressed for full-screen.
        document.documentElement.classList.remove("hcx-fullscreen");
        document.body.style.overflow = "";
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = null;
        if (state.roomsPollTimer) clearInterval(state.roomsPollTimer);
        state.roomsPollTimer = null;
        if (state.presenceTimer) clearInterval(state.presenceTimer);
        state.presenceTimer = null;
        if (state._fit) {
          window.removeEventListener("resize", state._fit);
          state._fit = null;
          state._fitBound = false;
        }
        state.booted = false;
        obs.disconnect();
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  function navTab(tab, icon, label) {
    return '<button class="hcx-tab" data-tab="' + tab + '" title="' + label + '" aria-label="' + label + '">' +
      '<span class="ic">' + icon + '<span class="dot" data-dot="' + tab + '" style="display:none"></span></span>' +
      '<span class="lb">' + label + "</span></button>";
  }

  function layoutHTML() {
    return (
      '<div class="hcx-side">' +
      '  <div class="hcx-side-top">' +
      '    <div class="hcx-title">' +
      '      <button class="hcx-exitbtn" data-act="exit-chat" aria-label="Exit chat and go back" title="Back">' + ICON.back + "</button>" +
      '      <span class="hcx-logo">' + ICON.chat + "</span>" +
      "      <div><h2>Chat</h2><p>Team messaging</p></div>" +
      '      <button class="hcx-newbtn" data-act="new-menu" title="New chat / channel">' + ICON.plus + "</button>" +
      "    </div>" +
  
      "  </div>" +
      '  <div class="hcx-searchwrap"><div class="hcx-searchbox">' + ICON.search +
      '    <input type="search" placeholder="Search…" data-role="search" autocomplete="off"></div></div>' +
      '  <div class="hcx-filters" data-role="filters"></div>' +
      '  <div class="hcx-list" data-role="list"><div class="hcx-empty">Loading…</div></div>' +
      '  <nav class="hcx-bnav" aria-label="Chat sections">' +
      navTab("pins", ICON.navPin, "My Pins") +
      navTab("direct", ICON.navChat, "Chats") +
      navTab("channels", ICON.navHash, "Channels") +
      navTab("threads", ICON.navThread, "Threads") +
      navTab("people", ICON.navPeople, "People") +
      "  </nav>" +
      "</div>" +
      '<div class="hcx-resizer" data-role="resizer" role="separator" aria-orientation="vertical" aria-label="Drag to resize the chat list" title="Drag to resize"></div>' +
      '<div class="hcx-main" data-role="main">' + welcomeHTML() + "</div>"
    );
  }

  function welcomeHTML() {
    return (
      '<div class="hcx-welcome">' +
      '<div class="ic">' + ICON.chat + "</div>" +
      "<h3>Welcome to Team Chat</h3>" +
      "<p>Select a conversation on the left, or start a new direct message or channel with the + button.</p>" +
      "</div>"
    );
  }

  // ───────────────────────────────────────────── data loads
  function loadContacts() {
    state.loadingContacts = true;
    apiGet("/api/chat/contacts?email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        state.contacts = Array.isArray(list) ? list : [];
        rebuildOnlineMap();
        // Paint the sidebar dots as soon as presence is known — don't wait for
        // a poll or a hover/click to turn them green.
        renderList();
        refreshHeaderPresence();
        // Messages may have rendered before contacts arrived: redraw once so
        // profile-link previews appear (renderMessages keeps the scroll position).
        if (state.messages && state.messages.length) renderMessages();
      })
      .catch(function (e) {
        console.warn("[hcx] contacts load failed", e);
        state.contacts = [];
      })
      .then(function () {
        state.loadingContacts = false;
        state.contactsLoaded = true;
        checkProfileLink();
      });
  }

  // Merge the latest contacts + open-room members into the email→online map.
  // Merge (not replace) so opening a room never drops presence learned from the
  // contacts list, and vice-versa.
  function rebuildOnlineMap() {
    var map = state.onlineByEmail || {};
    (state.contacts || []).forEach(function (c) {
      if (c && c.email) map[String(c.email).toLowerCase()] = !!c.online;
    });
    if (state.activeRoom && state.activeRoom.members) {
      state.activeRoom.members.forEach(function (m) {
        if (m && m.email && typeof m.online === "boolean") {
          map[String(m.email).toLowerCase()] = m.online;
        }
      });
    }
    state.onlineByEmail = map;
  }

  // Periodically refresh presence so the dots + Online/Offline stay live.
  function refreshPresence() {
    apiGet("/api/chat/contacts?email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        if (!Array.isArray(list)) return;
        state.contacts = list;
        rebuildOnlineMap();
        renderList();
        refreshHeaderPresence();
        // Refresh message avatars' dots too.
        if (state.messages && state.messages.length) renderMessages();
      })
      .catch(function () {});
  }

  // Update just the header avatar dot + Online/Offline sub-line for a 1:1 chat.
  function refreshHeaderPresence() {
    var room = state.activeRoom;
    if (!room || room.is_group || !state.root) return;
    var hm = state.root.querySelector(".hcx-head .hcx-hm");
    if (hm) hm.textContent = directSubline(room);
    var dot = state.root.querySelector(".hcx-head .hcx-av .hcx-dot");
    if (dot && room.other_email) {
      var on = isOnline(room.other_email), s = statusOf(room.other_email);
      dot.className = "hcx-dot " + (on ? "on" : "off");
      dot.title = s.label;
      dot.style.background = s.color;
    }
  }

  function loadRooms() {
    state.loadingRooms = true;
    apiGet("/api/chat/rooms?email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        state.rooms = Array.isArray(list) ? list : [];
      })
      .catch(function (e) {
        console.warn("[hcx] rooms load failed", e);
        state.rooms = [];
      })
      .then(function () {
        state.loadingRooms = false;
        renderList();
        applyDeepLink();
        updateNavBadge();
        refreshReminderCount(true);
      });
  }

  function roomsForTab() {
    var wantGroup = state.tab === "channels";
    var q = state.search.toLowerCase().trim();
    return state.rooms.filter(function (r) {
      if (!!r.is_group !== wantGroup) return false;
      if (state.unreadOnly && !(r.unread > 0)) return false;
      if (!q) return true;
      var name = (r.display_name || r.name || "").toLowerCase();
      var members = (r.member_emails || []).join(" ").toLowerCase();
      return name.indexOf(q) !== -1 || members.indexOf(q) !== -1;
    });
  }

  function renderFilters() {
    var bar = state.root && state.root.querySelector('[data-role="filters"]');
    if (!bar) return;
    if (state.tab === "direct" || state.tab === "channels") {
      bar.style.display = "";
      bar.innerHTML =
        '<button class="hcx-chip' + (state.unreadOnly ? "" : " on") + '" data-act="flt-all">All</button>' +
        '<button class="hcx-chip' + (state.unreadOnly ? " on" : "") + '" data-act="flt-unread">Unread</button>' +
        (state.tab === "channels" ? '<button class="hcx-chip ghost" data-act="browse-channels" title="Find public channels to join">Browse</button>' : "");
    } else {
      bar.style.display = "none";
      bar.innerHTML = "";
    }
  }

  function renderThreadsList(list) {
    var q = state.search.toLowerCase().trim();
    var items = state.threads.filter(function (th) {
      if (!q) return true;
      return ((th.room_label || "") + " " + (th.parent.text || "") + " " + (th.parent.sender_name || "")).toLowerCase().indexOf(q) !== -1;
    });
    if (!state.threadsLoaded) { list.innerHTML = '<div class="hcx-empty">Loading…</div>'; return; }
    if (!items.length) {
      list.innerHTML = '<div class="hcx-empty">No threads yet.<small>Reply to a message to start one.</small></div>';
      return;
    }
    list.innerHTML = items.map(function (th) {
      var who = th.parent.sender_email === state.me.email ? "You" : (th.parent.sender_name || th.parent.sender_email);
      return '<div class="hcx-trow" data-act="thread-row" data-room-id="' + esc(th.room_id) + '" data-mid="' + esc(th.parent.id) + '">' +
        '<div class="room">' + esc(th.room_label) + "</div>" +
        '<div class="txt"><b>' + esc(who) + ":</b> " + esc(th.parent.is_deleted ? "(deleted message)" : th.parent.text) + "</div>" +
        '<div class="meta">' + th.reply_count + (th.reply_count === 1 ? " reply" : " replies") +
        " · last by " + esc(th.last_reply_sender) + " · " + esc(relTime(th.last_reply_at)) + "</div></div>";
    }).join("");
  }

  function renderPeopleList(list) {
    var q = state.search.toLowerCase().trim();
    var people = state.contacts.filter(function (c) {
      if (!q) return true;
      return [c.name, c.email, c.department, c.designation].join(" ").toLowerCase().indexOf(q) !== -1;
    });
    if (!people.length) { list.innerHTML = '<div class="hcx-empty">' + (state.loadingContacts ? "Loading…" : "No people found.") + "</div>"; return; }
    list.innerHTML = people.map(function (c) {
      return '<div class="hcx-row" data-act="people-dm" data-email="' + esc(c.email) + '">' +
        avatarHTML(c.name, c.email, c.profilePic, "", c.email) +
        '<div class="hcx-mid"><div class="hcx-rn">' + esc(c.name) + '</div><div class="hcx-rl">' +
        esc([c.designation, c.department].filter(Boolean).join(" · ") || c.email) + "</div></div>" +
        '<div class="hcx-right"><button class="hcx-dmbtn" data-act="people-dm" data-email="' + esc(c.email) + '">Message</button></div></div>';
    }).join("");
  }

  function loadThreads() {
    return apiGet("/api/chat/threads")
      .then(function (list) { state.threads = Array.isArray(list) ? list : []; })
      .catch(function () { state.threads = []; })
      .then(function () { state.threadsLoaded = true; if (state.tab === "threads") renderList(); });
  }

  function renderNavDots() {
    if (!state.root) return;
    var counts = { direct: 0, channels: 0 };
    (state.rooms || []).forEach(function (r) {
      if (r.unread > 0) counts[r.is_group ? "channels" : "direct"] += r.unread;
    });
    Object.keys(counts).forEach(function (k) {
      var dot = state.root.querySelector('[data-dot="' + k + '"]');
      if (!dot) return;
      var n = counts[k];
      dot.style.display = n ? "" : "none";
      dot.textContent = n > 9 ? "9+" : (n ? String(n) : "");
      var tab = dot.closest(".hcx-tab");
      if (tab) tab.title = (k === "direct" ? "Chats" : "Channels") + (n ? " — " + n + " unread" : "");
    });
  }

  function renderPinsList(list) {
    var q = state.search.toLowerCase().trim();
    if (!state.myPinsLoaded) { list.innerHTML = '<div class="hcx-empty">Loading…</div>'; return; }
    var items = (state.myPins || []).filter(function (x) {
      return !q || ((x.room_label || "") + " " + (x.text || "") + " " + (x.sender_name || "")).toLowerCase().indexOf(q) !== -1;
    });
    if (!items.length) {
      list.innerHTML = '<div class="hcx-empty">No pins yet.<small>Hover a message and use the pin to keep it here for 30 days.</small></div>';
      return;
    }
    list.innerHTML = items.map(function (x) {
      var who = x.sender_email === state.me.email ? "You" : (x.sender_name || x.sender_email);
      return '<div class="hcx-trow" data-act="pin-row" data-room-id="' + esc(x.room_id) + '" data-mid="' + esc(x.id) + '">' +
        '<div class="room">' + esc(x.room_label) + "</div>" +
        '<div class="txt"><b>' + esc(who) + ":</b> " + esc(x.text) + "</div>" +
        '<div class="meta">Pinned ' + esc(relTime(x.pinned_at || x.created_at)) + "</div></div>";
    }).join("");
  }

  function loadMyPins() {
    return apiGet("/api/chat/pins")
      .then(function (list) { state.myPins = Array.isArray(list) ? list : []; })
      .catch(function () { state.myPins = []; })
      .then(function () { state.myPinsLoaded = true; if (state.tab === "pins") renderList(); });
  }

  function renderList() {
    if (!state.root) return;
    var list = state.root.querySelector('[data-role="list"]');
    if (!list) return;
    renderFilters();
    renderNavDots();
    if (state.tab === "pins") return renderPinsList(list);
    if (state.tab === "threads") return renderThreadsList(list);
    if (state.tab === "people") return renderPeopleList(list);
    var rooms = roomsForTab();
    rooms = sortPinned(rooms);
    // Fixed "⏰ Reminders" entry at the top of the Chats list.
    var remEntry = state.tab === "direct" ? reminderEntryHTML() : "";

    if (!rooms.length) {
      var msg =
        state.unreadOnly
          ? "You're all caught up.<small>No unread conversations.</small>"
          : state.tab === "channels"
          ? "No channels yet.<small>Create one with the + button, or Browse public channels.</small>"
          : "No direct chats yet.<small>Start one with the + button.</small>";
      list.innerHTML = remEntry + '<div class="hcx-empty">' + msg + "</div>";
      return;
    }

    list.innerHTML = remEntry + rooms
      .map(function (r) {
        var isCh = !!r.is_group;
        var name = r.display_name || r.name || "Chat";
        var av = isCh
          ? '<span class="hcx-av ch">' + ICON.hash + "</span>"
          : avatarHTML(name, r.other_email || name, memberPic(r, r.other_email), "", r.other_email);
        var last = r.last_message
          ? (r.last_sender && r.last_sender === state.me.email ? "You: " : "") + r.last_message
          : isCh
          ? (r.member_emails || []).length + " members"
          : "Say hello 👋";
        var time = r.last_time ? relTime(r.last_time) : "";
        var badge = r.unread > 0 ? '<span class="hcx-badge">' + r.unread + "</span>" : "";
        return (
          '<div class="hcx-row' + (r.id === state.activeRoomId ? " on" : "") + '" data-room="' + r.id + '">' +
          av +
          '<div class="hcx-mid"><div class="hcx-rn">' + esc(name) + '</div><div class="hcx-rl">' + esc(last) + "</div></div>" +
          '<div class="hcx-right"><span class="hcx-rt">' + convIcons(r) + esc(time) + "</span>" + badge + "</div>" +
          "</div>"
        );
      })
      .join("");
  }

  function memberPic(room, email) {
    var m = (room.members || []).find(function (x) { return x.email === email; });
    return m ? m.profilePic : "";
  }

  // ───────────────────────────────────────────── open room
  function openRoom(roomId) {
    var room = state.rooms.find(function (r) { return String(r.id) === String(roomId); });
    if (!room) return;
    state.remView = null;   // opening a chat leaves the ⏰ Reminders view
    state.activeRoomId = room.id;
    state.activeRoom = room;
    room.unread = 0;
    state.messages = [];
    state.meetings = [];
    state.knownIds = {};
    state.pending = [];
    state.editingId = null;
    state.msgSearch = { q: "", matches: [], idx: -1 };
    state.showCount = MSG_WINDOW;
    state.forceBottom = true;
    state.replyingTo = null;
    state.pendingFile = null; // drop any staged attachment when switching rooms
    state.toolsOpen = false;
    closeCamera();
    if (state.listening) stopDictation();

    // Keep the active tab consistent with the room being opened (but leave the
    // Threads / People views where they are).
    if (state.tab === "direct" || state.tab === "channels") state.tab = room.is_group ? "channels" : "direct";
    // (Threads / People / My Pins stay where they are.)
    rebuildOnlineMap();

    renderConversation(room);
    syncTabs();
    if (state.root) state.root.classList.add("show-convo");

    // Show what we already have for this room straight away (from an earlier
    // visit or a hover prefetch); loadMessages() then refreshes it. Only
    // server-confirmed messages are reused — an optimistic one from a previous
    // visit is either in the fresh list by now or failed.
    var cached = state.msgCache[room.id];
    if (cached && cached.length) {
      state.messages = cached.filter(function (m) { return m.id != null; });
      state.messages.forEach(function (m) { state.knownIds["id_" + m.id] = true; });
      renderMessages();
    }
    loadMessages(room.id);
    loadMeetings(room.id);
    connectWS(room.id);
  }

  function renderConversation(room) {
    var main = state.root.querySelector('[data-role="main"]');
    if (!main) return;
    var isCh = !!room.is_group;
    var name = room.display_name || room.name || "Chat";
    var sub = isCh
      ? (room.member_emails || []).length + " members"
      : directSubline(room);
    var av = isCh
      ? '<span class="hcx-av lg ch">' + ICON.hash + "</span>"
      : avatarHTML(name, room.other_email || name, memberPic(room, room.other_email), "lg", room.other_email,
          profileAttrs(room.other_email, name));
    // Person chat: the name opens the contact card too.
    var nameAttrs = isCh ? "" : profileAttrs(room.other_email, name);

    var membersBtn = isCh
      ? '<button class="hcx-hicon" data-act="members" title="Members">' + ICON.people + "</button>"
      : "";

    main.innerHTML =
      '<div class="hcx-head">' +
      '  <button class="hcx-iconbtn back" data-act="back" title="Back">' + ICON.back + "</button>" +
      av +
      '  <div class="hcx-hinfo"><div class="hcx-hn"' + nameAttrs + ">" + esc(name) + '</div><div class="hcx-hm">' + esc(sub) + "</div></div>" +
      '  <button class="hcx-hicon" data-act="search-toggle" title="Search in conversation">' + ICON.search + "</button>" +
      membersBtn +
      '  <button class="hcx-hbtn primary" data-act="meet-now" title="Start a video meeting now and invite everyone in this conversation">' + ICON.video + " Meet now</button>" +
      '  <button class="hcx-hbtn" data-act="schedule">' + ICON.calendar + " Schedule meeting</button>" +
      '  <div class="hcx-menuwrap"><button class="hcx-hicon" data-act="room-menu" title="More">' + ICON.dots + "</button>" +
      '    <div class="hcx-menu" data-role="room-menu" style="display:none"></div></div>' +
      "</div>" +
      '<div class="hcx-pins" data-role="pins" style="display:none"></div>' +
      '<div class="hcx-searchbar" data-role="searchbar" style="display:none">' +
      '  <span class="si">' + ICON.search + "</span>" +
      '  <input type="search" data-role="msg-search" placeholder="Search messages…" autocomplete="off">' +
      '  <span class="hcx-search-count" data-role="search-count"></span>' +
      '  <button class="hcx-search-nav" data-act="search-prev" title="Previous">↑</button>' +
      '  <button class="hcx-search-nav" data-act="search-next" title="Next">↓</button>' +
      '  <button class="hcx-search-nav" data-act="search-close" title="Close">' + ICON.close + "</button>" +
      "</div>" +
      '<div class="hcx-mtg-strip" data-role="mtgs" style="display:none"></div>' +
      '<div class="hcx-area" data-role="area"><div class="hcx-empty">Loading messages…</div></div>' +
      '<div class="hcx-replybar" data-role="replybar" style="display:none"></div>' +
      '<div class="hcx-inbar">' +
      '  <div data-role="attwrap"></div>' +
      '  <div class="hcx-inwrap">' +
      '  <input type="file" data-role="file" accept="*/*" style="display:none">' +
      // Composer order is fixed: [ ^ tools ] [ 🎤 mic ] [ input ] [ ➤ send ].
      '  <div class="hcx-toolswrap">' +
      '    <button class="hcx-attachbtn" data-act="tools" data-role="tools-btn" aria-label="Chat tools" aria-haspopup="menu" aria-expanded="false" title="More tools">' + ICON.caretUp + "</button>" +
      '    <div class="hcx-toolsmenu" data-role="tools-menu" role="menu" style="display:none">' +
      '      <button class="hcx-tbtn" data-act="tool-file" role="menuitem" aria-label="Attach a file">' + ICON.paperclip + "<span>File</span></button>" +
      '      <button class="hcx-tbtn" data-act="tool-camera" role="menuitem" aria-label="Take a photo">' + ICON.camera + "<span>Camera</span></button>" +
      '      <button class="hcx-tbtn" data-act="tool-translate" role="menuitem" aria-label="Translate message">' + ICON.globe + "<span>Translate</span></button>" +
      '      <button class="hcx-tbtn" data-act="tool-emoji" role="menuitem" aria-label="Insert emoji">' + ICON.smile + "<span>Emoji</span></button>" +
      "    </div>" +
      "  </div>" +
      '  <button class="hcx-attachbtn" data-act="mic" data-role="mic" aria-label="Speech to text" title="Dictate (speech to text)">' + ICON.mic + "</button>" +
      '  <textarea data-role="input" rows="1" aria-label="Message input" placeholder="Type a message…"></textarea>' +
      '  <button class="hcx-sendbtn" data-act="send" aria-label="Send message">' + ICON.send + "</button>" +
      "</div></div>";

    var input = main.querySelector('[data-role="input"]');
    if (input) input.focus();
  }

  function memberInfo(room, email) {
    var m = (room.members || []).find(function (x) { return x.email === email; });
    if (!m) return email || "";
    var bits = [];
    if (m.designation) bits.push(m.designation);
    if (m.department) bits.push(m.department);
    return bits.length ? bits.join(" · ") : m.email;
  }

  // 1:1 header sub-line: contact info + live Online/Offline (from check-in).
  function directSubline(room) {
    var base = memberInfo(room, room.other_email);
    var status = statusOf(room.other_email).label;
    return base ? base + " · " + status : status;
  }

  // ───────────────────────────────────────────── messages
  // Warm the cache for a room the pointer/finger is on, so the click that
  // usually follows opens it instantly. `peek=1` tells the server not to mark
  // the room read — hovering is not reading. At most once per room per 15s.
  function prefetchRoom(roomId) {
    if (!roomId || String(roomId) === String(state.activeRoomId) || !state.me.email) return;
    var now = new Date().getTime();
    if (state.prefetchAt[roomId] && now - state.prefetchAt[roomId] < 15000) return;
    state.prefetchAt[roomId] = now;
    apiGet("/api/chat/messages/" + roomId + "?peek=1&email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        if (!Array.isArray(list) || String(state.activeRoomId) === String(roomId)) return;
        list.forEach(stampMsg);
        state.msgCache[roomId] = list;
      })
      .catch(function (e) { delete state.prefetchAt[roomId]; roomGone(roomId, e); });
  }

  function loadMessages(roomId) {
    apiGet("/api/chat/messages/" + roomId + "?email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        if (String(state.activeRoomId) !== String(roomId)) return;
        state.messages = Array.isArray(list) ? list : [];
        state.msgCache[roomId] = state.messages;  // same array: later pushes land in the cache too
        state.knownIds = {};
        state.messages.forEach(function (m) {
          stampMsg(m);
          if (m.id != null) state.knownIds["id_" + m.id] = true;
        });
        renderMessages();
        startPolling(roomId);
        var po = state.pendingOpen;
        if (po && String(po.room) === String(roomId)) {
          state.pendingOpen = null;
          if (po.thread) openThread(po.thread);
          else if (po.msg) jumpToMessage(po.msg);
        }
      })
      .catch(function (e) {
        if (roomGone(roomId, e)) return;
        console.warn("[hcx] messages load failed", e);
        var area = areaEl();
        if (area) area.innerHTML = '<div class="hcx-empty">Could not load messages.</div>';
      });
  }

  function areaEl() {
    return state.root ? state.root.querySelector('[data-role="area"]') : null;
  }

  function renderMessages() {
    var area = areaEl();
    if (!area) return;
    // Preserve in-progress edit text across background re-renders (polling/WS).
    var editVal = null;
    if (state.editingId != null) {
      var ta0 = area.querySelector('[data-role="edit-input"]');
      if (ta0) editVal = ta0.value;
    }
    if (!state.messages.length) {
      area.innerHTML = '<div class="hcx-empty" style="margin:auto">No messages yet. Say hello! 👋</div>';
      return;
    }
    // Where the reader is, so a background re-render (poll / socket / read
    // receipts) doesn't yank someone reading older messages to the bottom.
    var prevTop = area.scrollTop;
    var wasAtBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 120;
    // Only the newest `showCount` messages go into the DOM. Rendering a whole
    // history rebuilt thousands of nodes (≈15 per message) on every open, fetch
    // and poll — about a third of a second for 400 messages on a desktop and
    // far more on a phone. Older ones are a click away, and search / jump-to
    // widen the window themselves (ensureRendered).
    var start = Math.max(0, state.messages.length - state.showCount);
    var html = start > 0
      ? '<button type="button" class="hcx-more" data-act="show-earlier">Show earlier messages (' + start + ")</button>"
      : "";
    var curDay = null;
    var prevSender = null;
    var isCh = state.activeRoom && !!state.activeRoom.is_group;
    state.messages.slice(start).forEach(function (m) {
      var d = dayLabelOf(msgDate(m));
      if (d !== curDay) {
        curDay = d;
        html += '<div class="hcx-sep"><span class="l"></span><span class="t">' + esc(d) + '</span><span class="l"></span></div>';
        prevSender = null;
      }
      html += messageHTML(m, isCh, prevSender === m.sender_email);
      prevSender = m.sender_email;
    });
    area.innerHTML = html;
    if (state.editingId != null && editVal != null) {
      var ta1 = area.querySelector('[data-role="edit-input"]');
      if (ta1) { ta1.value = editVal; ta1.focus(); }
    }
    reapplySearchHighlights();
    renderPins();
    if (state.keepScroll) {
      state.keepScroll = false;          // the caller positions the view itself
    } else if (state.forceBottom || wasAtBottom) {
      state.forceBottom = false;
      scrollBottom();                    // following the conversation: stay pinned
    } else {
      area.scrollTop = prevTop;          // reading history: stay where you are
    }
  }

  // Widen the rendered window so message `id` is in the DOM. Returns true when
  // it had to re-render (the caller then looks the row up again).
  function ensureRendered(id) {
    var idx = state.messages.findIndex(function (x) { return String(x.id) === String(id); });
    var start = Math.max(0, state.messages.length - state.showCount);
    if (idx === -1 || idx >= start) return false;
    state.showCount = state.messages.length - idx + 20;
    state.keepScroll = true;
    renderMessages();
    return true;
  }

  // "Show earlier messages": add a page above, keeping the view where it was.
  function showEarlier() {
    var area = areaEl();
    var fromBottom = area ? area.scrollHeight - area.scrollTop : 0;
    state.showCount += MSG_PAGE;
    state.keepScroll = true;
    renderMessages();
    if (area) area.scrollTop = area.scrollHeight - fromBottom;
  }

  function reapplySearchHighlights() {
    var s = state.msgSearch;
    if (!s || !s.q || !s.matches || !s.matches.length) return;
    s.matches.forEach(function (id, i) {
      var row = state.root.querySelector('.hcx-msg[data-mid="' + id + '"]');
      if (row) {
        row.classList.add("match");
        if (i === s.idx) row.classList.add("match-current");
      }
    });
  }

  function attachmentHTML(m) {
    var url = m.attachment_url;
    if (!url) return "";
    var type = m.attachment_type || "";
    var name = m.attachment_name || "file";
    if (type.indexOf("image/") === 0) {
      return '<img class="hcx-att-img" src="' + esc(url) + '" alt="' + esc(name) +
        '" data-act="lightbox" data-src="' + esc(url) + '">';
    }
    if (type.indexOf("video/") === 0) {
      return '<video class="hcx-att-video" src="' + esc(url) + '" controls preload="metadata"></video>';
    }
    if (type.indexOf("audio/") === 0) {
      return '<audio class="hcx-att-audio" src="' + esc(url) + '" controls preload="metadata"></audio>';
    }
    return (
      '<a class="hcx-att-file" href="' + esc(url) + '" target="_blank" rel="noopener" download="' + esc(name) + '">' +
      '<span class="fi">' + ICON.file + "</span>" +
      '<span class="fn">' + esc(name) + "</span>" +
      '<span class="dl">' + ICON.download + "</span></a>"
    );
  }

  function messageHTML(m, isCh, consecutive) {
    var sent = m.sender_email === state.me.email;
    var name = m.sender_name || (m.sender_email || "").split("@")[0];
    var pAttrs = sent ? "" : profileAttrs(m.sender_email, name);   // avatar + name open the contact card
    var av = sent ? "" : avatarHTML(name, m.sender_email, "", "sm", m.sender_email, pAttrs);
    var senderLabel = !sent && isCh && !consecutive ? '<div class="hcx-sender"' + pAttrs + ">" + esc(name) + "</div>" : "";
    var rowAttr = (m.id != null ? ' data-mid="' + m.id + '"' : "");

    // Deleted placeholder
    if (m.is_deleted) {
      return (
        '<div class="hcx-msg ' + (sent ? "sent" : "recv") + '"' + rowAttr + ">" + av +
        '<div class="hcx-bubble deleted">' + senderLabel + "This message was deleted" +
        '<div class="hcx-meta"><span class="tm">' + esc(fmtTimeOf(msgDate(m))) + "</span></div></div></div>"
      );
    }

    // Inline edit mode
    if (sent && state.editingId != null && String(state.editingId) === String(m.id)) {
      return (
        '<div class="hcx-msg sent"' + rowAttr + ">" +
        '<div class="hcx-bubble"><div class="hcx-editwrap">' +
        '<textarea data-role="edit-input">' + esc(m.message) + "</textarea>" +
        '<div class="hcx-editrow">' +
        '<button data-act="edit-cancel">Cancel</button>' +
        '<button class="primary" data-act="edit-save">Save</button>' +
        "</div></div></div></div>"
      );
    }

    var tick = "";
    if (sent) {
      // Delivered → a single check. Seen → a Teams-style "eye" + "Seen".
      // In a channel, `m.seen` is true ONLY once every other member has read
      // it; in a 1:1, once the other person has. (Computed server-side.)
      tick = m.seen
        ? '<span class="hcx-seen" title="Seen by everyone">' + ICON.eye + "<span class='hcx-seen-t'>Seen</span></span>"
        : '<span class="hcx-tick">' + ICON.check1 + "</span>";
    }
    var editedLabel = m.edited ? '<span class="hcx-edited">edited</span>' : "";
    var pinnedTag = isActivePin(m) ? '<span class="hcx-pinnedtag" title="Pinned">' + ICON.pinFill + "</span>" : "";

    // Quote block for a reply.
    var quote = "";
    if (m.reply_to_id) {
      quote =
        '<div class="hcx-quote" data-act="jump" data-mid="' + esc(m.reply_to_id) + '">' +
        '<div class="qn">' + esc(m.reply_to_sender || "") + "</div>" +
        '<div class="qt">' + esc(m.reply_to_text || "") + "</div></div>";
    }

    var body = quote + attachmentHTML(m) + (m.message ? highlightMentions(linkify(m.message)) + profilePreviewsHTML(m.message) : "");
    body += reactionsHTML(m);
    if (m.reply_count > 0 && m.id != null) {
      body += '<div><button class="hcx-threadlink" data-act="thread-open" data-mid="' + esc(m.id) + '">' +
        "💬 " + m.reply_count + (m.reply_count === 1 ? " reply" : " replies") + "</button></div>";
    }

    // Hover actions: reply always; pin/unpin per ownership; edit/delete for own within window.
    var active = isActivePin(m);
    var btns = '<button class="hcx-actbtn" data-act="react-open" title="Add reaction" aria-label="Add reaction">' + ICON.smile + "</button>" +
      '<button class="hcx-actbtn" data-act="msg-reply" title="Reply" aria-label="Reply">' + ICON.reply + "</button>";
    if (!active) {
      // Not pinned → anyone can pin.
      btns += '<button class="hcx-actbtn" data-act="msg-pin" title="Pin" aria-label="Pin message">' + ICON.pin + "</button>";
    } else if (canUnpin(m)) {
      // Pinned by me → I can unpin.
      btns += '<button class="hcx-actbtn" data-act="msg-pin" title="Unpin" aria-label="Unpin message">' + ICON.pinFill + "</button>";
    }
    // Pinned by someone else → no pin/unpin button (the pinned tag still shows).
    if (sent && withinEditWindow(m)) {
      if (m.message) btns += '<button class="hcx-actbtn" data-act="msg-edit" title="Edit">' + ICON.edit + "</button>";
      btns += '<button class="hcx-actbtn danger" data-act="msg-delete" title="Delete">' + ICON.trash + "</button>";
    }
    var actions = (m.id != null) ? '<div class="hcx-actions">' + btns + "</div>" : "";

    return (
      '<div class="hcx-msg ' + (sent ? "sent" : "recv") + (consecutive ? " cons" : "") + '"' + rowAttr + ">" +
      av +
      '<div class="hcx-bubble">' + senderLabel + body +
      '<div class="hcx-meta">' + pinnedTag + editedLabel + starBtnHTML(m) + '<span class="tm">' + esc(fmtTimeOf(msgDate(m))) + "</span>" + tick + "</div>" +
      "</div>" + actions + "</div>"
    );
  }

  // ───────────────────────────────────────────── reactions / mentions / threads
  var QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];

  function reactionsHTML(m) {
    var rs = m.reactions || [];
    if (!rs.length || m.is_deleted) return "";
    return '<div class="hcx-reacts">' + rs.map(function (g) {
      var mine = (g.emails || []).indexOf(state.me.email) !== -1;
      var who = (g.names || []).slice(0, 10).join(", ");
      return '<button class="hcx-react' + (mine ? " mine" : "") + '" data-act="react-toggle" data-emoji="' + esc(g.emoji) +
        '" title="' + esc(who) + '">' + esc(g.emoji) + " " + g.count + "</button>";
    }).join("") + "</div>";
  }

  function closeReactPop() {
    var old = state.root && state.root.querySelector(".hcx-reactpop");
    if (old) old.remove();
  }

  function openReactPop(btn, mid) {
    closeReactPop();
    var area = areaEl();
    if (!area) return;
    var pop = document.createElement("div");
    pop.className = "hcx-reactpop";
    pop.innerHTML = QUICK_REACTIONS.map(function (em) {
      return '<button type="button" data-act="react-pick" data-mid="' + esc(mid) + '" data-emoji="' + esc(em) + '" aria-label="React ' + esc(em) + '">' + em + "</button>";
    }).join("");
    state.root.appendChild(pop);
    var r = btn.getBoundingClientRect(), base = state.root.getBoundingClientRect();
    var top = r.top - base.top - pop.offsetHeight - 6;
    if (top < 4) top = r.bottom - base.top + 6;
    pop.style.top = top + "px";
    pop.style.left = Math.max(4, Math.min(r.left - base.left - pop.offsetWidth / 2, base.width - pop.offsetWidth - 4)) + "px";
  }

  function toggleReaction(mid, emoji) {
    var m = findMsgById(mid);
    if (!m || !emoji) return;
    // Optimistic update, then the server's summary wins.
    var rs = (m.reactions || []).map(function (g) { return Object.assign({}, g, { emails: (g.emails || []).slice(), names: (g.names || []).slice() }); });
    var g = rs.find(function (x) { return x.emoji === emoji; });
    var me = state.me.email;
    if (g && g.emails.indexOf(me) !== -1) {
      var at = g.emails.indexOf(me);
      g.emails.splice(at, 1); g.names.splice(at, 1); g.count -= 1;
      if (g.count <= 0) rs.splice(rs.indexOf(g), 1);
    } else if (g) { g.emails.push(me); g.names.push("You"); g.count += 1; }
    else rs.push({ emoji: emoji, count: 1, emails: [me], names: ["You"] });
    m.reactions = rs;
    state.keepScroll = true;
    renderMessages();
    apiPost("/api/chat/message/" + mid + "/react", { emoji: emoji })
      .then(function (res) { applyReactions(mid, res.reactions || []); })
      .catch(function (e) { console.warn("[hcx] reaction failed", e); });
  }

  // ── starred messages (private to me; one category per message)
  // The only source of star colours and labels. Keys match the backend
  // (api/chat_extras.STAR_CATEGORIES).
  var STAR_CATS = [
    { key: "important", label: "Important", color: "#ef4444" },
    { key: "todo", label: "To-do", color: "#22c55e" },
    { key: "note", label: "Note", color: "#f59e0b" },
    { key: "manager", label: "Manager", color: "#06b6d4" },
    { key: "followup", label: "Follow-up", color: "#3b4fd8" }
  ];

  function starCat(key) {
    for (var i = 0; i < STAR_CATS.length; i++) if (STAR_CATS[i].key === key) return STAR_CATS[i];
    return null;
  }

  // The star button inside the bubble, just left of the time. Outline (shown
  // on hover) when not starred; filled in the category colour when starred.
  function starBtnHTML(m) {
    if (!m || m.id == null || m.is_deleted) return "";
    var c = starCat(m.star);
    if (!c) {
      return '<button type="button" class="hcx-starbtn" data-act="star-open" aria-label="Star message" title="Star">' + ICON.star + "</button>";
    }
    return '<button type="button" class="hcx-starbtn on" data-act="star-open" aria-label="Star message" title="Starred: ' +
      esc(c.label) + '" style="color:' + c.color + '">' + ICON.starFill + "</button>";
  }

  function closeStarPop() {
    var old = state.root && state.root.querySelector(".hcx-starpop");
    if (old) old.remove();
  }

  // Same placement as openReactPop(): above the button, or below if no room.
  function openStarPop(btn, mid) {
    closeStarPop();
    var m = findMsgById(mid);
    if (!m || !state.root) return;
    var cur = starCat(m.star) ? m.star : null;
    var pop = document.createElement("div");
    pop.className = "hcx-starpop";
    pop.setAttribute("role", "group");
    pop.setAttribute("aria-label", "Star category");
    pop.innerHTML = '<div class="row">' + STAR_CATS.map(function (c) {
      var on = c.key === cur;
      return '<button type="button" data-act="star-pick" data-mid="' + esc(mid) + '" data-cat="' + c.key + '"' +
        (on ? ' class="on"' : "") + ' aria-pressed="' + (on ? "true" : "false") + '">' +
        '<span style="color:' + c.color + '">' + ICON.star + "</span>" + esc(c.label) + "</button>";
    }).join("") + "</div>" +
      (cur ? '<button type="button" class="rm" data-act="star-pick" data-mid="' + esc(mid) + '" data-cat="">Remove star</button>' : "");
    state.root.appendChild(pop);
    var r = btn.getBoundingClientRect(), base = state.root.getBoundingClientRect();
    var top = r.top - base.top - pop.offsetHeight - 6;
    if (top < 4) top = r.bottom - base.top + 6;
    pop.style.top = top + "px";
    pop.style.left = Math.max(4, Math.min(r.left - base.left - pop.offsetWidth / 2, base.width - pop.offsetWidth - 4)) + "px";
  }

  // Save a star (category key) or remove it (null). Like toggleReaction():
  // update the screen first, then tell the server; put the old value back if
  // the server says no. Works for messages outside the open chat too (popup).
  function setStar(mid, cat) {
    cat = starCat(cat) ? cat : null;
    var m = findMsgById(mid);
    var old = m ? (m.star || null) : null;
    if (m) { m.star = cat; state.keepScroll = true; renderMessages(); }
    var url = "/api/chat/message/" + encodeURIComponent(mid) + "/star";
    var call = cat ? apiPost(url, { category: cat }) : apiFetch("DELETE", url);
    return call.catch(function (e) {
      console.warn("[hcx] star failed", e);
      var m2 = findMsgById(mid);
      if (m2) { m2.star = old; state.keepScroll = true; renderMessages(); }
      toast("Couldn't update the star");
      throw e;
    });
  }

  // ── Starred Messages popup (⋯ menu → Starred Messages)
  function openStarred() {
    var room = state.activeRoom;
    state.starView = { cat: "", scope: room ? "room" : "all", roomId: room ? room.id : null, q: "", items: [], loading: true, error: false, seq: 0, timer: null };
    var tabs = [{ key: "", label: "All" }].concat(STAR_CATS).map(function (c) {
      return '<button type="button" class="hcx-chip' + (c.key ? "" : " on") + '" data-act="star-tab" data-cat="' + c.key + '">' +
        (c.color ? '<span style="color:' + c.color + ';display:inline-flex">' + ICON.starFill + "</span>" : "") + esc(c.label) + "</button>";
    }).join("");
    var scope = room
      ? '<button type="button" class="hcx-chip on" data-act="star-scope" data-scope="room">This chat</button>' +
        '<button type="button" class="hcx-chip" data-act="star-scope" data-scope="all">All chats</button>'
      : "";
    var bg = openModal(
      '<div class="hcx-modal-h"><h3>Starred Messages</h3><button class="hcx-modal-x" data-act="modal-close" aria-label="Close">' + ICON.close + "</button></div>" +
      '<div class="hcx-startabs" data-role="star-tabs">' + tabs + "</div>" +
      '<div class="hcx-startools"><input class="hcx-input" data-role="star-search" type="search" placeholder="Search in starred messages" aria-label="Search in starred messages">' +
      '<span data-role="star-scopes">' + scope + "</span></div>" +
      '<div class="hcx-modal-b" data-role="star-list"></div>');
    var box = bg.querySelector(".hcx-modal");
    if (box) box.classList.add("hcx-starmodal");
    loadStarred();
  }

  function starListEl() { return state.root && state.root.querySelector('[data-role="star-list"]'); }

  function loadStarred() {
    var sv = state.starView;
    if (!sv) return;
    var seq = ++sv.seq;
    sv.loading = true; sv.error = false;
    renderStarred();
    var qs = [];
    if (sv.scope === "room" && sv.roomId != null) qs.push("room_id=" + encodeURIComponent(sv.roomId));
    if (sv.cat) qs.push("category=" + encodeURIComponent(sv.cat));
    if (sv.q) qs.push("q=" + encodeURIComponent(sv.q));
    apiGet("/api/chat/stars" + (qs.length ? "?" + qs.join("&") : ""))
      .then(function (list) {
        if (state.starView !== sv || seq !== sv.seq) return;   // a newer search took over
        sv.items = (Array.isArray(list) ? list : []).map(stampMsg);
        sv.loading = false;
        renderStarred();
      })
      .catch(function () {
        if (state.starView !== sv || seq !== sv.seq) return;
        sv.items = []; sv.loading = false; sv.error = true;
        renderStarred();
      });
  }

  // "Sender » Chat", like Cliq: channel → "Sender » #name";
  // direct chat → "Other » You" or "You » Other".
  function starRowTitle(x) {
    var mine = x.sender_email === state.me.email;
    var who = mine ? "You" : (x.sender_name || x.sender_email || "");
    var where = x.is_group ? "#" + (x.room_label || "") : (mine ? (x.room_label || "") : "You");
    return esc(who) + " » " + esc(where);
  }

  function renderStarred() {
    var sv = state.starView, list = starListEl();
    if (!sv || !list) return;
    if (sv.loading && !sv.items.length) { list.innerHTML = '<div class="hcx-empty">Loading…</div>'; return; }
    if (sv.error) { list.innerHTML = '<div class="hcx-empty">Couldn\'t load starred messages.<small>Please try again.</small></div>'; return; }
    if (!sv.items.length) {
      list.innerHTML = (sv.cat || sv.q)
        ? '<div class="hcx-empty">No starred messages match.<small>Try another category or search.</small></div>'
        : '<div class="hcx-empty">No starred messages yet.<small>Hover a message and tap the ☆ next to its time.</small></div>';
      return;
    }
    list.innerHTML = sv.items.map(function (x) {
      var c = starCat(x.category);
      var d = msgDate(x);
      var when = dayLabelOf(d) === "Today" ? fmtTimeOf(d) : dayLabelOf(d) + " " + fmtTimeOf(d);
      var name = x.sender_name || (x.sender_email || "").split("@")[0];
      return '<div class="hcx-trow hcx-starrow" data-act="star-row" data-room-id="' + esc(x.room_id) + '" data-mid="' + esc(x.id) + '">' +
        '<div class="lead">' + avatarHTML(name, x.sender_email, "", "sm") +
        (c ? '<span style="color:' + c.color + ';display:inline-flex" title="' + esc(c.label) + '">' + ICON.starFill + "</span>" : "") + "</div>" +
        '<div class="body"><div class="who">' + starRowTitle(x) + "<small>" + esc(when) + "</small></div>" +
        '<div class="txt">' + esc(x.text) + "</div></div>" +
        '<button type="button" class="hcx-mini" data-act="star-un" data-mid="' + esc(x.id) + '">Un-star</button></div>';
    }).join("");
  }

  function setStarTab(cat) {
    var sv = state.starView;
    if (!sv) return;
    sv.cat = starCat(cat) ? cat : "";
    var tabs = state.root.querySelectorAll('[data-role="star-tabs"] .hcx-chip');
    tabs.forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-cat") === sv.cat); });
    loadStarred();
  }

  function setStarScope(scope) {
    var sv = state.starView;
    if (!sv) return;
    sv.scope = scope === "room" && sv.roomId != null ? "room" : "all";
    var btns = state.root.querySelectorAll('[data-role="star-scopes"] .hcx-chip');
    btns.forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-scope") === sv.scope); });
    loadStarred();
  }

  // Search waits 0.3 s after the last key press.
  function onStarSearch(val) {
    var sv = state.starView;
    if (!sv) return;
    if (sv.timer) clearTimeout(sv.timer);
    sv.timer = setTimeout(function () {
      sv.timer = null;
      sv.q = String(val || "").trim();
      loadStarred();
    }, 300);
  }

  // Un-star from the popup: drop the row now, put it back if saving fails.
  function unstarFromList(mid) {
    var sv = state.starView;
    if (!sv) return;
    var at = sv.items.findIndex(function (x) { return String(x.id) === String(mid); });
    var row = at !== -1 ? sv.items.splice(at, 1)[0] : null;
    renderStarred();
    setStar(mid, null).catch(function () {
      if (row && state.starView === sv) { sv.items.splice(Math.min(at, sv.items.length), 0, row); renderStarred(); }
    });
  }

  // ── View Media Files window (⋯ → Information → View Media Files), like Cliq.
  // state.mediaView is the window's view-model; loadMedia() fetches one page
  // from GET /api/chat/rooms/<id>/media, renderMedia() redraws the list.
  // Grid/List choice lives only in memory (mediaLayout).
  var MEDIA_TABS = [
    { kind: "image", label: "Images", noun: "images" },
    { kind: "video", label: "Videos", noun: "videos" },
    { kind: "audio", label: "Audio", noun: "audio files" },
    { kind: "file", label: "Files", noun: "files" },
    { kind: "link", label: "Links", noun: "links" }
  ];
  var MEDIA_DATES = [
    { key: "", label: "Any time" },
    { key: "today", label: "Today" },
    { key: "yesterday", label: "Yesterday" },
    { key: "7d", label: "Last 7 Days" },
    { key: "30d", label: "Last 30 Days" },
    { key: "day", label: "Specific Date" },
    { key: "custom", label: "Custom" }
  ];
  var MEDIA_PAGE = 60;
  var mediaLayout = "grid";

  function mediaPad(n) { return (n < 10 ? "0" : "") + n; }

  // Local date-time with the viewer's own offset, e.g. 2026-12-01T00:00:00.000-08:00.
  // The offset is taken for that date, so DST changes are handled.
  function mediaIso(d) {
    var off = -d.getTimezoneOffset();
    var sign = off >= 0 ? "+" : "-";
    off = Math.abs(off);
    var ms = String(d.getMilliseconds());
    while (ms.length < 3) ms = "0" + ms;
    return d.getFullYear() + "-" + mediaPad(d.getMonth() + 1) + "-" + mediaPad(d.getDate()) +
      "T" + mediaPad(d.getHours()) + ":" + mediaPad(d.getMinutes()) + ":" + mediaPad(d.getSeconds()) + "." + ms +
      sign + mediaPad(Math.floor(off / 60)) + ":" + mediaPad(off % 60);
  }
  function mediaDayStr(d) { return d.getFullYear() + "-" + mediaPad(d.getMonth() + 1) + "-" + mediaPad(d.getDate()); }
  function mediaParseDay(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;   // local midnight
  }
  function mediaAddDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  function mediaDayEnd(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999); }

  // The date filter → {from, to} as local Date objects ("to" is inclusive).
  function mediaRange(r) {
    var today = mediaAddDays(new Date(), 0);
    var d, f, t;
    switch (r && r.preset) {
      case "today": return { from: today };
      case "yesterday": d = mediaAddDays(today, -1); return { from: d, to: mediaDayEnd(d) };
      case "7d": return { from: mediaAddDays(today, -6) };
      case "30d": return { from: mediaAddDays(today, -29) };
      case "day": d = mediaParseDay(r.day); return d ? { from: d, to: mediaDayEnd(d) } : {};
      case "custom":
        f = mediaParseDay(r.from); t = mediaParseDay(r.to);
        return { from: f || null, to: t ? mediaDayEnd(t) : null };
    }
    return {};
  }

  function mediaSize(b) {
    if (typeof b !== "number" || b < 0) return "";
    if (b < 1024) return b + " B";
    if (b < 1048576) return Math.max(1, Math.round(b / 1024)) + " KB";
    return (b / 1048576).toFixed(1) + " MB";
  }
  function mediaShortDate(d) { return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }); }
  // "Today, 08:17 AM" / "Yesterday, 05:26 AM" / "17 Nov 2026, 10:08 AM" (viewer's timezone).
  function mediaWhen(d) {
    if (!d) return "";
    var day = dayLabelOf(d);
    return (day === "Today" || day === "Yesterday" ? day : mediaShortDate(d)) + ", " + fmtTimeOf(d);
  }
  function mediaMonth(d) { return d ? d.toLocaleDateString("en-US", { month: "long" }) + ", " + d.getFullYear() : ""; }
  // Links from one message share the same id, so the name (the URL) is part of the key.
  function mediaKey(x) { return String(x.id) + "|" + String(x.name || ""); }
  function mediaTab(kind) { return MEDIA_TABS.find(function (t) { return t.kind === kind; }) || MEDIA_TABS[0]; }
  function mediaIcon(kind) {
    return kind === "image" ? ICON.image : kind === "video" ? ICON.video : kind === "audio" ? ICON.music : kind === "link" ? ICON.link : ICON.file;
  }
  function mediaIsPdf(x) { return String(x.type || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(x.name || ""); }
  function mediaIsMe(email) { return String(email || "").toLowerCase() === String(state.me.email || "").toLowerCase(); }
  function mediaSenderName(x) {
    return mediaIsMe(x.sender_email) ? "You" : (x.sender_name || String(x.sender_email || "").split("@")[0]);
  }
  // Delete follows the chat's own rule: my message, still inside the edit window.
  function mediaCanDelete(x) { return x.id != null && mediaIsMe(x.sender_email) && msgAgeMs(x) < EDIT_WINDOW_MS; }

  function mediaBoxEl() { return state.root && state.root.querySelector(".hcx-mediamodal"); }
  function mediaListEl() { return state.root && state.root.querySelector('[data-role="media-list"]'); }
  function mediaAlive(mv) { return !!mv && state.mediaView === mv && !!mediaBoxEl(); }
  function mediaFind(key) {
    var mv = state.mediaView;
    return mv ? mv.items.find(function (x) { return mediaKey(x) === key; }) : null;
  }

  function openMedia() {
    var room = state.activeRoom;
    if (!room) return;
    closeMediaViewer();
    state.mediaView = {
      roomId: room.id, kind: "image", q: "", qRaw: "", searchOpen: false, sharedBy: "",
      range: { preset: "", day: "", from: "", to: "" }, datePane: null,
      items: [], next: null, loading: true, loadingMore: false, error: false, seq: 0, timer: null,
      pop: null, members: null
    };
    var name = room.display_name || room.name || "Chat";
    var av = room.is_group
      ? '<span class="hcx-av ch">' + ICON.hash + "</span>"
      : avatarHTML(name, room.other_email || name, memberPic(room, room.other_email), "");
    var tabs = MEDIA_TABS.map(function (t, i) {
      return '<button type="button" role="tab" class="hcx-mtab' + (i ? "" : " on") + '" data-act="media-tab" data-kind="' + t.kind + '">' + esc(t.label) + "</button>";
    }).join("");
    var bg = openModal(
      '<div class="hcx-modal-h">' + av + '<h3 title="' + esc(name) + '">' + esc(name) + "</h3>" +
      '<div class="hcx-mtabs" role="tablist" data-role="media-tabs">' + tabs + "</div>" +
      '<button class="hcx-modal-x" data-act="modal-close" aria-label="Close">' + ICON.close + "</button></div>" +
      '<div class="hcx-mtools" data-role="media-tools"></div>' +
      '<div class="hcx-mbody" data-role="media-list"></div>');
    var box = bg.querySelector(".hcx-modal");
    if (box) {
      box.classList.add("hcx-mediamodal");
      box.setAttribute("tabindex", "-1");
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", "Media files");
      box.focus();
    }
    var list = mediaListEl();
    if (list) list.addEventListener("scroll", onMediaScroll);
    renderMediaTools();
    loadMedia(false);
    mediaLoadMembers();
  }

  function closeMedia() {
    var mv = state.mediaView;
    closeMediaViewer();
    closeMediaPop();
    if (mv && mv.timer) clearTimeout(mv.timer);
    state.mediaView = null;
    if (mediaBoxEl()) closeModal();
  }

  // "Shared By" list: the room's members we already have, else ask the server once.
  function mediaLoadMembers() {
    var mv = state.mediaView, room = state.activeRoom;
    if (!mv || !room) return;
    var have = (room.members || []).filter(function (x) { return x && x.email; });
    if (have.length) { mv.members = have; return; }
    apiGet("/api/chat/rooms/" + room.id + "/members?email=" + encodeURIComponent(state.me.email))
      .then(function (list) {
        if (state.mediaView !== mv) return;
        mv.members = (Array.isArray(list) ? list : []).filter(function (x) { return x && x.email; });
        if (mv.pop && mv.pop.type === "by") renderMediaPop();
      })
      .catch(function () { if (state.mediaView === mv) mv.members = []; });
  }

  function mediaByLabel() {
    var mv = state.mediaView;
    if (!mv.sharedBy) return "All";
    if (mediaIsMe(mv.sharedBy)) return "You";
    var m = (mv.members || []).find(function (x) { return String(x.email).toLowerCase() === mv.sharedBy.toLowerCase(); });
    return (m && m.name) || mv.sharedBy;
  }

  function mediaDateLabel() {
    var r = state.mediaView.range, d, f, t;
    if (r.preset === "day") { d = mediaParseDay(r.day); return d ? mediaShortDate(d) : "Specific Date"; }
    if (r.preset === "custom") {
      f = mediaParseDay(r.from); t = mediaParseDay(r.to);
      return (f ? mediaShortDate(f) : "…") + " – " + (t ? mediaShortDate(t) : "…");
    }
    var p = MEDIA_DATES.find(function (x) { return x.key === r.preset; });
    return p ? p.label : "Any time";
  }

  function renderMediaTools() {
    var mv = state.mediaView, el = state.root && state.root.querySelector('[data-role="media-tools"]');
    if (!mv || !el) return;
    var search = mv.searchOpen
      ? '<span class="hcx-msearch">' + ICON.search +
        '<input data-role="media-search" type="text" placeholder="Search by file name" aria-label="Search by file name" value="' + esc(mv.qRaw) + '">' +
        '<button type="button" data-act="media-search-clear" title="Close search" aria-label="Close search">' + ICON.close + "</button></span>"
      : '<button type="button" class="hcx-mtbtn" data-act="media-search-open" title="Search" aria-label="Search">' + ICON.search + "</button>";
    var by = '<button type="button" class="hcx-mtbtn' + (mv.sharedBy ? " on" : "") + '" data-act="media-by-open" data-mpop-anchor="by" aria-haspopup="true">' +
      "Shared By: <b>" + esc(mediaByLabel()) + "</b>" + ICON.caretDown + "</button>";
    var date = '<button type="button" class="hcx-mtbtn' + (mv.range.preset ? " on" : "") + '" data-act="media-date-open" data-mpop-anchor="date" aria-haspopup="true">' +
      ICON.calendar + "<b>" + esc(mediaDateLabel()) + "</b>" + ICON.caretDown + "</button>";
    var grid = mediaLayout === "grid";
    var lay = '<button type="button" class="hcx-mtbtn" data-act="media-layout" title="' + (grid ? "List view" : "Grid view") + '" aria-label="' +
      (grid ? "List view" : "Grid view") + '">' + (grid ? ICON.list : ICON.grid) + "</button>";
    el.innerHTML = search + by + date + '<span class="sp"></span>' + lay;
  }

  function loadMedia(append) {
    var mv = state.mediaView;
    if (!mediaAlive(mv)) return;
    if (append && (mv.next == null || mv.loadingMore || mv.loading)) return;
    var seq = ++mv.seq;
    if (append) {
      mv.loadingMore = true;
    } else {
      mv.loading = true; mv.loadingMore = false; mv.error = false; mv.items = []; mv.next = null;
    }
    renderMedia();
    var r = mediaRange(mv.range);
    var qs = ["kind=" + encodeURIComponent(mv.kind), "limit=" + MEDIA_PAGE];
    if (mv.q) qs.push("q=" + encodeURIComponent(mv.q));
    if (mv.sharedBy) qs.push("shared_by=" + encodeURIComponent(mv.sharedBy));
    if (r.from) qs.push("from=" + encodeURIComponent(mediaIso(r.from)));
    if (r.to) qs.push("to=" + encodeURIComponent(mediaIso(r.to)));
    if (append) qs.push("before=" + encodeURIComponent(mv.next));
    apiGet("/api/chat/rooms/" + encodeURIComponent(mv.roomId) + "/media?" + qs.join("&"))
      .then(function (res) {
        if (!mediaAlive(mv) || seq !== mv.seq) return;   // closed, or a newer request took over
        var got = (res && Array.isArray(res.items) ? res.items : []).map(stampMsg);
        if (append) {
          var seen = {};
          mv.items.forEach(function (x) { seen[mediaKey(x)] = true; });
          mv.items = mv.items.concat(got.filter(function (x) { return !seen[mediaKey(x)]; }));
        } else {
          mv.items = got;
        }
        mv.next = res && res.next_before != null ? res.next_before : null;
        mv.loading = false; mv.loadingMore = false;
        renderMedia();
        mediaFillCheck();
      })
      .catch(function () {
        if (!mediaAlive(mv) || seq !== mv.seq) return;
        mv.loading = false; mv.loadingMore = false;
        if (append) toast("Couldn't load more media files");
        else { mv.items = []; mv.error = true; }
        renderMedia();
      });
  }

  // Load the next page when the reader nears the bottom (or the page doesn't fill the window).
  function onMediaScroll() {
    var list = mediaListEl();
    if (list && list.scrollTop + list.clientHeight >= list.scrollHeight - 200) loadMedia(true);
  }
  function mediaFillCheck() {
    var list = mediaListEl(), mv = state.mediaView;
    if (list && mv && mv.next != null && list.scrollHeight <= list.clientHeight + 40) loadMedia(true);
  }

  function mediaAvHTML(x) {
    var name = mediaSenderName(x);
    var pic = state.activeRoom ? memberPic(state.activeRoom, x.sender_email) : "";
    return '<span title="' + esc(name) + '" style="display:inline-flex;flex:none">' +
      avatarHTML(x.sender_name || x.sender_email || "", x.sender_email, pic, "sm", "", profileAttrs(x.sender_email, name)) + "</span>";
  }
  function mediaUrlA(x) {
    return '<a class="hcx-murl" href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer" data-act="media-link">' + esc(x.url) + "</a>";
  }
  function mediaActsHTML(x) {
    var key = esc(mediaKey(x));
    var dl = x.kind === "link" ? ""
      : '<a class="hcx-mact" href="' + esc(x.url) + '" download="' + esc(x.name) + '" data-act="media-dl" title="Download" aria-label="Download">' + ICON.download + "</a>";
    return dl + '<button type="button" class="hcx-mact" data-act="media-more" data-mpop-anchor="more" data-key="' + key +
      '" title="More" aria-label="More" aria-haspopup="true">' + ICON.dots + "</button>";
  }
  function mediaThumbHTML(x) {
    if (x.kind === "image") return '<img src="' + esc(x.url) + '" alt="' + esc(x.name) + '" loading="lazy">';
    if (x.kind === "video") return '<video src="' + esc(x.url) + '" preload="metadata" muted playsinline></video><span class="hcx-mplay">' + ICON.play + "</span>";
    return "";
  }
  function mediaTileHTML(x) {
    var inner;
    if (x.kind === "image" || x.kind === "video") inner = '<div class="hcx-mtile">' + mediaThumbHTML(x) + "</div>";
    else if (x.kind === "link") inner = '<div class="hcx-mtile lnk"><span class="ic">' + ICON.link + "</span>" + mediaUrlA(x) + "</div>";
    else inner = '<div class="hcx-mtile"><span class="ic">' + mediaIcon(x.kind) + '</span><span class="nm" title="' + esc(x.name) + '">' +
      esc(x.name) + '</span><span class="sz">' + esc(mediaSize(x.size)) + "</span></div>";
    return '<div class="hcx-mitem" tabindex="0" data-act="media-open" data-key="' + esc(mediaKey(x)) + '" aria-label="' + esc(x.name) + '">' +
      inner + '<div class="hcx-mhover">' + mediaAvHTML(x) + '<span class="sp"></span>' + mediaActsHTML(x) + "</div></div>";
  }
  function mediaRowHTML(x) {
    var th = mediaThumbHTML(x) || mediaIcon(x.kind);
    var nm = x.kind === "link" ? mediaUrlA(x) : esc(x.name);
    var sz = x.kind === "link" ? "" : esc(mediaSize(x.size));
    return '<div class="hcx-mitem hcx-mrow" tabindex="0" data-act="media-open" data-key="' + esc(mediaKey(x)) + '" aria-label="' + esc(x.name) + '">' +
      '<span class="th">' + th + '</span><span class="nm" title="' + esc(x.name) + '">' + nm + '</span><span class="sz">' + sz + "</span>" +
      mediaAvHTML(x) + '<span class="when">' + esc(mediaWhen(msgDate(x))) + '</span><span class="acts">' + mediaActsHTML(x) + "</span></div>";
  }

  function renderMedia() {
    var mv = state.mediaView, list = mediaListEl();
    if (!mv || !list) return;
    if (mv.pop && mv.pop.type === "more") closeMediaPop();   // its anchor is about to be redrawn
    if (mv.loading && !mv.items.length) { list.innerHTML = '<div class="hcx-empty">Loading…</div>'; return; }
    if (mv.error) { list.innerHTML = '<div class="hcx-empty">Couldn\'t load media files.<small>Please try again.</small></div>'; return; }
    if (!mv.items.length) {
      list.innerHTML = '<div class="hcx-empty">Oops! It\'s empty here.<small>Looks like there are no ' +
        esc(mediaTab(mv.kind).noun) + " shared in this conversation yet.</small></div>";
      return;
    }
    var grid = mediaLayout === "grid";
    var html = "", cur = null, buf = [];
    function flush() {
      if (buf.length) html += '<div class="' + (grid ? "hcx-mgrid" : "hcx-mlist") + '">' + buf.join("") + "</div>";
      buf = [];
    }
    mv.items.forEach(function (x) {
      var mo = mediaMonth(msgDate(x));
      if (mo !== cur) { flush(); cur = mo; html += '<div class="hcx-mmonth">' + esc(mo) + "</div>"; }
      buf.push(grid ? mediaTileHTML(x) : mediaRowHTML(x));
    });
    flush();
    if (mv.loadingMore) html += '<div class="hcx-mmore">Loading more…</div>';
    list.innerHTML = html;
  }

  function setMediaTab(kind) {
    var mv = state.mediaView;
    if (!mv || !MEDIA_TABS.some(function (t) { return t.kind === kind; })) return;
    closeMediaPop();
    mv.kind = kind;
    var tabs = state.root.querySelectorAll('[data-role="media-tabs"] .hcx-mtab');
    tabs.forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-kind") === kind); });
    var list = mediaListEl();
    if (list) list.scrollTop = 0;
    loadMedia(false);
  }

  // Search waits 0.3 s after the last key press (like the Starred popup).
  function onMediaSearch(val) {
    var mv = state.mediaView;
    if (!mv) return;
    mv.qRaw = String(val || "");
    if (mv.timer) clearTimeout(mv.timer);
    mv.timer = setTimeout(function () {
      mv.timer = null;
      var q = mv.qRaw.trim();
      if (q === mv.q) return;
      mv.q = q;
      loadMedia(false);
    }, 300);
  }
  function openMediaSearch() {
    var mv = state.mediaView;
    if (!mv) return;
    mv.searchOpen = true;
    renderMediaTools();
    var input = state.root.querySelector('[data-role="media-search"]');
    if (input) input.focus();
  }
  function clearMediaSearch() {
    var mv = state.mediaView;
    if (!mv) return;
    if (mv.timer) { clearTimeout(mv.timer); mv.timer = null; }
    mv.searchOpen = false; mv.qRaw = "";
    renderMediaTools();
    if (mv.q) { mv.q = ""; loadMedia(false); }
  }

  // Small dropdowns: "by" (Shared By), "date", "more" (an item's ⋯ menu).
  function closeMediaPop() {
    if (!state.root) return;
    state.root.querySelectorAll(".hcx-mpop").forEach(function (p) { p.remove(); });
    state.root.querySelectorAll(".hcx-mitem.popon").forEach(function (p) { p.classList.remove("popon"); });
    if (state.mediaView) state.mediaView.pop = null;
  }
  function openMediaPop(type, anchor, key) {
    var mv = state.mediaView;
    if (!mv || !anchor) return;
    var same = mv.pop && mv.pop.type === type && mv.pop.key === (key || null);
    closeMediaPop();
    if (same) return;   // clicking the same button again closes it
    mv.pop = { type: type, anchor: anchor, key: key || null };
    if (type === "date") mv.datePane = (mv.range.preset === "day" || mv.range.preset === "custom") ? mv.range.preset : null;
    if (type === "more") { var it = anchor.closest(".hcx-mitem"); if (it) it.classList.add("popon"); }
    renderMediaPop();
  }
  function renderMediaPop() {
    var mv = state.mediaView, box = mediaBoxEl();
    if (!mv || !mv.pop || !box) return;
    var old = box.querySelector(".hcx-mpop");
    if (old) old.remove();
    var html = "";
    function opt(act, attrs, inner, on, cls) {
      return '<button type="button" class="opt' + (on ? " on" : "") + (cls ? " " + cls : "") + '" data-act="' + act + '"' + attrs + ">" + inner + "</button>";
    }
    if (mv.pop.type === "by") {
      html += opt("media-by-pick", ' data-email=""', "<span>All</span>", !mv.sharedBy);
      html += opt("media-by-pick", ' data-email="' + esc(state.me.email) + '"',
        avatarHTML(state.me.name || state.me.email, state.me.email, state.me.profilePic || "", "sm") + "<span>You</span>", mediaIsMe(mv.sharedBy));
      if (mv.members === null) html += '<div class="pane">Loading members…</div>';
      (mv.members || []).filter(function (x) { return !mediaIsMe(x.email); }).forEach(function (x) {
        var nm = x.name || String(x.email).split("@")[0];
        html += opt("media-by-pick", ' data-email="' + esc(x.email) + '"',
          avatarHTML(nm, x.email, x.profilePic || "", "sm") + "<span>" + esc(nm) + "</span>",
          String(mv.sharedBy).toLowerCase() === String(x.email).toLowerCase());
      });
    } else if (mv.pop.type === "date") {
      var r = mv.range, max = mediaDayStr(new Date());
      MEDIA_DATES.forEach(function (p) {
        var on = p.key === "day" || p.key === "custom" ? mv.datePane === p.key : (!mv.datePane && r.preset === p.key);
        html += opt("media-date-pick", ' data-preset="' + p.key + '"', "<span>" + esc(p.label) + "</span>", on);
      });
      if (mv.datePane === "day") {
        html += '<div class="pane"><input type="date" data-role="media-day" max="' + max + '" value="' + esc(r.preset === "day" ? r.day : "") + '" aria-label="Date">' +
          '<span class="err" data-role="media-date-err"></span><button type="button" class="hcx-mini" data-act="media-date-apply">Apply</button></div>';
      } else if (mv.datePane === "custom") {
        html += '<div class="pane"><label>From</label><input type="date" data-role="media-from" max="' + max + '" value="' + esc(r.preset === "custom" ? r.from : "") + '">' +
          '<label>To</label><input type="date" data-role="media-to" max="' + max + '" value="' + esc(r.preset === "custom" ? r.to : "") + '">' +
          '<span class="err" data-role="media-date-err"></span><button type="button" class="hcx-mini" data-act="media-date-apply">Apply</button></div>';
      }
    } else if (mv.pop.type === "more") {
      var x = mediaFind(mv.pop.key);
      if (!x) { mv.pop = null; return; }
      var k = ' data-key="' + esc(mv.pop.key) + '"';
      html += opt("media-goto", k, ICON.goto + "<span>Go to message</span>");
      html += opt("media-reply", k, ICON.reply + "<span>Reply</span>");
      if (x.kind === "link") html += opt("media-copy", k, ICON.copy + "<span>Copy Link</span>");
      if (mediaCanDelete(x)) html += opt("media-delete", k, ICON.trash + "<span>Delete</span>", false, "danger");
    }
    var pop = document.createElement("div");
    pop.className = "hcx-mpop";
    pop.setAttribute("role", "menu");
    pop.innerHTML = html;
    box.appendChild(pop);
    // Place it under its button, kept inside the window.
    var a = mv.pop.anchor.getBoundingClientRect(), b = box.getBoundingClientRect();
    var top = a.bottom - b.top + 4, left = a.left - b.left;
    if (left + pop.offsetWidth > b.width - 8) left = Math.max(8, a.right - b.left - pop.offsetWidth);
    if (top + pop.offsetHeight > b.height - 8) top = Math.max(8, a.top - b.top - pop.offsetHeight - 4);
    pop.style.top = top + "px";
    pop.style.left = left + "px";
  }

  function pickMediaBy(email) {
    var mv = state.mediaView;
    if (!mv) return;
    closeMediaPop();
    mv.sharedBy = String(email || "");
    renderMediaTools();
    loadMedia(false);
  }
  function pickMediaDate(preset) {
    var mv = state.mediaView;
    if (!mv) return;
    if (preset === "day" || preset === "custom") {   // show the date input(s) + Apply
      mv.datePane = preset;
      renderMediaPop();
      var first = state.root.querySelector(".hcx-mpop input");
      if (first) first.focus();
      return;
    }
    closeMediaPop();
    mv.range = { preset: preset || "", day: "", from: "", to: "" };
    renderMediaTools();
    loadMedia(false);
  }
  function applyMediaDate() {
    var mv = state.mediaView, pop = state.root.querySelector(".hcx-mpop");
    if (!mv || !pop) return;
    var err = pop.querySelector('[data-role="media-date-err"]');
    function fail(msg) { if (err) err.textContent = msg; }
    if (mv.datePane === "day") {
      var day = (pop.querySelector('[data-role="media-day"]') || {}).value || "";
      if (!mediaParseDay(day)) return fail("Pick a date.");
      mv.range = { preset: "day", day: day, from: "", to: "" };
    } else if (mv.datePane === "custom") {
      var f = (pop.querySelector('[data-role="media-from"]') || {}).value || "";
      var t = (pop.querySelector('[data-role="media-to"]') || {}).value || "";
      if (!mediaParseDay(f) || !mediaParseDay(t)) return fail("Pick both dates.");
      if (f > t) return fail("From must be on or before To.");
      mv.range = { preset: "custom", day: "", from: f, to: t };
    } else {
      return;
    }
    closeMediaPop();
    renderMediaTools();
    loadMedia(false);
  }

  function toggleMediaLayout() {
    mediaLayout = mediaLayout === "grid" ? "list" : "grid";
    renderMediaTools();
    renderMedia();
  }

  // Click / Enter on an item: links open in a new tab, everything else in the viewer.
  function openMediaItem(key) {
    var x = mediaFind(key);
    if (!x) return;
    if (x.kind === "link") { window.open(x.url, "_blank", "noopener,noreferrer"); return; }
    openMediaViewer(x);
  }

  function mediaGoTo(key) {
    var x = mediaFind(key), mv = state.mediaView;
    if (!x || !mv) return;
    var roomId = x.room_id != null ? x.room_id : mv.roomId;
    closeMedia();
    openRoomAt(roomId, { msg: x.id });
  }
  function mediaReply(key) {
    var x = mediaFind(key);
    if (!x) return;
    closeMedia();
    startReply(x.id);
  }
  function mediaCopy(key) {
    var x = mediaFind(key);
    closeMediaPop();
    if (!x) return;
    copyText(x.url, "Link copied", "Couldn't copy the link");
  }
  // Reuses the chat's delete (same 5-minute rule, confirmation and error alert),
  // then drops the message's items from the window.
  function mediaDelete(key) {
    var x = mediaFind(key), mv = state.mediaView;
    closeMediaPop();
    if (!x || !mv) return;
    var done = deleteMessage(x.id);
    if (!done || !done.then) return;
    done.then(function (ok) {
      if (!ok || !mediaAlive(mv)) return;
      mv.items = mv.items.filter(function (y) { return String(y.id) !== String(x.id); });
      renderMedia();
    });
  }

  // ── Media viewer: dark overlay above the media window. Only × or Esc close it
  // (the chat's own image lightbox, which closes on any click, is separate).
  function openMediaViewer(x) {
    if (!x || !state.root) return;
    closeMediaViewer();
    var url = esc(x.url), nm = esc(x.name), size = mediaSize(x.size), body;
    var dlAttrs = ' href="' + url + '" download="' + nm + '" data-act="media-dl"';
    if (x.kind === "image") body = '<img src="' + url + '" alt="' + nm + '">';
    else if (x.kind === "video") body = '<video src="' + url + '" controls autoplay playsinline></video>';
    else if (x.kind === "audio") body = '<div class="vcard"><span class="big">' + ICON.music + '</span><div class="nm">' + nm + "</div>" +
      (size ? '<div class="sub">' + esc(size) + "</div>" : "") + '<audio src="' + url + '" controls></audio></div>';
    else if (mediaIsPdf(x)) body = '<iframe src="' + url + '" title="' + nm + '"></iframe>';
    else body = '<div class="vcard"><span class="big">' + ICON.file + '</span><div class="nm">' + nm + "</div>" +
      '<div class="sub">' + (size ? esc(size) + " · " : "") + "Preview not available</div>" +
      '<a class="hcx-btn primary"' + dlAttrs + ">" + ICON.download + "Download</a></div>";
    var box = document.createElement("div");
    box.className = "hcx-mviewer";
    box.setAttribute("tabindex", "-1");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", x.name || "Media");
    box.innerHTML =
      '<div class="vh"><div class="t">' + nm + "<small>" + esc(mediaSenderName(x)) + " · " + esc(mediaWhen(msgDate(x))) + "</small></div>" +
      '<a class="vbtn" title="Download" aria-label="Download"' + dlAttrs + ">" + ICON.download + "</a>" +
      '<button type="button" class="vbtn" data-act="media-viewer-close" title="Close" aria-label="Close">' + ICON.close + "</button></div>" +
      '<div class="vb">' + body + "</div>";
    state.root.appendChild(box);
    box.focus();
  }
  function closeMediaViewer() {
    var v = state.root && state.root.querySelector(".hcx-mviewer");
    if (!v) return;
    v.remove();
    var box = mediaBoxEl();
    if (box) box.focus();   // so Esc keeps working in the media window
  }

  function applyReactions(mid, reactions) {
    var m = findMsgById(mid);
    if (!m) return;
    m.reactions = reactions || [];
    state.keepScroll = true;
    renderMessages();
  }

  function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function highlightMentions(html) {
    var room = state.activeRoom;
    if (!room || html.indexOf("@") === -1) return html;
    var people = (room.members || []).filter(function (x) { return x && x.name; })
      .sort(function (a, b) { return b.name.length - a.name.length; });
    people.forEach(function (x) {
      var nm = esc(x.name);
      var re = new RegExp("@" + escRe(nm) + "(?![\\w])", "g");
      html = html.replace(re, '<span class="hcx-mention' + (x.email === state.me.email ? " me" : "") + '">@' + nm + "</span>");
    });
    return html;
  }

  // ── @mention picker in the composer
  function mentionCandidates(q) {
    var room = state.activeRoom;
    if (!room) return [];
    q = (q || "").toLowerCase();
    return (room.members || []).filter(function (x) {
      if (!x || x.email === state.me.email) return false;
      return !q || (x.name || "").toLowerCase().indexOf(q) !== -1 || (x.email || "").toLowerCase().indexOf(q) === 0;
    }).slice(0, 6);
  }

  function closeMentionPop() {
    state.mentionPick = null;
    var pop = state.root && state.root.querySelector(".hcx-mentionpop");
    if (pop) pop.remove();
  }

  function updateMentionPop(input) {
    var caret = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    var before = input.value.slice(0, caret);
    var m = /(^|\s)@([^\s@]{0,30})$/.exec(before);
    if (!m) { closeMentionPop(); return; }
    var items = mentionCandidates(m[2]);
    if (!items.length) { closeMentionPop(); return; }
    state.mentionPick = { start: caret - m[2].length - 1, end: caret, items: items, idx: 0 };
    renderMentionPop();
  }

  function renderMentionPop() {
    var pick = state.mentionPick;
    var bar = state.root && state.root.querySelector(".hcx-inbar");
    if (!pick || !bar) return;
    var pop = bar.querySelector(".hcx-mentionpop");
    if (!pop) { pop = document.createElement("div"); pop.className = "hcx-mentionpop"; pop.setAttribute("role", "listbox"); bar.appendChild(pop); }
    pop.innerHTML = pick.items.map(function (x, i) {
      return '<button type="button" role="option" class="' + (i === pick.idx ? "on" : "") + '" data-act="mention-pick" data-i="' + i + '">' +
        avatarHTML(x.name, x.email, x.profilePic, "sm") + "<span>" + esc(x.name) + "<br><small>" + esc(x.email) + "</small></span></button>";
    }).join("");
  }

  function applyMention(i) {
    var pick = state.mentionPick;
    var input = state.root && state.root.querySelector('[data-role="input"]');
    if (!pick || !input) return;
    var x = pick.items[i];
    if (!x) return;
    var token = "@" + x.name + " ";
    input.value = input.value.slice(0, pick.start) + token + input.value.slice(pick.end);
    var caret = pick.start + token.length;
    state.mentions[x.name] = x.email;
    closeMentionPop();
    input.focus();
    try { input.setSelectionRange(caret, caret); } catch (_) {}
    autoresize(input);
  }

  function mentionsIn(text) {
    var out = [];
    Object.keys(state.mentions).forEach(function (name) {
      if (text.indexOf("@" + name) !== -1 && out.indexOf(state.mentions[name]) === -1) out.push(state.mentions[name]);
    });
    return out;
  }

  // ── thread panel
  function openThread(parentId) {
    var parent = findMsgById(parentId);
    if (!parent) { jumpToMessage(parentId); return; }
    var replies = state.messages.filter(function (x) { return String(x.reply_to_id) === String(parentId) && !x.is_deleted; });
    function line(x, cls) {
      var who = x.sender_email === state.me.email ? "You" : (x.sender_name || x.sender_email);
      return '<div class="' + cls + '"><b>' + esc(who) + "</b><small>" + esc(fmtTimeOf(msgDate(x))) + "</small><div>" +
        (x.is_deleted ? "<i>This message was deleted</i>" : highlightMentions(linkify(x.message || (x.attachment_name ? "📎 " + x.attachment_name : ""))) + profilePreviewsHTML(x.message)) + "</div></div>";
    }
    var html =
      '<div class="hcx-modal-h"><h3>Thread</h3><button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' + line(parent, "hcx-thread-parent") +
      (replies.length ? replies.map(function (x) { return line(x, "hcx-thread-item"); }).join("") : '<div class="hcx-empty">No replies yet.</div>') +
      "</div>" +
      '<div class="hcx-modal-f"><button class="hcx-btn" data-act="thread-jump" data-mid="' + esc(parentId) + '">Show in chat</button>' +
      '<button class="hcx-btn primary" data-act="thread-reply" data-mid="' + esc(parentId) + '">Reply in thread</button></div>';
    openModal(html);
  }

  function openRoomAt(roomId, opts) {
    var room = state.rooms.find(function (r) { return String(r.id) === String(roomId); });
    if (!room) return false;
    state.pendingOpen = Object.assign({ room: room.id }, opts || {});
    if (String(state.activeRoomId) === String(room.id) && state.messages.length) {
      var po = state.pendingOpen; state.pendingOpen = null;
      if (po.thread) openThread(po.thread); else if (po.msg) jumpToMessage(po.msg);
    } else {
      openRoom(room.id);
    }
    return true;
  }

  // ── channel settings / browse
  function openChannelSettings() {
    var room = state.activeRoom;
    if (!room || !room.is_group) return;
    var html =
      '<div class="hcx-modal-h"><h3>Channel settings</h3><button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' +
      '<div class="hcx-field"><label>Channel name</label><input class="hcx-input" data-role="cs-name" maxlength="80" value="' + esc(room.name || "") + '"></div>' +
      '<label class="hcx-check"><input type="checkbox" data-role="cs-public"' + (room.is_private ? "" : " checked") + '>' +
      "<span><b>Public channel</b><br><small>Anyone in the company can find it under Browse and join. Untick to make it invite-only.</small></span></label>" +
      "</div>" +
      '<div class="hcx-modal-f"><button class="hcx-btn" data-act="modal-close">Cancel</button>' +
      '<button class="hcx-btn primary" data-role="cs-save">Save</button></div>';
    var bg = openModal(html);
    bg.querySelector('[data-role="cs-save"]').addEventListener("click", function () {
      var btn = this;
      var name = (bg.querySelector('[data-role="cs-name"]').value || "").trim();
      if (!name) { alert("Please enter a channel name."); return; }
      btn.disabled = true; btn.textContent = "Saving…";
      apiFetch("PATCH", "/api/chat/rooms/" + room.id, { name: name, is_private: !bg.querySelector('[data-role="cs-public"]').checked })
        .then(function (updated) {
          closeModal();
          applyRoomUpdate(updated);
          var hn = state.root.querySelector(".hcx-hn");
          if (hn) hn.textContent = updated.display_name || updated.name;
        })
        .catch(function (e) { btn.disabled = false; btn.textContent = "Save"; alert(e.message); });
    });
  }

  function openBrowseChannels() {
    openModal('<div class="hcx-modal-h"><h3>Browse public channels</h3><button class="hcx-modal-x" data-act="modal-close">' + ICON.close +
      '</button></div><div class="hcx-modal-b" data-role="browse-body"><div class="hcx-empty">Loading…</div></div>');
    apiGet("/api/chat/channels/browse").then(function (list) {
      var body = state.root.querySelector('[data-role="browse-body"]');
      if (!body) return;
      if (!list.length) { body.innerHTML = '<div class="hcx-empty">No public channels to join.<small>Channels you are already in are not listed.</small></div>'; return; }
      body.innerHTML = list.map(function (c) {
        return '<div class="hcx-row"><span class="hcx-av ch">' + ICON.hash + '</span><div class="hcx-mid"><div class="hcx-rn">' + esc(c.name) +
          '</div><div class="hcx-rl">' + c.members + (c.members === 1 ? " member" : " members") + "</div></div>" +
          '<div class="hcx-right"><button class="hcx-dmbtn" data-act="channel-join" data-room-id="' + esc(c.id) + '">Join</button></div></div>';
      }).join("");
    }).catch(function () {
      var body = state.root.querySelector('[data-role="browse-body"]');
      if (body) body.innerHTML = '<div class="hcx-empty">Could not load channels.</div>';
    });
  }

  function joinChannel(roomId, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "Joining…"; }
    apiPost("/api/chat/rooms/" + roomId + "/join", {}).then(function (room) {
      closeModal();
      upsertRoom(room);
      state.tab = "channels";
      syncTabs();
      openRoom(room.id);
    }).catch(function (e) { if (btn) { btn.disabled = false; btn.textContent = "Join"; } alert(e.message); });
  }

  // ───────────────────────────────────────────── reminders
  // API: /api/chat/reminders (api/chat_extras.py). Two screens:
  //   • the Create / Edit Reminder overlay  → state.remForm  (openReminderForm)
  //   • the ⏰ Reminders view in the conversation area → state.remView (openReminders)
  // Times: the server sends remind_in_seconds (the viewer's own due time, on
  // the server's clock). remStamp() turns it into a local timestamp (_due, ms)
  // once, when the item arrives, so re-renders never drift.
  var REM_MAX_PEOPLE = 20;
  var REM_TEXT_MAX = 500;
  var REM_SNOOZES = [{ min: 15, label: "15 mins" }, { min: 60, label: "1 Hour" }, { min: 1440, label: "1 Day" }];

  function remStamp(x) {
    if (x) x._due = Date.now() + (Number(x.remind_in_seconds) || 0) * 1000;
    return x;
  }
  function remOwn(x) {
    return ((x && x.assignees) || []).find(function (a) { return mediaIsMe(a.email); }) || null;
  }
  // The reminder's own time (not my snooze): my snooze minus the gap between
  // the snooze and remind_at. Both come from the same server clock.
  function remBaseDate(x) {
    var own = remOwn(x);
    if (own && own.snoozed_until) {
      var a = parseDate(x.remind_at), s = parseDate(own.snoozed_until);
      if (a && s) return new Date(x._due - (s.getTime() - a.getTime()));
    }
    return new Date(x._due);
  }
  function remOverdue(x, due) {
    var own = remOwn(x);
    if (own && own.completed_at) return false;
    return (due || new Date(x._due)).getTime() < Date.now();
  }
  function remFirstName() {
    var n = String(state.me.name || "").trim();
    return n ? n.split(/\s+/)[0] : String(state.me.email || "").split("@")[0];
  }
  function remContact(email) {
    var e = String(email || "").toLowerCase();
    return (state.contacts || []).find(function (c) { return String(c.email || "").toLowerCase() === e; }) || null;
  }
  // "Today, 10:30 AM" / "Tomorrow, 10:30 AM" / "11 Dec 2026, 10:30 AM" (viewer's timezone).
  function remWhen(d) {
    var t = new Date();
    if (mediaDayStr(d) === mediaDayStr(new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1))) return "Tomorrow, " + fmtTimeOf(d);
    return mediaWhen(d);
  }
  // "Friday, 04 Dec 2026", like Cliq's reminders list.
  function remDayLabel(d) {
    return d.toLocaleDateString("en-US", { weekday: "long" }) + ", " + mediaPad(d.getDate()) + " " +
      d.toLocaleDateString("en-US", { month: "short" }) + " " + d.getFullYear();
  }
  // Local Date from "YYYY-MM-DD" + "HH:MM" (null when either is missing / bad).
  function remLocalDate(day, time) {
    var d = mediaParseDay(day), m = /^(\d{1,2}):(\d{2})/.exec(time || "");
    if (!d || !m) return null;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), +m[1], +m[2], 0, 0);
  }
  function remTimeStr(d) { return mediaPad(d.getHours()) + ":" + mediaPad(d.getMinutes()); }
  function remTouch() { return !!(window.matchMedia && window.matchMedia("(hover: none)").matches); }

  // ── due count → badge on the ⏰ Reminders row (at most once a minute unless forced)
  function refreshReminderCount(force) {
    if (!state.me.email || !state.root || !state.root.isConnected) return;
    var now = Date.now();
    if (!force && now - (state.remCountAt || 0) < 60000) return;
    state.remCountAt = now;
    var seq = ++state.remCountSeq;
    apiGet("/api/chat/reminders?scope=mine&status=due")
      .then(function (list) {
        if (seq !== state.remCountSeq) return;   // a newer count took over
        remSetDue(Array.isArray(list) ? list.length : 0);
      })
      .catch(function () {});
  }
  function remSetDue(n) {
    if (n === state.remDue) return;
    state.remDue = n;
    renderList();
  }

  function reminderEntryHTML() {
    var q = state.search.toLowerCase().trim();
    var due = state.remDue || 0;
    if (q && "reminders".indexOf(q) === -1) return "";
    if (state.unreadOnly && !due) return "";
    return '<div class="hcx-row' + (state.remView ? " on" : "") + '" data-act="rem-open" role="button" tabindex="0" aria-label="Reminders' +
      (due ? ", " + due + " due" : "") + '">' +
      '<span class="hcx-av hcx-remav">' + ICON.alarm + "</span>" +
      '<div class="hcx-mid"><div class="hcx-rn">⏰ Reminders</div><div class="hcx-rl">' +
      (due ? due + (due === 1 ? " reminder" : " reminders") + " due now" : "Your reminders") + "</div></div>" +
      '<div class="hcx-right">' + (due ? '<span class="hcx-badge" style="background:#ef4444">' + (due > 99 ? "99+" : due) + "</span>" : "") + "</div></div>";
  }

  // ── ?reminders=1 (the bell notification link). Safe to call often: the
  // regex runs first, and the parameter is removed BEFORE the view opens, so
  // the DOM change that opening causes can never open it a second time.
  function checkReminderLink() {
    if (!/[?&]reminders=1(&|$)/.test(location.search)) return false;
    if (!state.booted || !state.root || !state.root.isConnected || state.loadingRooms) return false;
    try {
      var qs = new URLSearchParams(location.search);
      qs.delete("reminders");
      var rest = qs.toString();
      history.replaceState(history.state, "", location.pathname + (rest ? "?" + rest : "") + location.hash);
    } catch (_) { return false; }   // can't clean the URL → don't risk opening it again and again
    openReminders();
    return true;
  }

  // ── Create / Edit Reminder overlay
  function remFormEl() { return state.root && state.root.querySelector('[data-role="rem-bg"]'); }
  function remQ(role) { return state.root && state.root.querySelector('[data-role="' + role + '"]'); }

  // opts.mode: "create" (from ⋯ → Set Reminder, or the view's + button) or "edit" (opts.item).
  function openReminderForm(opts) {
    if (!state.root) return;
    opts = opts || {};
    closeReminderForm();
    var edit = opts.mode === "edit" && opts.item;
    var f = {
      mode: edit ? "edit" : "create", id: edit ? opts.item.id : null, text: "",
      day: "", time: "", origDay: "", origTime: "", people: [], roomId: null,
      pop: null, q: "", idx: 0, err: "", perr: "", pnote: "", busy: false
    };
    if (edit) {
      var x = opts.item, d = remBaseDate(x);
      f.text = x.text || "";
      f.day = f.origDay = mediaDayStr(d);
      f.time = f.origTime = remTimeStr(d);
      f.people = (x.assignees || []).map(function (a) {
        return { email: a.email, name: mediaIsMe(a.email) ? "You" : (a.name || a.email) };
      });
    } else if (!opts.noRoom) {
      var room = state.activeRoom;
      if (room) {
        f.roomId = room.id;
        // In a person chat the other person is picked from the start (removable).
        if (!room.is_group && room.other_email && !mediaIsMe(room.other_email)) {
          f.people = [{ email: room.other_email, name: room.display_name || room.name || room.other_email }];
        }
      }
    }
    state.remForm = f;
    var title = edit ? "Edit Reminder" : "Create Reminder";
    var bg = document.createElement("div");
    bg.className = "hcx-rem-bg";
    bg.setAttribute("data-role", "rem-bg");
    bg.innerHTML =
      '<div class="hcx-rem-wrap" role="dialog" aria-modal="true" aria-label="' + title + '">' +
      '<div class="hcx-rem-title">' + title +
      '<button type="button" class="hcx-rem-x" data-act="rem-close" aria-label="Close">' + ICON.close + "</button></div>" +
      '<div class="hcx-rem-bar">' +
      '<input class="hcx-rem-text" data-role="rem-text" maxlength="' + REM_TEXT_MAX + '" autocomplete="off" aria-label="What to be reminded about" ' +
      'placeholder="@Emma review blog content by today (assign to others)" value="' + esc(f.text) + '">' +
      '<span class="hcx-rem-sep"></span>' +
      '<button type="button" class="hcx-rem-when" data-act="rem-time-open" data-role="rem-when" style="display:none"></button>' +
      '<button type="button" class="hcx-rem-ib" data-act="rem-time-open" data-role="rem-time-btn" aria-label="Choose date and time" title="Date and time">' + ICON.alarm + "</button>" +
      '<button type="button" class="hcx-rem-ib" data-act="rem-people-open" data-role="rem-people-btn" aria-label="Choose people" title="Assign to people">' + ICON.at +
      '<span class="cnt" data-role="rem-cnt" style="display:none"></span></button>' +
      '<button type="button" class="hcx-rem-set" data-act="rem-set" data-role="rem-set">' + (edit ? "SAVE" : "SET") + "</button>" +
      '<div data-role="rem-pop"></div>' +
      "</div>" +
      '<div class="hcx-rem-chips" data-role="rem-chips"></div>' +
      '<div class="hcx-rem-err" data-role="rem-err" role="alert"></div>' +
      "</div>";
    state.root.appendChild(bg);
    renderRemBar();
    var input = remQ("rem-text");
    if (input) { input.focus(); try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) {} }
  }

  function closeReminderForm() {
    var el = remFormEl();
    if (el) el.remove();
    state.remForm = null;
  }

  // Redraws everything in the bar except the text box (so typing keeps focus).
  function renderRemBar() {
    var f = state.remForm;
    if (!f || !remFormEl()) return;
    var when = remQ("rem-when"), d = remLocalDate(f.day, f.time);
    if (when) {
      when.style.display = d ? "" : "none";
      when.textContent = d ? remWhen(d) : "";
      when.title = d ? "Change date and time" : "";
    }
    var tb = remQ("rem-time-btn");
    if (tb) tb.classList.toggle("open", f.pop === "time");
    var pb = remQ("rem-people-btn");
    if (pb) {
      pb.classList.toggle("has", f.people.length > 0);
      pb.classList.toggle("open", f.pop === "people");
      pb.setAttribute("aria-label", "Choose people (" + f.people.length + " chosen)");
    }
    var cnt = remQ("rem-cnt");
    if (cnt) { cnt.style.display = f.people.length ? "" : "none"; cnt.textContent = String(f.people.length); }
    var set = remQ("rem-set");
    if (set) {
      set.disabled = f.busy || !f.text.trim();
      set.textContent = f.busy ? "…" : (f.mode === "edit" ? "SAVE" : "SET");
    }
    var chips = remQ("rem-chips");
    if (chips) {
      chips.innerHTML = f.people.length
        ? f.people.map(function (p) {
            return '<span class="hcx-rem-chip">' + esc(p.name) +
              '<button type="button" data-act="rem-chip-x" data-email="' + esc(p.email) + '" aria-label="Remove ' + esc(p.name) + '">' + ICON.close + "</button></span>";
          }).join("")
        : '<span class="hcx-rem-for">Just for you</span>';
    }
    var err = remQ("rem-err");
    if (err) err.textContent = f.err || "";
  }

  function openRemPop(kind) {
    var f = state.remForm;
    if (!f) return;
    f.pop = kind; f.perr = ""; f.pnote = "";
    if (kind === "people") { f.q = ""; f.idx = 0; }
    renderRemPop();
    renderRemBar();
    var focus = remQ(kind === "time" ? (f.day ? "rem-tm" : "rem-day") : "rem-q");
    if (focus && !(kind === "people" && remTouch())) focus.focus();
  }

  function closeRemPop(refocus) {
    var f = state.remForm;
    if (!f || !f.pop) return;
    f.pop = null;
    renderRemPop();
    renderRemBar();
    if (refocus) { var t = remQ("rem-text"); if (t) t.focus(); }
  }

  function renderRemPop() {
    var f = state.remForm, box = remQ("rem-pop");
    if (!f || !box) return;
    if (f.pop === "time") {
      var today = mediaDayStr(new Date());
      box.innerHTML =
        '<div class="hcx-rem-pop" role="dialog" aria-label="Date and time">' +
        '<label><span>Date</span><input type="date" class="hcx-input" data-role="rem-day" min="' + today + '" value="' + esc(f.day || today) + '"></label>' +
        '<label><span>Time</span><input type="time" class="hcx-input" data-role="rem-tm" value="' + esc(f.time) + '"></label>' +
        '<div class="hcx-rem-perr" data-role="rem-perr" role="alert">' + esc(f.perr) + "</div>" +
        '<div class="hcx-rem-pf"><button type="button" class="clear" data-act="rem-time-clear">Clear</button>' +
        '<button type="button" class="save" data-act="rem-time-save">Save</button></div></div>';
    } else if (f.pop === "people") {
      box.innerHTML =
        '<div class="hcx-rem-pop">' +
        '<input class="hcx-input" data-role="rem-q" type="search" autocomplete="off" placeholder="Search by name or email address" aria-label="Search people">' +
        '<div class="hcx-rem-ph">Org Users</div>' +
        '<div class="hcx-rem-plist" data-role="rem-plist" role="listbox" aria-multiselectable="true" aria-label="Org Users"></div>' +
        '<div class="hcx-rem-pnote" data-role="rem-pnote" role="status"></div></div>';
      renderRemPeople();
    } else {
      box.innerHTML = "";
    }
  }

  // Chat contacts (not me) matching the search, at most 200 rows.
  function remCandidates() {
    var f = state.remForm, q = (f && f.q || "").toLowerCase().trim();
    return (state.contacts || []).filter(function (c) {
      if (!c || !c.email || mediaIsMe(c.email)) return false;
      return !q || ((c.name || "") + " " + c.email).toLowerCase().indexOf(q) !== -1;
    }).slice(0, 200);
  }

  function renderRemPeople() {
    var f = state.remForm, list = remQ("rem-plist");
    if (!f || !list) return;
    var rows = remCandidates();
    if (f.idx >= rows.length) f.idx = Math.max(0, rows.length - 1);
    var picked = {};
    f.people.forEach(function (p) { picked[String(p.email).toLowerCase()] = true; });
    list.innerHTML = rows.length
      ? rows.map(function (c, i) {
          var sel = !!picked[String(c.email).toLowerCase()];
          return '<div class="hcx-rem-prow' + (sel ? " sel" : "") + (i === f.idx ? " on" : "") + '" role="option" aria-selected="' + sel + '" ' +
            'data-act="rem-person" data-email="' + esc(c.email) + '" data-i="' + i + '">' +
            avatarHTML(c.name || c.email, c.email, c.profilePic, "sm", c.email) +
            '<div class="hcx-mid"><div class="nm">' + esc(c.name || c.email) + '</div><div class="em">' + esc(c.email) + "</div></div>" +
            '<span class="ck">' + (sel ? ICON.check1 : "") + "</span></div>";
        }).join("")
      : '<div class="hcx-empty">' + (state.contacts.length ? "No one matches." : "No people to show yet.") + "</div>";
    var note = remQ("rem-pnote");
    if (note) note.textContent = f.pnote || "";
    var on = list.querySelector(".hcx-rem-prow.on");
    if (on && on.scrollIntoView) on.scrollIntoView({ block: "nearest" });
  }

  function remTogglePerson(email) {
    var f = state.remForm;
    if (!f || !email) return;
    var e = String(email).toLowerCase();
    var at = f.people.findIndex(function (p) { return String(p.email).toLowerCase() === e; });
    f.pnote = "";
    if (at !== -1) {
      f.people.splice(at, 1);
    } else if (f.people.length >= REM_MAX_PEOPLE) {
      f.pnote = "You can choose up to " + REM_MAX_PEOPLE + " people.";
    } else {
      var c = remContact(email);
      f.people.push({ email: c ? c.email : email, name: (c && c.name) || email });
    }
    f.err = "";
    renderRemPeople();
    renderRemBar();
  }

  function remRemovePerson(email) {
    var f = state.remForm;
    if (!f) return;
    var e = String(email || "").toLowerCase();
    f.people = f.people.filter(function (p) { return String(p.email).toLowerCase() !== e; });
    f.pnote = "";
    renderRemBar();
    if (f.pop === "people") renderRemPeople();
  }

  function remTimeSave() {
    var f = state.remForm;
    if (!f) return;
    var dayEl = remQ("rem-day"), tmEl = remQ("rem-tm");
    var day = dayEl ? dayEl.value : "", time = tmEl ? tmEl.value : "";
    var d = remLocalDate(day, time), perr = "";
    if (!day) perr = "Choose a date.";
    else if (!time) perr = "Choose a time.";
    else if (!d) perr = "That date or time isn't valid.";
    else if (d.getTime() <= Date.now()) perr = "Choose a time in the future.";
    if (perr) {
      f.perr = perr;
      var pe = remQ("rem-perr");
      if (pe) pe.textContent = perr;
      return;
    }
    f.day = day; f.time = time; f.err = "";
    closeRemPop(true);
  }

  function remTimeClear() {
    var f = state.remForm;
    if (!f) return;
    f.day = ""; f.time = "";
    closeRemPop(true);
  }

  function remSubmit() {
    var f = state.remForm;
    if (!f || f.busy) return;
    var input = remQ("rem-text");
    if (input) f.text = input.value;
    var text = f.text.trim();
    if (!text) return;
    var d = remLocalDate(f.day, f.time);
    if (!d) {   // no time yet: choose one first
      openRemPop("time");
      f.perr = "Choose when to be reminded.";
      var pe = remQ("rem-perr");
      if (pe) pe.textContent = f.perr;
      return;
    }
    var timeChanged = f.mode === "create" || f.day !== f.origDay || f.time !== f.origTime;
    if (timeChanged && d.getTime() <= Date.now()) {
      f.err = "Choose a time in the future.";
      renderRemBar();
      return;
    }
    var body = { text: text, assignees: f.people.map(function (p) { return p.email; }) };
    if (timeChanged) body.remind_at = mediaIso(d);   // viewer's offset for that date (DST-safe)
    var req;
    if (f.mode === "edit") {
      req = apiFetch("PATCH", "/api/chat/reminders/" + encodeURIComponent(f.id), body);
    } else {
      if (f.roomId != null) body.room_id = f.roomId;
      req = apiPost("/api/chat/reminders", body);
    }
    f.busy = true; f.err = "";
    renderRemBar();
    req.then(function () {
      if (state.remForm !== f) return;
      closeReminderForm();
      toast(f.mode === "edit" ? "Reminder updated" : "Reminder set");
      refreshReminderCount(true);
      if (state.remView) loadReminders();
    }).catch(function (e) {
      if (state.remForm !== f) return;
      f.busy = false;
      f.err = (e && e.message) || "Couldn't save the reminder. Please try again.";
      renderRemBar();
    });
  }

  // Keys inside the overlay. Returns true when handled.
  function remFormKey(e, role) {
    var f = state.remForm;
    if (!f || !remFormEl()) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      if (f.pop) closeRemPop(true); else closeReminderForm();
      return true;
    }
    if (role === "rem-q") {
      var n = remCandidates().length;
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
        e.preventDefault();
        f.idx = (f.idx + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        renderRemPeople();
        return true;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        var row = remCandidates()[f.idx];
        if (row) remTogglePerson(row.email);
        return true;
      }
      return false;
    }
    if (e.key === "Enter" && role === "rem-text") { e.preventDefault(); remSubmit(); return true; }
    if (e.key === "Enter" && (role === "rem-day" || role === "rem-tm")) { e.preventDefault(); remTimeSave(); return true; }
    return false;
  }

  // ── ⏰ Reminders view (For me / Assigned to others), in the conversation area.
  function remViewEl() { return state.root && state.root.querySelector('[data-role="rem-body"]'); }
  function remAlive(rv) { return !!rv && state.remView === rv && !!remViewEl(); }

  function openReminders() {
    if (!state.root) return;
    var rv = state.remView;
    if (remAlive(rv)) {
      // Already open: back to "For me" and reload, don't build it again.
      rv.tab = "mine"; rv.showDone = false;
      state.root.classList.add("show-convo");
      loadReminders();
      return;
    }
    if (state.activeRoomId != null) closeActiveRoom();
    var main = state.root.querySelector('[data-role="main"]');
    if (!main) return;
    state.remView = rv = { tab: "mine", showDone: false, due: [], items: [], loading: true, error: false, seq: 0 };
    main.innerHTML =
      '<div class="hcx-head">' +
      '  <button class="hcx-iconbtn back" data-act="back" title="Back">' + ICON.back + "</button>" +
      '  <span class="hcx-av lg hcx-remav">' + ICON.alarm + "</span>" +
      '  <div class="hcx-hinfo"><div class="hcx-hn">Reminders</div><div class="hcx-hm">Your reminders, and the ones you set for others</div></div>' +
      '  <button class="hcx-hbtn primary" data-act="rem-new" title="Set a reminder">' + ICON.plus + " Set a reminder</button>" +
      "</div>" +
      '<div class="hcx-remtabs" role="tablist" data-role="rem-tabs"></div>' +
      '<div class="hcx-rembody" data-role="rem-body"></div>' +
      '<div class="hcx-remfoot"><button type="button" class="hcx-remdone" data-act="rem-done-toggle" data-role="rem-done"></button></div>';
    state.root.classList.add("show-convo");
    renderList();   // highlight the ⏰ Reminders row
    loadReminders();
  }

  function remGet(scope, status) {
    return apiGet("/api/chat/reminders?scope=" + scope + "&status=" + status)
      .then(function (list) { return (Array.isArray(list) ? list : []).map(remStamp); });
  }
  // "Assigned to others" keeps reminders with at least one person who isn't me.
  function remForOthers(x) { return (x.assignees || []).some(function (a) { return !mediaIsMe(a.email); }); }

  function loadReminders() {
    var rv = state.remView;
    if (!rv) return;
    var seq = ++rv.seq;
    rv.loading = true; rv.error = false;
    renderReminders();
    var reqs = rv.tab === "mine"
      ? (rv.showDone ? [remGet("mine", "completed")] : [remGet("mine", "due"), remGet("mine", "upcoming")])
      : [remGet("created", rv.showDone ? "completed" : "upcoming")];
    Promise.all(reqs).then(function (res) {
      if (state.remView !== rv || seq !== rv.seq) return;   // closed, or a newer load took over
      if (rv.tab === "mine" && !rv.showDone) {
        rv.due = res[0];
        var dueIds = {};
        rv.due.forEach(function (x) { dueIds[x.id] = true; });
        // "upcoming" also lists due ones: keep only those not delivered yet.
        rv.items = res[1].filter(function (x) { var own = remOwn(x); return !dueIds[x.id] && !(own && own.notified); });
        remSetDue(rv.due.length);
      } else {
        rv.due = [];
        rv.items = rv.tab === "mine" ? res[0] : res[0].filter(remForOthers);
      }
      rv.loading = false;
      renderReminders();
    }).catch(function () {
      if (state.remView !== rv || seq !== rv.seq) return;
      rv.loading = false; rv.error = true;
      renderReminders();
    });
  }

  function remFind(rid) {
    var rv = state.remView;
    if (!rv) return null;
    var lists = [rv.due, rv.items];
    for (var i = 0; i < lists.length; i++) {
      var at = lists[i].findIndex(function (x) { return String(x.id) === String(rid); });
      if (at !== -1) return { list: lists[i], at: at, item: lists[i][at], isDue: lists[i] === rv.due };
    }
    return null;
  }

  function renderReminders() {
    var rv = state.remView, body = remViewEl();
    if (!rv || !body) return;
    var tabs = remQ("rem-tabs");
    if (tabs) {
      tabs.innerHTML = [["mine", "For me"], ["others", "Assigned to others"]].map(function (t) {
        var on = rv.tab === t[0];
        return '<button type="button" role="tab" class="hcx-remtab' + (on ? " on" : "") + '" aria-selected="' + on + '" data-act="rem-tab" data-tab="' + t[0] + '">' + t[1] + "</button>";
      }).join("");
    }
    var done = remQ("rem-done");
    if (done) {
      done.classList.toggle("on", rv.showDone);
      done.setAttribute("aria-pressed", String(rv.showDone));
      done.innerHTML = ICON.check1 + (rv.showDone ? " Hide completed" : " Show completed");
    }
    if (rv.loading && !rv.items.length && !rv.due.length) { body.innerHTML = '<div class="hcx-empty">Loading…</div>'; return; }
    if (rv.error) {
      body.innerHTML = '<div class="hcx-empty">Couldn\'t load reminders.<small><button type="button" class="hcx-remlink" data-act="rem-retry">Try again</button></small></div>';
      return;
    }
    var html = "";
    if (rv.tab === "mine" && !rv.showDone) {
      if (rv.due.length) html += '<div class="hcx-remsec">Due now</div>' + rv.due.map(remCardHTML).join("");
      if (rv.items.length) html += (rv.due.length ? '<div class="hcx-remsec" style="margin-top:18px">Upcoming</div>' : "") + remGroupsHTML(rv.items, remMineRowHTML, false);
      if (!rv.due.length && !rv.items.length) {
        html = '<div class="hcx-empty">You\'re all caught up.<small>No reminders due and nothing coming up. Use ⋯ → Set Reminder in any chat, or “Set a reminder” above.</small></div>';
      } else if (!rv.items.length) {
        html += '<div class="hcx-remnote">Nothing else coming up.</div>';
      }
    } else if (rv.tab === "mine") {
      html = rv.items.length ? remGroupsHTML(rv.items, remMineRowHTML, false)
        : '<div class="hcx-empty">No completed reminders.<small>Reminders you mark as complete show up here.</small></div>';
    } else {
      html = rv.items.length ? remGroupsHTML(rv.items, remOthersRowHTML, true)
        : rv.showDone
        ? '<div class="hcx-empty">No completed reminders you set for others.</div>'
        : '<div class="hcx-empty">You haven\'t set reminders for others.<small>Use the @ button when you set a reminder to assign it to someone.</small></div>';
    }
    body.innerHTML = html;
  }

  // Group rows by their local day (viewer's timezone), in the API's order.
  function remGroupsHTML(items, rowFn, base) {
    var groups = [], byKey = {};
    items.forEach(function (x) {
      var d = base ? remBaseDate(x) : new Date(x._due);
      var key = mediaDayStr(d);
      if (!byKey[key]) { byKey[key] = { label: remDayLabel(d), rows: [] }; groups.push(byKey[key]); }
      byKey[key].rows.push(rowFn(x, d));
    });
    return groups.map(function (g) { return '<div class="hcx-remday">' + esc(g.label) + "</div>" + g.rows.join(""); }).join("");
  }

  function remRoomHTML(x) {
    if (!x.room_id || !x.room_label) return "";
    return "<span>In " + esc(x.room_label) + ' · <button type="button" class="hcx-remlink" data-act="rem-goto" data-room-id="' + esc(x.room_id) + '">Go to chat</button></span>';
  }
  function remSetByHTML(x) {
    return mediaIsMe(x.created_by) ? "" : "<span>Set by " + esc(x.created_by_name || x.created_by) + "</span>";
  }

  // Due card, like Cliq's Taz message.
  function remCardHTML(x) {
    var rid = esc(x.id);
    var sub = [remSetByHTML(x), remRoomHTML(x)].filter(Boolean).join("");
    return '<div class="hcx-remcard" data-rid="' + rid + '">' +
      "<div>Hi " + esc(remFirstName()) + ", here's your reminder!</div>" +
      '<div class="txt">' + esc(x.text) + "</div>" +
      (sub ? '<div class="sub">' + sub + "</div>" : "") +
      "<div>What would you like to do?</div>" +
      '<div class="acts"><button type="button" class="hcx-rembtn" data-act="rem-complete" data-rid="' + rid + '">Mark as Complete</button>' +
      "<span>or</span><span>Snooze -</span>" +
      REM_SNOOZES.map(function (s) {
        return '<button type="button" class="hcx-rembtn" data-act="rem-snooze" data-rid="' + rid + '" data-min="' + s.min + '">' + s.label + "</button>";
      }).join("") + "</div></div>";
  }

  // "For me" row: upcoming (○ to complete) or completed (Undo).
  function remMineRowHTML(x, d) {
    var rid = esc(x.id), own = remOwn(x), done = !!(own && own.completed_at);
    var over = !done && remOverdue(x, d);
    var others = (x.assignees || []).filter(function (a) { return !mediaIsMe(a.email); });
    var when = own && own.snoozed_until && !done ? "Snoozed until " + remWhen(d) : fmtTimeOf(d);
    var meta = '<span class="when">' + ICON.alarm + esc(when) + "</span>" +
      (others.length ? "<span>With " + esc(others.map(function (a) { return a.name || a.email; }).join(", ")) + "</span>" : "") +
      remSetByHTML(x) + remRoomHTML(x);
    return '<div class="hcx-remrow' + (over ? " over" : "") + (done ? " done" : "") + '" data-rid="' + rid + '">' +
      (done
        ? '<span class="hcx-remck on" aria-hidden="true">' + ICON.check1 + "</span>"
        : '<button type="button" class="hcx-remck" data-act="rem-complete" data-rid="' + rid + '" aria-label="Mark as complete" title="Mark as complete"></button>') +
      '<div class="body"><div class="txt">' + esc(x.text) + '</div><div class="meta">' + meta + "</div></div>" +
      (done ? '<div class="acts"><button type="button" class="hcx-mini" data-act="rem-undo" data-rid="' + rid + '">Undo</button></div>' : "") +
      "</div>";
  }

  // "Assigned to others" row: each person's status, Edit / Delete.
  function remOthersRowHTML(x, d) {
    var rid = esc(x.id);
    var allDone = (x.assignees || []).every(function (a) { return !!a.completed_at; });
    var over = !allDone && d.getTime() < Date.now();
    var ppl = (x.assignees || []).map(function (a) {
      var nm = mediaIsMe(a.email) ? "You" : (a.name || a.email);
      return a.completed_at
        ? '<span class="hcx-remp ok">✓ ' + esc(nm) + " · done</span>"
        : '<span class="hcx-remp">' + esc(nm) + " · waiting</span>";
    }).join("");
    return '<div class="hcx-remrow' + (over ? " over" : "") + '" data-rid="' + rid + '">' +
      '<span class="hcx-remicon">' + ICON.alarm + "</span>" +
      '<div class="body"><div class="txt">' + esc(x.text) + "</div>" +
      '<div class="meta"><span class="when">' + esc(remWhen(d)) + "</span>" + remRoomHTML(x) + "</div>" +
      '<div class="hcx-remppl">' + ppl + "</div></div>" +
      '<div class="acts">' + (allDone ? "" : '<button type="button" class="hcx-mini" data-act="rem-edit" data-rid="' + rid + '">Edit</button>') +
      '<button type="button" class="hcx-mini danger" data-act="rem-delete" data-rid="' + rid + '">Delete</button></div></div>';
  }

  // Take a row out now; put it back (same place) if the request fails.
  function remOptimistic(rid, request, onOk, failMsg) {
    var rv = state.remView, hit = remFind(rid);
    if (!rv || !hit) return;
    hit.list.splice(hit.at, 1);
    if (hit.isDue) remSetDue(rv.due.length);
    renderReminders();
    request().then(function (res) {
      refreshReminderCount(true);
      if (onOk) onOk(res, hit.item);
    }).catch(function (e) {
      if (state.remView === rv) {
        hit.list.splice(Math.min(hit.at, hit.list.length), 0, hit.item);
        if (hit.isDue) remSetDue(rv.due.length);
        renderReminders();
      }
      toast((e && e.message) || failMsg);
    });
  }

  function remPostUrl(rid, what) { return "/api/chat/reminders/" + encodeURIComponent(rid) + "/" + what; }

  function remComplete(rid) {
    remOptimistic(rid, function () { return apiPost(remPostUrl(rid, "complete"), {}); }, function () {
      toast("Marked as complete", "Undo", function () { remUncomplete(rid); });
    }, "Couldn't mark it as complete.");
  }

  function remUncomplete(rid) {
    apiPost(remPostUrl(rid, "uncomplete"), {}).then(function () {
      refreshReminderCount(true);
      if (state.remView) loadReminders();
    }).catch(function (e) { toast((e && e.message) || "Couldn't undo."); });
  }

  function remSnooze(rid, minutes) {
    var s = REM_SNOOZES.find(function (o) { return o.min === minutes; });
    if (!s) return;
    remOptimistic(rid, function () { return apiPost(remPostUrl(rid, "snooze"), { minutes: minutes }); }, function () {
      toast("Snoozed for " + s.label.toLowerCase());
      if (state.remView) loadReminders();   // it shows again under Upcoming
    }, "Couldn't snooze the reminder.");
  }

  function remUndo(rid) {
    remOptimistic(rid, function () { return apiPost(remPostUrl(rid, "uncomplete"), {}); }, function () {
      toast("Moved back to your reminders");
    }, "Couldn't undo.");
  }

  function remDelete(rid) {
    if (!confirm("Delete this reminder for everyone?")) return;
    remOptimistic(rid, function () { return apiFetch("DELETE", "/api/chat/reminders/" + encodeURIComponent(rid)); }, function () {
      toast("Reminder deleted");
    }, "Couldn't delete the reminder.");
  }

  function remGoTo(roomId) {
    if (!openRoomAt(roomId)) toast("That chat isn't available any more.");
  }

  // Every data-act starting with "rem-".
  function handleRemAct(act, el, e) {
    var rid = el.getAttribute("data-rid");
    var rv = state.remView, f = state.remForm;
    switch (act) {
      case "rem-open": return openReminders();
      case "rem-new": return openReminderForm({ mode: "create", noRoom: true });
      case "rem-close": return closeReminderForm();
      case "rem-time-open":
        if (!f) return;
        return f.pop === "time" ? closeRemPop(true) : openRemPop("time");
      case "rem-people-open":
        if (!f) return;
        return f.pop === "people" ? closeRemPop(true) : openRemPop("people");
      case "rem-time-save": return remTimeSave();
      case "rem-time-clear": return remTimeClear();
      case "rem-person":
        if (!f) return;
        f.idx = Number(el.getAttribute("data-i")) || 0;
        remTogglePerson(el.getAttribute("data-email"));
        if (!remTouch()) { var q = remQ("rem-q"); if (q) q.focus(); }
        return;
      case "rem-chip-x": e.stopPropagation(); return remRemovePerson(el.getAttribute("data-email"));
      case "rem-set": return remSubmit();
      case "rem-tab":
        if (!rv) return;
        rv.tab = el.getAttribute("data-tab") === "others" ? "others" : "mine";
        rv.showDone = false; rv.items = []; rv.due = [];
        return loadReminders();
      case "rem-done-toggle":
        if (!rv) return;
        rv.showDone = !rv.showDone; rv.items = []; rv.due = [];
        return loadReminders();
      case "rem-retry": return loadReminders();
      case "rem-complete": return remComplete(rid);
      case "rem-snooze": return remSnooze(rid, Number(el.getAttribute("data-min")));
      case "rem-undo": return remUndo(rid);
      case "rem-delete": return remDelete(rid);
      case "rem-edit":
        var hit = remFind(rid);
        if (hit) openReminderForm({ mode: "edit", item: hit.item });
        return;
      case "rem-goto": return remGoTo(el.getAttribute("data-room-id"));
    }
  }

  // ── deep link: /employees/chat?room=<id>&msg=<id> (mention notifications)
  // Also /employees/chat?tab=pins|direct|channels|threads|people — used by the
  // chat shortcut bar at the bottom of the HRMS sidebar (hrms-chat-dock.js).
  // And /employees/chat?reminders=1 (reminder bell notifications).
  // And /employees/chat?profile=<email> (Copy Profile Link → contact card).
  function applyDeepLink() {
    checkReminderLink();
    checkProfileLink();
    var qs;
    try { qs = new URLSearchParams(location.search); } catch (_) { return; }
    var tab = qs.get("tab");
    var room = qs.get("room");
    if (!tab && !room) return;
    if (tab && ["pins", "direct", "channels", "threads", "people"].indexOf(tab) !== -1) {
      state.tab = tab;
      if (tab === "threads") loadThreads();
      if (tab === "pins") loadMyPins();
      syncTabs();
    }
    var msg = qs.get("msg");
    var done = !room || openRoomAt(room, msg ? { msg: msg } : null);
    if (done) {
      try { history.replaceState(history.state, "", location.pathname); } catch (_) {}
    }
  }

  function scrollBottom() {
    var area = areaEl();
    if (!area) return;
    // Now, so a re-render right after this one sees "at bottom"; and again
    // next frame, once images/fonts have settled the final height.
    area.scrollTop = area.scrollHeight;
    requestAnimationFrame(function () { area.scrollTop = area.scrollHeight; });
  }

  function ingestMessage(m) {
    // De-dupe by real id.
    if (m.id != null && state.knownIds["id_" + m.id]) return;
    // Reconcile an optimistic (pending) message that this echoes.
    if (m.sender_email === state.me.email) {
      for (var i = 0; i < state.pending.length; i++) {
        var p = state.pending[i];
        if (p.message === (m.message || "") && (p.att || "") === (m.attachment_name || "")) {
          var idx = state.messages.indexOf(p.ref);
          if (idx !== -1) state.messages[idx] = stampMsg(m);
          state.pending.splice(i, 1);
          if (m.id != null) state.knownIds["id_" + m.id] = true;
          renderMessages();
          return;
        }
      }
    }
    if (m.id != null) state.knownIds["id_" + m.id] = true;
    state.messages.push(stampMsg(m));
    renderMessages();
    bumpRoomPreview(state.activeRoomId, m);
    reportIncoming(m);
  }

  function applyEdit(id, text) {
    var m = state.messages.find(function (x) { return String(x.id) === String(id); });
    if (m) {
      m.message = text;
      m.edited = true;
      renderMessages();
      refreshLastPreview();
    }
  }

  function applyDelete(id) {
    var m = state.messages.find(function (x) { return String(x.id) === String(id); });
    if (m) {
      m.is_deleted = true;
      m.message = "";
      m.attachment_url = "";
      renderMessages();
      refreshLastPreview();
    }
  }

  // Keep the sidebar's last-message preview in sync after an edit/delete.
  function refreshLastPreview() {
    if (!state.messages.length) return;
    bumpRoomPreview(state.activeRoomId, state.messages[state.messages.length - 1]);
  }

  // ───────────────────────────────────────────── pin / reply
  function snippetOf(m) {
    if (!m) return "";
    if (m.is_deleted) return "This message was deleted";
    if (m.message) return m.message;
    if (m.attachment_name) return "📎 " + m.attachment_name;
    return "";
  }

  // A pin counts as active only while flagged AND still inside its 30-day
  // window. The server sends is_pin_active; if it's missing (legacy payloads)
  // fall back to the raw flag plus a local expiry check.
  function isActivePin(m) {
    if (!m || !m.is_pinned || m.is_deleted) return false;
    if (typeof m.is_pin_active === "boolean") return m.is_pin_active;
    if (m.pin_expires_at) {
      var exp = parseDate(m.pin_expires_at);
      if (exp && exp.getTime() <= new Date().getTime()) return false;
    }
    return true;
  }

  // Only the person who pinned a message may unpin it.
  function canUnpin(m) {
    return !!m && (m.pinned_by || "").toLowerCase() === (state.me.email || "").toLowerCase();
  }

  function renderPins() {
    if (!state.root) return;
    var strip = state.root.querySelector('[data-role="pins"]');
    if (!strip) return;
    var pinned = state.messages.filter(isActivePin);
    if (!pinned.length) { strip.style.display = "none"; strip.innerHTML = ""; return; }
    strip.style.display = "flex";
    strip.innerHTML = pinned.map(function (m) {
      var who = m.sender_email === state.me.email ? "You" : (m.sender_name || (m.sender_email || "").split("@")[0]);
      // Unpin control is shown only to whoever pinned the message.
      var unpinBtn = canUnpin(m)
        ? '<button class="px" data-act="msg-unpin" data-mid="' + esc(m.id) + '" aria-label="Unpin message" title="Unpin">' + ICON.close + "</button>"
        : "";
      return (
        '<div class="hcx-pin-row" data-act="jump" data-mid="' + esc(m.id) + '">' +
        '<span class="pi">' + ICON.pin + "</span>" +
        '<span class="pm"><b>' + esc(who) + ":</b> " + esc(snippetOf(m)) + "</span>" +
        unpinBtn +
        "</div>"
      );
    }).join("");
  }

  function pinMessage(id, pin) {
    var m = state.messages.find(function (x) { return String(x.id) === String(id); });
    if (!m) return;
    // Guard the unpin path client-side too (the server also enforces it).
    if (!pin && isActivePin(m) && !canUnpin(m)) {
      alert("Only the person who pinned this message can unpin it.");
      return;
    }
    applyPin(id, pin, pin ? state.me.email : null); // optimistic
    apiFetch("POST", "/api/chat/message/" + id + "/pin", { email: state.me.email, pin: pin })
      .then(function (res) {
        if (res && res.id != null) {
          var mm = state.messages.find(function (x) { return String(x.id) === String(res.id); });
          if (mm) {
            mm.is_pinned = !!res.is_pinned;
            mm.pinned_by = res.pinned_by || null;
            mm.pin_expires_at = res.pin_expires_at || null;
            mm.is_pin_active = !!res.is_pinned;
            renderMessages();
          }
        }
      })
      .catch(function (e) {
        applyPin(id, !pin, !pin ? state.me.email : null); // revert
        alert(e.message);
      });
  }

  function applyPin(id, isPinned, pinnedBy) {
    if (state.myPinsLoaded) loadMyPins();
    var m = state.messages.find(function (x) { return String(x.id) === String(id); });
    if (m) {
      m.is_pinned = !!isPinned;
      m.is_pin_active = !!isPinned;
      if (isPinned) { if (pinnedBy !== undefined) m.pinned_by = pinnedBy; }
      else { m.pinned_by = null; m.pin_expires_at = null; }
      renderMessages();
    }
  }

  function jumpToMessage(id) {
    ensureRendered(id);
    var row = state.root.querySelector('.hcx-msg[data-mid="' + id + '"]');
    if (!row) return;
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.add("jump-flash");
    setTimeout(function () { row.classList.remove("jump-flash"); }, 1300);
  }

  function startReply(id) {
    var m = state.messages.find(function (x) { return String(x.id) === String(id); });
    if (!m || m.is_deleted) return;
    state.replyingTo = m;
    renderReplyBar();
    var input = state.root.querySelector('[data-role="input"]');
    if (input) input.focus();
  }

  function cancelReply() {
    state.replyingTo = null;
    renderReplyBar();
  }

  function renderReplyBar() {
    if (!state.root) return;
    var bar = state.root.querySelector('[data-role="replybar"]');
    if (!bar) return;
    var m = state.replyingTo;
    if (!m) { bar.style.display = "none"; bar.innerHTML = ""; return; }
    var who = m.sender_email === state.me.email ? "You" : (m.sender_name || (m.sender_email || "").split("@")[0]);
    bar.style.display = "flex";
    bar.innerHTML =
      '<span class="rb-l"></span>' +
      '<span class="' + "rb-mid" + '"><div class="rb-n">Replying to ' + esc(who) + '</div>' +
      '<div class="rb-t">' + esc(snippetOf(m)) + "</div></span>" +
      '<button class="rb-x" data-act="reply-cancel" title="Cancel">' + ICON.close + "</button>";
  }

  function previewText(m) {
    if (m.is_deleted) return "This message was deleted";
    if (m.message) return m.message;
    if (m.attachment_name) return "📎 " + m.attachment_name;
    return "";
  }

  function bumpRoomPreview(roomId, m) {
    var r = state.rooms.find(function (x) { return String(x.id) === String(roomId); });
    if (r) {
      r.last_message = previewText(m);
      r.last_sender = m.sender_email;
      r.last_time = m.created_at;
      renderList();
    }
  }

  // ───────────────────────────────────────────── send
  function sendMessage() {
    var input = state.root.querySelector('[data-role="input"]');
    if (!input || !state.activeRoomId) return;
    var text = input.value.trim();
    // A staged attachment is sent through the existing file path, with the
    // typed text (if any) as its caption.
    if (state.pendingFile) {
      var pf = state.pendingFile;
      state.pendingFile = null;
      renderAttPreview();
      sendFile(pf.file, pf.dataUrl, text);
      return;
    }
    if (!text) return;
    input.value = "";
    autoresize(input);
    resetDictationBuffer();

    var replyTo = state.replyingTo;
    cancelReply();
    var mentioned = mentionsIn(text);
    state.mentions = {};
    closeMentionPop();

    var now = new Date().toISOString();
    var temp = {
      id: null,
      sender_email: state.me.email,
      sender_name: state.me.name || state.me.email.split("@")[0],
      message: text,
      created_at: now,
      is_read: false,
    };
    if (replyTo) {
      temp.reply_to_id = replyTo.id;
      temp.reply_to_sender = replyTo.sender_email === state.me.email ? "You" : (replyTo.sender_name || "");
      temp.reply_to_text = snippetOf(replyTo);
    }
    stampMsg(temp);
    state.messages.push(temp);
    state.pending.push({ message: text, att: "", ref: temp });
    state.forceBottom = true;
    renderMessages();
    bumpRoomPreview(state.activeRoomId, temp);

    // A reply carries extra fields the WebSocket send path doesn't handle, so
    // replies always go via REST. Plain text prefers the socket.
    if (!replyTo && !mentioned.length && state.ws && state.ws.readyState === 1 && String(state.wsRoomId) === String(state.activeRoomId)) {
      try {
        state.ws.send(JSON.stringify({
          sender_email: state.me.email,
          sender_name: temp.sender_name,
          message: text,
        }));
        return;
      } catch (_) {}
    }
    var payload = {
      sender_email: state.me.email,
      sender_name: temp.sender_name,
      message: text,
    };
    if (replyTo) payload.reply_to_id = replyTo.id;
    if (mentioned.length) payload.mentions = mentioned;
    apiPost("/api/chat/messages/" + state.activeRoomId, payload)
      .then(function (saved) { reconcileSaved(temp, saved); })
      .catch(function (e) { console.warn("[hcx] send failed", e); });
  }

  function reconcileSaved(temp, saved) {
    var i = state.pending.findIndex(function (p) { return p.ref === temp; });
    if (i !== -1) state.pending.splice(i, 1);
    var idx = state.messages.indexOf(temp);
    if (idx !== -1 && saved && saved.id != null) {
      state.messages[idx] = stampMsg(saved);
      state.knownIds["id_" + saved.id] = true;
      renderMessages();
    }
  }

  // How long after sending a message it can still be edited/deleted.
  // Keep this in sync with CHAT_EDIT_WINDOW in api/views.py.
  var EDIT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

  // Stamp a message with a timezone-proof age reference the moment it enters
  // our state: the server tells us how old it was (age_seconds), and we record
  // when we received it. Everything after is duration math — no wall-clock
  // comparison across the server/browser timezone gap.
  function stampMsg(m) {
    if (!m) return m;
    m._recvAt = new Date().getTime();
    m._ageMs = (typeof m.age_seconds === "number") ? m.age_seconds * 1000 : 0;
    return m;
  }

  function msgAgeMs(m) {
    var base = (m && typeof m._ageMs === "number") ? m._ageMs : 0;
    var since = (m && m._recvAt) ? (new Date().getTime() - m._recvAt) : 0;
    return base + since;
  }

  // The message's real moment, rendered in the browser's own timezone.
  function msgDate(m) {
    if (m && typeof m._recvAt === "number" && typeof m._ageMs === "number") {
      return new Date(m._recvAt - m._ageMs);
    }
    return parseDate(m && m.created_at);
  }

  function withinEditWindow(m) {
    if (!m || m.id == null || m.is_deleted) return false;
    return msgAgeMs(m) < EDIT_WINDOW_MS;
  }

  // Remove only the edit/delete buttons once the window closes (reply + pin
  // stay available), without a full re-render so scroll position is untouched.
  function pruneExpiredActions() {
    if (!state.root) return;
    var rows = state.root.querySelectorAll(".hcx-msg[data-mid]");
    rows.forEach(function (row) {
      if (withinEditWindow(findMsgById(row.getAttribute("data-mid")))) return;
      var acts = row.querySelector(".hcx-actions");
      if (!acts) return;
      var e = acts.querySelector('[data-act="msg-edit"]');
      if (e) e.remove();
      var d = acts.querySelector('[data-act="msg-delete"]');
      if (d) d.remove();
    });
  }

  function findMsgById(id) {
    return state.messages.find(function (x) { return String(x.id) === String(id); });
  }

  // ───────────────────────────────────────────── file sharing
  var MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB (covers short videos, PDFs, etc.)

  function handleFilePick(fileInput) {
    var file = fileInput.files && fileInput.files[0];
    fileInput.value = ""; // allow re-selecting the same file later
    if (!file || !state.activeRoomId) return;
    stageFile(file);
  }

  // Stage a File in the composer with a removable preview. Nothing is stored
  // in JS state beyond the browser's own File handle + a data URL used only for
  // the local thumbnail; the bytes are uploaded through the existing REST
  // attachment path when the user presses Send.
  function stageFile(file) {
    if (!file || !state.activeRoomId) return;
    if (file.size > MAX_FILE_BYTES) {
      alert("File is too large. Please choose a file under 50 MB.");
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      state.pendingFile = { file: file, dataUrl: reader.result };
      renderAttPreview();
      var input = state.root && state.root.querySelector('[data-role="input"]');
      if (input) input.focus();
    };
    reader.onerror = function () { alert("Could not read that file."); };
    reader.readAsDataURL(file);
  }

  function clearPendingFile() {
    state.pendingFile = null;
    renderAttPreview();
  }

  function renderAttPreview() {
    if (!state.root) return;
    var wrap = state.root.querySelector('[data-role="attwrap"]');
    if (!wrap) return;
    var pf = state.pendingFile;
    if (!pf) { wrap.innerHTML = ""; return; }
    var f = pf.file;
    var isImg = (f.type || "").indexOf("image/") === 0;
    var thumb = isImg
      ? '<img src="' + esc(pf.dataUrl) + '" alt="">'
      : '<span class="ai">' + ICON.file + "</span>";
    var kb = f.size < 1024 * 1024
      ? Math.max(1, Math.round(f.size / 1024)) + " KB"
      : (f.size / 1048576).toFixed(1) + " MB";
    wrap.innerHTML =
      '<div class="hcx-attpreview">' + thumb +
      '<span class="an">' + esc(f.name) + '<div class="as">' + esc(kb) + " · ready to send</div></span>" +
      '<button class="ax" data-act="att-remove" aria-label="Remove attachment" title="Remove">' + ICON.close + "</button>" +
      "</div>";
  }

  function sendFile(file, dataUrl, captionArg) {
    var input = state.root.querySelector('[data-role="input"]');
    var caption = (captionArg != null) ? captionArg : (input ? input.value.trim() : "");
    if (input) { input.value = ""; autoresize(input); resetDictationBuffer(); }
    var replyTo = state.replyingTo;
    cancelReply();

    var now = new Date().toISOString();
    var temp = {
      id: null,
      sender_email: state.me.email,
      sender_name: state.me.name || state.me.email.split("@")[0],
      message: caption,
      created_at: now,
      is_read: false,
      attachment_name: file.name,
      attachment_type: file.type || "application/octet-stream",
      attachment_url: dataUrl, // local preview until the server confirms
    };
    if (replyTo) {
      temp.reply_to_id = replyTo.id;
      temp.reply_to_sender = replyTo.sender_email === state.me.email ? "You" : (replyTo.sender_name || "");
      temp.reply_to_text = snippetOf(replyTo);
    }
    stampMsg(temp);
    state.messages.push(temp);
    state.pending.push({ message: caption, att: file.name, ref: temp });
    state.forceBottom = true;
    renderMessages();
    bumpRoomPreview(state.activeRoomId, temp);

    // Files always go via REST (the socket path handles text only).
    apiPost("/api/chat/messages/" + state.activeRoomId, {
      sender_email: state.me.email,
      sender_name: temp.sender_name,
      message: caption,
      attachment_name: file.name,
      attachment_type: temp.attachment_type,
      attachment_data: dataUrl,
      reply_to_id: (replyTo ? replyTo.id : undefined),
    })
      .then(function (saved) { reconcileSaved(temp, saved); })
      .catch(function (e) {
        console.warn("[hcx] file send failed", e);
        alert("Could not send file: " + e.message);
      });
  }

  // ───────────────────────────────────────────── composer tools (^) menu
  function toolsBtn() { return state.root && state.root.querySelector('[data-role="tools-btn"]'); }
  function toolsMenuEl() { return state.root && state.root.querySelector('[data-role="tools-menu"]'); }

  function toggleToolsMenu() {
    if (state.toolsOpen) closeToolsMenu();
    else openToolsMenu();
  }

  function openToolsMenu() {
    var menu = toolsMenuEl(), btn = toolsBtn();
    if (!menu || !btn) return;
    closePopovers();
    menu.style.display = "flex";
    menu.innerHTML =
      '<button class="hcx-tbtn" data-act="tool-file" role="menuitem" aria-label="Attach a file">' + ICON.paperclip + "<span>File</span></button>" +
      '<button class="hcx-tbtn" data-act="tool-camera" role="menuitem" aria-label="Take a photo">' + ICON.camera + "<span>Camera</span></button>" +
      '<button class="hcx-tbtn" data-act="tool-translate" role="menuitem" aria-label="Translate message">' + ICON.globe + "<span>Translate</span></button>" +
      '<button class="hcx-tbtn" data-act="tool-emoji" role="menuitem" aria-label="Insert emoji">' + ICON.smile + "<span>Emoji</span></button>";
    btn.innerHTML = ICON.caretDown;
    btn.classList.add("on");
    btn.setAttribute("aria-expanded", "true");
    state.toolsOpen = true;
  }

  // Close the tools menu and any open emoji/translate popover, resetting the
  // ^ button back to its closed (chevron-up) state.
  function closeToolsMenu() {
    var menu = toolsMenuEl(), btn = toolsBtn();
    closePopovers();
    if (menu) { menu.style.display = "none"; }
    if (btn) {
      btn.innerHTML = ICON.caretUp;
      btn.classList.remove("on");
      btn.setAttribute("aria-expanded", "false");
    }
    state.toolsOpen = false;
  }

  function closePopovers() {
    if (!state.root) return;
    var wrap = state.root.querySelector(".hcx-toolswrap");
    if (!wrap) return;
    wrap.querySelectorAll(".hcx-pop").forEach(function (p) { p.remove(); });
  }

  // Mount a popover (emoji grid / language list) into the tools cluster.
  function mountPopover(html, extraClass) {
    var wrap = state.root && state.root.querySelector(".hcx-toolswrap");
    if (!wrap) return null;
    closePopovers();
    var menu = toolsMenuEl();
    if (menu) menu.style.display = "none";
    var pop = document.createElement("div");
    pop.className = "hcx-pop " + (extraClass || "");
    pop.innerHTML = html;
    wrap.appendChild(pop);
    return pop;
  }

  // ───────────────────────────────────────────── emoji picker
  function openEmoji() {
    var html =
      '<div class="hcx-emojigrid" role="listbox" aria-label="Emoji">' +
      EMOJI_SET.map(function (em) {
        return '<button type="button" data-act="emoji-pick" data-emoji="' + esc(em) + '" aria-label="' + esc(em) + '">' + em + "</button>";
      }).join("") +
      "</div>";
    mountPopover(html, "hcx-emojipop");
    state.toolsOpen = true;
    var btn = toolsBtn();
    if (btn) { btn.classList.add("on"); btn.innerHTML = ICON.caretDown; btn.setAttribute("aria-expanded", "true"); }
  }

  // Insert an emoji at the caret without disturbing the rest of the text; the
  // picker stays open so several can be added in a row.
  function insertEmoji(em) {
    if (!em) return;
    var input = state.root && state.root.querySelector('[data-role="input"]');
    if (!input) return;
    var start = (typeof input.selectionStart === "number") ? input.selectionStart : input.value.length;
    var end = (typeof input.selectionEnd === "number") ? input.selectionEnd : input.value.length;
    var v = input.value;
    input.value = v.slice(0, start) + em + v.slice(end);
    var caret = start + em.length;
    input.focus();
    try { input.setSelectionRange(caret, caret); } catch (_) {}
    autoresize(input);
    // Keep the dictation base in sync so a following dictation doesn't clobber it.
    state.dictBase = "";
  }

  // ───────────────────────────────────────────── translate
  function openTranslate() {
    var input = state.root && state.root.querySelector('[data-role="input"]');
    var hasText = input && input.value.trim();
    var body = hasText
      ? '<div class="lh">Translate to</div>' +
        TRANSLATE_LANGS.map(function (l) {
          return '<button type="button" class="hcx-lbtn" data-act="lang-pick" data-lang="' + l.code + '">' + esc(l.label) + "</button>";
        }).join("")
      : '<div class="lh">Translate</div><div style="padding:6px 10px;font-size:12.5px;color:var(--hcx-muted)">Type a message first, then pick a language.</div>';
    mountPopover(body, "hcx-langpop");
    state.toolsOpen = true;
    var btn = toolsBtn();
    if (btn) { btn.classList.add("on"); btn.innerHTML = ICON.caretDown; btn.setAttribute("aria-expanded", "true"); }
  }

  function doTranslate(lang) {
    var input = state.root && state.root.querySelector('[data-role="input"]');
    if (!input) return;
    var original = input.value;
    var text = original.trim();
    if (!text || !lang) return;
    // Show a lightweight loading state on the language buttons; keep the
    // original text untouched until the translation succeeds.
    var pop = state.root.querySelector(".hcx-langpop");
    if (pop) {
      pop.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
      var picked = pop.querySelector('[data-lang="' + lang + '"]');
      if (picked) picked.textContent = "Translating…";
    }
    apiPost("/api/chat/translate", { text: text, target: lang, email: state.me.email })
      .then(function (res) {
        if (res && res.translated) {
          input.value = res.translated; // editable, NOT auto-sent
          autoresize(input);
          state.dictBase = "";
          input.focus();
        }
        closeToolsMenu();
      })
      .catch(function (e) {
        // Leave the original text in place on failure.
        input.value = original;
        closeToolsMenu();
        alert("Could not translate: " + (e && e.message ? e.message : "please try again."));
      });
  }

  // ───────────────────────────────────────────── camera capture
  function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("Camera isn't available in this browser.");
      return;
    }
    closeCamera();
    var modal = document.createElement("div");
    modal.className = "hcx-cammodal";
    modal.setAttribute("data-role", "cammodal");
    modal.innerHTML =
      '<div class="hcx-camcard">' +
      '<video data-role="cam-video" autoplay playsinline muted></video>' +
      '<canvas data-role="cam-canvas" style="display:none"></canvas>' +
      '<div class="hcx-camrow">' +
      '<button class="ghost" data-act="cam-cancel">Cancel</button>' +
      '<button class="primary" data-act="cam-shoot">Take Photo</button>' +
      "</div></div>";
    state.root.appendChild(modal);
    var video = modal.querySelector('[data-role="cam-video"]');
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false })
      .then(function (stream) {
        state.camStream = stream;
        if (video) { video.srcObject = stream; }
      })
      .catch(function (err) {
        var card = modal.querySelector(".hcx-camcard");
        var msg = (err && err.name === "NotAllowedError")
          ? "Camera permission was denied. Allow camera access and try again."
          : (err && err.name === "NotFoundError")
          ? "No camera was found on this device."
          : "Could not start the camera.";
        if (card) {
          card.innerHTML = '<div class="hcx-camerr">' + esc(msg) + "</div>" +
            '<div class="hcx-camrow"><button class="primary" data-act="cam-cancel">Close</button></div>';
        }
      });
  }

  function capturePhoto() {
    var modal = state.root && state.root.querySelector('[data-role="cammodal"]');
    if (!modal) return;
    var video = modal.querySelector('[data-role="cam-video"]');
    var canvas = modal.querySelector('[data-role="cam-canvas"]');
    if (!video || !canvas || !video.videoWidth) { closeCamera(); return; }
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    var finish = function (file) {
      closeCamera();
      if (file) stageFile(file);
    };
    if (canvas.toBlob) {
      canvas.toBlob(function (blob) {
        if (!blob) { closeCamera(); return; }
        var name = "photo-" + new Date().getTime() + ".png";
        var file;
        try { file = new File([blob], name, { type: "image/png" }); }
        catch (_) { blob.name = name; file = blob; }
        finish(file);
      }, "image/png");
    } else {
      // Fallback for older browsers without toBlob.
      var dataUrl = canvas.toDataURL("image/png");
      closeCamera();
      var arr = dataUrl.split(","), bstr = atob(arr[1]), n = bstr.length, u8 = new Uint8Array(n);
      while (n--) u8[n] = bstr.charCodeAt(n);
      var f2;
      var nm = "photo-" + new Date().getTime() + ".png";
      try { f2 = new File([u8], nm, { type: "image/png" }); }
      catch (_) { f2 = new Blob([u8], { type: "image/png" }); f2.name = nm; }
      stageFile(f2);
    }
  }

  function closeCamera() {
    if (state.camStream) {
      try { state.camStream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
      state.camStream = null;
    }
    var modal = state.root && state.root.querySelector('[data-role="cammodal"]');
    if (modal) modal.remove();
  }

  // ───────────────────────────────────────────── edit / delete
  function findMsg(id) {
    return state.messages.find(function (x) { return String(x.id) === String(id); });
  }

  function windowExpiredAlert() {
    alert("The " + Math.round(EDIT_WINDOW_MS / 60000) + "-minute window for editing or deleting this message has passed.");
  }

  function startEdit(id) {
    var m = findMsg(id);
    if (!withinEditWindow(m)) { windowExpiredAlert(); renderMessages(); return; }
    state.editingId = id;
    renderMessages();
    var ta = state.root.querySelector('[data-role="edit-input"]');
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }

  function cancelEdit() {
    state.editingId = null;
    renderMessages();
  }

  function saveEdit() {
    var ta = state.root.querySelector('[data-role="edit-input"]');
    if (!ta) return;
    var id = state.editingId;
    var text = ta.value.trim();
    if (!text) { alert("Message can't be empty. Use delete to remove it."); return; }
    state.editingId = null;
    applyEdit(id, text); // optimistic
    apiFetch("PUT", "/api/chat/message/" + id, { message: text, email: state.me.email })
      .catch(function (e) {
        console.warn("[hcx] edit failed", e);
        alert("Could not edit message: " + e.message);
        loadMessages(state.activeRoomId);
      });
  }

  // Returns false when nothing was sent (window passed / not confirmed), else a
  // promise of true (deleted) or false (failed). The chat's own callers ignore it;
  // the View Media Files window uses it to drop the deleted item.
  function deleteMessage(id) {
    if (!withinEditWindow(findMsg(id))) { windowExpiredAlert(); renderMessages(); return false; }
    if (!confirm("Delete this message?")) return false;
    applyDelete(id); // optimistic
    return apiFetch("DELETE", "/api/chat/message/" + id, { email: state.me.email })
      .then(function () {
        // The message may have announced a meeting that got cancelled too.
        loadMeetings(state.activeRoomId);
        return true;
      })
      .catch(function (e) {
        console.warn("[hcx] delete failed", e);
        alert("Could not delete message: " + e.message);
        loadMessages(state.activeRoomId);
        return false;
      });
  }

  function cancelMeeting(id) {
    if (!id) return;
    if (!confirm("Cancel this meeting? The Join link will be removed.")) return;
    apiFetch("DELETE", "/api/chat/meetings/" + id, { email: state.me.email })
      .then(function () {
        state.meetings = (state.meetings || []).filter(function (m) { return String(m.id) !== String(id); });
        renderMeetings();
      })
      .catch(function (e) { alert("Could not cancel meeting: " + e.message); });
  }

  function apiFetch(method, path, body) {
    return fetch(path, {
      method: method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error((data && data.message) || method + " " + path + " → " + r.status);
        return data;
      });
    });
  }

  // ───────────────────────────────────────────── websocket
  function connectWS(roomId) {
    teardownWS();
    // The socket only accepts a short-lived ticket for a room you belong to
    // (/api/chat/ws-ticket). If that fails, REST polling keeps chat working.
    apiGet("/api/chat/ws-ticket/" + roomId).then(function (res) {
      if (String(state.activeRoomId) !== String(roomId) || !res || !res.ticket) return;
      openSocket(roomId, res.ticket);
    }).catch(function () {});
  }

  function openSocket(roomId, ticket) {
    try {
      var proto = location.protocol === "https:" ? "wss" : "ws";
      var url = proto + "://" + location.host + "/ws/chat/" + roomId + "/?ticket=" + encodeURIComponent(ticket);
      var ws = new WebSocket(url);
      state.ws = ws;
      state.wsRoomId = roomId;
      ws.onmessage = function (ev) {
        if (String(state.activeRoomId) !== String(roomId)) return;
        try {
          var data = JSON.parse(ev.data);
          if (!data) return;
          if (data.event === "deleted") { applyDelete(data.id); return; }
          if (data.event === "reactions") { applyReactions(data.id, data.reactions || []); return; }
          if (data.event === "edited") { applyEdit(data.id, data.message || ""); return; }
          if (data.event === "pinned") {
            var pm2 = state.messages.find(function (x) { return String(x.id) === String(data.id); });
            if (pm2) {
              pm2.is_pinned = !!data.is_pinned;
              pm2.is_pin_active = !!data.is_pinned;
              pm2.pinned_by = data.is_pinned ? (data.pinned_by || null) : null;
              pm2.pin_expires_at = data.is_pinned ? (data.pin_expires_at || null) : null;
              renderMessages();
            }
            return;
          }
          if (data.message != null || data.attachment_url) ingestMessage(data);
        } catch (_) {}
      };
      ws.onclose = function () {
        if (state.ws === ws) { state.ws = null; }
      };
      ws.onerror = function () {
        // REST fallback + polling already cover this; just log.
        console.warn("[hcx] websocket error — using REST fallback");
      };
    } catch (e) {
      console.warn("[hcx] websocket unavailable — using REST polling", e);
      state.ws = null;
    }
  }

  function teardownWS() {
    if (state.ws) {
      try { state.ws.onmessage = null; state.ws.close(); } catch (_) {}
    }
    state.ws = null;
    state.wsRoomId = null;
  }

  // Poll as a safety net (covers hosts where WebSockets don't run). De-dupes by id.
  function startPolling(roomId) {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(function () {
      if (String(state.activeRoomId) !== String(roomId)) return;
      pruneExpiredActions();
      renderMeetings(); // drop the Join button once a meeting has ended
      // If WS is healthy we still poll slowly to catch read-receipts.
      apiGet("/api/chat/messages/" + roomId + "?email=" + encodeURIComponent(state.me.email))
        .then(function (list) {
          if (!Array.isArray(list) || String(state.activeRoomId) !== String(roomId)) return;
          var added = false;
          var byId = {};
          state.messages.forEach(function (x) { if (x.id != null) byId[String(x.id)] = x; });
          list.forEach(function (m) {
            if (m.id == null) return;
            if (!state.knownIds["id_" + m.id]) {
              // New message. Skip if it reconciles a pending optimistic one.
              if (m.sender_email === state.me.email) {
                var pi = state.pending.findIndex(function (p) {
                  return p.message === (m.message || "") && (p.att || "") === (m.attachment_name || "");
                });
                if (pi !== -1) {
                  var idx = state.messages.indexOf(state.pending[pi].ref);
                  if (idx !== -1) state.messages[idx] = stampMsg(m);
                  state.pending.splice(pi, 1);
                  state.knownIds["id_" + m.id] = true;
                  added = true;
                  return;
                }
              }
              state.knownIds["id_" + m.id] = true;
              state.messages.push(stampMsg(m));
              added = true;
              reportIncoming(m);
            } else {
              // Existing message — sync edited/deleted/read changes.
              var cur = byId[String(m.id)];
              if (cur && (JSON.stringify(cur.reactions || []) !== JSON.stringify(m.reactions || []) ||
                          (cur.reply_count || 0) !== (m.reply_count || 0))) {
                cur.reactions = m.reactions || [];
                cur.reply_count = m.reply_count || 0;
                added = true;
              }
              if (cur && (cur.is_deleted !== m.is_deleted || cur.edited !== m.edited ||
                          cur.message !== m.message || cur.is_read !== m.is_read ||
                          cur.seen !== m.seen ||
                          cur.is_pinned !== m.is_pinned || cur.is_pin_active !== m.is_pin_active ||
                          cur.pinned_by !== m.pinned_by ||
                          (cur.star || null) !== (m.star || null))) {
                cur.is_deleted = m.is_deleted;
                cur.edited = m.edited;
                cur.message = m.message;
                cur.is_read = m.is_read;
                cur.seen = m.seen;
                cur.is_pinned = m.is_pinned;
                cur.is_pin_active = m.is_pin_active;
                cur.pinned_by = m.pinned_by;
                cur.pin_expires_at = m.pin_expires_at;
                cur.star = m.star || null;
                if (m.is_deleted) cur.attachment_url = "";
                added = true;
              }
            }
          });
          if (added) {
            state.messages.sort(function (a, b) {
              return (parseDate(a.created_at) || 0) - (parseDate(b.created_at) || 0);
            });
            renderMessages();
          }
        })
        .catch(function (e) { if (roomGone(roomId, e) && state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } });
    }, 5000);
  }

  // ───────────────────────────────────────────── meetings
  function loadMeetings(roomId) {
    apiGet("/api/chat/meetings?room_id=" + roomId)
      .then(function (list) {
        if (String(state.activeRoomId) !== String(roomId)) return;
        state.meetings = Array.isArray(list) ? list : [];
        renderMeetings();
      })
      .catch(function (e) { console.warn("[hcx] meetings load failed", e); });
  }

  function renderMeetings() {
    if (!state.root) return;
    var strip = state.root.querySelector('[data-role="mtgs"]');
    if (!strip) return;
    var now = new Date().getTime();
    var upcoming = (state.meetings || [])
      .filter(function (m) {
        var d = parseDate(m.scheduled_at);
        if (!d) return false;
        var durMs = (parseInt(m.duration_minutes, 10) || 30) * 60000;
        // Show until the meeting's end time; hide once it's over.
        return d.getTime() + durMs > now;
      })
      .sort(function (a, b) { return parseDate(a.scheduled_at) - parseDate(b.scheduled_at); })
      .slice(0, 3);
    if (!upcoming.length) {
      strip.style.display = "none";
      strip.innerHTML = "";
      return;
    }
    strip.style.display = "flex";
    strip.innerHTML = upcoming
      .map(function (m) {
        var d = parseDate(m.scheduled_at);
        var when = d
          ? d.toLocaleDateString('en-US', { day: "numeric", month: "short" }) +
            ", " +
            d.toLocaleTimeString('en-US', { hour: "2-digit", minute: "2-digit" })
          : "";
        var canCancel = (m.created_by && m.created_by === state.me.email) ||
          (state.activeRoom && state.activeRoom.viewer_is_admin);
        var cancelBtn = canCancel
          ? '<button class="hcx-mtg-x" data-act="cancel-meeting" data-mid="' + m.id + '" title="Cancel meeting">' + ICON.close + "</button>"
          : "";
        return (
          '<div class="hcx-mtg-card">' +
          '<span class="hcx-mtg-ic">' + ICON.calendar + "</span>" +
          '<div class="hcx-mid"><div class="hcx-mtg-t">' + esc(m.title) + '</div><div class="hcx-mtg-s">' + esc(when) +
          (m.duration_minutes ? " · " + m.duration_minutes + " min" : "") + "</div></div>" +
          (m.join_url
            ? '<a class="hcx-join" href="' + esc(joinUrlWithName(m.join_url)) + '" target="_blank" rel="noopener">' + ICON.video + " Join</a>"
            : "") +
          cancelBtn +
          "</div>"
        );
      })
      .join("");
  }

  // Jitsi reads #userInfo.displayName from the URL fragment, so the user joins
  // with their name pre-filled. (Video, audio and screen-share are built into
  // meet.jit.si — no extra setup needed.)
  function joinUrlWithName(url) {
    if (!url || url.indexOf("meet.jit.si") === -1) return url;
    if (url.indexOf("#userInfo") !== -1) return url;
    var nm = state.me.name || (state.me.email || "").split("@")[0];
    if (!nm) return url;
    return url + '#userInfo.displayName=%22' + encodeURIComponent(nm) + '%22';
  }

  // ───────────────────────────────────────────── modals
  function closeModal() {
    var m = state.root.querySelector(".hcx-modal-bg");
    if (m) m.remove();
  }

  function openModal(innerHTML) {
    closeModal();
    var bg = document.createElement("div");
    bg.className = "hcx-modal-bg";
    bg.innerHTML = '<div class="hcx-modal">' + innerHTML + "</div>";
    bg.addEventListener("click", function (e) {
      if (e.target === bg) closeModal();
    });
    state.root.appendChild(bg);
    return bg;
  }

  // New: choose direct chat or channel
  function openNewMenu() {
    var html =
      '<div class="hcx-modal-h"><h3>Start something new</h3>' +
      '<button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' +
      '<div class="hcx-picklist">' +
      '<div class="hcx-pick" data-act="pick-direct"><span class="hcx-av sm" style="background:#2563eb">' + '@' + '</span>' +
      '<div class="hcx-mid"><div class="hcx-rn">New direct message</div><div class="hcx-rl">Chat one-to-one with a colleague</div></div></div>' +
      '<div class="hcx-pick" data-act="pick-channel"><span class="hcx-av sm ch">' + ICON.hash + "</span>" +
      '<div class="hcx-mid"><div class="hcx-rn">New channel</div><div class="hcx-rl">Group conversation for a team or topic</div></div></div>' +
      "</div></div>";
    openModal(html);
  }

  // Direct message: pick a single contact
  function openNewDirect() {
    var rows = state.contacts
      .map(function (c) {
        return (
          '<div class="hcx-pick" data-email="' + esc(c.email) + '">' +
          avatarHTML(c.name, c.email, c.profilePic, "sm") +
          '<div class="hcx-mid"><div class="hcx-rn">' + esc(c.name) + '</div><div class="hcx-rl">' +
          esc([c.designation, c.department].filter(Boolean).join(" · ") || c.email) + "</div></div></div>"
        );
      })
      .join("");
    var html =
      '<div class="hcx-modal-h"><h3>New direct message</h3>' +
      '<button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' +
      (state.contacts.length
        ? '<div class="hcx-picksearch">' + ICON.search +
          '<input data-role="pick-search" type="search" placeholder="Search colleagues…" autocomplete="off"></div>'
        : "") +
      (rows
        ? '<div class="hcx-picklist" data-role="direct-list">' + rows + "</div>"
        : '<div class="hcx-empty">No colleagues found.</div>') +
      '<div class="hcx-empty" data-role="pick-none" style="display:none">No colleagues match your search.</div>' +
      "</div>";
    var bg = openModal(html);
    bg.querySelectorAll(".hcx-pick").forEach(function (row) {
      row.addEventListener("click", function () {
        var email = row.getAttribute("data-email");
        startDirect(email);
      });
    });
    wirePickSearch(bg);
  }

  // Live-filter the colleague rows in a New-DM / New-channel modal by name,
  // email, designation or department. Case-insensitive substring match.
  function wirePickSearch(bg) {
    var inp = bg.querySelector('[data-role="pick-search"]');
    if (!inp) return;
    inp.addEventListener("input", function () {
      var q = inp.value.toLowerCase().trim();
      var none = bg.querySelector('[data-role="pick-none"]');
      var shown = 0;
      bg.querySelectorAll(".hcx-pick").forEach(function (row) {
        var hay = ((row.getAttribute("data-email") || "") + " " + (row.textContent || "")).toLowerCase();
        var match = !q || hay.indexOf(q) !== -1;
        row.style.display = match ? "" : "none";
        if (match) shown++;
      });
      if (none) none.style.display = shown ? "none" : "block";
    });
    try { inp.focus(); } catch (_) {}
  }

  function startDirect(email) {
    closeModal();
    apiPost("/api/chat/rooms", {
      type: "direct",
      members: [state.me.email, email],
      created_by: state.me.email,
    })
      .then(function (room) {
        upsertRoom(room);
        state.tab = "direct";
        syncTabs();
        openRoom(room.id);
      })
      .catch(function (e) {
        console.warn("[hcx] start direct failed", e);
        alert("Could not start chat: " + e.message);
      });
  }

  // Channel: name + multi-select members
  function openNewChannel() {
    var selected = {};
    var rows = state.contacts
      .map(function (c) {
        return (
          '<div class="hcx-pick" data-email="' + esc(c.email) + '">' +
          avatarHTML(c.name, c.email, c.profilePic, "sm") +
          '<div class="hcx-mid"><div class="hcx-rn">' + esc(c.name) + '</div><div class="hcx-rl">' +
          esc([c.designation, c.department].filter(Boolean).join(" · ") || c.email) + "</div></div>" +
          '<span class="hcx-cbx">' + ICON.check1 + "</span></div>"
        );
      })
      .join("");
    var html =
      '<div class="hcx-modal-h"><h3>New channel</h3>' +
      '<button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' +
      '<div class="hcx-field"><label>Channel name</label>' +
      '<input class="hcx-input" data-role="ch-name" placeholder="e.g. Engineering, Design team"></div>' +
      '<label class="hcx-check" style="margin-bottom:12px"><input type="checkbox" data-role="ch-public">' +
      "<span><b>Public channel</b><br><small>Anyone in the company can find it under Browse and join. Leave unticked for invite-only.</small></span></label>" +
      '<div class="hcx-field"><label>Add members</label>' +
      (state.contacts.length
        ? '<div class="hcx-picksearch">' + ICON.search +
          '<input data-role="pick-search" type="search" placeholder="Search colleagues…" autocomplete="off"></div>'
        : "") +
      (rows ? '<div class="hcx-picklist">' + rows + "</div>" : '<div class="hcx-empty">No colleagues found.</div>') +
      '<div class="hcx-empty" data-role="pick-none" style="display:none">No colleagues match your search.</div>' +
      "</div></div>" +
      '<div class="hcx-modal-f">' +
      '<button class="hcx-btn" data-act="modal-close">Cancel</button>' +
      '<button class="hcx-btn primary" data-role="ch-create">Create channel</button></div>';
    var bg = openModal(html);
    bg.querySelectorAll(".hcx-pick").forEach(function (row) {
      row.addEventListener("click", function () {
        var email = row.getAttribute("data-email");
        if (selected[email]) { delete selected[email]; row.classList.remove("sel"); }
        else { selected[email] = true; row.classList.add("sel"); }
      });
    });
    wirePickSearch(bg);
    bg.querySelector('[data-role="ch-create"]').addEventListener("click", function () {
      var name = (bg.querySelector('[data-role="ch-name"]').value || "").trim();
      if (!name) { alert("Please enter a channel name."); return; }
      var members = Object.keys(selected);
      members.push(state.me.email);
      var pub = bg.querySelector('[data-role="ch-public"]');
      createChannel(name, members, this, !(pub && pub.checked));
    });
  }

  function createChannel(name, members, btn, isPrivate) {
    if (btn) { btn.disabled = true; btn.textContent = "Creating…"; }
    apiPost("/api/chat/rooms", {
      type: "channel",
      name: name,
      members: members,
      created_by: state.me.email,
      is_private: isPrivate !== false,
    })
      .then(function (room) {
        closeModal();
        upsertRoom(room);
        state.tab = "channels";
        syncTabs();
        openRoom(room.id);
      })
      .catch(function (e) {
        console.warn("[hcx] create channel failed", e);
        if (btn) { btn.disabled = false; btn.textContent = "Create channel"; }
        alert("Could not create channel: " + e.message);
      });
  }

  // Schedule meeting for the active room
  function openScheduleMeeting() {
    if (!state.activeRoom) return;
    var now = new Date();
    now.setMinutes(now.getMinutes() + 30 - (now.getMinutes() % 15));
    var dStr = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
    var tStr = pad(now.getHours()) + ":" + pad(now.getMinutes());
    var html =
      '<div class="hcx-modal-h"><h3>Schedule meeting</h3>' +
      '<button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' +
      '<div class="hcx-field"><label>Title</label>' +
      '<input class="hcx-input" data-role="mt-title" placeholder="e.g. Sprint planning"></div>' +
      '<div class="hcx-2col">' +
      '<div class="hcx-field"><label>Date</label><input type="date" class="hcx-input" data-role="mt-date" value="' + dStr + '"></div>' +
      '<div class="hcx-field"><label>Time</label><input type="time" class="hcx-input" data-role="mt-time" value="' + tStr + '"></div>' +
      "</div>" +
      '<div class="hcx-field"><label>Duration</label><select class="hcx-input" data-role="mt-dur">' +
      "<option value=\"15\">15 minutes</option><option value=\"30\" selected>30 minutes</option>" +
      "<option value=\"45\">45 minutes</option><option value=\"60\">1 hour</option><option value=\"90\">1.5 hours</option></select></div>" +
      '<div class="hcx-field"><label>Notes (optional)</label><textarea class="hcx-input" data-role="mt-desc" placeholder="Agenda / details"></textarea></div>' +
      '<div class="hcx-field" style="margin-bottom:0"><label>A video link (meet.jit.si) is generated automatically and shared in the chat.</label></div>' +
      "</div>" +
      '<div class="hcx-modal-f">' +
      '<button class="hcx-btn" data-act="modal-close">Cancel</button>' +
      '<button class="hcx-btn primary" data-role="mt-create">Schedule</button></div>';
    var bg = openModal(html);
    bg.querySelector('[data-role="mt-create"]').addEventListener("click", function () {
      var title = (bg.querySelector('[data-role="mt-title"]').value || "").trim();
      var date = bg.querySelector('[data-role="mt-date"]').value;
      var time = bg.querySelector('[data-role="mt-time"]').value;
      var dur = bg.querySelector('[data-role="mt-dur"]').value;
      var desc = bg.querySelector('[data-role="mt-desc"]').value;
      if (!title) { alert("Please enter a meeting title."); return; }
      if (!date || !time) { alert("Please choose a date and time."); return; }
      scheduleMeeting({ title: title, scheduled_at: date + "T" + time, duration: dur, desc: desc }, this);
    });
  }

  /* "Meet now": one click → a private video link posted in the conversation,
     everyone notified, and the call opens for you. The tab is opened inside the
     click (pop-up blockers allow that) and pointed at the link once it exists. */
  function startInstantMeeting(btn) {
    if (!state.activeRoomId) return;
    var win = null;
    try { win = window.open('', '_blank'); if (win) win.document.write('<p style="font-family:sans-serif;padding:24px">Starting your meeting…</p>'); } catch (_) { win = null; }
    if (btn) { btn.disabled = true; }
    apiPost("/api/chat/meetings", {
      room_id: state.activeRoomId,
      instant: true,
      duration_minutes: 60,
      created_by: state.me.email,
      created_by_name: state.me.name || state.me.email.split("@")[0],
    })
      .then(function (m) {
        var url = joinUrlWithName((m && (m.join_url || m.joinUrl)) || "");
        if (win && url) { try { win.location.href = url; } catch (_) { window.open(url, "_blank"); } }
        else if (url) window.open(url, "_blank");
        loadMeetings(state.activeRoomId);
        setTimeout(function () { loadMessages(state.activeRoomId); }, 300);
      })
      .catch(function (e) {
        if (win) try { win.close(); } catch (_) {}
        alert("Could not start the meeting: " + e.message);
      })
      .then(function () { if (btn) btn.disabled = false; });
  }

  function scheduleMeeting(data, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "Scheduling…"; }
    apiPost("/api/chat/meetings", {
      room_id: state.activeRoomId,
      title: data.title,
      scheduled_at: data.scheduled_at,
      duration_minutes: parseInt(data.duration, 10) || 30,
      description: data.desc || "",
      created_by: state.me.email,
      created_by_name: state.me.name || state.me.email.split("@")[0],
    })
      .then(function () {
        closeModal();
        loadMeetings(state.activeRoomId);
        // The backend also posts an announcement message; refresh soon.
        setTimeout(function () { loadMessages(state.activeRoomId); }, 300);
      })
      .catch(function (e) {
        console.warn("[hcx] schedule failed", e);
        if (btn) { btn.disabled = false; btn.textContent = "Schedule"; }
        alert("Could not schedule meeting: " + e.message);
      });
  }

  function pad(n) { return (n < 10 ? "0" : "") + n; }

  // ───────────────────────────────────────────── rooms upsert / tabs
  function upsertRoom(room) {
    var i = state.rooms.findIndex(function (r) { return String(r.id) === String(room.id); });
    if (i === -1) state.rooms.unshift(room);
    else state.rooms[i] = room;
  }

  function syncTabs() {
    if (!state.root) return;
    state.root.querySelectorAll(".hcx-tab").forEach(function (t) {
      t.classList.toggle("on", t.getAttribute("data-tab") === state.tab);
    });
    renderList();
  }

  // ───────────────────────────────────────────── events
  function autoresize(el) {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 130) + "px";
  }

  function wireEvents(root) {
    // Delegated clicks
    root.addEventListener("click", function (e) {
      var t = e.target;
      var actEl = t.closest ? t.closest("[data-act]") : null;
      var act = actEl ? actEl.getAttribute("data-act") : null;

      // Close the room ⋯ menu on any click outside of it.
      if (!(t.closest && t.closest(".hcx-menuwrap"))) closeRoomMenu();
      // Close the composer tools menu / emoji / translate popovers on any click
      // that isn't inside the tools cluster.
      if (!(t.closest && t.closest(".hcx-toolswrap"))) closeToolsMenu();

      if (act !== "react-open" && !(t.closest && t.closest(".hcx-reactpop"))) closeReactPop();
      if (act !== "star-open" && !(t.closest && t.closest(".hcx-starpop"))) closeStarPop();
      if (act !== "mention-pick") closeMentionPop();
      // Media window dropdowns close on any click outside them and their buttons.
      if (state.mediaView && state.mediaView.pop && !(t.closest && (t.closest(".hcx-mpop") || t.closest("[data-mpop-anchor]")))) closeMediaPop();
      // Reminder overlay: a click on the dark backdrop closes it; a click
      // outside an open ⏰ / @ popover closes that popover.
      if (state.remForm) {
        if (t.classList && t.classList.contains("hcx-rem-bg")) return closeReminderForm();
        if (state.remForm.pop && !(t.closest && t.closest(".hcx-rem-pop")) &&
            act !== "rem-time-open" && act !== "rem-people-open") closeRemPop(false);
      }
      // Avatar / name → contact card. A second click on the same avatar just closes it
      // (the pointerdown before this click already closed the open card).
      // A pasted HRMS profile link → the contact card, no page reload.
      // Ctrl/Cmd/Shift/Alt-click keep the browser's normal new-tab behaviour
      // (middle-click fires auxclick, not click, so it's untouched too).
      var plink = t.closest ? t.closest("a.hcx-plink") : null;
      if (plink && e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        var pshut = state.pcardShut;
        if (pshut && pshut.opener === plink && new Date().getTime() - pshut.at < 600) return;
        return openProfileCard(plink.getAttribute("data-email"), plink);
      }
      if (act === "profile") {
        var shut = state.pcardShut;
        if (shut && shut.opener === actEl && new Date().getTime() - shut.at < 600) return;
        return openProfileCard(actEl.getAttribute("data-email"), actEl);
      }
      if (act && act.indexOf("rem-") === 0) return handleRemAct(act, actEl, e);
      if (act && act.indexOf("menu-") === 0 && act !== "menu-schedule") return handleMenuAct(act, actEl);
      if (act === "react-open") {
        e.stopPropagation();
        var rm0 = actEl.closest(".hcx-msg");
        if (rm0) openReactPop(actEl, rm0.getAttribute("data-mid"));
        return;
      }
      if (act === "react-pick") { closeReactPop(); return toggleReaction(actEl.getAttribute("data-mid"), actEl.getAttribute("data-emoji")); }
      if (act === "star-open") {
        e.stopPropagation();
        var sm0 = actEl.closest(".hcx-msg");
        if (sm0) openStarPop(actEl, sm0.getAttribute("data-mid"));
        return;
      }
      if (act === "star-pick") {
        closeStarPop();
        setStar(actEl.getAttribute("data-mid"), actEl.getAttribute("data-cat") || null).catch(function () {});
        return;
      }
      if (act === "star-tab") return setStarTab(actEl.getAttribute("data-cat"));
      if (act === "star-scope") return setStarScope(actEl.getAttribute("data-scope"));
      if (act === "star-un") { e.stopPropagation(); return unstarFromList(actEl.getAttribute("data-mid")); }
      if (act === "star-row") {
        var srRoom = actEl.getAttribute("data-room-id"), srMid = actEl.getAttribute("data-mid");
        closeModal();
        state.starView = null;
        return openRoomAt(srRoom, { msg: srMid });
      }
      // View Media Files window
      if (act === "media-link" || act === "media-dl") return;   // let the browser open / download it
      if (act === "media-tab") return setMediaTab(actEl.getAttribute("data-kind"));
      if (act === "media-open") return openMediaItem(actEl.getAttribute("data-key"));
      if (act === "media-search-open") return openMediaSearch();
      if (act === "media-search-clear") return clearMediaSearch();
      if (act === "media-layout") return toggleMediaLayout();
      if (act === "media-by-open") return openMediaPop("by", actEl);
      if (act === "media-date-open") return openMediaPop("date", actEl);
      if (act === "media-more") return openMediaPop("more", actEl, actEl.getAttribute("data-key"));
      if (act === "media-by-pick") return pickMediaBy(actEl.getAttribute("data-email"));
      if (act === "media-date-pick") return pickMediaDate(actEl.getAttribute("data-preset"));
      if (act === "media-date-apply") return applyMediaDate();
      if (act === "media-goto") return mediaGoTo(actEl.getAttribute("data-key"));
      if (act === "media-reply") return mediaReply(actEl.getAttribute("data-key"));
      if (act === "media-copy") return mediaCopy(actEl.getAttribute("data-key"));
      if (act === "media-delete") return mediaDelete(actEl.getAttribute("data-key"));
      if (act === "media-viewer-close") return closeMediaViewer();
      if (act === "react-toggle") {
        var rm1 = actEl.closest(".hcx-msg");
        if (rm1) toggleReaction(rm1.getAttribute("data-mid"), actEl.getAttribute("data-emoji"));
        return;
      }
      if (act === "mention-pick") { e.preventDefault(); return applyMention(Number(actEl.getAttribute("data-i"))); }
      if (act === "thread-open") return openThread(actEl.getAttribute("data-mid"));
      if (act === "thread-reply") { var tid = actEl.getAttribute("data-mid"); closeModal(); return startReply(tid); }
      if (act === "thread-jump") { var tj = actEl.getAttribute("data-mid"); closeModal(); return jumpToMessage(tj); }
      if (act === "pin-row") return openRoomAt(actEl.getAttribute("data-room-id"), { msg: actEl.getAttribute("data-mid") });
      if (act === "thread-row") return openRoomAt(actEl.getAttribute("data-room-id"), { thread: actEl.getAttribute("data-mid") });
      if (act === "people-dm") { e.stopPropagation(); return startDirect(actEl.getAttribute("data-email")); }
      if (act === "flt-all") { state.unreadOnly = false; return renderList(); }
      if (act === "flt-unread") { state.unreadOnly = true; return renderList(); }
      if (act === "browse-channels") return openBrowseChannels();
      if (act === "channel-join") return joinChannel(actEl.getAttribute("data-room-id"), actEl);
      if (act === "room-settings") { closeRoomMenu(); return openChannelSettings(); }
      if (act === "exit-chat") return exitChat();
      if (act === "new-menu") return openNewMenu();
      if (act === "modal-close") return closeModal();
      if (act === "pick-direct") { closeModal(); return openNewDirect(); }
      if (act === "pick-channel") { closeModal(); return openNewChannel(); }
      if (act === "schedule") return openScheduleMeeting();
      if (act === "menu-schedule") { closeRoomMenu(); return openScheduleMeeting(); }
      if (act === "meet-now") return startInstantMeeting(actEl);
      if (act === "send") return sendMessage();
      if (act === "tools") { e.stopPropagation(); return toggleToolsMenu(); }
      if (act === "tool-file") {
        closeToolsMenu();
        var fi = root.querySelector('[data-role="file"]');
        if (fi) fi.click();
        return;
      }
      if (act === "tool-camera") { closeToolsMenu(); return openCamera(); }
      if (act === "tool-translate") { e.stopPropagation(); return openTranslate(); }
      if (act === "tool-emoji") { e.stopPropagation(); return openEmoji(); }
      if (act === "lang-pick") { e.stopPropagation(); return doTranslate(actEl.getAttribute("data-lang")); }
      if (act === "emoji-pick") { e.stopPropagation(); return insertEmoji(actEl.getAttribute("data-emoji")); }
      if (act === "att-remove") { e.stopPropagation(); return clearPendingFile(); }
      if (act === "cam-shoot") return capturePhoto();
      if (act === "cam-cancel") return closeCamera();
      if (act === "attach") {
        var fi2 = root.querySelector('[data-role="file"]');
        if (fi2) fi2.click();
        return;
      }
      if (act === "msg-edit") {
        var re = actEl.closest(".hcx-msg");
        if (re) startEdit(re.getAttribute("data-mid"));
        return;
      }
      if (act === "msg-delete") {
        var rd = actEl.closest(".hcx-msg");
        if (rd) deleteMessage(rd.getAttribute("data-mid"));
        return;
      }
      if (act === "msg-reply") {
        var rr = actEl.closest(".hcx-msg");
        if (rr) startReply(rr.getAttribute("data-mid"));
        return;
      }
      if (act === "msg-pin") {
        var rp = actEl.closest(".hcx-msg");
        if (rp) {
          var pm = state.messages.find(function (x) { return String(x.id) === String(rp.getAttribute("data-mid")); });
          pinMessage(rp.getAttribute("data-mid"), !isActivePin(pm));
        }
        return;
      }
      if (act === "msg-unpin") { e.stopPropagation(); pinMessage(actEl.getAttribute("data-mid"), false); return; }
      if (act === "jump") { jumpToMessage(actEl.getAttribute("data-mid")); return; }
      if (act === "show-earlier") { showEarlier(); return; }
      if (act === "reply-cancel") return cancelReply();
      if (act === "edit-save") return saveEdit();
      if (act === "edit-cancel") return cancelEdit();
      if (act === "lightbox") return openLightbox(actEl.getAttribute("data-src"));
      if (act === "lightbox-close") return closeLightbox();
      if (act === "mic") return toggleDictation();
      if (act === "search-toggle") return toggleSearch();
      if (act === "search-prev") return stepSearch(-1);
      if (act === "search-next") return stepSearch(1);
      if (act === "search-close") return closeSearch();
      if (act === "cancel-meeting") return cancelMeeting(actEl.getAttribute("data-mid"));
      if (act === "room-menu") { e.stopPropagation(); return toggleRoomMenu(); }
      if (act === "room-delete") return deleteRoom();
      if (act === "room-leave") return leaveRoom();
      if (act === "members") return openMembers();
      if (act === "mem-add-open") return openAddMembers();
      if (act === "mem-add") return addMember(actEl.getAttribute("data-email"));
      if (act === "mem-promote" || act === "mem-demote" || act === "mem-remove") {
        return memberAction(act, actEl.getAttribute("data-email"));
      }
      if (act === "back") {
        root.classList.remove("show-convo");
        return;
      }

      var tab = t.closest ? t.closest(".hcx-tab") : null;
      if (tab) {
        state.tab = tab.getAttribute("data-tab");
        if (state.tab === "threads") loadThreads();
        if (state.tab === "pins") loadMyPins();
        syncTabs();
        return;
      }
      var row = t.closest ? t.closest(".hcx-row") : null;
      if (row && row.getAttribute("data-room")) {
        openRoom(row.getAttribute("data-room"));
        return;
      }
    });

    // Prefetch a conversation as soon as the pointer or a finger lands on it.
    function prefetchFromEvent(e) {
      var t = e.target;
      var row = t && t.closest ? t.closest(".hcx-row") : null;
      if (row && row.getAttribute("data-room")) prefetchRoom(row.getAttribute("data-room"));
    }
    root.addEventListener("mouseover", prefetchFromEvent);
    root.addEventListener("touchstart", prefetchFromEvent, { passive: true });
    root.addEventListener("focusin", prefetchFromEvent);

    // File picker
    root.addEventListener("change", function (e) {
      if (e.target.getAttribute("data-role") === "file") {
        handleFilePick(e.target);
      }
    });

    // Search
    root.addEventListener("input", function (e) {
      if (e.target.getAttribute("data-role") === "search") {
        state.search = e.target.value;
        renderList();
      }
      if (e.target.getAttribute("data-role") === "input") {
        autoresize(e.target);
        updateMentionPop(e.target);
      }
      if (e.target.getAttribute("data-role") === "msg-search") {
        runSearch(e.target.value);
      }
      if (e.target.getAttribute("data-role") === "star-search") {
        onStarSearch(e.target.value);
      }
      if (e.target.getAttribute("data-role") === "media-search") {
        onMediaSearch(e.target.value);
      }
      if (e.target.getAttribute("data-role") === "rem-text" && state.remForm) {
        state.remForm.text = e.target.value;
        state.remForm.err = "";
        renderRemBar();
      }
      if (e.target.getAttribute("data-role") === "rem-q" && state.remForm) {
        state.remForm.q = e.target.value;
        state.remForm.idx = 0;
        renderRemPeople();
      }
    });

    // Keyboard: Enter to send; in the edit box Enter saves, Esc cancels.
    root.addEventListener("keydown", function (e) {
      var role = e.target.getAttribute && e.target.getAttribute("data-role");
      // Reminder overlay first: Esc closes a popover, then the overlay.
      if (state.remForm && remFormKey(e, role)) return;
      // Enter / Space on the focused "⏰ Reminders" row opens it.
      if ((e.key === "Enter" || e.key === " ") && e.target.getAttribute && e.target.getAttribute("data-act") === "rem-open") {
        e.preventDefault();
        openReminders();
        return;
      }
      // Enter / Space on a focused avatar or name opens the contact card.
      if ((e.key === "Enter" || e.key === " ") && e.target.getAttribute && e.target.getAttribute("data-act") === "profile") {
        e.preventDefault();
        openProfileCard(e.target.getAttribute("data-email"), e.target);
        return;
      }
      // View Media Files: Esc closes the viewer, then an open dropdown, then the window.
      if (e.key === "Escape" && (state.root.querySelector(".hcx-mviewer") || mediaBoxEl())) {
        e.preventDefault();
        if (state.root.querySelector(".hcx-mviewer")) closeMediaViewer();
        else if (state.mediaView && state.mediaView.pop) closeMediaPop();
        else closeMedia();
        return;
      }
      // Enter on a focused media tile / row opens it (viewer, or the link in a new tab).
      if (e.key === "Enter" && e.target.classList && e.target.classList.contains("hcx-mitem")) {
        e.preventDefault();
        openMediaItem(e.target.getAttribute("data-key"));
        return;
      }
      // Enter in the custom date inputs applies the filter.
      if (e.key === "Enter" && (role === "media-day" || role === "media-from" || role === "media-to")) {
        e.preventDefault();
        applyMediaDate();
        return;
      }
      // Escape closes the star picker if it is open.
      if (e.key === "Escape" && state.root.querySelector(".hcx-starpop")) {
        e.preventDefault();
        closeStarPop();
        return;
      }
      // Escape closes the composer tools menu / emoji / translate popover first.
      if (e.key === "Escape" && state.toolsOpen) {
        e.preventDefault();
        closeToolsMenu();
        return;
      }
      if (role === "msg-search") {
        if (e.key === "Enter") { e.preventDefault(); stepSearch(e.shiftKey ? -1 : 1); }
        else if (e.key === "Escape") { e.preventDefault(); closeSearch(); }
        return;
      }
      if (role === "input" && state.mentionPick) {
        var mp = state.mentionPick;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          mp.idx = (mp.idx + (e.key === "ArrowDown" ? 1 : mp.items.length - 1)) % mp.items.length;
          renderMentionPop();
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applyMention(mp.idx); return; }
        if (e.key === "Escape") { e.preventDefault(); closeMentionPop(); return; }
      }
      if (role === "input") {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      } else if (role === "edit-input") {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          saveEdit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancelEdit();
        }
      }
    });
  }

  // ───────────────────────────────────────────── image lightbox
  function openLightbox(src) {
    if (!src || !state.root) return;
    closeLightbox();
    var box = document.createElement("div");
    box.className = "hcx-lightbox";
    box.setAttribute("data-act", "lightbox-close");
    box.innerHTML = '<img src="' + esc(src) + '" alt="">';
    state.root.appendChild(box);
  }

  function closeLightbox() {
    var box = state.root && state.root.querySelector(".hcx-lightbox");
    if (box) box.remove();
  }

  // ───────────────────────────────────────────── speech-to-text (dictation)
  function toggleDictation() {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      alert("Speech-to-text isn't available in this browser. It works in Google Chrome or Microsoft Edge.\n\n(Brave disables the speech engine by default, so dictation won't run there.)");
      return;
    }
    if (state.listening) { stopDictation(); return; }

    var input = state.root.querySelector('[data-role="input"]');
    if (!input) return;
    var micBtn = state.root.querySelector('[data-role="mic"]');
    // Base text = whatever is already typed. Kept in state so sendMessage can
    // reset it after a send (otherwise the sent text would reappear on the next
    // dictation).
    state.dictBase = input.value ? input.value.replace(/\s*$/, "") + " " : "";

    var recog = new SR();
    recog.lang = navigator.language || "en-US";
    recog.interimResults = true;
    recog.continuous = true;
    state.recog = recog;
    state.listening = true;
    if (micBtn) micBtn.classList.add("rec");

    recog.onresult = function (ev) {
      var finalTxt = "";
      var interim = "";
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var r = ev.results[i];
        if (r.isFinal) finalTxt += r[0].transcript;
        else interim += r[0].transcript;
      }
      if (finalTxt) state.dictBase = (state.dictBase + finalTxt).replace(/\s*$/, "") + " ";
      input.value = state.dictBase + interim;
      autoresize(input);
    };
    recog.onerror = function (e) {
      var err = e && e.error;
      if (err === "not-allowed" || err === "service-not-allowed") {
        alert("Microphone access was blocked. Allow mic permission (and use Chrome/Edge) to dictate.");
      } else if (err === "network") {
        alert("The speech service couldn't be reached. Dictation needs Google Chrome or Microsoft Edge — Brave blocks it.");
      }
      stopDictation();
    };
    recog.onend = function () {
      // If the user is still "listening" (didn't stop), restart for continuous dictation.
      if (state.listening) {
        try { recog.start(); return; } catch (_) {}
      }
      stopDictation();
    };
    try { recog.start(); } catch (_) { stopDictation(); }
  }

  // After sending, clear the dictation base + the recognizer's buffer so the
  // just-sent words don't get prepended to the next dictation.
  function resetDictationBuffer() {
    state.dictBase = "";
    if (state.listening && state.recog) {
      try { state.recog.stop(); } catch (_) {}  // onend auto-restarts a fresh session
    }
  }

  function stopDictation() {
    state.listening = false;
    if (state.recog) {
      try { state.recog.onend = null; state.recog.stop(); } catch (_) {}
    }
    state.recog = null;
    var micBtn = state.root && state.root.querySelector('[data-role="mic"]');
    if (micBtn) micBtn.classList.remove("rec");
    var input = state.root && state.root.querySelector('[data-role="input"]');
    if (input) input.focus();
  }

  // ───────────────────────────────────────────── in-conversation search
  function toggleSearch() {
    var bar = state.root.querySelector('[data-role="searchbar"]');
    if (!bar) return;
    if (bar.style.display === "none" || !bar.style.display) {
      bar.style.display = "flex";
      var inp = bar.querySelector('[data-role="msg-search"]');
      if (inp) { inp.value = ""; inp.focus(); }
      state.msgSearch = { q: "", matches: [], idx: -1 };
    } else {
      closeSearch();
    }
  }

  function closeSearch() {
    var bar = state.root.querySelector('[data-role="searchbar"]');
    if (bar) bar.style.display = "none";
    state.msgSearch = { q: "", matches: [], idx: -1 };
    clearSearchHighlights();
  }

  function clearSearchHighlights() {
    if (!state.root) return;
    state.root.querySelectorAll(".hcx-msg.match, .hcx-msg.match-current").forEach(function (el) {
      el.classList.remove("match", "match-current");
    });
  }

  function runSearch(q) {
    state.msgSearch.q = q;
    clearSearchHighlights();
    var query = (q || "").toLowerCase().trim();
    var countEl = state.root.querySelector('[data-role="search-count"]');
    if (!query) {
      state.msgSearch.matches = [];
      state.msgSearch.idx = -1;
      if (countEl) countEl.textContent = "";
      return;
    }
    var matches = state.messages.filter(function (m) {
      return !m.is_deleted && m.id != null && (m.message || "").toLowerCase().indexOf(query) !== -1;
    }).map(function (m) { return m.id; });
    state.msgSearch.matches = matches;
    // highlight all matches
    matches.forEach(function (id) {
      var row = state.root.querySelector('.hcx-msg[data-mid="' + id + '"]');
      if (row) row.classList.add("match");
    });
    state.msgSearch.idx = matches.length ? matches.length - 1 : -1; // jump to latest
    focusMatch();
    if (countEl) {
      countEl.textContent = matches.length ? (state.msgSearch.idx + 1) + " / " + matches.length : "No matches";
    }
  }

  function focusMatch() {
    var s = state.msgSearch;
    state.root.querySelectorAll(".hcx-msg.match-current").forEach(function (el) { el.classList.remove("match-current"); });
    if (s.idx < 0 || !s.matches.length) return;
    var id = s.matches[s.idx];
    ensureRendered(id);
    var row = state.root.querySelector('.hcx-msg[data-mid="' + id + '"]');
    if (row) {
      row.classList.add("match-current");
      row.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    var countEl = state.root.querySelector('[data-role="search-count"]');
    if (countEl) countEl.textContent = (s.idx + 1) + " / " + s.matches.length;
  }

  function stepSearch(dir) {
    var s = state.msgSearch;
    if (!s.matches.length) return;
    s.idx = (s.idx + dir + s.matches.length) % s.matches.length;
    focusMatch();
  }

  // ───────────────────────────────────────────── channel members management
  function openMembers() {
    var room = state.activeRoom;
    if (!room || !room.is_group) return;
    apiGet("/api/chat/rooms/" + room.id + "/members?email=" + encodeURIComponent(state.me.email))
      .then(function (members) {
        renderMembersModal(Array.isArray(members) ? members : (room.members || []));
      })
      .catch(function () { renderMembersModal(room.members || []); });
  }

  function renderMembersModal(members) {
    var room = state.activeRoom;
    var iAmAdmin = !!(room && room.viewer_is_admin);
    var adminCount = members.filter(function (m) { return m.is_admin; }).length;
    var MAX_ADMINS = 3; // creator + 2 more
    var creator = ((room && room.created_by) || "").toLowerCase();

    var rows = members.map(function (m) {
      var isCreator = m.email.toLowerCase() === creator;
      var badge = "";
      if (isCreator) badge = '<span class="hcx-admin-badge">Creator · Admin</span>';
      else if (m.is_admin) badge = '<span class="hcx-admin-badge">Admin</span>';
      var isMe = m.email === state.me.email;
      var ctrls = "";
      if (iAmAdmin && !isCreator) {
        var canPromote = !m.is_admin && adminCount < MAX_ADMINS;
        var canDemote = m.is_admin; // creator excluded above
        if (canPromote) ctrls += '<button class="hcx-mini" data-act="mem-promote" data-email="' + esc(m.email) + '">Make admin</button>';
        if (canDemote) ctrls += '<button class="hcx-mini" data-act="mem-demote" data-email="' + esc(m.email) + '">Remove admin</button>';
        ctrls += '<button class="hcx-mini danger" data-act="mem-remove" data-email="' + esc(m.email) + '">Remove</button>';
      }
      return (
        '<div class="hcx-pick" style="cursor:default">' +
        avatarHTML(m.name, m.email, m.profilePic, "sm") +
        '<div class="hcx-mid"><div class="hcx-rn">' + esc(m.name) + (isMe ? " (you)" : "") + " " + badge + "</div>" +
        '<div class="hcx-rl">' + esc([m.designation, m.department].filter(Boolean).join(" · ") || m.email) + "</div></div>" +
        '<div class="hcx-mem-ctrls">' + ctrls + "</div></div>"
      );
    }).join("");

    var addBtn = iAmAdmin
      ? '<button class="hcx-btn primary" data-act="mem-add-open" style="width:100%;margin-top:12px">' + ICON.plus + " Add members</button>"
      : "";

    var hint = iAmAdmin
      ? '<div class="hcx-hint">The channel creator is a permanent admin. You can add up to 2 more admins (3 total).</div>'
      : '<div class="hcx-hint">Only channel admins can add or remove members. The creator is a permanent admin; up to 2 more admins allowed.</div>';

    var html =
      '<div class="hcx-modal-h"><h3>Channel members · ' + members.length + " · admins " + adminCount + "/" + MAX_ADMINS + "</h3>" +
      '<button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' + hint +
      '<div class="hcx-picklist">' + rows + "</div>" + addBtn +
      "</div>";
    var bg = openModal(html);
    bg._members = members;
  }

  function memberAction(act, email) {
    var room = state.activeRoom;
    if (!room) return;
    var base = "/api/chat/rooms/" + room.id + "/members/" + encodeURIComponent(email);
    var p;
    if (act === "mem-remove") {
      if (!confirm("Remove this member from the channel?")) return;
      p = apiFetch("DELETE", base, { email: state.me.email });
    } else if (act === "mem-promote") {
      p = apiFetch("PUT", base, { email: state.me.email, is_admin: true });
    } else if (act === "mem-demote") {
      p = apiFetch("PUT", base, { email: state.me.email, is_admin: false });
    } else {
      return;
    }
    p.then(function (updatedRoom) {
      applyRoomUpdate(updatedRoom);
      renderMembersModal(updatedRoom.members || []);
    }).catch(function (e) { alert(e.message); });
  }

  function openAddMembers() {
    var room = state.activeRoom;
    if (!room) return;
    var present = {};
    (room.member_emails || []).forEach(function (e) { present[e] = true; });
    var candidates = state.contacts.filter(function (c) { return !present[c.email]; });
    if (!candidates.length) {
      alert("Everyone is already in this channel.");
      return;
    }
    var rows = candidates.map(function (c) {
      return (
        '<div class="hcx-pick" data-act="mem-add" data-email="' + esc(c.email) + '">' +
        avatarHTML(c.name, c.email, c.profilePic, "sm") +
        '<div class="hcx-mid"><div class="hcx-rn">' + esc(c.name) + '</div><div class="hcx-rl">' +
        esc([c.designation, c.department].filter(Boolean).join(" · ") || c.email) + "</div></div>" +
        '<span class="hcx-cbx">' + ICON.plus + "</span></div>"
      );
    }).join("");
    var html =
      '<div class="hcx-modal-h"><h3>Add members</h3>' +
      '<button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b"><div class="hcx-picklist">' + rows + "</div></div>";
    openModal(html);
  }

  function addMember(email) {
    var room = state.activeRoom;
    if (!room) return;
    apiFetch("POST", "/api/chat/rooms/" + room.id + "/members", {
      email: state.me.email,
      member: email,
    })
      .then(function (updatedRoom) {
        applyRoomUpdate(updatedRoom);
        openMembers(); // reopen the members list
      })
      .catch(function (e) { alert(e.message); });
  }

  function applyRoomUpdate(updatedRoom) {
    if (!updatedRoom || updatedRoom.id == null) return;
    upsertRoom(updatedRoom);
    if (String(state.activeRoomId) === String(updatedRoom.id)) {
      state.activeRoom = updatedRoom;
      // refresh header subtitle (member count)
      var sub = state.root.querySelector(".hcx-hm");
      if (sub) sub.textContent = (updatedRoom.member_emails || []).length + " members";
    }
    renderList();
  }

  // ── per-user browser storage helpers (pins, mutes)
  function lsKey(name) {
    return "hcx_" + String(state.me.email || getSession().email || "anon").toLowerCase() + "_" + name;
  }
  function lsGet(name, fallback) {
    try { var v = JSON.parse(localStorage.getItem(lsKey(name)) || "null"); return v == null ? fallback : v; }
    catch (_) { return fallback; }
  }
  function lsSet(name, val) { try { localStorage.setItem(lsKey(name), JSON.stringify(val)); } catch (_) {} }


  function toast(msg, actionLabel, actionFn) {
    var t = document.createElement("div");
    t.style.cssText = "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483600;background:#111827;color:#fff;padding:10px 16px;border-radius:10px;font:600 13px Arial,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3);display:flex;gap:14px;align-items:center;max-width:90vw;";
    var s = document.createElement("span"); s.textContent = msg; t.appendChild(s);
    if (actionLabel && actionFn) {
      var b = document.createElement("button");
      b.textContent = actionLabel;
      b.style.cssText = "border:0;background:#2f6fe0;color:#fff;border-radius:7px;padding:5px 11px;font:600 12.5px Arial,sans-serif;cursor:pointer;";
      b.onclick = function () { t.remove(); actionFn(); };
      t.appendChild(b);
    }
    document.body.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.remove(); }, actionLabel ? 15000 : 2500);
  }

  // Copy text to the clipboard, then toast okMsg (or failMsg). Uses the modern
  // clipboard API, with a hidden-textarea fallback for older / non-HTTPS pages.
  // Shared by the media window's Copy Link, Copy Profile Link and the contact card.
  function copyText(text, okMsg, failMsg) {
    failMsg = failMsg || "Couldn't copy";
    function fallback() {
      try {
        var ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand("copy");
        ta.remove();
        toast(ok ? okMsg : failMsg);
      } catch (_) { toast(failMsg); }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, fallback);
    } else {
      fallback();
    }
  }

  // ───────────────────────────────────────────── contact card (Cliq-style)
  // PRIVACY: shows ONLY what /api/chat/contacts already gives every employee
  // (state.contacts): name, photo/initials, designation, department, email, online.
  // The server leaves "me" out of contacts, so my own card uses my session (name + email).
  function profileLink(email) {
    return location.origin + "/employees/chat?profile=" + encodeURIComponent(email || "");
  }
  function sameEmail(a, b) {
    return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  }
  function findContact(email) {
    return (state.contacts || []).find(function (c) { return c && sameEmail(c.email, email); }) || null;
  }

  // ── Profile link previews (Cliq-style card under a pasted profile link).
  // escapedUrl comes from linkify(), i.e. already HTML-escaped (& is &amp;).
  // Returns the email ONLY for a link on this very origin + /employees/chat?profile=…;
  // any other host returns "" so a foreign link can never look like an HRMS card.
  function profileEmailFromUrl(escapedUrl) {
    var raw = String(escapedUrl || "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'").replace(/&amp;/g, "&");
    var u;
    try { u = new URL(raw); } catch (_) { return ""; }
    if (u.origin !== location.origin) return "";
    if (u.pathname !== "/employees/chat" && u.pathname !== "/employees/chat/") return "";
    // Trailing sentence punctuation ("…?profile=a@b.com.") is not part of the email.
    return (u.searchParams.get("profile") || "").trim().replace(/[.,;:!?)]+$/, "");
  }

  // Up to 3 previews per message, one per person, built ONLY from local data
  // (state.contacts, or my own session) — never fetches the URL. Unknown → nothing.
  function profilePreviewsHTML(text) {
    if (!text || text.indexOf("http") === -1) return "";
    var urls = esc(text).match(/https?:\/\/[^\s<]+/g) || [];
    var seen = {}, out = "", count = 0;
    for (var i = 0; i < urls.length && count < 3; i++) {
      var email = profileEmailFromUrl(urls[i]);
      if (!email || seen[email.toLowerCase()]) continue;
      seen[email.toLowerCase()] = true;
      var me = state.me && sameEmail(email, state.me.email);
      var c = me
        ? { email: state.me.email, name: state.me.name || state.me.email, profilePic: "", designation: "", department: "" }
        : findContact(email);
      if (!c) continue;
      var name = c.name || c.email;
      var sub = [c.designation, c.department].filter(Boolean).join(" · ");
      out +=
        '<div class="hcx-lp">' + avatarHTML(name, c.email, c.profilePic, "lp-av", c.email) +
        '<div class="lp-who"><div class="lp-name" title="' + esc(name) + '">' + esc(me ? name + " (You)" : name) + "</div>" +
        (sub ? '<div class="lp-sub" title="' + esc(sub) + '">' + esc(sub) + "</div>" : "") + "</div>" +
        '<button type="button" class="lp-btn" data-act="profile" data-email="' + esc(c.email) + '">View profile</button></div>';
      count++;
    }
    return out;
  }
  // Attributes that make an avatar / name open the card (mouse and keyboard).
  function profileAttrs(email, name) {
    if (!email) return "";
    return ' data-act="profile" data-email="' + esc(email) + '" role="button" tabindex="0" aria-label="' +
      esc("View profile of " + (name || email)) + '"';
  }

  // Chat button: open the existing direct chat, or start one.
  function chatWith(email) {
    if (state.mediaView) closeMedia();
    closeModal();
    var room = (state.rooms || []).find(function (r) { return r && !r.is_group && sameEmail(r.other_email, email); });
    if (room) return openRoom(room.id);
    startDirect(email);
  }

  // Removes the card AND its document listeners, so they never stack up.
  function closeProfileCard(restoreFocus) {
    var p = state.pcard;
    if (!p) return;
    state.pcard = null;
    document.removeEventListener("keydown", p.onKey, true);
    document.removeEventListener("pointerdown", p.onDown, true);
    if (p.el.parentNode) p.el.remove();
    if (restoreFocus && p.opener && p.opener.isConnected) { try { p.opener.focus(); } catch (_) {} }
  }

  // anchor: the clicked avatar / name (card goes below it, or above if no room);
  // null = centred (opened from a ?profile= link).
  function openProfileCard(email, anchor) {
    if (!state.root || !email) return;
    closeProfileCard(false);
    var me = sameEmail(email, state.me.email);
    var c = me
      ? { email: state.me.email, name: state.me.name || state.me.email, profilePic: "", designation: "", department: "", online: isOnline(state.me.email) }
      : findContact(email);

    var el = document.createElement("div");
    el.className = "hcx-pcard";
    el.setAttribute("role", "dialog");
    var closeBtn = '<button type="button" class="pc-icon pc-x" data-pc="close" aria-label="Close" title="Close">' + ICON.close + "</button>";
    if (!c) {
      el.classList.add("na");
      el.setAttribute("aria-label", "Profile not available");
      el.innerHTML = closeBtn + '<div class="pc-name">Profile not available</div><div class="pc-sub">' + esc(email) + "</div>";
    } else {
      var title = me ? "You" : (c.name || c.email);
      var sub = [c.designation, c.department].filter(Boolean).join(" · ");
      el.setAttribute("aria-label", "Profile of " + title);
      el.innerHTML = closeBtn +
        '<div class="pc-top">' + avatarHTML(c.name || c.email, c.email, c.profilePic, "pc-av", c.email) +
        '<div class="pc-who"><div class="pc-name">' + esc(title) + "</div>" +
        (sub ? '<div class="pc-sub">' + esc(sub) + "</div>" : "") + "</div></div>" +
        '<div class="pc-mail"><span>' + esc(c.email) + "</span>" +
        '<button type="button" class="pc-icon" data-pc="copy-email" aria-label="Copy email" title="Copy email">' + ICON.copy + "</button></div>" +
        '<div class="pc-st"><span class="pc-sd' + (c.online ? " on" : "") + '"></span>' +
        (c.online ? "Checked in today" : "Not checked in") + "</div>" +
        '<div class="pc-acts">' +
        (me ? "" : '<button type="button" class="pc-btn primary" data-pc="chat">' + ICON.chat + "<span>Chat</span></button>") +
        '<button type="button" class="pc-btn" data-pc="copy-link">' + ICON.link + "<span>Copy profile link</span></button></div>";
    }
    // The card's own buttons use data-pc (not data-act), so the root click handler ignores them.
    el.addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest("[data-pc]");
      if (!b) return;
      var what = b.getAttribute("data-pc");
      if (what === "close") return closeProfileCard(true);
      if (!c) return;
      if (what === "copy-email") return copyText(c.email, "Email copied");
      if (what === "copy-link") return copyText(profileLink(c.email), "Profile link copied");
      if (what === "chat") { closeProfileCard(false); return chatWith(c.email); }
    });
    state.root.appendChild(el);

    // Place it inside the chat area (phone width: CSS centres it instead).
    var base = state.root.getBoundingClientRect();
    var w = el.offsetWidth, h = el.offsetHeight, left, top;
    if (anchor && anchor.isConnected) {
      var r = anchor.getBoundingClientRect();
      left = r.left - base.left;
      top = r.bottom - base.top + 6;
      if (top + h > base.height - 8) top = r.top - base.top - h - 6;
    } else {
      left = (base.width - w) / 2;
      top = (base.height - h) / 2;
    }
    el.style.left = Math.max(8, Math.min(left, base.width - w - 8)) + "px";
    el.style.top = Math.max(8, Math.min(top, base.height - h - 8)) + "px";

    var p = { el: el, opener: anchor || null };
    // Capture phase on document: Esc works wherever focus is, and stops here so it
    // doesn't also close the View Media Files window behind the card.
    p.onKey = function (e) {
      if (e.key !== "Escape") return;
      if (!el.isConnected) return closeProfileCard(false);
      e.preventDefault();
      e.stopPropagation();
      closeProfileCard(true);
    };
    p.onDown = function (e) {
      if (!el.isConnected) return closeProfileCard(false);
      if (el.contains(e.target)) return;
      state.pcardShut = { opener: p.opener, at: new Date().getTime() };
      closeProfileCard(false);
    };
    document.addEventListener("keydown", p.onKey, true);
    document.addEventListener("pointerdown", p.onDown, true);
    state.pcard = p;
    var first = el.querySelector(".pc-btn") || el.querySelector("button");
    if (first) { try { first.focus({ preventScroll: true }); } catch (_) {} }
  }

  // ── ?profile=<email> (a copied profile link). Same rules as checkReminderLink():
  // waits for rooms + contacts, removes the parameter BEFORE opening, so it can
  // never open twice; if the URL can't be cleaned, it doesn't open at all.
  function checkProfileLink() {
    if (!/[?&]profile=/.test(location.search)) return false;
    if (!state.booted || !state.root || !state.root.isConnected || state.loadingRooms || !state.contactsLoaded) return false;
    var email;
    try {
      var qs = new URLSearchParams(location.search);
      email = (qs.get("profile") || "").trim();
      qs.delete("profile");
      var rest = qs.toString();
      history.replaceState(history.state, "", location.pathname + (rest ? "?" + rest : "") + location.hash);
    } catch (_) { return false; }
    if (email) openProfileCard(email, null);
    return true;
  }


  // ── pin conversation (keeps it at the top of the list)
  function isPinnedRoom(id) { return lsGet("pinrooms", []).indexOf(String(id)) !== -1; }
  function togglePinnedRoom(id) {
    var p = lsGet("pinrooms", []), i = p.indexOf(String(id));
    if (i === -1) p.push(String(id)); else p.splice(i, 1);
    lsSet("pinrooms", p);
    renderList();
    toast(i === -1 ? "Conversation pinned to the top" : "Conversation unpinned");
  }
  function sortPinned(rooms) {
    var p = lsGet("pinrooms", []);
    return rooms.slice().sort(function (a, b) {
      return (p.indexOf(String(a.id)) !== -1 ? 0 : 1) - (p.indexOf(String(b.id)) !== -1 ? 0 : 1);
    });
  }

  // ── mute
  function isMuted(id) { var m = lsGet("muted", {}); return !!m[String(id)] && m[String(id)] > Date.now(); }
  function muteRoom(id, mins) {
    var m = lsGet("muted", {});
    m[String(id)] = mins > 0 ? Date.now() + mins * 60000 : 8.64e15;   // 0 = until turned back on
    lsSet("muted", m); renderList(); reportUnread(); updateNavBadge();
    toast("Conversation muted");
  }
  function unmuteRoom(id) {
    var m = lsGet("muted", {}); delete m[String(id)];
    lsSet("muted", m); renderList(); reportUnread(); updateNavBadge();
    toast("Conversation unmuted");
  }

  // small pin / muted icons shown in the sidebar row
  function convIcons(r) {
    return (isPinnedRoom(r.id) ? '<span class="hcx-ci" title="Pinned">' + ICON.pinFill + "</span>" : "") +
           (isMuted(r.id) ? '<span class="hcx-ci" title="Muted">' + ICON.bellOff + "</span>" : "");
  }

  function simpleModal(title, body, foot) {
    return openModal(
      '<div class="hcx-modal-h"><h3>' + title + '</h3><button class="hcx-modal-x" data-act="modal-close">' + ICON.close + "</button></div>" +
      '<div class="hcx-modal-b">' + body + "</div>" +
      (foot ? '<div class="hcx-modal-f">' + foot + "</div>" : ""));
  }

  function openChatsInCommon() {
    var room = state.activeRoom;
    if (!room || room.is_group) return;
    var other = String(room.other_email || "").toLowerCase(), me = String(state.me.email || "").toLowerCase();
    var common = state.rooms.filter(function (r) {
      if (!r.is_group) return false;
      var em = (r.member_emails || []).map(function (e) { return String(e).toLowerCase(); });
      return em.indexOf(other) !== -1 && em.indexOf(me) !== -1;
    });
    var html = common.length ? '<div class="hcx-picklist">' + common.map(function (r) {
      return '<div class="hcx-pick" data-act="menu-open-room" data-room-id="' + esc(r.id) + '">' +
        '<span class="hcx-av sm ch">' + ICON.hash + "</span>" +
        '<div class="hcx-mid"><div class="hcx-rn">' + esc(r.display_name || r.name) + '</div><div class="hcx-rl">' +
        (r.member_emails || []).length + " members</div></div></div>";
    }).join("") + "</div>" : '<div class="hcx-empty">You and ' + esc(room.display_name || room.name || "this person") + " have no channels in common.</div>";
    simpleModal("Chats in common", html);
  }

  function printConversation() {
    var room = state.activeRoom;
    var msgs = state.messages.filter(function (m) { return !m.is_deleted; });
    if (!room || !msgs.length) { toast("Nothing to print yet"); return; }
    var title = room.display_name || room.name || "Chat";
    var rows = msgs.map(function (m) {
      var d = msgDate(m);
      var who = m.sender_email === state.me.email ? "You" : (m.sender_name || m.sender_email);
      var line = esc(m.message || "").replace(/\n/g, "<br>");
      if (m.attachment_name) line += (line ? "<br>" : "") + "Attachment: " + esc(m.attachment_name);
      return "<tr><td class='t'>" + esc(dayLabelOf(d) + " " + fmtTimeOf(d)) + "</td><td class='w'>" + esc(who) + "</td><td>" + line + "</td></tr>";
    }).join("");
    var w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups to print"); return; }
    w.document.write("<!doctype html><html><head><meta charset='utf-8'><title>" + esc(title) + "</title><style>" +
      "body{font-family:Arial,sans-serif;font-size:13px;margin:24px;color:#111}h1{font-size:18px;margin:0 0 4px}" +
      "p{color:#666;margin:0 0 16px}table{border-collapse:collapse;width:100%}td{padding:6px 8px;border-bottom:1px solid #ddd;vertical-align:top}" +
      ".t{white-space:nowrap;color:#666;width:150px}.w{font-weight:700;white-space:nowrap;width:130px}</style></head><body>" +
      "<h1>" + esc(title) + "</h1><p>Printed " + esc(new Date().toLocaleString('en-US')) + "</p><table>" + rows + "</table></body></html>");
    w.document.close(); w.focus();
    setTimeout(function () { w.print(); }, 300);
  }

  // ───────────────────────────────────────────── room ⋯ menu (Cliq-style sections + delete / leave)
  // One menu button: icon tile + label. opts.danger = red, opts.attrs = extra
  // attributes, opts.chev = "›" arrow on the right (needs ICON.chevR).
  // Always has a class: responsive.css centres class-less buttons on ≤600px screens.
  function menuItem(act, icon, label, opts) {
    opts = opts || {};
    return '<button class="hcx-mbtn' + (opts.danger ? " danger" : "") + '" data-act="' + act + '"' + (opts.attrs || "") + ">" +
      '<span class="hcx-mi">' + icon + "</span><span>" + label + "</span>" +
      (opts.chev && ICON.chevR ? '<span class="hcx-chev">' + ICON.chevR + "</span>" : "") + "</button>";
  }
  // Small grey section heading ("Plan", "Information", "Actions").
  function menuSection(title) { return '<div class="hcx-msec">' + title + "</div>"; }

  // Builds the ⋯ menu. state.menuView is "main" or "mute" (the Mute for… sub-list).
  function renderRoomMenu() {
    var menu = state.root && state.root.querySelector('[data-role="room-menu"]');
    var room = state.activeRoom;
    if (!menu || !room) return;

    var items = "";
    if (state.menuView === "mute") {
      items += menuItem("menu-back", ICON.back, "Mute for…");
      [["1 hour", 60], ["8 hours", 480], ["1 week", 10080], ["Until I turn it back on", 0]].forEach(function (o) {
        items += menuItem("menu-mute-set", ICON.bellOff, o[0], { attrs: ' data-mins="' + o[1] + '"' });
      });
    } else {
      // Sections: add items to these lists. A heading shows only if its list has items.
      var plan = [
        menuItem("menu-schedule", ICON.calendar, "Schedule Meeting"),
        menuItem("menu-reminder", ICON.alarm, "Set Reminder")
      ];
      var info = [];
      info.push(menuItem("menu-media", ICON.image, "View Media Files"));
      info.push(menuItem("menu-starred", ICON.star, "Starred Messages"));
      if (!room.is_group) info.push(menuItem("menu-copyprofile", ICON.link, "Copy Profile Link"));
      var actions = [
        menuItem("menu-print", ICON.printer, "Print"),
        menuItem("menu-pinconv", ICON.pin, isPinnedRoom(room.id) ? "Unpin Conversation" : "Pin Conversation")
      ];
      if (!room.is_group) actions.push(menuItem("menu-common", ICON.common, "Chats In Common"));
      actions.push(isMuted(room.id)
        ? menuItem("menu-mute-off", ICON.bellOff, "Unmute")
        : menuItem("menu-mute-open", ICON.bellOff, "Mute", { chev: true }));
      function section(title, list) { return list.length ? menuSection(title) + list.join("") : ""; }
      items = section("Plan", plan) + section("Information", info) + section("Actions", actions);

      // Channel settings / Delete / Leave: same rules as before.
      var rest = "";
      if (room.is_group) {
        if (room.viewer_is_admin) {
          rest += menuItem("room-settings", ICON.edit, "Channel settings");
          rest += menuItem("room-delete", ICON.trash, "Delete channel", { danger: true });
        }
        var iAmCreator = ((room.created_by || "").toLowerCase() === state.me.email.toLowerCase());
        if (!iAmCreator) {
          rest += menuItem("room-leave", ICON.back, "Leave channel");
        }
      } else {
        rest += menuItem("room-delete", ICON.trash, "Delete chat", { danger: true });
      }
      items = items + (items && rest ? '<div class="hcx-mdiv"></div>' : "") + rest;
    }

    if (!items) items = '<button class="hcx-mbtn" disabled style="opacity:.6">No actions</button>';
    menu.classList.add("cliq");
    menu.innerHTML = items;
  }

  function toggleRoomMenu() {
    var menu = state.root.querySelector('[data-role="room-menu"]');
    if (!menu) return;
    if (menu.style.display !== "none") { closeRoomMenu(); return; }
    if (!state.activeRoom) return;
    state.menuView = "main";
    renderRoomMenu();
    menu.style.display = "block";
  }

  // Click handler for the Actions items (every data-act starting with "menu-"
  // except menu-schedule, which main already handles in wireEvents).
  function handleMenuAct(act, el) {
    var room = state.activeRoom;
    if (act === "menu-mute-open") { state.menuView = "mute"; renderRoomMenu(); return; }
    if (act === "menu-back") { state.menuView = "main"; renderRoomMenu(); return; }
    if (act === "menu-open-room") { closeRoomMenu(); closeModal(); return openRoom(el.getAttribute("data-room-id")); }
    closeRoomMenu();
    if (!room) return;
    if (act === "menu-print") return printConversation();
    if (act === "menu-pinconv") return togglePinnedRoom(room.id);
    if (act === "menu-common") return openChatsInCommon();
    if (act === "menu-media") return openMedia();
    if (act === "menu-starred") return openStarred();
    if (act === "menu-copyprofile") return copyText(profileLink(room.other_email), "Profile link copied");
    if (act === "menu-reminder") return openReminderForm({ mode: "create" });
    if (act === "menu-mute-set") return muteRoom(room.id, parseInt(el.getAttribute("data-mins"), 10));
    if (act === "menu-mute-off") return unmuteRoom(room.id);
  }

  function closeRoomMenu() {
    var menu = state.root && state.root.querySelector('[data-role="room-menu"]');
    if (menu) menu.style.display = "none";
  }

  function closeActiveRoom() {
    teardownWS();
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    state.activeRoomId = null;
    state.activeRoom = null;
    state.messages = [];
    state.meetings = [];
    var main = state.root.querySelector('[data-role="main"]');
    if (main) main.innerHTML = welcomeHTML();
    state.root.classList.remove("show-convo");
    renderList();
  }

  function removeRoomFromState(roomId) {
    state.rooms = state.rooms.filter(function (r) { return String(r.id) !== String(roomId); });
  }

  function deleteRoom() {
    var room = state.activeRoom;
    if (!room) return;
    closeRoomMenu();
    var label = room.is_group ? "channel" : "chat";
    if (!confirm("Delete this " + label + " permanently? This removes all messages for everyone and can't be undone.")) return;
    var id = room.id;
    apiFetch("DELETE", "/api/chat/rooms/" + id, { email: state.me.email })
      .then(function () {
        removeRoomFromState(id);
        closeActiveRoom();
      })
      .catch(function (e) { alert("Could not delete: " + e.message); });
  }

  function leaveRoom() {
    var room = state.activeRoom;
    if (!room) return;
    closeRoomMenu();
    if (!confirm("Leave this channel? You'll stop receiving its messages.")) return;
    var id = room.id;
    apiFetch("DELETE", "/api/chat/rooms/" + id + "/members/" + encodeURIComponent(state.me.email), { email: state.me.email })
      .then(function () {
        removeRoomFromState(id);
        closeActiveRoom();
      })
      .catch(function (e) { alert("Could not leave: " + e.message); });
  }

  // ───────────────────────────────────────────── public entry + auto-mount
  function openChat() {
    // Called by the React route (HrmsEmployeeChatPage) after it renders
    // <div id="hrms-chat-page">. Also safe to call directly.
    boot();
  }

  global.__hrmsOpenChat = openChat;

  // Keep the sidebar badge current on every page (cheap: one counted query).
  setInterval(updateNavBadge, 30000);
  setTimeout(updateNavBadge, 2500);
  window.addEventListener("focus", updateNavBadge);

  // Auto-mount when the chat page appears (covers navigation without an
  // explicit __hrmsOpenChat() call), and re-mount on route re-entry.
  function watch() {
    var page = getPage();
    if (page && !page.querySelector("#" + ROOT_ID)) {
      boot();
    } else if (page) {
      // Already mounted: a bell click may have changed the URL to ?reminders=1
      // without a reload. checkReminderLink() tests the URL with one regex
      // first, so this stays cheap although it runs on every DOM change.
      checkReminderLink();
      checkProfileLink();   // same cheap regex-first check, for ?profile=<email>
    }
  }
  // Back / Forward to a ?reminders=1 or ?profile= entry while the chat is open.
  window.addEventListener("popstate", function () {
    if (getPage()) { checkReminderLink(); checkProfileLink(); }
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      watch();
      new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
    });
  } else {
    watch();
    new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
  }

  console.log("[hrms-chat v2] inline chat module loaded");
})(window);
