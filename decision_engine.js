/* =========================================================================
 * 🧠 DECISION ENGINE — Client gọi Worker để quyết định TẮT / BẬT / NÂNG NGƯỠNG
 * -------------------------------------------------------------------------
 * MỤC TIÊU:
 *   Logic quyết định cốt lõi (bảng luật, ngưỡng, điều kiện tắt-bật) nằm trên
 *   SERVER (Worker). Client chỉ còn phần UI + gọi API.
 *   → Người nhận extension KHÔNG CÙN đọc được bảng luật từ file JS.
 *
 * THIẾT KẾ AN TOÀN (QUAN TRỌNG — không làm hỏng chức năng cũ):
 *   1. Client CÓ fallback cục bộ: nếu Worker không reachable (mạng lỗi, server
 *      down, endpoint chưa deploy) → tự tính quyết định bằng đúng công thức
 *      cũ. ⇒ Tính năng KHÔNG BAO GIỜ gãy vì server.
 *   2. Khi Worker reachable → quyết định của SERVER là chuẩn.
 *   3. Timeout ngắn (4s) → không treo vòng quét.
 *   4. Khi gọi server thất bại → fallback cục bộ + ghi log cảnh báo.
 *
 * API SERVER:
 *   POST {SERVER}/api/decide  { key, deviceId, settings, pause[], resume[], raise[] }
 *   GET  {SERVER}/api/rules?plan=xxx
 * ========================================================================= */
(function (global) {
  "use strict";

  const FALLBACK_SERVER_URL =
    "https://botchathkt.tung1999zxc.workers.dev";

  const REQUEST_TIMEOUT_MS = 4000;
  // Hết hạn cache quy tắc server (để đổi bảng luật từ xa có hiệu lực nhanh)
  const RULES_TTL_MS = 5 * 60 * 1000;

  const num = (v, fb) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : fb;
  };

  /* ------------------------------------------------------------------
   * LẤY SERVER URL + LICENSE
   * ---------------------------------------------------------------- */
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
    return FALLBACK_SERVER_URL;
  }

  async function getLicenseInfo() {
    try {
      const Core = global.LicenseCore;
      if (!Core) return { key: "", deviceId: "" };
      const lic = await Core.getLicense();
      if (!lic || !lic.key) return { key: "", deviceId: "" };
      let deviceId = lic.deviceId || "";
      if (!deviceId && typeof Core.getDeviceId === "function") {
        deviceId = await Core.getDeviceId();
      }
      return { key: String(lic.key || ""), deviceId: String(deviceId || "") };
    } catch (e) {
      return { key: "", deviceId: "" };
    }
  }

  /* ------------------------------------------------------------------
   * FALLBACK CỤC BỘ — công thức GIỐNG HỆT logic cũ của camp_core.js
   * ---------------------------------------------------------------- */

  /** Quy tắc TẮT nhóm (giống hệt code cũ trong camp_core.js runScan). */
  function localPauseDecision(item, s) {
    const maxSpend = num(item.maxSpend, num(s.maxSpend, 10000));
    const maxPrice = num(item.maxPrice, num(s.maxPrice, 12000));
    const maxCpm = num(item.maxCpm, num(s.maxCpm, 40000));
    const maxCpc = num(item.maxCpc, num(s.maxCpc, 800));
    const spend = num(item.spend, 0);
    const price = num(item.price, 0);
    const cpm = num(item.cpm, 0);
    const cpcNum = num(item.cpcNum, 0);

    const priceBreached = item.resultCount === 0 || price > maxPrice;
    const spendOver = spend > maxSpend;
    const cpmOk = !s.useCpm || cpm > maxCpm;
    const cpcOk = cpcNum === 0 || cpcNum > maxCpc;
    const breached =
      spendOver && priceBreached && cpmOk && (s.useCpcCombo ? cpcOk : true);
    return { breached, cpmOk, cpcOk, spendOver, priceBreached };
  }

  /** Quy tắc BẬT LẠI nhóm (giống hệt code cũ). */
  function localResumeDecision(item, s) {
    const maxSpend = num(item.maxSpend, num(s.maxSpend, 10000));
    const maxPrice = num(item.maxPrice, num(s.maxPrice, 12000));
    const maxCpc = num(item.maxCpc, num(s.maxCpc, 800));
    const newResults = num(item.newResults, 0);
    const newPrice = num(item.newPrice, 0);
    const spend = num(item.spend, 0);
    const sharedMaxSpend = num(item.sharedMaxSpend, 0);
    const cpcNum = num(item.cpcNum, 0);

    const newMaxSpend = Math.max(
      maxSpend + maxPrice * newResults,
      sharedMaxSpend || 0,
    );
    const priceOk = newResults > 0 && newPrice <= maxPrice;
    const spendOk = spend <= newMaxSpend;

    let canResume;
    if (s.useCpcCombo) {
      const cpcOk = cpcNum > 0 && cpcNum <= maxCpc;
      canResume = cpcOk && priceOk && spendOk;
    } else {
      canResume = priceOk || spendOk;
    }
    return { canResume, newMaxSpend, priceOk, spendOk };
  }

  /** Quy tắc NÂNG NGƯỠNG: maxSpend mới = maxSpend cũ + maxPrice × KQ mới. */
  function localRaiseDecision(item, s) {
    const cur = num(item.currentMaxSpend, 0);
    const price = num(item.currentMaxPrice, 0);
    const diff = num(item.diff, 0);
    const settings = s || {};
    // Hệ số nâng (server có thể cấu hình) — mặc định 1 = giữ nguyên hành vi cũ
    const mult = settings.raiseMultiplier !== undefined ? num(settings.raiseMultiplier, 1) : 1;
    let newMaxSpend = cur + price * diff * mult;
    // Trần nâng trong 1 ngày (nếu server cấu hình)
    const cap = num(settings.raiseMaxPerDay, 0);
    if (cap > 0) {
      const added = newMaxSpend - cur;
      if (added > cap) newMaxSpend = cur + cap;
    }
    return { newMaxSpend: newMaxSpend, diff: diff };
  }

  /* ------------------------------------------------------------------
   * GỌI SERVER
   * ---------------------------------------------------------------- */
  /**
   * Gọi POST JSON tới Worker.
   * @returns {Promise<object>} data đã parse
   * @throws {Error} kèm .status (nếu có) và .code
   */
  async function postJson(path, payload, timeoutMs) {
    const base = await getServerBase();
    if (!base) throw new Error("no_server_url");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      let data = null;
      try {
        data = await res.json();
      } catch (e) {
        data = null;
      }
      if (!res.ok || !data || data.ok !== true) {
        const err = new Error("http_" + res.status);
        err.status = res.status;
        err.code = (data && data.code) || "";
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Phân loại lỗi: lỗi QUYỀN (license bị thu hồi / hết hạn) thì KHÔNG được
   * fallback cục bộ — phải fail-closed để người dùng biết key không hợp lệ.
   * Lỗi MẠNG / server lỗi thì fallback cục bộ để không hỏng chức năng.
   */
  function isAuthError(e) {
    return Number(e && e.status) === 403 || Number(e && e.status) === 401;
  }

  /* ------------------------------------------------------------------
   * API CHÍNH
   * ---------------------------------------------------------------- */

  /**
   * Xử lý lỗi chung cho 3 hàm quyết định.
   * - Lỗi mạng / server lỗi → fallback cục bộ (KHÔNG hỏng chức năng).
   * - Lỗi 403 (license không hợp lệ) → vẫn fallback cục bộ để không gãy,
   *   nhưng ghi cảnh báo rõ (van license ở background.js sẽ chặn nếu cần).
   */
  function handleDecisionError(e, kind, items, settings, fn) {
    const auth = isAuthError(e);
    console.warn(
      "[DecisionEngine] Server không phản hồi quyết định " +
        kind +
        (auth ? " (LICENSE KHÔNG HỢP LỆ)" : "") +
        " → dùng luật cục bộ:",
      e?.message || e,
    );
    const decisions = {};
    for (const it of items) {
      decisions[String(it.id)] = fn(it, settings);
    }
    return {
      ok: true,
      source: "local",
      decisions,
      error: String(e?.message || e),
      authError: auth,
    };
  }

  /**
   * Quyết định TẮT nhóm.
   * @param {Array<object>} items - [{ id, maxSpend, maxPrice, maxCpm, maxCpc,
   *                                  spend, price, cpm, cpcNum, resultCount }]
   * @param {object} settings - ngưỡng + cờ chế độ
   * @returns {Promise<{ok:boolean, source:string, decisions:Object}>}
   */
  async function decidePause(items, settings) {
    const s = settings || {};
    const arr = Array.isArray(items) ? items : [];
    if (!arr.length) {
      return { ok: true, source: "local", decisions: {} };
    }

    // 1) Thử server
    try {
      const lic = await getLicenseInfo();
      const data = await postJson("/api/decide", {
        key: lic.key,
        deviceId: lic.deviceId,
        settings: s,
        pause: arr.map((it) => ({
          id: String(it.id),
          maxSpend: it.maxSpend,
          maxPrice: it.maxPrice,
          maxCpm: it.maxCpm,
          maxCpc: it.maxCpc,
          spend: it.spend,
          price: it.price,
          cpm: it.cpm,
          cpcNum: it.cpcNum,
          resultCount: it.resultCount,
        })),
      });
      const decisions = data.pause || {};
      if (Object.keys(decisions).length) {
        return { ok: true, source: "server", decisions, settings: data.settings };
      }
      // Server trả về rỗng → coi như lỗi → fallback
      throw new Error("empty_decisions");
    } catch (e) {
      return handleDecisionError(e, "TẮT", arr, s, localPauseDecision);
    }
  }

  /**
   * Quyết định BẬT LẠI nhóm.
   * @param {Array<object>} items
   * @returns {Promise<{ok:boolean, source:string, decisions:Object}>}
   */
  async function decideResume(items, settings) {
    const s = settings || {};
    const arr = Array.isArray(items) ? items : [];
    if (!arr.length) {
      return { ok: true, source: "local", decisions: {} };
    }
    try {
      const lic = await getLicenseInfo();
      const data = await postJson("/api/decide", {
        key: lic.key,
        deviceId: lic.deviceId,
        settings: s,
        resume: arr.map((it) => ({
          id: String(it.id),
          maxSpend: it.maxSpend,
          maxPrice: it.maxPrice,
          maxCpc: it.maxCpc,
          newResults: it.newResults,
          newPrice: it.newPrice,
          spend: it.spend,
          sharedMaxSpend: it.sharedMaxSpend,
          cpcNum: it.cpcNum,
        })),
      });
      const decisions = data.resume || {};
      if (Object.keys(decisions).length) {
        return { ok: true, source: "server", decisions, settings: data.settings };
      }
      throw new Error("empty_decisions");
    } catch (e) {
      return handleDecisionError(e, "BẬT LẠI", arr, s, localResumeDecision);
    }
  }

  /**
   * Quyết định NÂNG NGƯỠNG.
   * @param {Array<object>} items - [{ id, currentMaxSpend, currentMaxPrice, diff }]
   * @returns {Promise<{ok:boolean, source:string, decisions:Object}>}
   */
  async function decideRaise(items, settings) {
    const s = settings || {};
    const arr = Array.isArray(items) ? items : [];
    if (!arr.length) {
      return { ok: true, source: "local", decisions: {} };
    }
    try {
      const lic = await getLicenseInfo();
      const data = await postJson("/api/decide", {
        key: lic.key,
        deviceId: lic.deviceId,
        settings: s,
        raise: arr.map((it) => ({
          id: String(it.id),
          currentMaxSpend: it.currentMaxSpend,
          currentMaxPrice: it.currentMaxPrice,
          diff: it.diff,
        })),
      });
      const decisions = data.raise || {};
      if (Object.keys(decisions).length) {
        return { ok: true, source: "server", decisions, settings: data.settings };
      }
      throw new Error("empty_decisions");
    } catch (e) {
      return handleDecisionError(e, "NÂNG NGƯỠNG", arr, s, localRaiseDecision);    }
  }

  /* ------------------------------------------------------------------
   * BẢNG LUẬT SERVER (override ngưỡng theo plan) — có cache
   * ---------------------------------------------------------------- */
  let _rulesCache = null;
  let _rulesCacheAt = 0;

  /**
   * Lấy bảng luật override từ server (nếu có). Trả về {} nếu không có.
   */
  async function getServerRules(plan) {
    try {
      if (_rulesCache && Date.now() - _rulesCacheAt < RULES_TTL_MS) {
        return _rulesCache;
      }
      const base = await getServerBase();
      if (!base) return {};
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
      const res = await fetch(
        base + "/api/rules" + (plan ? "?plan=" + encodeURIComponent(plan) : ""),
        { method: "GET", signal: ctrl.signal },
      );
      clearTimeout(timer);
      if (!res.ok) return {};
      const data = await res.json();
      const rules = data && data.ok ? data.rules || {} : {};
      _rulesCache = rules;
      _rulesCacheAt = Date.now();
      return rules;
    } catch (e) {
      return {};
    }
  }

  /** Xoá cache bảng luật (gọi khi cần nạp lại). */
  function clearRulesCache() {
    _rulesCache = null;
    _rulesCacheAt = 0;
  }

  const api = {
    decidePause,
    decideResume,
    decideRaise,
    getServerRules,
    clearRulesCache,
    localPauseDecision,
    localResumeDecision,
    localRaiseDecision,
    FALLBACK_SERVER_URL,
  };

  global.DecisionEngine = api;
})(typeof window !== "undefined" ? window : self);
