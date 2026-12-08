/* =========================================================================
 * 🔔 TELEGRAM CONFIG — Nguồn cấu hình duy nhất cho mọi thông báo Telegram
 * -------------------------------------------------------------------------
 * ⚠️ BẢO MẬT (thay đổi 2026-12):
 *   Bot token MẶC ĐỊNH của admin KHÔNG còn nằm trong file này.
 *   Nó được lưu trong Cloudflare Worker Secret "TELEGRAM_BOT_TOKEN".
 *   Khi người dùng KHÔNG nhập token riêng → extension gọi proxy
 *   POST {SERVER}/telegram/send và Worker mới là nơi gọi Telegram.
 *   → Người khác mở source extension ra KHÔNG thấy token admin.
 *
 *   Token mà NGƯỜI DÙNG tự nhập vẫn thuộc về họ → client gửi thẳng tới
 *   api.telegram.org (không đi qua Worker, không bị Worker lưu lại).
 *
 * Cho phép mỗi người dùng tự nhập BOT TOKEN + CHAT ID riêng.
 * Nếu KHÔNG nhập (hoặc xoá) → tự động dùng bot mặc định qua Worker.
 *
 * Cấu hình được lưu trong chrome.storage.local:
 *    ccTeleBotToken : string  (trống = dùng bot mặc định qua Worker)
 *    ccTeleChatId   : string  (trống = dùng chat ID mặc định)
 *
 * Module này được nạp ở CẢ dashboard.html VÀ background.js (importScripts)
 * nên cả hai nơi đều dùng chung một nguồn cấu hình.
 * ========================================================================= */
(function (global) {
  "use strict";

  // ---- Bot mặc định & chat ID ----
  // Bot mặc định (admin) — TOKEN KHÔNG CÒN Ở ĐÂY, nằm trong Worker Secret.
  // Chỉ giữ lại username để hiển thị cho người dùng.
  const DEFAULT_BOT_USERNAME = "@syncOrdersBOT_bot";
  const DEFAULT_CHAT_IDS = [];

  // Server mặc định (dùng khi LicenseCore chưa nạp được)
  const FALLBACK_SERVER_URL =
    "https://botchathkt.tung1999zxc.workers.dev";

  // Key trong chrome.storage.local
  const KEY_BOT_TOKEN = "ccTeleBotToken";
  const KEY_CHAT_ID = "ccTeleChatId";

  // Cache trong bộ nhớ để tránh đọc storage mỗi lần gửi
  let cache = { botToken: "", chatId: "", loaded: false };

  /** Đọc storage (dạng Promise) — hoạt động cả trong service worker */
  function getStorage(keys) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === "undefined" || !chrome.storage) {
          resolve({});
          return;
        }
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (e) {
        console.warn("[TelegramConfig] Không đọc được storage:", e?.message);
        resolve({});
      }
    });
  }

  /** Ghi storage (dạng Promise) */
  function setStorage(obj) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === "undefined" || !chrome.storage) {
          resolve();
          return;
        }
        chrome.storage.local.set(obj, () => resolve());
      } catch (e) {
        console.warn("[TelegramConfig] Không ghi được storage:", e?.message);
        resolve();
      }
    });
  }

  /* ---------------------------------------------------------------
   * SERVER URL (dùng chung với license server → cùng 1 Worker)
   * ------------------------------------------------------------- */
  async function getServerBase() {
    try {
      const Core = global.LicenseCore;
      if (Core && typeof Core.getServerUrl === "function") {
        const u = await Core.getServerUrl();
        if (u) return String(u).replace(/\/+$/, "");
      }
    } catch (e) {
      /* ignore */
    }
    // Fallback: đọc trực tiếp storage
    try {
      const res = await getStorage(["ccLicenseServerUrl", "workerUrl"]);
      const u = (res.ccLicenseServerUrl || res.workerUrl || "").trim();
      if (u) return u.replace(/\/+$/, "");
    } catch (e) {
      /* ignore */
    }
    return FALLBACK_SERVER_URL;
  }

  /**
   * Lấy cấu hình Telegram hiện tại.
   * @returns {Promise<{botToken:string, chatIds:string[], isDefault:boolean}>}
   */
  async function getConfig() {
    const res = await getStorage([KEY_BOT_TOKEN, KEY_CHAT_ID]);

    const botToken = (res[KEY_BOT_TOKEN] || "").trim();
    const chatId = (res[KEY_CHAT_ID] || "").trim();

    // Cache lại để dùng cho các lần gửi ngay sau
    cache.botToken = botToken;
    cache.chatId = chatId;
    cache.loaded = true;

    let chatIds = chatId
      ? chatId
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_CHAT_IDS.slice();

    return {
      // ⚠️ KHÔNG trả về token mặc định (nằm trên Worker).
      //    `botToken` chỉ có giá trị khi NGƯỜI DÙNG tự nhập.
      botToken: botToken,
      chatIds,
      isDefault: !botToken,
      hasChatId: chatIds.length > 0,
      rawBotToken: botToken,
      rawChatId: chatId,
    };
  }

  /** Lấy cấu hình đã cache (không đọc storage) */
  function getCachedConfig() {
    const botToken = cache.botToken || "";
    const chatIds = cache.chatId
      ? cache.chatId
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_CHAT_IDS.slice();
    return {
      botToken,
      chatIds,
      isDefault: !botToken,
      hasChatId: chatIds.length > 0,
    };
  }

  /**
   * Lưu cấu hình của người dùng.
   * Chuỗi rỗng → xoá key → dùng bot mặc định qua Worker.
   */
  async function saveConfig(botToken, chatId) {
    const b = (botToken || "").trim();
    const c = (chatId || "").trim();
    await setStorage({ [KEY_BOT_TOKEN]: b, [KEY_CHAT_ID]: c });
    cache.botToken = b;
    cache.chatId = c;
    cache.loaded = true;
    return getConfig();
  }

  /** Xoá cấu hình → quay về bot Telegram mặc định (xoá cả chat ID) */
  async function resetConfig() {
    await setStorage({ [KEY_BOT_TOKEN]: "", [KEY_CHAT_ID]: "" });
    cache.botToken = "";
    cache.chatId = "";
    cache.loaded = true;
    return getConfig();
  }

  /**
   * Chỉ chuyển về bot Telegram mặc định, GIỮ NGUYÊN chat ID của người dùng.
   * (Chat ID là bắt buộc nên không nên xoá khi đổi bot.)
   */
  async function resetBotToken() {
    const res = await getStorage([KEY_CHAT_ID]);
    const chatId = (res[KEY_CHAT_ID] || "").trim();
    await setStorage({ [KEY_BOT_TOKEN]: "", [KEY_CHAT_ID]: chatId });
    cache.botToken = "";
    cache.chatId = chatId;
    cache.loaded = true;
    return getConfig();
  }

  /** Bo the th the HTML (fallback khi Telegram loi parse) */
  function stripHtml(s) {
    return String(s == null ? "" : s)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/b>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }

  /**
   * Gui tin toi 1 chat.
   * Neu Telegram bao loi parse (vi du "can't parse entities") -> thu lai
   * KHONG dung parse_mode de tin luon duoc gui.
   */
  async function sendToChat(url, chatId, message, parseMode, silent) {
    try {
      let response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: parseMode,
          disable_notification: !!silent,
        }),
      });

      if (!response.ok && parseMode) {
        let detail = "";
        try {
          const data = await response.clone().json();
          detail = data && data.description ? data.description : "";
        } catch (e) {}
        if (/parse|entities/i.test(detail)) {
          response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: stripHtml(message),
              disable_notification: !!silent,
            }),
          });
        }
      }

      if (!response.ok) {
        let detail = "";
        try {
          const data = await response.json();
          detail =
            data && data.description ? data.description : response.statusText;
        } catch (e) {
          detail = response.statusText || "";
        }
        const err = "HTTP " + response.status + (detail ? ": " + detail : "");
        console.error(
          "[TelegramConfig] Loi gui tin den ID " + chatId + ": " + err,
        );
        return { ok: false, error: err };
      }
      console.log(
        "[TelegramConfig] Da gui canh bao thanh cong toi ID " + chatId,
      );
      return { ok: true, error: "" };
    } catch (error) {
      const msg = error && error.message ? error.message : String(error);
      console.error("[TelegramConfig] Loi ket noi API Telegram:", error);
      return { ok: false, error: msg };
    }
  }

  /**
   * Gửi tin nhắn Telegram qua Worker proxy (bot mặc định của admin).
   * Worker giữ token → client KHÔNG cần (và KHÔNG có) token.
   */
  async function sendViaProxy(message, chatIds, opts) {
    const options = opts || {};
    const base = await getServerBase();
    let res;
    try {
      res = await fetch(base + "/telegram/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatIds: chatIds,
          text: message,
          parseMode: options.parseMode || "HTML",
          silent: !!options.silent,
        }),
      });
    } catch (e) {
      return {
        ok: false,
        sent: 0,
        total: chatIds.length,
        error: "Khong ket noi duoc server: " + (e?.message || e),
      };
    }
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }
    if (!res.ok || !data || data.ok !== true) {
      const err =
        (data && (data.error || data.message)) ||
        "HTTP " + res.status;
      console.error("[TelegramConfig] Proxy Telegram loi:", err);
      return {
        ok: false,
        sent: 0,
        total: chatIds.length,
        error: err,
        missingChatId: !!(data && data.missingChatId),
      };
    }
    return {
      ok: true,
      sent: Number(data.sent || chatIds.length),
      total: Number(data.total || chatIds.length),
      error: "",
    };
  }

  async function sendMessage(message, opts) {
    const options = opts || {};
    const parseMode = options.parseMode || "HTML";
    const cfg = await getConfig();

    // ⚠️ Chưa cấu hình CHAT ID → không có nơi để gửi
    if (!cfg.chatIds.length) {
      console.warn(
        "[TelegramConfig] Chưa có TELEGRAM_CHAT_ID → bỏ qua gửi tin nhắn.",
      );
      return {
        ok: false,
        sent: 0,
        total: 0,
        error: "Chưa cấu hình TELEGRAM_CHAT_ID",
        isDefault: cfg.isDefault,
        missingChatId: true,
      };
    }

    // === CÓ token riêng của người dùng → gửi thẳng api.telegram.org ===
    if (cfg.botToken) {
      const url = `https://api.telegram.org/bot${cfg.botToken}/sendMessage`;
      let sent = 0;
      let lastError = "";
      for (const chatId of cfg.chatIds) {
        const ok = await sendToChat(
          url,
          chatId,
          message,
          parseMode,
          options.silent,
        );
        if (ok.ok) sent++;
        else lastError = ok.error;
      }
      return {
        ok: sent > 0,
        sent,
        total: cfg.chatIds.length,
        error: sent > 0 ? "" : lastError,
        isDefault: false,
      };
    }

    // === KHÔNG có token riêng → dùng bot mặc định qua Worker proxy ===
    const res = await sendViaProxy(message, cfg.chatIds, {
      parseMode,
      silent: options.silent,
    });
    return { ...res, isDefault: true };
  }

  /**
   * Gửi 1 tin nhắn Telegram với cấu hình chỉ định (KHÔNG ghi vào storage).
   * Dùng cho nút "Gửi tin thử" để người dùng thử cấu hình đang gõ
   * mà không cần bấm "Lưu" và không làm bẩn cấu hình đã lưu.
   * @param {string} message
   * @param {{botToken?:string, chatIds?:string[]}} cfg
   */
  async function sendMessageWith(message, cfg) {
    const options = arguments[2] || {};
    const parseMode = options.parseMode || "HTML";
    const botToken = (cfg?.botToken || "").trim();
    const chatIds = Array.isArray(cfg?.chatIds) && cfg.chatIds.length
      ? cfg.chatIds
      : DEFAULT_CHAT_IDS.slice();

    // ⚠️ Chưa có CHAT ID → không có nơi để gửi
    if (!chatIds.length) {
      return {
        ok: false,
        sent: 0,
        total: 0,
        error: "Chưa cấu hình TELEGRAM_CHAT_ID",
        missingChatId: true,
      };
    }

    // Token do người dùng đang gõ → gửi thẳng (không qua Worker)
    if (botToken) {
      const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
      let sent = 0;
      let lastError = "";
      for (const chatId of chatIds) {
        const r = await sendToChat(
          url,
          chatId,
          message,
          parseMode,
          options.silent,
        );
        if (r.ok) sent++;
        else lastError = r.error;
      }
      return {
        ok: sent > 0,
        sent,
        total: chatIds.length,
        error: sent > 0 ? "" : lastError,
      };
    }

    // Không có token → dùng bot mặc định qua Worker proxy
    return sendViaProxy(message, chatIds, {
      parseMode,
      silent: options.silent,
    });
  }

  /**
   * Đọc tin nhắn mới từ Telegram (dùng bởi background).
   * - Có token riêng → gọi thẳng api.telegram.org
   * - Không có → gọi proxy /telegram/getUpdates (Worker giữ token admin)
   */
  async function getUpdates(offset, opts) {
    const options = opts || {};
    let botToken = "";
    try {
      const cfg = await getConfig();
      botToken = cfg.botToken || "";
    } catch (e) {
      /* ignore */
    }

    if (botToken) {
      const res = await fetch(
        `https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}`,
      );
      const data = await res.json();
      return data;
    }

    const base = await getServerBase();
    const res = await fetch(base + "/telegram/getUpdates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offset: offset || 0 }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }
    if (!res.ok || !data || data.ok !== true) {
      console.error(
        "[TelegramConfig] getUpdates qua Worker loi:",
        (data && (data.error || data.message)) || res.status,
      );
      return { ok: false, result: [], error: (data && data.error) || "" };
    }
    return { ok: true, result: data.result || [] };
  }

  // ---- Xuất API ra global (window cho trang, self cho service worker) ----
  const api = {
    DEFAULT_BOT_USERNAME,
    DEFAULT_CHAT_IDS,
    KEY_BOT_TOKEN,
    KEY_CHAT_ID,
    getServerBase,
    getConfig,
    getCachedConfig,
    saveConfig,
    resetConfig,
    resetBotToken,
    sendMessage,
    sendMessageWith,
    getUpdates,
  };

  global.TelegramConfig = api;

  // Nạp sẵn cache khi khởi động (không chặn)
  getConfig().catch(() => {});
})(typeof window !== "undefined" ? window : self);
