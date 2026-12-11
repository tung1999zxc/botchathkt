/* =========================================================================
 * 🔧 CAMP CORE — Lõi dùng chung cho Background (quét) + Dashboard (hiển thị)
 * -------------------------------------------------------------------------
 * MỤC TIÊU (sau khi refactor D + F + G):
 *
 *  (D) QUÉT CHẠY Ở BACKGROUND (chrome.alarms) — không phụ thuộc tab dashboard
 *       mở hay đóng. 1 nguồn quét duy nhất cho toàn hệ thống.
 *
 *  (F) MỘT NGUỒN QUYẾT ĐỊNH TẮT/BẬT DUY NHẤT → background "camp-core".
 *       Cả bảng 📊 Bảng Chỉ Số và bảng ✂️ Tắt Camp Tự Động chỉ ĐỌC kết quả,
 *       không tự gọi API / không tự POST status nữa.
 *
 *  (G) MỘT NGUỒN NÂNG NGƯỠNG DUY NHẤT → hàm raiseThresholdForAdset dùng
 *       chung, nhưng MỐC SO SÁNH (prevHieuQua) nằm trong storage và chỉ
 *       được cập nhật bởi background → không thể bị nâng 2 lần/phút.
 *
 * Module này được nạp bởi:
 *   - background.js  : importScripts("camp_core.js")   → chạy quét thật
 *   - dashboard.html : <script src="camp_core.js">     → đọc cache + cấu hình
 *
 * ⚠️ Bắt buộc nạp camp_core.js TRƯỚC dashboard.js để window.CampCore sẵn sàng.
 * ========================================================================= */
(function (global) {
  "use strict";

  const GRAPH = "https://graph.facebook.com/v20.0";
  const GRAPH_VERSION = "v20.0";

  /* ------------------------------------------------------------------
   * HẰNG SỐ / KEY STORAGE
   * ---------------------------------------------------------------- */
  const KEY_STATE = "camp_core_state"; // kết quả quét + mốc thời gian
  const KEY_PREV = "camp_core_prev"; // mốc đếm KQ (G) — nguồn nâng ngưỡng (legacy)
  const KEY_CONFIGS = "fb_local_configs"; // ngưỡng từng nhóm (nguồn chuẩn)
  const KEY_CC_STATE = "cc_camp_state"; // state của care_camp.js (monitored/autoPaused)
  const KEY_AUTO_PAUSE = "camp_core_auto_pause"; // Auto-Pause (bảng trong dashboard)
  const KEY_ALARM = "camp-core-scan";
  // (I) Khoá ngày RIÊNG cho cơ chế "sang ngày mới" (reset mốc so sánh +
  // đưa ngưỡng riêng từng nhóm về ngưỡng chung).
  //
  // ⚠️ KHÔNG dùng "cc_camp_state.dayStamp" cho việc này: care_camp.js cũng
  //    ghi vào đó (state.dayStamp = dayKey()) → nếu tab dashboard mở qua đêm
  //    thì dayStamp đã bị cập nhật sang ngày mới TRƯỚC khi background kịp
  //    quét → background sẽ KHÔNG phát hiện sang ngày mới → không reset mốc.
  //    Key riêng này chỉ do background (runScan) ghi → luôn đúng.
  const KEY_DAY = "camp_core_day";

  // (I) Khoá ngắn hạn khi nâng ngưỡng — chống việc background và UI
  //     realtime cùng nâng 1 lần KQ (đặc biệt vào đúng 00:00 khi sang
  //     ngày mới, mốc cũ = 0 → cả hai đều thấy diff > 0).
  const KEY_RAISE_LOCK = "camp_core_raise_lock";
  const RAISE_LOCK_TTL_MS = 15000; // coi lock cũ hơn 15s là stale → giành lại

  // (I) Field đánh dấu NGÀY của mốc so sánh, gắn trong từng map mốc.
  //     Giúp biết mốc đang lưu thuộc ngày nào → sang ngày mới thì coi
  //     mốc cũ = 0 (mà không cần xoá map).
  const PREV_DAY_FIELD = "__day";

  // (I) Cache khoá ngày trong RAM — tránh đọc storage mỗi lần nâng ngưỡng.
  //     "" = chưa biết (đọc storage lần đầu).
  let _dayCache = "";

  /* ------------------------------------------------------------------
   * (H) MỐC SO SÁNH TÁCH THEO KÊNH SỐ
   * ------------------------------------------------------------------
   * Trước đây mốc đếm chỉ có 1 map ("camp_core_prev") cho mọi chế độ →
   * khi đổi chế độ (Tin nhắn ↔ Inbox) số của chế độ cũ bị so với số
   * của chế độ mới → sinh "diff oan" và nâng ngưỡng sai.
   *
   * Nay mỗi kênh số có 1 map riêng:
   *   - "inbox"    : số hội thoại Inbox (chế độ CPL)
   *   - "messages" : số Tin nhắn (messaging_conversation_started của Meta)
   *   - "click"    : số Click Link (chế độ CPC)
   *   - "unknown"  : KHÔNG xác định được số → KHÔNG nâng ngưỡng, KHÔNG ghi mốc
   * ---------------------------------------------------------------- */
  const CHANNEL_INBOX = "inbox";
  const CHANNEL_MESSAGES = "messages";
  const CHANNEL_CLICK = "click";
  const CHANNEL_UNKNOWN = "unknown";

  const PREV_KEYS = {
    [CHANNEL_INBOX]: "camp_core_prev_inbox",
    [CHANNEL_MESSAGES]: "camp_core_prev_messages",
    [CHANNEL_CLICK]: "camp_core_prev_click",
  };

  const SCAN_INTERVAL_MINUTES = 1; // chu kỳ alarm (Chrome tối thiểu 1 phút)
  const GRAPH_MAX_PAGES = 20; // trần số trang phân trang khi gọi Meta Graph API
  const SCAN_INTERVAL_MS = 60 * 1000;
  const MAX_ROWS = 2000; // trần số dòng nhóm trong cache
  const MAX_LOGS = 100;
  const MAX_AUTO_PAUSED = 100;
  const SAVE_DEBOUNCE_MS = 3 * 60 * 1000;

  // ⚡ Song song CÓ GIỚI HẠN (tránh Meta rate-limit).
  //    Mặc định 2-3 request cùng lúc là điểm cân bằng an toàn.
  const SCAN_ACCOUNT_CONCURRENCY = 3; // số tài khoản quét cùng lúc
  const SCAN_CHUNK_CONCURRENCY = 2; // số chunk campaign gọi cùng lúc / tài khoản

  /**
   * Chạy `worker(item, index)` cho từng item với tối đa `limit` việc cùng lúc.
   * Kết quả trả về GIỮ ĐÚNG THỨ TỰ của mảng đầu vào.
   */
  async function mapWithConcurrency(items, limit, worker) {
    const list = Array.isArray(items) ? items : [];
    const results = new Array(list.length);
    const max = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
    let nextIndex = 0;
    const runOne = async () => {
      while (nextIndex < list.length) {
        const i = nextIndex++;
        results[i] = await worker(list[i], i);
      }
    };
    const runners = [];
    for (let k = 0; k < max; k++) runners.push(runOne());
    await Promise.all(runners);
    return results;
  }

  /* ------------------------------------------------------------------
   * TIỆN ÍCH
   * ---------------------------------------------------------------- */
  const num = (v, fb) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : fb;
  };

  const money = (n) => Math.round(Number(n || 0)).toLocaleString("vi-VN");

  function esc(s) {
    return String(s == null ? "" : s).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  }

  /** Khoá ngày theo định dạng YYYY-MM-DD (giờ địa phương) */
  function dayKey(ts = Date.now()) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  /**
   * (F) Khoá ngày THỰC TẾ của 1 bản ghi "đã tắt tự động".
   *
   * ⚠️ ƯU TIÊN "pausedAt" (thời điểm nhóm thực sự bị tắt) — luôn đúng.
   *    "dayStamp" chỉ là fallback vì có thể đã đóng băng từ lần ghi đầu
   *    tiên (nếu từng được ghi từ camp_core_state) → dẫn tới việc nhóm
   *    vừa tắt hôm nay bị coi là "của hôm trước" và bị xoá khỏi danh sách.
   */
  function dayKeyOf(p) {
    if (!p) return "";
    if (p.pausedAt) return dayKey(p.pausedAt);
    if (p.dayStamp) return String(p.dayStamp);
    return "";
  }

  /** Bọc chrome.storage.local thành Promise (chạy được cả SW lẫn trang) */
  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === "undefined" || !chrome.storage) {
          resolve({});
          return;
        }
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (e) {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === "undefined" || !chrome.storage) {
          resolve();
          return;
        }
        chrome.storage.local.set(obj, () => resolve());
      } catch (e) {
        resolve();
      }
    });
  }

  /* ------------------------------------------------------------------
   * (A1) PHIÊN GỘP STORAGE — gộp hàng loạt đọc/ghi storage
   * ------------------------------------------------------------------
   * VẤN ĐỀ: Trước đây mỗi NHÓM gọi raiseThresholdForAdset() sẽ đọc/ghi
   *   storage ~5-6 lần (đọc ngưỡng, đọc/ghi khoá, đọc/ghi mốc so sánh).
   *   Với 5 TK × 200 nhóm = 1000 nhóm → ~6000 lượt storage op mỗi vòng quét.
   *
   * GIẢI PHÁP: Mở "phiên" khi bắt đầu vòng quét → cache trong RAM:
   *   - KEY_CONFIGS (ngưỡng từng nhóm)
   *   - Tất cả map mốc so sánh (theo kênh số + legacy)
   * Mọi đọc trong phiên → đọc từ RAM; mọi ghi → ghi vào RAM + đánh dấu
   * "bẩn". Khi kết thúc phiên → ghi TẤT CẢ 1 LẦN bằng 1 storageSet.
   *
   * → Giảm ~6000 lượt storage op xuống ~5.
   *
   * ⚠️ AN TOÀN:
   *   - Nếu không mở phiên (VD gọi từ dashboard.js) → hành vi CŨ, không đổi.
   *   - Phiên luôn được flush trong `finally` → không mất dữ liệu khi lỗi.
   *   - KHOÁ CHỐNG NÂNG 2 LẦN (KEY_RAISE_LOCK) KHÔNG gộp trong phiên:
   *     phải đọc/ghi storage ngay để chặn đúng trường hợp background và
   *     UI realtime nâng cùng lúc (nếu gộp RAM → background không thấy
   *     khoá của UI → nâng đôi).
   * ---------------------------------------------------------------- */
  let _sess = null;

  /** Mở phiên gộp storage (gọi 1 lần / vòng quét) */
  function startStorageSession() {
    if (_sess) return;
    const prevKeys = Object.values(PREV_KEYS || {});
    _sess = {
      ready: null,
      configs: {},
      configsDirty: false,
      prevRaw: {}, // key -> map raw
      prevDirty: {}, // key -> true
    };
    // Nạp sẵn TẤT CẢ key cần dùng trong 1 lần đọc duy nhất.
    const keys = [KEY_CONFIGS, KEY_PREV, ...prevKeys];
    _sess.ready = storageGet(keys).then((res) => {
      if (!_sess) return;
      _sess.configs =
        res[KEY_CONFIGS] && typeof res[KEY_CONFIGS] === "object"
          ? res[KEY_CONFIGS]
          : {};
      // Fallback: nếu storage chưa có ngưỡng → lấy từ mirror localStorage
      // (chỉ có ở tab dashboard; SW không có localStorage).
      if (!Object.keys(_sess.configs).length) {
        const local = readLocalStorageConfigs();
        if (Object.keys(local).length) _sess.configs = local;
      }
      for (const k of [KEY_PREV, ...prevKeys]) {
        _sess.prevRaw[k] =
          res[k] && typeof res[k] === "object" ? res[k] : {};
      }
    });
  }

  /** Đóng phiên + ghi toàn bộ thay đổi xuống storage (1 lần duy nhất) */
  async function flushStorageSession() {
    const s = _sess;
    _sess = null;
    if (!s) return;
    try {
      await s.ready;
    } catch (e) {
      /* bỏ qua */
    }
    const patch = {};
    if (s.configsDirty) patch[KEY_CONFIGS] = s.configs;
    for (const k of Object.keys(s.prevRaw)) {
      if (s.prevDirty[k]) patch[k] = s.prevRaw[k];
    }
    if (!Object.keys(patch).length) return;
    await storageSet(patch);
    console.log(
      `[CAMP CORE] 💾 Đã ghi gộp ${Object.keys(patch).length} key xuống storage (1 lần).`,
    );
  }

  /** Chuẩn hoá danh sách ID tài khoản → luôn có tiền tố "act_" */
  function normalizeIds(raw) {
    if (!raw) return [];
    return String(raw)
      .split(/[\s,;]+/)
      .map((s) => s.trim().replace(/^act_/i, ""))
      .filter(Boolean)
      .map((s) => "act_" + s);
  }

  /* ------------------------------------------------------------------
   * (G) NGUỒN NÂNG NGƯỠNG DUY NHẤT
   * ------------------------------------------------------------------
   * localStorage["fb_local_configs"] là nguồn sự thật cho ngưỡng của từng
   * nhóm. Hàm raiseThresholdForAdset ở dashboard.js vẫn là hàm được gọi,
   * NHƯNG mốc so sánh (prev) giờ nằm trong storage "camp_core_prev" do
   * background quản lý → mỗi lần KQ tăng chỉ nâng ngưỡng ĐÚNG 1 LẦN.
   * ---------------------------------------------------------------- */
  function readPrevMap() {
    return {};
  }

  /**
   * (H) Đọc mốc so sánh THEO KÊNH SỐ.
   *
   * @param {string} [channel] "inbox" | "messages" | "click"
   *   - Bỏ trống → trả về map LEGACY ("camp_core_prev") để tương thích.
   * @returns {Promise<object>} map { adsetId: soKQ } (KHÔNG kèm field "__day")
   */
  async function getPrevMap(channel) {
    const raw = await readPrevMapRaw(channel);
    const out = {};
    for (const k of Object.keys(raw)) {
      if (k === PREV_DAY_FIELD) continue;
      out[k] = raw[k];
    }
    return out;
  }

  /**
   * (I) Đọc map mốc RAW (bao gồm field "__day" đánh dấu ngày của mốc).
   * Dùng nội bộ để biết mốc thuộc ngày nào.
   */
  async function readPrevMapRaw(channel) {
    const key = channel ? PREV_KEYS[channel] : KEY_PREV;
    if (!key) return {};
    if (_sess) {
      await _sess.ready;
      return _sess.prevRaw[key] || {};
    }
    const res = await storageGet([key]);
    return res[key] && typeof res[key] === "object" ? res[key] : {};
  }

  /**
   * (I) Ngày của mốc so sánh đang lưu (đọc từ field "__day").
   * @returns {Promise<string>} YYYY-MM-DD ("" nếu map chưa có dấu ngày)
   */
  async function getPrevMapDay(channel) {
    const raw = await readPrevMapRaw(channel);
    return String(raw[PREV_DAY_FIELD] || "");
  }

  /**
   * (H) MIGRATION 1 LẦN — copy map legacy sang map của kênh khi map kênh
   * còn TRỐNG.
   *
   * Bối cảnh: trước khi tách kênh, mọi chế độ dùng chung map "camp_core_prev"
   * (chứa số "Tin nhắn" của Meta). Sau khi cập nhật extension, map kênh
   * "messages" / "click" sẽ trống → nếu không migrate, lần quét đầu tiên
   * coi mốc cũ = 0 và nâng ngưỡng theo TOÀN BỘ số KQ tích luỹ → ngưỡng
   * nhảy 1 lần rất lớn.
   *
   * ⚠️ KHÔNG migrate sang kênh "inbox" — vì mốc legacy là số "Tin nhắn",
   *    khác hoàn toàn số hội thoại Inbox. Kênh inbox dùng cơ chế "seed"
   *    (thiết lập mốc nền, không nâng) ở lần quan sát đầu tiên.
   *
   * @param {string} channel
   * @returns {Promise<boolean>} true nếu đã migrate
   */
  async function migrateLegacyPrevMap(channel) {
    if (!channel || channel === CHANNEL_INBOX) return false;
    const key = PREV_KEYS[channel];
    if (!key) return false;

    const res = _sess
      ? (await _sess.ready, {
          [key]: _sess.prevRaw[key] || {},
          [KEY_PREV]: _sess.prevRaw[KEY_PREV] || {},
        })
      : await storageGet([key, KEY_PREV]);
    const current = res[key];
    // Map kênh đã có dữ liệu → không migrate (tránh ghi đè mốc đúng)
    if (current && typeof current === "object" && Object.keys(current).length) {
      return false;
    }
    const legacy = res[KEY_PREV];
    if (!legacy || typeof legacy !== "object" || !Object.keys(legacy).length) {
      return false;
    }

    // (I) Bỏ field "__day" khỏi bản copy rồi gắn lại dấu ngày HÔM NAY.
    //     Mốc legacy được "mượn" làm mốc nền của HÔM NAY (để tránh nhảy
    //     ngưỡng 1 lần rất lớn) → KHÔNG được coi là mốc của hôm qua.
    const copy = { ...legacy };
    delete copy[PREV_DAY_FIELD];
    copy[PREV_DAY_FIELD] = dayKey();
    if (_sess) {
      // (A1) Trong phiên → ghi vào RAM, flush 1 lần cuối.
      await _sess.ready;
      _sess.prevRaw[key] = copy;
      _sess.prevDirty[key] = true;
    } else {
      await storageSet({ [key]: copy });
    }
    console.log(
      `[CAMP CORE] ♻️ Đã migrate mốc so sánh legacy → kênh "${channel}" (${Object.keys(legacy).length} nhóm).`,
    );
    return true;
  }

  /**
   * (H) Ghi mốc so sánh THEO KÊNH SỐ.
   *
   * @param {object} map
   * @param {string} [channel]
   */
  async function setPrevMap(map, channel) {
    const key = channel ? PREV_KEYS[channel] : KEY_PREV;
    if (!key) return;
    // (I) Luôn gắn dấu ngày hiện tại → giúp phát hiện "mốc thuộc hôm qua"
    //     khi sang ngày mới (mốc cũ = 0).
    if (_sess) {
      // (A1) Trong phiên → KHÔNG copy map (tránh O(n) mỗi nhóm),
      //     sửa tại chỗ trên map của phiên rồi đánh dấu bẩn.
      await _sess.ready;
      const target = map && typeof map === "object" ? map : {};
      target[PREV_DAY_FIELD] = dayKey();
      _sess.prevRaw[key] = target;
      _sess.prevDirty[key] = true;
      return;
    }
    const clean = { ...(map || {}) };
    clean[PREV_DAY_FIELD] = dayKey();
    await storageSet({ [key]: clean });
  }

  /**
   * (H) Ghi 1 mốc so sánh cho 1 nhóm mà không cần đọc/ghi cả map.
   * Dùng khi cần ghi đè mốc cũ (VD sau khi bật lại nhóm) — tránh race
   * với các lần ghi map khác trong cùng 1 vòng quét.
   *
   * @param {string} adsetId
   * @param {number} value
   * @param {string} [channel]
   */
  async function setPrevForAdset(adsetId, value, channel) {
    const key = channel ? PREV_KEYS[channel] : KEY_PREV;
    if (!key) return;
    if (_sess) {
      // (A1) Trong phiên → sửa trực tiếp map của phiên (không copy O(n)).
      await _sess.ready;
      const target = _sess.prevRaw[key] || (_sess.prevRaw[key] = {});
      target[String(adsetId)] = num(value, 0);
      target[PREV_DAY_FIELD] = dayKey();
      _sess.prevDirty[key] = true;
      return;
    }
    const raw = await readPrevMapRaw(channel);
    const map = {};
    for (const k of Object.keys(raw)) {
      if (k === PREV_DAY_FIELD) continue;
      map[k] = raw[k];
    }
    map[String(adsetId)] = num(value, 0);
    await setPrevMap(map, channel);
  }

  /**
   * Nâng ngưỡng MaxSpend cho 1 nhóm (dùng chung cho background & dashboard).
   *
   * @param {string} adsetId
   * @param {number} effectiveCount  số KQ hiện tại (hội thoại / click / CPR)
   * @param {object} opts { maxSpend, maxPrice, maxCpm, maxCpc, channel, readOnly }
   * @param {string} [opts.channel] Kênh số: "inbox" | "messages" | "click"
   *   - Bỏ trống → dùng map legacy ("camp_core_prev") (tương thích cũ).
   *   - "unknown" → KHÔNG nâng ngưỡng, KHÔNG ghi mốc (chỉ biết là chưa xác định).
   * @param {boolean} [opts.readOnly] CHẾ ĐỘ CHỈ ĐỌC:
   *   - KHÔNG nâng ngưỡng, KHÔNG ghi log nâng, KHÔNG gửi Telegram.
   *   - Nhóm CHƯA có mốc → ghi "mốc nền" = 0 (để lần quét thật sau coi
   *     mốc cũ = 0 và nâng theo toàn bộ KQ, giống hành vi sang ngày mới).
   *   - Nhóm ĐÃ có mốc → giữ nguyên mốc cũ (không ghi đè).
   * @returns {Promise<{raised:boolean, diff:number, currentMaxSpend:number, newMaxSpend:number}>}
   */
  async function raiseThresholdForAdset(adsetId, effectiveCount, opts = {}) {
    const id = String(adsetId);
    const globalMaxSpend = num(opts.maxSpend, 10000);
    const globalMaxPrice = num(opts.maxPrice, 12000);
    const globalMaxCpm = num(opts.maxCpm, 40000);
    const globalMaxCpc = num(opts.maxCpc, 800);
    const channel = opts.channel || "";

    // (H) Kênh "unknown" = KHÔNG xác định được số KQ (VD bật CPL nhưng
    //     cache inbox chưa sẵn sàng / nhóm không có tag [N1]).
    //     → BỎ QUA lần nâng ngưỡng này (chờ lần sau), KHÔNG ghi mốc
    //     để tránh "diff oan" khi dữ liệu về sau.
    if (channel === CHANNEL_UNKNOWN) {
      return {
        raised: false,
        diff: 0,
        skipped: true,
        currentMaxSpend: 0,
        newMaxSpend: 0,
        currentMaxPrice: globalMaxPrice,
        currentMaxCpm: globalMaxCpm,
        currentMaxCpc: globalMaxCpc,
      };
    }

    const configsIn = await getConfigs();

    // (I) AN TOÀN QUA NGÀY — nguồn quyết định DUY NHẤT là khoá ngày
    //     "camp_core_day" (chỉ background/UI qua camp_core.js ghi).
    //
    //   - lastDay === ""            → LẦN CHẠY ĐẦU: chỉ ghi nhận ngày,
    //                                  KHÔNG reset ngưỡng riêng (tránh xoá
    //                                  cấu hình user đã tự thiết lập).
    //   - lastDay === today         → trong ngày → dùng mốc bình thường.
    //   - lastDay !== today         → SANG NGÀY MỚI → coi mốc cũ = 0,
    //                                  reset ngưỡng riêng về ngưỡng chung.
    //
    //   Sau khi reset, mốc được XOÁ THẬT (không chỉ "coi = 0") để nhóm
    //   thứ 2, thứ 3... trong cùng vòng quét cũng thấy mốc rỗng → nâng
    //   đúng theo toàn bộ KQ của ngày mới.
    let prevReset = false;
    const today = dayKey();
    try {
      const lastDay = await getRolloverDay();
      if (!lastDay) {
        // ⭐ Lần chạy đầu tiên → chỉ ghi nhận ngày, không reset gì.
        await storageSet({ [KEY_DAY]: today });
        _dayCache = today;
        // Mốc legacy (không có dấu ngày) → coi là của hôm qua → xoá.
        const rawMap = await readPrevMapRaw(channel);
        const hasLegacy = Object.keys(rawMap).some(
          (k) => k !== PREV_DAY_FIELD,
        );
        if (hasLegacy && !rawMap[PREV_DAY_FIELD]) {
          await resetAllPrevMaps();
          prevReset = true;
        }
      } else if (lastDay !== today) {
        // 📅 SANG NGÀY MỚI
        await resetAllPrevMaps();
        prevReset = true;
        await resetConfigsToGlobal(opts);
        // ⚠️ Khoá nâng được đọc/ghi TRỰC TIẾP storage (để chống nâng 2 lần
        //    với UI realtime) → reset cũng phải ghi thẳng storage.
        await storageSet({ [KEY_RAISE_LOCK]: {} });
        await storageSet({ [KEY_DAY]: today });
        _dayCache = today;
        console.log(
          `[CAMP CORE] 📅 Phát hiện sang ngày mới (${today}) — coi mốc cũ = 0 và đưa ngưỡng riêng về ngưỡng chung.`,
        );
      }
    } catch (e) {
      /* bỏ qua */
    }

    // (H) Migrate mốc legacy → map kênh (chỉ 1 lần, khi map kênh còn trống)
    //     ⚠️ CHẠY SAU bước kiểm tra ngày → nếu vừa sang ngày mới thì mốc
    //     đã bị xoá → không migrate mốc của HÔM QUA sang ngày mới.
    if (channel && !prevReset) {
      try {
        await migrateLegacyPrevMap(channel);
      } catch (e) {
        /* bỏ qua */
      }
    }

    // (I) Đọc LẠI cấu hình sau khi có thể đã reset về ngưỡng chung.
    const configs = prevReset ? await getConfigs() : configsIn;

    // (I) Đọc LẠI mốc sau khi có thể đã xoá (sang ngày mới).
    // (A1) Trong phiên gộp → dùng TRỰC TIẾP map trong RAM (không copy
    //     O(n) cho mỗi nhóm) → ghi xuống storage 1 lần lúc flush.
    let prevMap;
    if (_sess) {
      // (A1) Dùng TRỰC TIẾP map của phiên (không copy O(n) cho mỗi nhóm).
      //     Sau khi reset ngày, map đã được resetAllPrevMaps() ghi rỗng
      //     (chỉ còn field "__day") → mỗi nhóm cộng dồn mốc của mình vào
      //     cùng 1 map → không ghi đè mốc của nhóm khác.
      await _sess.ready;
      const pKey = channel ? PREV_KEYS[channel] : KEY_PREV;
      if (!pKey) prevMap = {};
      else prevMap = _sess.prevRaw[pKey] || (_sess.prevRaw[pKey] = {});
    } else if (prevReset) {
      prevMap = {};
    } else {
      prevMap = await getPrevMap(channel);
    }
    const cur = num(effectiveCount, 0);

    // (H) CHƯA CÓ MỐC SO SÁNH cho kênh này → coi mốc cũ = 0 và nâng
    //     ngưỡng theo toàn bộ số KQ hiện tại (giữ hành vi gốc).
    //     Lưu ý: mốc của mỗi kênh là RIÊNG, nên khi bật CPL lần đầu thì
    //     mốc kênh "inbox" chưa có → coi mốc cũ = 0 → nâng ngưỡng theo
    //     số hội thoại Inbox đang có. Từ lần quét sau chỉ nâng theo phần
    //     TĂNG THÊM của số hội thoại Inbox.
    //     (I) Sau khi sang ngày mới → mốc cũ = 0 → nâng theo toàn bộ KQ
    //     của ngày mới (giống hành vi "lần đầu bật CPL").
    const hasPrev = !prevReset && prevMap[id] !== undefined;
    const prev = hasPrev ? num(prevMap[id], 0) : 0;

    // (J) CHẾ ĐỘ CHỈ ĐỌC (readOnly) — dùng cho lần quét "xem chỉ số" khi
    //     user vừa chọn TKQC: KHÔNG nâng ngưỡng, KHÔNG gửi Telegram.
    //
    //     - Nhóm CHƯA có mốc → ghi "mốc nền" = 0.
    //       → Lần quét THẬT sau coi mốc cũ = 0 → nâng ngưỡng theo TOÀN BỘ
    //         KQ đang có (giống hành vi "sang ngày mới").
    //     - Nhóm ĐÃ có mốc → GIỮ NGUYÊN mốc cũ (không ghi đè), để lần
    //       quét thật sau vẫn thấy phần tăng và nâng đúng 1 lần.
    if (opts.readOnly) {
      if (!hasPrev) {
        prevMap[id] = 0;
        await setPrevMap(prevMap, channel);
        const curLocal = configs[id] || {};
        const curMaxSpend = num(curLocal.maxSpend, globalMaxSpend);
        return {
          raised: false,
          diff: 0,
          seeded: true,
          currentMaxSpend: curMaxSpend,
          newMaxSpend: curMaxSpend,
          currentMaxPrice: globalMaxPrice,
          currentMaxCpm: globalMaxCpm,
          currentMaxCpc: globalMaxCpc,
        };
      }
      // Đã có mốc → không đụng vào mốc, không nâng ngưỡng.
      const curLocal = configs[id] || {};
      const curMaxSpend = num(curLocal.maxSpend, globalMaxSpend);
      return {
        raised: false,
        diff: 0,
        readOnly: true,
        currentMaxSpend: curMaxSpend,
        newMaxSpend: curMaxSpend,
        currentMaxPrice: globalMaxPrice,
        currentMaxCpm: globalMaxCpm,
        currentMaxCpc: globalMaxCpc,
      };
    }

    // KQ không tăng (và đã có mốc) → không nâng
    if (hasPrev && cur <= prev) {
      prevMap[id] = cur;
      await setPrevMap(prevMap, channel);
      return {
        raised: false,
        diff: 0,
        currentMaxSpend: 0,
        newMaxSpend: 0,
        currentMaxPrice: globalMaxPrice,
        currentMaxCpm: globalMaxCpm,
        currentMaxCpc: globalMaxCpc,
      };
    }

    const diff = cur - prev;

    // diff <= 0 → không có gì để nâng (VD nhóm mới, chưa có KQ nào)
    if (diff <= 0) {
      prevMap[id] = cur;
      await setPrevMap(prevMap, channel);
      return {
        raised: false,
        diff: 0,
        currentMaxSpend: 0,
        newMaxSpend: 0,
        currentMaxPrice: globalMaxPrice,
        currentMaxCpm: globalMaxCpm,
        currentMaxCpc: globalMaxCpc,
      };
    }

    const local = configs[id] || {};
    const currentMaxSpend = num(local.maxSpend, globalMaxSpend);
    const currentMaxPrice = num(local.maxPrice ?? local.maxCpr, globalMaxPrice);
    const currentMaxCpm = num(local.maxCpm, globalMaxCpm);
    const currentMaxCpc = num(local.maxCpc, globalMaxCpc);

    // (I) KHOÁ CHỐNG NÂNG 2 LẦN — background và UI realtime có thể chạy
    //     cùng lúc (đặc biệt đúng 00:00 khi sang ngày mới, mốc cũ = 0 →
    //     cả hai đều thấy diff > 0 → cả hai đều nâng).
    //     Dùng khoá lưu trong storage: ai giành được khoá thì mới nâng.
    const lockKey = `${channel || "legacy"}:${id}`;    // ⚠️ KHOÁ PHẢI ĐỌC/GHI STORAGE NGAY (không gộp trong phiên):
    //    UI realtime (dashboard.js) cũng gọi raiseThresholdForAdset → nếu
    //    background chỉ đọc lock trong RAM, nó sẽ KHÔNG thấy khoá do UI vừa
    //    giành → cả hai cùng nâng → nhân đôi ngưỡng.
    //    → Đọc/ghi trực tiếp storage (giữ nguyên hành vi cũ, an toàn tuyệt đối).
    const lockRes = await storageGet([KEY_RAISE_LOCK]);
    const locks = lockRes[KEY_RAISE_LOCK] || {};
    const nowTs = Date.now();
    const myLock = locks[lockKey];
    if (myLock && nowTs - Number(myLock.ts || 0) < RAISE_LOCK_TTL_MS) {
      // Có người khác đang/đã nâng cho nhóm này → BỎ QUA (KHÔNG nâng 2 lần).
      // ⚠️ KHÔNG ghi mốc ở đây: người giữ khoá sẽ ghi mốc sau khi nâng xong.
      //    Nếu ta ghi mốc trước → lần nâng của người kia có thể bị bỏ sót.
      return {
        raised: false,
        diff: 0,
        locked: true,
        currentMaxSpend,
        newMaxSpend: currentMaxSpend,
        currentMaxPrice,
        currentMaxCpm,
        currentMaxCpc,
      };
    }
    // Giành khoá (ghi trước khi nâng để chặn lời gọi song song)
    locks[lockKey] = { ts: nowTs };
    await storageSet({ [KEY_RAISE_LOCK]: locks });

    // maxSpend mới = ngưỡng cũ + (ngưỡng giá × số KQ tăng thêm)
    // ⚠️ BƯỚC 4: chính sách nâng do SERVER kiểm soát qua /api/rules:
    //   - raiseMultiplier : hệ số nhân (mặc định 1 = giữ nguyên hành vi cũ)
    //   - raiseMaxPerDay  : trần tổng mức nâng trong 1 ngày (0 = không giới hạn)
    //   - raiseEnabled=false → KHÔNG nâng ngưỡng (admin tắt từ xa)
    if (opts.raiseEnabled === false) {
      // Admin đã tắt nâng ngưỡng từ xa → giữ nguyên ngưỡng, vẫn ghi mốc
      // (để không nâng 2 lần khi bật lại).
      configs[id] = {
        ...local,
        maxSpend: currentMaxSpend,
        maxPrice: currentMaxPrice,
        maxCpm: currentMaxCpm,
        maxCpc: currentMaxCpc,
        __day: today,
      };
      await setConfigs(configs);
      prevMap[id] = cur;
      await setPrevMap(prevMap, channel);
      return {
        raised: false,
        diff: 0,
        disabled: true,
        currentMaxSpend,
        newMaxSpend: currentMaxSpend,
        currentMaxPrice,
        currentMaxCpm,
        currentMaxCpc,
      };
    }
    const raiseMult = num(opts.raiseMultiplier, 1);
    let newMaxSpend = currentMaxSpend + currentMaxPrice * diff * raiseMult;
    const raiseCap = num(opts.raiseMaxPerDay, 0);
    if (raiseCap > 0) {
      const added = newMaxSpend - currentMaxSpend;
      if (added > raiseCap) newMaxSpend = currentMaxSpend + raiseCap;
    }

    configs[id] = {
      ...local,
      maxSpend: newMaxSpend,
      maxPrice: currentMaxPrice,
      maxCpm: currentMaxCpm,
      maxCpc: currentMaxCpc,
      originalMaxSpend: local.originalMaxSpend || globalMaxSpend,
      originalMaxPrice: local.originalMaxPrice || globalMaxPrice,
      originalMaxCpm: local.originalMaxCpm || globalMaxCpm,
      originalMaxCpc: local.originalMaxCpc || globalMaxCpc,
      // (I) Dấu ngày của lần nâng ngưỡng → dùng để biết ngưỡng đã được
      //     "đặt lại về ngưỡng chung" trong ngày hay chưa (idempotent).
      __day: today,
    };
    await setConfigs(configs);
    // ⚠️ Ghi mốc SAU khi đã lưu ngưỡng → nếu lời gọi song song bị khoá,
    //    lần sau sẽ thấy mốc = cur → không nâng lại (đúng 1 lần).
    prevMap[id] = cur;
    await setPrevMap(prevMap, channel);

    return {
      raised: true,
      diff,
      currentMaxSpend,
      newMaxSpend,
      currentMaxPrice,
      currentMaxCpm,
      currentMaxCpc,
    };
  }

  /* ------------------------------------------------------------------
   * CẤU HÌNH NGƯỠNG DÙNG CHUNG (localStorage "fb_local_configs")
   * ---------------------------------------------------------------- */
  function hasLocalStorage() {
    try {
      return typeof localStorage !== "undefined";
    } catch (e) {
      return false;
    }
  }

  function readLocalStorageConfigs() {
    if (!hasLocalStorage()) return {};
    try {
      const raw = localStorage.getItem(KEY_CONFIGS);
      const obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) {
      return {};
    }
  }

  function writeLocalStorageConfigs(cfg) {
    if (!hasLocalStorage()) return;
    try {
      localStorage.setItem(KEY_CONFIGS, JSON.stringify(cfg || {}));
    } catch (e) {
      /* bỏ qua */
    }
  }

  /**
   * Đọc cấu hình ngưỡng — NGUỒN CHUẨN cho background.
   *
   * ⚠️ Service worker KHÔNG có localStorage → phải đọc từ
   *    chrome.storage.local["fb_local_configs"].
   *    Nếu chưa có trong storage → fallback đọc localStorage (chạy ở tab).
   */
  async function getConfigs() {
    if (_sess) {
      await _sess.ready;
      return _sess.configs || {};
    }
    const res = await storageGet([KEY_CONFIGS]);
    const stored = res[KEY_CONFIGS];
    if (stored && typeof stored === "object" && Object.keys(stored).length) {
      return stored;
    }
    const local = readLocalStorageConfigs();
    if (Object.keys(local).length) {
      // Đồng bộ ngược sang storage để background có
      await storageSet({ [KEY_CONFIGS]: local });
    }
    return local;
  }

  /** Ghi cấu hình ngưỡng — ghi cả storage (chuẩn) và localStorage (mirror UI) */
  async function setConfigs(cfg) {
    const clean = cfg && typeof cfg === "object" ? cfg : {};
    if (_sess) {
      await _sess.ready;
      _sess.configs = clean;
      _sess.configsDirty = true;
      return;
    }
    await storageSet({ [KEY_CONFIGS]: clean });
    writeLocalStorageConfigs(clean);
  }

  /** Đọc ngưỡng của 1 nhóm (fallback ngưỡng chung) */
  async function limitsFor(adsetId, globalCfg = {}) {
    const cfg = await getConfigs();
    const local = cfg[String(adsetId)];
    const g = {
      maxSpend: num(globalCfg.maxSpend, 10000),
      maxPrice: num(globalCfg.maxPrice, 12000),
      maxCpm: num(globalCfg.maxCpm, 40000),
      maxCpc: num(globalCfg.maxCpc, 800),
    };
    if (local) {
      return {
        maxSpend: num(local.maxSpend, g.maxSpend),
        maxPrice: num(local.maxPrice ?? local.maxCpr, g.maxPrice),
        maxCpm: num(local.maxCpm, g.maxCpm),
        maxCpc: num(local.maxCpc, g.maxCpc),
      };
    }
    return g;
  }

  /* ------------------------------------------------------------------
   * GỬI TELEGRAM (dùng chung — nguồn cấu hình: telegram_config.js)
   * ---------------------------------------------------------------- */
  async function notifyTelegram(html) {
    try {
      const TG = global.TelegramConfig;
      if (TG && typeof TG.sendMessage === "function") {
        const res = await TG.sendMessage(html);
        // ⚠️ KHÔNG nuốt lỗi — nếu không gửi được thì phải biết ngay
        if (res && res.ok === false) {
          console.error(
            "[CAMP CORE] ❌ Gửi Telegram THẤT BẠI:",
            res.error || "không rõ lý do",
          );
          return false;
        }
        return true;
      }
      console.warn("[CAMP CORE] Chưa có TelegramConfig → bỏ qua gửi tin.");
      return false;
    } catch (e) {
      console.error("[CAMP CORE] Lỗi gửi Telegram:", e?.message || e);
      return false;
    }
  }

  /* ------------------------------------------------------------------
   * GỌI META GRAPH API
   * ---------------------------------------------------------------- */
  async function graphGetOnce(url) {
    const res = await fetch(url);
    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      data = {};
    }
    return data;
  }

  async function graphGet(url) {
    const first = await graphGetOnce(url);
    if (!first || first.error) return first;
    const next = first.paging && first.paging.next;
    if (!next || !Array.isArray(first.data) || !first.data.length) {
      return first;
    }
    const all = first.data.slice();
    let cursor = next;
    let pages = 1;
    while (cursor && pages < GRAPH_MAX_PAGES) {
      const page = await graphGetOnce(cursor);
      if (!page || page.error) break;
      if (Array.isArray(page.data)) all.push(...page.data);
      cursor = page.paging && page.paging.next;
      pages++;
    }
    if (cursor) {
      console.warn(
        `[CAMP CORE] ⚠️ Dừng phân trang sau ${GRAPH_MAX_PAGES} trang — có thể còn dữ liệu chưa tải.`,
      );
    }
    if (all.length !== first.data.length) {
      console.log(
        `[CAMP CORE] 📄 Phân trang: ${first.data.length} → ${all.length} bản ghi (${pages} trang).`,
      );
    }
    first.data = all;
    first.paging = { cursors: {} };
    return first;
  }

  async function setAdsetStatus(token, adsetId, status) {
    try {
      const res = await fetch(`${GRAPH}/${adsetId}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `status=${status}&access_token=${encodeURIComponent(token)}`,
      });
      return await res.json();
    } catch (e) {
      return { error: { message: e?.message || String(e) } };
    }
  }

  /* ------------------------------------------------------------------
   * (A2) ĐẾM HỘI THOẠI INBOX THEO TAG — CACHE TRONG RAM + INDEX TAG
   * ------------------------------------------------------------------
   * VẤN ĐỀ (cũ): mỗi NHÓM gọi countInboxConversationsByTag() sẽ đọc
   *   TOÀN BỘ "inboxBgCache" (có thể vài MB) từ chrome.storage → Chrome
   *   phải deserialize lại mỗi lần. 500 nhóm × 1 cache = 500 lần
   *   deserialize + 500 lượt storage.
   *
   * GIẢI PHÁP:
   *   1) Đọc cache inbox 1 LẦN → dựng INDEX tag → Map<tag, Set<convId>>.
   *   2) Giữ index trong RAM (TTL 60s) → tra cứu O(1) theo tag.
   *   3) Trong vòng quét (session), index được nạp sẵn 1 lần và dùng
   *      chung cho MỌI nhóm → 0 lượt storage cho phần đếm CPL.
   *
   * → Giảm ~500 lượt deserialize + ~500 lượt storage xuống ~1.
   * ---------------------------------------------------------------- */
  const INBOX_INDEX_TTL_MS = 60000; // index inbox dùng lại trong 60s
  let _inboxIndex = null; // { at: number, index: Map<string, Set<string>> }
  let _inboxIndexList = []; // danh sách hội thoại (để fallback đếm tuần tự)

  /** Dựng index tag từ danh sách hội thoại inbox */
  function buildInboxTagIndex(inboxList) {
    const index = new Map();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const TAG_RE = /\[([A-Za-z0-9_\-]+)\]/g;

    for (const conv of inboxList) {
      if (!conv || !conv.id) continue;
      const convId = String(conv.id);
      const messages = conv.messages?.data || [];
      for (const msg of messages) {
        const msgTime = msg.created_time ? new Date(msg.created_time) : null;
        // Chỉ tính tin nhắn HÔM NAY (khớp logic cũ)
        if (!msgTime || msgTime < today) continue;
        const msgText = (msg.message || "").toUpperCase();
        const adTitle = (
          msg.referral?.ads_context_data?.ad_title || ""
        ).toUpperCase();
        const haystacks = [msgText, adTitle];
        for (const hay of haystacks) {
          if (!hay) continue;
          TAG_RE.lastIndex = 0;
          let m;
          while ((m = TAG_RE.exec(hay)) !== null) {
            const tag = m[1].trim().toUpperCase();
            if (!tag) continue;
            let set = index.get(tag);
            if (!set) {
              set = new Set();
              index.set(tag, set);
            }
            set.add(convId);
          }
        }
      }
    }
    return index;
  }

  /**
   * Lấy index tag của inbox (đọc cache storage 1 lần, cache trong RAM).
   * @param {boolean} [force] bỏ qua TTL, đọc lại storage
   * @returns {Promise<{index: Map<string, Set<string>>, list: Array}>}
   */
  async function getInboxTagIndex(force = false) {
    const fresh =
      _inboxIndex &&
      !force &&
      Date.now() - (_inboxIndex.at || 0) < INBOX_INDEX_TTL_MS;
    if (fresh) {
      return { index: _inboxIndex.index, list: _inboxIndexList };
    }
    const res = await storageGet(["inboxBgCache"]);
    const list = Array.isArray(res.inboxBgCache) ? res.inboxBgCache : [];
    const index = buildInboxTagIndex(list);
    _inboxIndex = { at: Date.now(), index };
    _inboxIndexList = list;
    return { index, list };
  }

  /** Nạp sẵn index inbox (gọi 1 lần đầu vòng quét) */
  async function preloadInboxTagIndex() {
    try {
      await getInboxTagIndex(true);
    } catch (e) {
      /* bỏ qua */
    }
  }

  /** Xoá cache index inbox (gọi khi cache inbox trong storage bị thay đổi) */
  function invalidateInboxTagIndex() {
    _inboxIndex = null;
    _inboxIndexList = [];
  }

  async function countInboxConversationsByTag(adsetName, preloaded) {
    try {
      if (!adsetName || typeof adsetName !== "string") return null;
      const tagMatch = adsetName.match(/\[([A-Za-z0-9_\-]+)\]/i);
      if (!tagMatch) return null;
      const tag = tagMatch[1].trim().toUpperCase();

      // (A2) Dùng index có sẵn (RAM) — không đọc storage.
      const { index, list } =
        preloaded && preloaded.index
          ? preloaded
          : await getInboxTagIndex();
      if (!list.length) return null;

      // Index đã quét TOÀN BỘ tin nhắn hôm nay → tra cứu O(1).
      // Không có tag trong index ⇒ chắc chắn 0 hội thoại khớp.
      const set = index.get(tag);
      return set ? set.size : 0;
    } catch (e) {
      return null;
    }
  }

  /* ------------------------------------------------------------------
   * TÍNH CHỈ SỐ KẾT QUẢ (giống hệt logic cũ của 2 bảng)
   * ------------------------------------------------------------------
   * (H) Trả về thêm `raiseCount` + `channel` — SỐ DÙNG ĐỂ NÂNG NGƯỠNG:
   *   - "inbox"    : số hội thoại Inbox (chế độ CPL)
   *   - "click"    : số Click Link (chế độ CPC)
   *   - "messages" : số Tin nhắn của Meta insights (chế độ CPR/mặc định)
   *   - "unknown"  : KHÔNG xác định được số KQ đáng tin cậy
   *                  (VD bật CPL nhưng nhóm không có tag [N1] hoặc cache
   *                   inbox chưa sẵn sàng) → KHÔNG nâng ngưỡng, chờ lần sau.
   *
   * ⚠️ `count` / `label` (dùng cho HIỂN THỊ và tính giá) GIỮ NGUYÊN logic
   *    cũ — không thay đổi hành vi bảng.
   * ---------------------------------------------------------------- */
  function pickResult(metrics, useCpl, useCpc, optimizationGoal, inboxCount, useCpcCombo) {
    let count = 0;
    let label = "Tin nhắn";

    if (metrics.actions && metrics.actions.length) {
      const messAction = metrics.actions.find((a) =>
        String(a.action_type || "").includes("messaging_conversation_started"),
      );
      if (messAction) count = parseInt(messAction.value) || 0;
    }

    if (count === 0 && optimizationGoal === "LINK_CLICKS") {
      const linkAction = metrics.actions?.find(
        (a) => a.action_type === "link_click",
      );
      if (linkAction) {
        count = parseInt(linkAction.value) || 0;
        label = "Click Link";
      }
    }

    // Kênh số mặc định (không ở chế độ CPL) — suy ra từ nhãn đã chọn
    let channel = label === "Click Link" ? CHANNEL_CLICK : CHANNEL_MESSAGES;

    if (useCpcCombo) {
      if (useCpl && inboxCount != null) {
        count = inboxCount;
        label = "Hội thoại (Inbox)";
        channel = CHANNEL_INBOX;
      }
    } else if (useCpc) {
      if (metrics.inlineLinkClicks > 0) {
        count = metrics.inlineLinkClicks;
        label = "Click Link";
        channel = CHANNEL_CLICK;
      } else if (useCpl && inboxCount != null && inboxCount > 0) {
        count = inboxCount;
        label = "Hội thoại (Inbox)";
        channel = CHANNEL_INBOX;
      }
    } else if (useCpl && inboxCount != null) {
      count = inboxCount;
      label = "Hội thoại (Inbox)";
      channel = CHANNEL_INBOX;
    }

    // (H) Số dùng để NÂNG NGƯỠNG.
    //   - Bật CPL (đơn hoặc kết hợp CPC) → nguồn DUY NHẤT là Inbox.
    //     Không xác định được (không có tag [N1] / cache inbox chưa sẵn
    //     sàng) → channel = "unknown" → bỏ qua lần nâng ngưỡng này.
    //   - Còn lại → dùng đúng số đang hiển thị (Click Link / Tin nhắn).
    let raiseCount = count;
    if (useCpl) {
      if (inboxCount != null) {
        raiseCount = inboxCount;
        channel = CHANNEL_INBOX;
      } else {
        raiseCount = 0;
        channel = CHANNEL_UNKNOWN;
      }
    }

    return { count, label, raiseCount, channel };
  }

  function extractTag(name) {
    const m = String(name || "").match(/\[([A-Za-z0-9_\-]+)\]/i);
    return m ? m[1].toUpperCase() : "";
  }

  /* ------------------------------------------------------------------
   * LẤY DỮ LIỆU ADSETS CHO 1 TÀI KHOẢN
   * ---------------------------------------------------------------- */

  /** Cache tên tài khoản trong RAM (tránh gọi API lặp lại mỗi vòng quét) */
  const _accNameCache = new Map();

  /**
   * Lấy tên tài khoản (có cache trong RAM — chỉ 1 API call / tài khoản).
   */
  async function getAccountName(token, accountId) {
    const key = String(accountId);
    if (_accNameCache.has(key)) return _accNameCache.get(key);
    let name = accountId;
    try {
      const res = await graphGet(
        `${GRAPH}/${accountId}?fields=name&access_token=${encodeURIComponent(token)}`,
      );
      if (!res?.error && res?.name) name = res.name;
    } catch (e) {
      /* bỏ qua */
    }
    _accNameCache.set(key, name);
    return name;
  }

  // Trạng thái chiến dịch được coi là "đang bật" (đang chạy thật).
  // Dùng chung cho filter API + lọc tay trong JS để KHÔNG lệch nhau.
  const ACTIVE_STATES = ["ACTIVE", "WITH_ISSUES", "IN_PROCESS"];

  /**
   * Lấy danh sách CHIẾN DỊCH ĐANG BẬT của 1 tài khoản.
   *
   * ⚠️ KHÔNG lấy `insights` ở đây (chỉ cần id + tên + trạng thái) → rất rẻ.
   *
   * 🔒 FALLBACK: nếu API từ chối tham số `filtering` → gọi lại KHÔNG filter
   *    rồi lọc tay trong JS (đảm bảo luôn lấy được danh sách CD đang bật).
   *
   * ⚠️ "ĐANG BẬT" = các trạng thái: ACTIVE, WITH_ISSUES, IN_PROCESS
   *    (chiến dịch đang chạy nhưng có cảnh báo / đang xử lý).
   *
   * @param {string} token
   * @param {string} accountId
   * @returns {Promise<Array>} [{ campaignId, campaignName, status }]
   */
  async function fetchActiveCampaigns(token, accountId) {
    const out = [];
    try {
      // ⚠️ Filter PHẢI khớp ACTIVE_STATES, nếu không chiến dịch ở trạng thái
      //    WITH_ISSUES / IN_PROCESS sẽ không có trong danh sách → nhóm của nó
      //    bị lọc mất (mất chức năng theo dõi).
      const filtering = encodeURIComponent(
        JSON.stringify([
          { field: "effective_status", operator: "IN", value: ACTIVE_STATES },
        ]),
      );
      const baseUrl =
        `${GRAPH}/${accountId}/campaigns?fields=id,name,effective_status,status&limit=500`;
      let data = await graphGet(
        `${baseUrl}&filtering=${filtering}&access_token=${encodeURIComponent(token)}`,
      );
      // Fallback: API từ chối filtering → lấy tất cả rồi lọc tay
      if (data?.error) {
        console.warn(
          `[CAMP CORE] ⚠️ Filter campaigns bị từ chối (${data.error.message}) → lấy tất cả.`,
        );
        data = await graphGet(
          `${baseUrl}&access_token=${encodeURIComponent(token)}`,
        );
      }
      if (data?.error) {
        console.warn(
          `[CAMP CORE] ⚠️ Không lấy được campaigns của ${accountId}: ${data.error.message}`,
        );
        return out;
      }
      if (!data?.data?.length) {
        // ⚠️ Filter campaigns trả RỖNG (không phải lỗi) → có thể filter sai
        //    → thử gọi KHÔNG filter để chắc chắn lấy được CD đang bật.
        console.warn(
          `[CAMP CORE] ⚠️ Filter campaigns trả về 0 → thử lấy tất cả.`,
        );
        data = await graphGet(
          `${baseUrl}&access_token=${encodeURIComponent(token)}`,
        );
        if (data?.error) return out;
      }
      for (const camp of data?.data || []) {
        const st = String(
          camp.effective_status || camp.status || "",
        ).toUpperCase();
        // Bỏ chiến dịch đã xoá / lưu trữ
        if (st === "DELETED" || st === "ARCHIVED") continue;
        // Ưu tiên trạng thái "đang chạy"; nếu không có effective_status thì coi
        // là ACTIVE (campaign mới tạo chưa có effective_status).
        if (st && !ACTIVE_STATES.includes(st)) continue;
        out.push({
          campaignId: String(camp.id),
          campaignName: camp.name || "",
          status: camp.effective_status || camp.status || "",
        });
      }
      console.log(
        `[CAMP CORE] 📋 ${accountId}: ${out.length} chiến dịch đang bật.`,
      );
    } catch (e) {
      console.warn(
        `[CAMP CORE] ⚠️ Lỗi lấy campaigns ${accountId}: ${e?.message}`,
      );
    }
    return out;
  }

  /**
   * Quét ADSETS THUỘC CÁC CHIẾN DỊCH ĐANG BẬT của 1 tài khoản.
   *
   * ⚠️ CHỈ QUÉT CHIẾN DỊCH ĐANG BẬT (effective_status = ACTIVE) để tiết kiệm
   *    API:
   *      Bước 1: gọi /campaigns (không insights → rất rẻ) lấy ID các CD đang bật.
   *      Bước 2: gọi /adsets với filter `campaign_id IN [ids đang bật]` →
   *              Meta chỉ trả về nhóm thuộc các chiến dịch đó.
   *
   * 🔒 AN TOÀN (không bao giờ quét ra 0 nhóm do lọc sai):
   *      - Nếu filter campaign_id bị API từ chối → fallback gọi /adsets KHÔNG
   *        filter rồi lọc tay (luôn có dữ liệu).
   *      - Nếu bước 1 (campaigns) lỗi hoặc rỗng → fallback gọi /adsets như
   *        bản gốc (lọc effective_status) → KHÔNG bỏ sót nhóm nào.
   *      - Lọc tay lần nữa trong vòng for để chắc chắn không lọt nhóm của CD tắt.
   */
  async function fetchAdsetsForAccount(token, accountId, settings, ctx = {}) {
    const statuses = ["ACTIVE", "PAUSED"];
    const out = [];
    // (A2) Index tag inbox dùng chung cho mọi nhóm (nạp 1 lần / vòng quét)
    const inboxCtx = ctx.inboxIndex || null;

    try {
      // ⭐ Dùng cache tên TK trong RAM (tiết kiệm 1 API call / TK / vòng quét)
      const accountName = await getAccountName(token, accountId);

      const baseUrl =
        `${GRAPH}/${accountId}/adsets?fields=name,optimization_goal,effective_status,status,` +
        `daily_budget,lifetime_budget,` +
        `campaign{id,name,effective_status,status},` +
        `insights.date_preset(today){spend,actions,clicks,impressions,cpm,inline_link_clicks,ctr,cpc,frequency,reach}&` +
        `limit=500`;
      const statusFilter = encodeURIComponent(
        JSON.stringify([
          { field: "effective_status", operator: "IN", value: statuses },
        ]),
      );

      // ---- BƯỚC 1: Lấy CHIẾN DỊCH ĐANG BẬT (API rất rẻ, không insights) ----
      // ⚠️ campaignsOk = true nghĩa là ĐÃ xác định chắc danh sách CD đang bật
      //    (kể cả khi danh sách RỖNG) → khi đó áp dụng lọc NGHIÊM.
      let activeCampaigns = [];
      let campaignsOk = false;
      try {
        activeCampaigns = await fetchActiveCampaigns(token, accountId);
        campaignsOk = true;
      } catch (e) {
        console.warn(
          `[CAMP CORE] ⚠️ Không lấy được campaigns của ${accountId}: ${e?.message}`,
        );
      }

      const activeCampaignIds = activeCampaigns.map((c) => c.campaignId);
      const campaignMap = new Map(
        activeCampaigns.map((c) => [c.campaignId, c]),
      );

      // ⚠️ KHÔNG có CD đang bật nào (đã xác định chắc) → không có gì để quét
      if (campaignsOk && !activeCampaignIds.length) {
        console.log(
          `[CAMP CORE] ⏭️ ${accountId}: không có chiến dịch đang bật → không quét nhóm.`,
        );
        return out;
      }

      let data = null;

      if (activeCampaignIds.length) {
        // ---- BƯỚC 2a: quét adsets CHỈ thuộc CD đang bật (tối ưu API) ----
        // ⚠️ Chia nhỏ danh sách campaign để tránh URL quá dài (Meta giới hạn
        //    ~2.000 ký tự cho query string). 500 ID ≈ 9.000 ký tự → chắc chắn
        //    vượt giới hạn. Dùng 100 ID/lần (≈1.800 ký tự) → an toàn.
        const CAMPAIGN_IDS_PER_CALL = 100;
        const chunks = [];
        for (let i = 0; i < activeCampaignIds.length; i += CAMPAIGN_IDS_PER_CALL) {
          chunks.push(activeCampaignIds.slice(i, i + CAMPAIGN_IDS_PER_CALL));
        }

        const collected = [];
        let anyOk = false;
        // ⚡ Gọi song song CÓ GIỚI HẠN các chunk (kết quả ghép đúng thứ tự).
        const chunkPages = await mapWithConcurrency(
          chunks,
          SCAN_CHUNK_CONCURRENCY,
          async (chunk) => {
            const campaignFilter = encodeURIComponent(
              JSON.stringify([
                {
                  field: "campaign_id",
                  operator: "IN",
                  value: chunk,
                },
              ]),
            );
            return graphGet(
              `${baseUrl}&filtering=${campaignFilter}&access_token=${encodeURIComponent(token)}`,
            );
          },
        );
        for (const page of chunkPages) {
          if (page?.error) {
            console.warn(
              `[CAMP CORE] ⚠️ Filter campaign_id bị từ chối (${page.error.message}) → fallback.`,
            );
            break;
          }
          anyOk = true;
          // ⚠️ Chunk RỖNG là chuyện bình thường (chiến dịch đó không có adset
          //    ACTIVE/PAUSED) → KHÔNG break, vẫn phải quét các chunk còn lại.
          if (Array.isArray(page?.data) && page.data.length) {
            collected.push(...page.data);
          }
        }
        if (anyOk && collected.length) {
          data = { data: collected };
        } else if (anyOk && !collected.length) {
          // Tất cả chunk đều rỗng → filter có thể sai → fallback quét tất cả
          console.warn(
            `[CAMP CORE] ⚠️ Filter campaign_id trả về 0 nhóm ở mọi chunk → fallback quét tất cả.`,
          );
        }
      } else {
        console.log(
          `[CAMP CORE] ⚠️ ${accountId}: không xác định được danh sách CD đang bật → quét tất cả nhóm và lọc tay theo trạng thái CD.`,
        );
      }

      // ---- FALLBACK: quét tất cả nhóm (lọc effective_status) ----
      // Dùng khi: filter campaign_id bị từ chối / trả 0 dòng.
      // → luôn trả về dữ liệu, không bao giờ mất nhóm.
      if (!data) {
        data = await graphGet(
          `${baseUrl}&filtering=${statusFilter}&access_token=${encodeURIComponent(token)}`,
        );
      }

      if (data?.error) {
        out.push({
          error: true,
          accountId,
          accountName,
          errorMsg: data.error.message,
        });
        return out;
      }

      const rawAdsets = data?.data || [];
      console.log(
        `[CAMP CORE] 📦 ${accountId}: quét được ${rawAdsets.length} nhóm (CD đang bật: ${activeCampaignIds.length}).`,
      );

      for (const adset of rawAdsets) {
        const cid = String(adset.campaign?.id || "");
        const campState = String(
          adset.campaign?.effective_status || adset.campaign?.status || "",
        ).toUpperCase();

        // ⭐⭐ LỌC NGHIÊM: chỉ giữ nhóm thuộc chiến dịch ĐANG BẬT.
        //   1) Nếu đã có danh sách CD đang bật (campaignsOk) → so với danh sách.
        //   2) Nếu không xác định được danh sách → dùng trạng thái CD có sẵn
        //      trong response (adset.campaign.effective_status) → MIỄN PHÍ,
        //      không cần gọi API thêm, vẫn loại được CD đã tắt.
        if (campaignsOk) {
          if (!cid || !campaignMap.has(cid)) continue;
        } else {
          // ⚠️ Phải khớp ACTIVE_STATES (ACTIVE / WITH_ISSUES / IN_PROCESS) —
          //    nếu chỉ so "ACTIVE" thì nhóm của chiến dịch đang chạy nhưng có
          //    cảnh báo sẽ bị loại oan.
          if (campState && !ACTIVE_STATES.includes(campState)) continue;
        }

        const ins = adset.insights ? adset.insights.data[0] : null;
        const metrics = {
          spend: num(ins?.spend, 0),
          cpm: num(ins?.cpm, 0),
          impressions: num(ins?.impressions, 0),
          clicks: num(ins?.clicks, 0),
          reach: num(ins?.reach, 0),
          frequency: num(ins?.frequency, 0),
          inlineLinkClicks: num(ins?.inline_link_clicks, 0),
          cpc: num(ins?.cpc, 0),
          ctr: num(ins?.ctr, 0),
          actions: ins?.actions || [],
        };

        let inboxCount = null;
        if (settings.useCpl || settings.useCpcCombo) {
          inboxCount = await countInboxConversationsByTag(
            adset.name,
            inboxCtx,
          );
        }

        const res = pickResult(
          metrics,
          settings.useCpl,
          settings.useCpc,
          adset.optimization_goal,
          inboxCount,
          settings.useCpcCombo,
        );
        const price = res.count > 0 ? Math.round(metrics.spend / res.count) : 0;
        let cpl = null;
        if (inboxCount !== null && inboxCount > 0 && metrics.spend > 0) {
          cpl = Math.round(metrics.spend / inboxCount);
        } else if (inboxCount === 0) {
          cpl = 0;
        }
        const cpcNum =
          metrics.inlineLinkClicks > 0
            ? Math.round(metrics.spend / metrics.inlineLinkClicks)
            : 0;

        out.push({
          adsetId: String(adset.id),
          accountId,
          accountName,
          name: adset.name || "",
          tag: extractTag(adset.name),
          campaignName: adset.campaign?.name || "",
          campaignId: adset.campaign?.id || "",
          campaignStatus:
            adset.campaign?.effective_status || adset.campaign?.status || "",
          optimizationGoal: adset.optimization_goal || "",
          effectiveStatus: adset.effective_status || adset.status || "",
          isPaused: (adset.effective_status || adset.status) === "PAUSED",
          // ⚠️ Phải dùng ACTIVE_STATES (ACTIVE / WITH_ISSUES / IN_PROCESS) —
          //    nếu so cứng "ACTIVE" thì nhóm thuộc chiến dịch đang chạy nhưng
          //    có cảnh báo sẽ bị coi là "CD đã tắt" → bị bỏ qua ở bước
          //    tắt/bật lại → mất chức năng theo dõi.
          isCampaignActive: ACTIVE_STATES.includes(
            String(
              adset.campaign?.effective_status || adset.campaign?.status || "",
            ).toUpperCase(),
          ),
          dailyBudget: adset.daily_budget || 0,
          lifetimeBudget: adset.lifetime_budget || 0,
          metrics,
          inboxCount,
          cpl,
          cpcNum,
          resultCount: res.count,
          resultLabel: res.label,
          // (H) Số + kênh dùng để NÂNG NGƯỠNG (tách riêng số hiển thị)
          raiseCount: res.raiseCount,
          raiseChannel: res.channel,
          price,
          cpc: Math.round(metrics.cpc),
          spend: metrics.spend,
          cpm: metrics.cpm,
          delivering: metrics.spend > 0,
          editUrl: `https://adsmanager.facebook.com/adsmanager/manage/adsets/edit?act=${String(accountId).replace(/^act_/, "")}&adset_ids=${adset.id}`,
        });
      }
    } catch (e) {
      out.push({
        error: true,
        accountId,
        accountName: accountId,
        errorMsg: e?.message || String(e),
      });
    }
    return out;
  }

  /* ------------------------------------------------------------------
   * ĐỌC / GHI STATE
   * ---------------------------------------------------------------- */
  async function getState() {
    const res = await storageGet([KEY_STATE]);
    const s = res[KEY_STATE];
    if (!s) {
      return {
        rows: [],
        scannedAt: 0,
        nextScanAt: 0,
        running: false,
        paused: 0,
        resumed: 0,
        logs: [],
        dayStamp: dayKey(),
        error: "",
        progress: null,
      };
    }
    return {
      rows: Array.isArray(s.rows) ? s.rows : [],
      scannedAt: Number(s.scannedAt) || 0,
      nextScanAt: Number(s.nextScanAt) || 0,
      running: !!s.running,
      paused: Number(s.paused) || 0,
      resumed: Number(s.resumed) || 0,
      logs: Array.isArray(s.logs) ? s.logs.slice(0, MAX_LOGS) : [],
      dayStamp: s.dayStamp || dayKey(),
      error: s.error || "",
      // Tiến độ quét hiện tại (để dashboard hiển thị "đang làm bước nào")
      progress: s.progress && typeof s.progress === "object" ? s.progress : null,
    };
  }

  async function setState(state) {
    await storageSet({
      [KEY_STATE]: {
        rows: (state.rows || []).slice(0, MAX_ROWS),
        scannedAt: state.scannedAt || Date.now(),
        nextScanAt: state.nextScanAt || 0,
        running: !!state.running,
        paused: state.paused || 0,
        resumed: state.resumed || 0,
        logs: (state.logs || []).slice(0, MAX_LOGS),
        // Luôn là ngày hiện tại — không dùng state.dayStamp (có thể đóng băng)
        dayStamp: dayKey(),
        error: state.error || "",
        progress: state.progress || null,
      },
    });
  }

  function pushLog(state, type, adsetName, campaignName, message) {
    state.logs = state.logs || [];
    state.logs.unshift({
      createdAt: Date.now(),
      type,
      adsetName: adsetName || "-",
      campaignName: campaignName || "",
      message: message || "",
    });
    state.logs = state.logs.slice(0, MAX_LOGS);
  }

  /* ------------------------------------------------------------------
   * (F) NGUỒN QUYẾT ĐỊNH TẮT / BẬT DUY NHẤT
   * ------------------------------------------------------------------
   * Nguồn sự thật cho "nhóm nào đang bị giám sát" và "nhóm nào đã bị tắt
   * tự động" = chrome.storage.local["cc_camp_state"] (do care_camp.js quản lý).
   * Bảng Auto-Pause trong dashboard cũng ghi vào đây → không còn 2 nơi cùng
   * quyết định tắt một nhóm.
   * ---------------------------------------------------------------- */
  async function getCcState() {
    const res = await storageGet([KEY_CC_STATE]);
    const s = res[KEY_CC_STATE] || {};
    return {
      monitored: Array.isArray(s.monitored) ? s.monitored : [],
      autoPaused: Array.isArray(s.autoPaused)
        ? s.autoPaused.slice(0, MAX_AUTO_PAUSED)
        : [],
      running: !!s.running,
      autoScan: s.autoScan !== false,
      settings: s.settings || {},
      dayStamp: s.dayStamp || dayKey(),
    };
  }

  async function setCcState(patch) {
    const cur = await getCcState();
    await storageSet({
      [KEY_CC_STATE]: {
        monitored: cur.monitored,
        autoPaused: cur.autoPaused,
        running: cur.running,
        autoScan: cur.autoScan,
        settings: cur.settings,
        dayStamp: cur.dayStamp,
        ...patch,
      },
    });
  }

  /**
   * (F) XOÁ danh sách "đã tắt tự động" của ngày hôm trước.
   *
   * ⚠️ PHẢI chạy ở BACKGROUND chứ không chỉ ở care_camp.js (UI):
   *    Nếu chỉ xử lý ở UI thì khi extension chạy nền (đóng tab), danh sách
   *    vẫn giữ nhóm bị tắt hôm qua → background có thể BẬT LẠI NHẦM
   *    các nhóm đó (chỉ số ngày mới đã reset về 0 nên điều kiện
   *    "spendOk" dễ thành true).
   *
   * Không bật lại các nhóm này trên Facebook — chỉ số ngày mới đã reset
   * về 0 nên bật lại sẽ bật nhầm nhóm vốn đã vượt ngưỡng hôm qua.
   *
   * @returns {number} số nhóm đã bị xoá
   */
  function purgeStaleAutoPaused(autoPaused, today = dayKey()) {
    const stale = (autoPaused || []).filter(
      (p) => dayKeyOf(p) !== today,
    );
    if (!stale.length) return 0;
    return stale.length;
  }

  /* ------------------------------------------------------------------
   * (I) SANG NGÀY MỚI — RESET MỐC SO SÁNH + ĐƯA NGƯỠNG RIÊNG VỀ NGƯỠNG CHUNG
   * ------------------------------------------------------------------
   * VÌ SAO cần:
   *   Mốc so sánh (camp_core_prev_*) lưu SỐ KQ TÍCH LUỸ TRONG NGÀY, còn
   *   chỉ số Meta (date_preset(today)) và số hội thoại Inbox (msgTime >=
   *   00:00 hôm nay) RESET MỖI NGÀY. Nếu không reset mốc, sang ngày mới
   *   ta sẽ so số KQ hôm nay (bắt đầu lại từ 0) với số KQ tích luỹ của
   *   HÔM QUA → sai lệch:
   *     - Hôm nay ít hơn hôm qua → KHÔNG nâng ngưỡng dù có KQ mới.
   *     - Hôm nay nhiều hơn hôm qua → chỉ nâng theo PHẦN CHÊNH LỆCH.
   *
   * HÀNH VI MỚI (giống hành vi "lần đầu bật CPL"):
   *   Sang ngày mới → coi mốc cũ = 0 → lần quét đầu tiên của ngày mới
   *   sẽ nâng ngưỡng theo TOÀN BỘ số KQ hiện có (hội thoại Inbox / click /
   *   action của ngày mới).
   *
   * ĐỒNG THỜI reset ngưỡng riêng từng nhóm (fb_local_configs) về NGƯỠNG
   * CHUNG, vì ngưỡng riêng đã bị nâng dồn lên cả ngày qua → nếu giữ, ngày
   * mới nhóm sẽ được phép tiêu nhiều hơn hẳn so với thiết kế ban đầu.
   * ------------------------------------------------------------------ */

  /**
   * (K) LAN NGƯỠNG CHUNG xuống các nhóm CHƯA TỰ ĐẶT NGƯỠNG RIÊNG.
   *
   * VÌ SAO cần:
   *   Ngưỡng chung (apMax* / ccMax*) và ngưỡng riêng từng nhóm (fb_local_configs)
   *   là 2 nguồn độc lập. Khi user đổi ngưỡng chung, các nhóm dùng ngưỡng
   *   chung vẫn phải hiển thị giá trị mới — nếu không, ô "Giá" ở bảng Chỉ Số
   *   lệch với ô ngưỡng chung.
   *
   * ⚠️ CHỈ áp dụng cho nhóm CHƯA TỰ ĐẶT NGƯỠNG RIÊNG:
   *   - Nhóm có cờ `__custom = true` (user đã TAY đặt ngưỡng riêng)
   *     → GIỮ NGUYÊN, không đụng vào.
   *   - Nhóm còn lại (chưa tự đặt, chỉ bị nâng tự động theo cơ chế chung)
   *     → cập nhật theo ngưỡng chung mới.
   *
   * @param {object} globalCfg { maxSpend, maxPrice, maxCpm, maxCpc }
   * @returns {Promise<{updated:number, kept:number}>}
   */
  async function applyGlobalThresholdsToGroups(globalCfg = {}) {
    const g = {
      maxSpend: num(globalCfg.maxSpend, 10000),
      maxPrice: num(globalCfg.maxPrice, 12000),
      maxCpm: num(globalCfg.maxCpm, 40000),
      maxCpc: num(globalCfg.maxCpc, 800),
    };
    const configs = await getConfigs();
    const ids = Object.keys(configs || {});
    if (!ids.length) return { updated: 0, kept: 0 };

    // (K) Lưu danh sách id cần cập nhật (nhóm chưa tự đặt ngưỡng riêng).
    //     Chỉ quyết định ở đây, ghi ở bước dưới (đọc lại configs mới nhất).
    const targets = ids.filter((id) => !configs[id]?.__custom);

    // (K) Đọc LẠI configs ngay trước khi ghi → không ghi đè mất thay đổi
    //     của raiseThresholdForAdset (nâng ngưỡng) chạy song song.
    const latest = await getConfigs();
    const next = { ...latest };
    let updated = 0;
    let kept = 0;
    for (const id of ids) {
      const cur = latest[id] || {};
      // (K) User đã TAY đặt ngưỡng riêng → GIỮ NGUYÊN.
      if (cur.__custom) {
        kept++;
        continue;
      }
      if (!targets.includes(id)) continue;
      // (K) Nhóm chưa tự đặt → đồng bộ theo ngưỡng chung.
      //     ⚠️ maxSpend riêng đã bị NÂNG tự động (theo số KQ mới) → KHÔNG
      //        ghi đè maxSpend, chỉ đồng bộ ngưỡng GIÁ / CPM / CPC (các ngưỡng
      //        "điều kiện" mà user nhìn thấy ở ô nhập).
      next[id] = {
        ...cur,
        maxSpend: num(cur.maxSpend, g.maxSpend),
        maxPrice: g.maxPrice,
        maxCpm: g.maxCpm,
        maxCpc: g.maxCpc,
        originalMaxPrice: g.maxPrice,
        originalMaxCpm: g.maxCpm,
        originalMaxCpc: g.maxCpc,
      };
      updated++;
    }
    if (updated > 0) await setConfigs(next);
    return { updated, kept };
  }

  /**
   * Đưa toàn bộ ngưỡng riêng từng nhóm về NGƯỠNG CHUNG.
   *
   * - `maxSpend` / `maxPrice` / `maxCpm` / `maxCpc` → về giá trị chung.
   * - `original*` cũng được đặt lại = giá trị chung (để nút "Reset" ở bảng
   *   Chỉ Số sau này vẫn trả về đúng ngưỡng chung).
   * - Nhóm KHÔNG có cấu hình riêng → xoá hẳn khỏi map (dùng ngưỡng chung).
   *
   * ⚠️ IDEMPOTENT: mỗi cấu hình được đánh dấu `__day` = ngày đã reset.
   *    Nếu đã reset hôm nay rồi → GIỮ NGUYÊN (tránh xoá nâng ngưỡng vừa
   *    thực hiện trong cùng ngày, ví dụ UI realtime nâng trước background).
   *
   * @param {object} globalCfg { maxSpend, maxPrice, maxCpm, maxCpc }
   * @returns {Promise<number>} số nhóm đã bị reset
   */
  async function resetConfigsToGlobal(globalCfg = {}) {
    const g = {
      maxSpend: num(globalCfg.maxSpend, 10000),
      maxPrice: num(globalCfg.maxPrice, 12000),
      maxCpm: num(globalCfg.maxCpm, 40000),
      maxCpc: num(globalCfg.maxCpc, 800),
    };
    const configs = await getConfigs();
    const ids = Object.keys(configs || {});
    if (!ids.length) return 0;

    const today = dayKey();
    const next = {};
    let count = 0;
    for (const id of ids) {
      const cur = configs[id] || {};
      // Đã reset hôm nay → giữ nguyên (kể cả ngưỡng đã được nâng).
      if (String(cur.__day || "") === today) {
        next[id] = cur;
        continue;
      }
      next[id] = {
        ...cur,
        maxSpend: g.maxSpend,
        maxPrice: g.maxPrice,
        maxCpm: g.maxCpm,
        maxCpc: g.maxCpc,
        originalMaxSpend: g.maxSpend,
        originalMaxPrice: g.maxPrice,
        originalMaxCpm: g.maxCpm,
        originalMaxCpc: g.maxCpc,
        __day: today,
      };
      // (K) Đã đưa về NGƯỠNG CHUNG → nhóm này không còn là "tự đặt riêng"
      //     → xoá cờ __custom (nếu có).
      delete next[id].__custom;
      count++;
    }
    if (count > 0) await setConfigs(next);
    return count;
  }

  /**
   * (I) RESET MỐC SO SÁNH của TẤT CẢ kênh số (inbox / messages / click)
   * + map legacy → lần quét kế tiếp coi mốc cũ = 0 (giống "lần đầu bật CPL").
   *
   * ⚠️ RESET CÓ ĐIỀU KIỆN: map nào ĐÃ có dấu ngày hôm nay ("__day") thì
   *    GIỮ NGUYÊN — nghĩa là đã có người (background hoặc UI realtime) xử lý
   *    ngày mới rồi → không reset lần nữa (tránh nâng ngưỡng 2 lần).
   *
   * @returns {Promise<string[]>} danh sách key đã bị reset
   */
  async function resetAllPrevMaps() {
    const keys = [
      ...Object.values(PREV_KEYS),
      KEY_PREV,
    ];
    const today = dayKey();
    const res = await storageGet(keys);
    const patch = {};
    const cleared = [];
    for (const k of keys) {
      const raw = res[k];
      const mapDay = String((raw && raw[PREV_DAY_FIELD]) || "");
      if (mapDay === today) continue; // đã xử lý ngày mới rồi → giữ nguyên
      // Ghi map rỗng KÈM dấu ngày hôm nay → mốc = 0, và đánh dấu là của
      // ngày hôm nay (để không bị coi là "mốc của hôm qua" lần nữa).
      patch[k] = { [PREV_DAY_FIELD]: today };
      cleared.push(k);
    }
    if (!Object.keys(patch).length) return cleared;
    if (_sess) {
      // (A1) Trong phiên → chỉ cập nhật RAM, ghi 1 lần lúc flush.
      await _sess.ready;
      for (const k of Object.keys(patch)) {
        _sess.prevRaw[k] = patch[k];
        _sess.prevDirty[k] = true;
      }
      return cleared;
    }
    await storageSet(patch);
    return cleared;
  }

  /**
   * (I) Đọc khoá ngày hiện tại do background giữ ("camp_core_day").
   * Dùng để UI biết "đã sang ngày mới" → xoá cache mốc trong RAM.
   * @returns {Promise<string>} YYYY-MM-DD ("" nếu chưa có)
   */
  async function getDayStamp() {
    const res = await storageGet([KEY_DAY]);
    return String(res[KEY_DAY] || "");
  }

  /**
   * (I) Đọc khoá ngày (có cache trong RAM để tránh đọc storage mỗi nhóm).
   * @returns {Promise<string>} YYYY-MM-DD ("" nếu chưa từng chạy)
   */
  async function getRolloverDay() {
    if (_dayCache) return _dayCache;
    const res = await storageGet([KEY_DAY]);
    _dayCache = String(res[KEY_DAY] || "");
    return _dayCache;
  }

  /**
   * (I) Xử lý SANG NGÀY MỚI (gọi 1 lần / vòng quét, khi phát hiện ngày đổi).
   *
   * @param {object} globalCfg { maxSpend, maxPrice, maxCpm, maxCpc }
   * @returns {Promise<{dayChanged:boolean, resetPrev:number, resetConfigs:number}>}
   */
  async function rolloverDayIfNeeded(globalCfg = {}) {
    const today = dayKey();
    const res = await storageGet([KEY_DAY]);
    const lastDay = String(res[KEY_DAY] || "");

    // ⭐ CHƯA TỪNG CHẠY (lần đầu tiên) → chỉ ghi nhận ngày, KHÔNG reset.
    //    Nếu reset ở lần đầu thì ngưỡng riêng từng nhóm mà user đã cấu
    //    hình trước đó sẽ bị xoá oan.
    if (!lastDay) {
      await storageSet({ [KEY_DAY]: today });
      _dayCache = today;
      console.log(
        `[CAMP CORE] 📅 Khởi tạo khoá ngày (${today}) — lần chạy đầu tiên, không reset.`,
      );
      return { dayChanged: false, resetPrev: 0, resetConfigs: 0, firstRun: true };
    }
    if (lastDay === today) {
      return { dayChanged: false, resetPrev: 0, resetConfigs: 0 };
    }

    // 1. Xoá mốc so sánh của TẤT CẢ kênh số (inbox/messages/click/legacy)
    //    → ngày mới coi mốc cũ = 0 → nâng ngưỡng theo toàn bộ KQ ngày mới.
    const cleared = await resetAllPrevMaps();

    // 2. Đưa ngưỡng riêng từng nhóm về ngưỡng chung
    const cfgCount = await resetConfigsToGlobal(globalCfg);

    // 3. Xoá khoá chống nâng 2 lần (để ngày mới có thể nâng lại từ đầu)
    await storageSet({ [KEY_RAISE_LOCK]: {} });

    await storageSet({ [KEY_DAY]: today });
    _dayCache = today;

    console.log(
      `[CAMP CORE] 📅 SANG NGÀY MỚI (${today}) — đã reset ${cleared.length} map mốc so sánh (${cleared.join(", ")}) ` +
        `và đưa ${cfgCount} ngưỡng riêng về ngưỡng chung. Ngày mới coi mốc cũ = 0.`,
    );

    return { dayChanged: true, resetPrev: cleared.length, resetConfigs: cfgCount };
  }

  /** Nhóm đang bị giám sát (từ cả 2 bảng) — gộp & khử trùng */
  function collectMonitored(ccState, apState) {
    const map = new Map();
    for (const m of ccState.monitored || []) {
      if (m && m.adsetId) map.set(String(m.adsetId), { ...m, source: "carecamp" });
    }
    for (const id of apState?.adsetIds || []) {
      const key = String(id);
      if (!map.has(key)) {
        map.set(key, {
          adsetId: key,
          accountId: "",
          accountName: "",
          name: "",
          campaignName: "",
          limits: null,
          source: "autopause",
        });
      }
    }
    return Array.from(map.values());
  }

  async function getAutoPauseState() {
    const res = await storageGet([KEY_AUTO_PAUSE]);
    const s = res[KEY_AUTO_PAUSE] || {};
    return {
      isRunning: !!s.isRunning,
      adsetIds: Array.isArray(s.adsetIds) ? s.adsetIds.map(String) : [],
      maxSpend: num(s.maxSpend, 10000),
      maxPrice: num(s.maxPrice, 12000),
      maxCpm: num(s.maxCpm, 40000),
      maxCpc: num(s.maxCpc, 800),
      useCpl: !!s.useCpl,
      useCpc: !!s.useCpc,
      useCpcCombo: !!s.useCpcCombo,
      useCpm: !!s.useCpm,
    };
  }

  async function setAutoPauseState(patch) {
    const cur = await getAutoPauseState();
    await storageSet({ [KEY_AUTO_PAUSE]: { ...cur, ...patch } });
  }

  /* ------------------------------------------------------------------
   * (D) VÒNG QUÉT CHÍNH — chạy trong BACKGROUND
   * ---------------------------------------------------------------- */
  let _scanInFlight = false;

  /**
   * Quét toàn bộ: đọc chỉ số → nâng ngưỡng (G) → tắt/bật (F) → ghi cache.
   * Đây là NGUỒN QUÉT DUY NHẤT của hệ thống.
   *
   * @param {object} opts
   * @param {boolean} [opts.manual]  true = quét tay (bấm nút).
   * @param {boolean} [opts.readOnly] true = CHỈ ĐỌC chỉ số:
   *   - KHÔNG nâng ngưỡng (bước 2) — nhóm chưa có mốc sẽ được ghi "mốc nền = 0".
   *   - KHÔNG tắt/bật nhóm (bước 3 & 4).
   *   - Dùng cho lần quét "xem chỉ số" khi user vừa chọn TKQC.
   */
  async function runScan(opts = {}) {
    // 🔐 VAN AN TOAN CUNG: chặn ngay tại lõi quét — kể cả khi ai đó gọi
    //    runScan() trực tiếp (dashboard, console, DevTools) khi license
    //    không hợp lệ. Đây là "tầng rào" cuối cùng.
    if (typeof global.LicenseCore !== "undefined" && global.LicenseCore) {
      try {
        const lic = await global.LicenseCore.check();
        if (!lic || !lic.allowed) {
          console.warn(
            `[CAMP CORE] ⛔ License không hợp lệ (state=${
              lic?.state || "?"
            }) → dừng quét.`,
          );
          return {
            ok: false,
            error: "Chưa kích hoạt bản quyền",
            code: "license_required",
          };
        }
      } catch (e) {
        console.error(
          "[CAMP CORE] ⛔ Lỗi kiểm tra license → dừng quét:",
          e?.message || e,
        );
        return {
          ok: false,
          error: "Lỗi kiểm tra bản quyền",
          code: "license_check_failed",
        };
      }
    }

    const READ_ONLY = !!opts.readOnly;
    if (_scanInFlight) {
      console.log("[CAMP CORE] Đang quét → bỏ qua lần này (chống chồng).");
      return { ok: false, skipped: true };
    }
    _scanInFlight = true;

    const state = await getState();
    const startedAt = Date.now();

    // (F) Đồng bộ ngày hiện tại vào state — tránh dayStamp bị đóng băng
    //     từ lần tạo camp_core_state đầu tiên (nguyên nhân nhóm bị tắt
    //     hôm nay nhưng bị xoá khỏi danh sách).
    state.dayStamp = dayKey();

    try {
      const res = await storageGet([
        "fbToken",
        "fbIds",
        "ccTokenInput",
        "ccIdsInput",
      ]);
      const token = String(res.fbToken || res.ccTokenInput || "").trim();
      const ids = normalizeIds(res.fbIds || res.ccIdsInput || "");

      if (!token || ids.length === 0) {
        state.error = "Thiếu token hoặc ID tài khoản";
        state.nextScanAt = startedAt + SCAN_INTERVAL_MS;
        state.scannedAt = startedAt;
        await setState(state);
        return { ok: false, error: state.error };
      }

      const ccState = await getCcState();
      const apState = await getAutoPauseState();
      const monitored = collectMonitored(ccState, apState);

      const settings = {
        maxSpend: num(ccState.settings?.maxSpend, apState.maxSpend),
        maxPrice: num(ccState.settings?.maxPrice, apState.maxPrice),
        maxCpm: num(ccState.settings?.maxCpm, apState.maxCpm),
        maxCpc: num(ccState.settings?.maxCpc, apState.maxCpc),
        useCpl: !!(ccState.settings?.useCpl || apState.useCpl),
        useCpc: !!(ccState.settings?.useCpc || apState.useCpc),
        useCpcCombo: !!(
          ccState.settings?.useCpcCombo || apState.useCpcCombo
        ),
        useCpm: !!(ccState.settings?.useCpm || apState.useCpm),
      };

      // ---- 0.5 (BƯỚC 4) BẢNG LUẬT TỪ SERVER ----
      // Server có thể ghi đè ngưỡng/cờ chế độ theo plan (KV "rules:default" /
      // "rules:plan:<plan>"). Khi có → SERVER là chuẩn (client chỉ hiển thị).
      // Không có / lỗi mạng → giữ nguyên cấu hình cục bộ (không hỏng).
      try {
        const DE = global.DecisionEngine;
        if (DE && typeof DE.getServerRules === "function") {
          const lic = global.LicenseCore;
          let plan = "";
          if (lic && typeof lic.getLicense === "function") {
            const l = await lic.getLicense();
            plan = (l && l.plan) || "";
          }
          const rules = await DE.getServerRules(plan);
          if (rules && typeof rules === "object") {
            const applied = [];
            for (const f of [
              "maxSpend",
              "maxPrice",
              "maxCpm",
              "maxCpc",
              "raiseMultiplier",
              "raiseMaxPerDay",
            ]) {
              if (rules[f] !== undefined && Number.isFinite(Number(rules[f]))) {
                settings[f] = Number(rules[f]);
                applied.push(f);
              }
            }
            for (const f of [
              "useCpl",
              "useCpc",
              "useCpcCombo",
              "useCpm",
              "raiseEnabled",
            ]) {
              if (typeof rules[f] === "boolean") {
                settings[f] = rules[f];
                applied.push(f);
              }
            }
            if (applied.length) {
              console.log(
                `[CAMP CORE] ☁️ Áp dụng bảng luật từ server: ${applied.join(", ")}`,
              );
            }
          }
        }
      } catch (e) {
        console.warn(
          "[CAMP CORE] Không lấy được bảng luật server → dùng cấu hình cục bộ:",
          e?.message || e,
        );
      }

      // (I) SANG NGÀY MỚI — RESET MỐC SO SÁNH + ĐƯA NGƯỠNG RIÊNG VỀ NGƯỠNG CHUNG.
      //     ⚠️ Dùng KEY RIÊNG ("camp_core_day") do BACKGROUND ghi — KHÔNG dùng
      //        "cc_camp_state.dayStamp" vì care_camp.js (UI) cũng ghi vào đó
      //        → tab mở qua đêm sẽ "đánh dấu" ngày mới trước background →
      //        background không phát hiện sang ngày → không reset mốc.
      //     Thứ tự: reset TRƯỚC bước nâng ngưỡng (bước 2) để lần quét đầu
      //     tiên của ngày mới coi mốc cũ = 0 và nâng theo toàn bộ KQ ngày mới.
      const rollover = await rolloverDayIfNeeded(settings);
      if (rollover.dayChanged) {
        pushLog(
          state,
          "info",
          "-",
          "",
          `Sang ngày mới (${dayKey()}) — reset mốc so sánh (mốc cũ = 0) và đưa ${rollover.resetConfigs} ngưỡng riêng về ngưỡng chung.`,
        );
        await notifyTelegram(
          `📅 <b>SANG NGÀY MỚI</b> 📅\n` +
            `- Đã reset mốc đếm KQ (mốc cũ = 0)\n` +
            `- Đã đưa ${rollover.resetConfigs} ngưỡng riêng của nhóm về ngưỡng chung\n` +
            `- Ngày mới sẽ nâng ngưỡng theo toàn bộ KQ phát sinh trong ngày`,
        );
      }

      // (F) SANG NGÀY MỚI → xoá danh sách "đã tắt tự động" của hôm trước.
      //     KHÔNG bật lại các nhóm đó (chỉ số ngày mới đã reset về 0).
      //     Phải làm ở BACKGROUND vì extension có thể chạy khi đóng tab.
      const today = dayKey();
      // (F) CHỈ purge khi NGÀY THỰC SỰ ĐỔI.
      //     Dùng `rollover.dayChanged` (khoá ngày RIÊNG do background giữ) —
      //     KHÔNG dùng `ccState.dayStamp` vì care_camp.js (UI) cũng ghi vào đó
      //     → tab mở qua đêm sẽ tự "đánh dấu" ngày mới → background tưởng
      //     đã xử lý → danh sách nhóm đã tắt tự động của hôm qua KHÔNG
      //     được xoá → background có thể BẬT LẠI NHẦM nhóm đó.
      //     Fallback: `ccState.dayStamp !== today` cho lần chạy đầu tiên.
      const dayChanged =
        rollover.dayChanged || ccState.dayStamp !== today;
      if (dayChanged) {
        const staleCount = purgeStaleAutoPaused(ccState.autoPaused, today);
        const kept = (ccState.autoPaused || []).filter(
          (p) => dayKeyOf(p) === today,
        );
        await setCcState({ autoPaused: kept, dayStamp: today });
        // (5) Ghi log chi tiết để truy vết
        if (staleCount > 0) {
          const removedNames = (ccState.autoPaused || [])
            .filter((p) => dayKeyOf(p) !== today)
            .map((p) => p?.name || p?.adsetId || "?");
          console.log(
            `[CAMP CORE] 📅 Sang ngày mới (${today}) — đã xoá ${staleCount} nhóm đã tắt tự động của ngày hôm trước: ${removedNames.join(", ")}`,
          );
        } else {
          console.log(
            `[CAMP CORE] 📅 Sang ngày mới (${today}) — không có nhóm tắt tự động nào của hôm trước.`,
          );
        }
        ccState.autoPaused = kept;
      }

      // ---- 1. GOM DỮ LIỆU ADSETS (1 lần / tài khoản) ----
      // (A1) Mở phiên gộp storage → các lần đọc/ghi ngưỡng, khoá, mốc
      //      so sánh trong vòng quét này dùng RAM, ghi xuống storage 1 lần.
      startStorageSession();

      // 📊 TIẾN ĐỘ: báo dashboard đang ở bước nào (ghi vào state.progress).
      const reportProgress = async (patch) => {
        try {
          const cur = await getState();
          cur.progress = { ...patch, updatedAt: Date.now() };
          await setState(cur);
          // Báo dashboard để hiển thị tiến độ (không có listener → bỏ qua).
          try {
            chrome.runtime?.sendMessage?.({
              type: "camp-core-progress",
              progress: cur.progress,
            })?.catch?.(() => {});
          } catch (e) {
            /* bỏ qua */
          }
        } catch (e) {
          /* bỏ qua lỗi tiến độ */
        }
      };
      await reportProgress({
        step: "accounts",
        label: "Đang lấy dữ liệu nhóm quảng cáo…",
        done: 0,
        total: ids.length,
      });
      // (A2) Nạp sẵn index tag inbox 1 LẦN → không đọc/deserialize
      //      "inboxBgCache" cho từng nhóm nữa.
      if (settings.useCpl || settings.useCpcCombo) {
        await preloadInboxTagIndex();
      }
      const inboxIndex = await getInboxTagIndex();

      const allRows = [];
      // ⚡ Song song CÓ GIỚI HẠN giữa các tài khoản (kết quả giữ đúng thứ tự).
      let _accountsDone = 0;
      const perAccountRows = await mapWithConcurrency(
        ids,
        SCAN_ACCOUNT_CONCURRENCY,
        async (id) => {
          const rows = await fetchAdsetsForAccount(token, id, settings, {
            inboxIndex,
          });
          _accountsDone++;
          await reportProgress({
            step: "accounts",
            label: "Đang lấy dữ liệu nhóm quảng cáo…",
            done: _accountsDone,
            total: ids.length,
          });
          return rows;
        },
      );
      for (const rows of perAccountRows) allRows.push(...(rows || []));
      // 🔒 AN TOÀN: KHÔNG ghi đè cache bằng mảng RỖNG.
      //    Nếu vì lý do gì đó không quét được nhóm nào → giữ nguyên cache cũ
      //    để bảng không bị trống bất thường.
      if (allRows.length > 0) {
        state.rows = allRows;
      } else {
        const hasError = allRows.some((r) => r.error);
        console.warn(
          `[CAMP CORE] ⚠️ Quét ra 0 nhóm${hasError ? " (có lỗi API)" : ""} → giữ nguyên cache cũ (${state.rows?.length || 0} nhóm).`,
        );
        state.error = hasError
          ? allRows.find((r) => r.error)?.errorMsg || "Không lấy được dữ liệu"
          : state.error;
      }

      // ---- 2. (G) NÂNG NGƯỠNG — 1 nguồn duy nhất ----
      // (H) Dùng `raiseCount` + `raiseChannel` của từng nhóm:
      //   - Chế độ CPL → chỉ nâng theo số hội thoại Inbox.
      //   - Nếu không xác định được số (nhóm không có tag [N1] hoặc cache
      //     inbox chưa sẵn sàng) → channel = "unknown" → BỎ QUA lần nâng
      //     ngưỡng này (chờ lần sau), KHÔNG ghi mốc.
      let _raiseDone = 0;
      let _raiseWorked = 0;
      for (const row of allRows) {
        if (row.error) continue;
        // 📊 TIẾN ĐỘ (bước nâng ngưỡng) — báo mỗi 10 nhóm để không ghi quá nhiều.
        _raiseDone++;
        _raiseWorked++;
        if (_raiseWorked % 10 === 0 || _raiseDone === allRows.length) {
          await reportProgress({
            step: "raise",
            label: "Đang xử lý ngưỡng từng nhóm…",
            done: _raiseDone,
            total: allRows.length,
          });
        }
        const res2 = await raiseThresholdForAdset(
          row.adsetId,
          row.raiseCount ?? row.resultCount,
          {
            maxSpend: settings.maxSpend,
            maxPrice: settings.maxPrice,
            maxCpm: settings.maxCpm,
            maxCpc: settings.maxCpc,
            channel: row.raiseChannel || "",
            // (J) readOnly → KHÔNG nâng ngưỡng, chỉ ghi mốc nền nếu chưa có.
            readOnly: READ_ONLY,
            // (BƯỚC 4) Chính sách nâng do server kiểm soát.
            raiseEnabled: settings.raiseEnabled,
            raiseMultiplier: settings.raiseMultiplier,
            raiseMaxPerDay: settings.raiseMaxPerDay,
          },
        );
        if (res2.skipped) {
          console.log(
            `⏭️ [CAMP CORE] BỎ QUA nâng ngưỡng ${row.name} — chế độ CPL nhưng chưa xác định được số hội thoại Inbox (thiếu tag [N1] hoặc cache inbox chưa sẵn sàng).`,
          );
          continue;
        }
        if (res2.seeded) {
          console.log(
            READ_ONLY
              ? `📌 [CAMP CORE] (chỉ đọc) Đã đặt mốc nền = 0 cho nhóm ${row.name} — lần quét thật sau sẽ nâng theo toàn bộ KQ.`
              : `📌 [CAMP CORE] Mốc nền nhóm ${row.name}: ${row.raiseCount} HT.`,
          );
          continue;
        }
        if (res2.readOnly) {
          // (J) readOnly + nhóm ĐÃ có mốc → giữ nguyên mốc cũ, không nâng.
          continue;
        }
        if (res2.raised) {
          console.log(
            `🚀 [CAMP CORE] Nâng ngưỡng ${row.name}: ${res2.currentMaxSpend}đ -> ${res2.newMaxSpend}đ (+${res2.diff} KQ)`,
          );
          pushLog(
            state,
            "info",
            row.name,
            row.campaignName,
            `Nâng ngưỡng tiêu ${money(res2.currentMaxSpend)} → ${money(res2.newMaxSpend)} (+${res2.diff} KQ)`,
          );
          await notifyTelegram(
            `🚀 <b>NÂNG NGƯỠNG TỰ ĐỘNG</b> 🚀\n- Nhóm: ${esc(row.name)}\n- TK: ${esc(row.accountName)}\n- KQ mới: +${res2.diff} (tổng ${row.raiseCount ?? row.resultCount})\n- Ngưỡng tiêu cũ: ${money(res2.currentMaxSpend)}đ\n- Ngưỡng tiêu MỚI: <b>${money(res2.newMaxSpend)}đ</b>`,
          );
        }
      }

      // ---- 3. (F) TẮT NHÓM VƯỢT NGƯỠNG — 1 nguồn quyết định duy nhất ----
      // (J) readOnly → BỎ QUA bước tắt/bật: lần quét "xem chỉ số" không
      //     được đụng vào trạng thái nhóm quảng cáo trên Facebook.
      let paused = 0;
      let resumed = 0;
      const newlyPaused = [];

      if (!READ_ONLY && monitored.length > 0) {
        // ---- 3.1 Thu thập ứng viên TẮT (chưa quyết định) ----
        // ⚠️ BƯỚC 4: quyết định TẮT/BẬT/NÂNG do SERVER quyết định (Worker).
        //    Client chỉ thu thập số liệu + thực thi (POST status Facebook).
        //    Có fallback cục bộ trong DecisionEngine nếu server lỗi.
        const pauseCandidates = [];
        for (const m of monitored) {
          const row = allRows.find(
            (r) => String(r.adsetId) === String(m.adsetId),
          );
          if (!row || row.error) continue;
          if (row.isPaused) continue;
          if (!row.isCampaignActive) continue;

          const lim = await limitsFor(row.adsetId, settings);
          pauseCandidates.push({ row, lim });
        }

        // ---- 3.2 HỎI SERVER (1 lần cho cả vòng quét) ----
        let pauseDecisions = {};
        let decisionSource = "local";
        if (pauseCandidates.length > 0) {
          const DE = global.DecisionEngine;
          if (DE && typeof DE.decidePause === "function") {
            try {
              const resDec = await DE.decidePause(                pauseCandidates.map((c) => ({
                  id: String(c.row.adsetId),
                  maxSpend: c.lim.maxSpend,
                  maxPrice: c.lim.maxPrice,
                  maxCpm: c.lim.maxCpm,
                  maxCpc: c.lim.maxCpc,
                  spend: c.row.spend,
                  price: c.row.price,
                  cpm: c.row.cpm,
                  cpcNum: c.row.cpcNum,
                  resultCount: c.row.resultCount,
                })),
                settings,
              );
              if (resDec && resDec.ok) {
                pauseDecisions = resDec.decisions || {};
                decisionSource = resDec.source || "local";
              }
            } catch (e) {
              console.warn(
                "[CAMP CORE] Lỗi khi hỏi server quyết định TẮT → dùng luật cục bộ:",
                e?.message || e,
              );
            }
          }
        }
        if (decisionSource === "server") {
          console.log(
            `[CAMP CORE] ☁️ Quyết định TẮT do SERVER quyết định (${pauseCandidates.length} nhóm).`,
          );
        }

        // ---- 3.3 Thực thi quyết định ----
        for (const cand of pauseCandidates) {
          const row = cand.row;
          const lim = cand.lim;

          // Lấy quyết định từ server; nếu server không trả về mục này
          // → tự tính bằng luật cục bộ (đảm bảo KHÔNG bỏ sót nhóm).
          let d = pauseDecisions[String(row.adsetId)];
          if (!d) {
            const DE = global.DecisionEngine;
            if (DE && typeof DE.localPauseDecision === "function") {
              d = DE.localPauseDecision(
                {
                  maxSpend: lim.maxSpend,
                  maxPrice: lim.maxPrice,
                  maxCpm: lim.maxCpm,
                  maxCpc: lim.maxCpc,
                  spend: row.spend,
                  price: row.price,
                  cpm: row.cpm,
                  cpcNum: row.cpcNum,
                  resultCount: row.resultCount,
                },
                settings,
              );
            } else {
              // Không có DecisionEngine (trường hợp cực hiếm) → giữ
              // đúng công thức cũ để không hỏng chức năng.
              const priceBreached =
                row.resultCount === 0 || row.price > lim.maxPrice;
              const spendOk = row.spend > lim.maxSpend;
              const cpmOk = !settings.useCpm || row.cpm > lim.maxCpm;
              const cpcOk = row.cpcNum === 0 || row.cpcNum > lim.maxCpc;
              d = {
                breached:
                  spendOk &&
                  priceBreached &&
                  cpmOk &&
                  (settings.useCpcCombo ? cpcOk : true),
                cpmOk,
                cpcOk,
              };
            }
          }

          const breached = !!d.breached;
          if (!breached) continue;

          const res3 = await setAdsetStatus(token, row.adsetId, "PAUSED");
          if (!res3.success) {
            pushLog(
              state,
              "error",
              row.name,
              row.campaignName,
              `Không tắt được: ${res3?.error?.message || "unknown"}`,
            );
            continue;
          }

          paused++;
          const condCount =
            2 +
            (settings.useCpcCombo ? 1 : 0) +
            (settings.useCpm ? 1 : 0);
          const modeTag = settings.useCpcCombo
            ? `KẾT HỢP CPC (${condCount} điều kiện)`
            : settings.useCpc
              ? "CPC (Click Link)"
              : settings.useCpl
                ? "CPL (Hội thoại Inbox)"
                : "CPR (Quảng cáo)";
          const reason =
            `Tiêu ${money(row.spend)} > ${money(lim.maxSpend)}` +
            ` · Giá ${money(row.price)} > ${money(lim.maxPrice)}` +
            (settings.useCpcCombo
              ? ` · CPC ${money(row.cpcNum)} > ${money(lim.maxCpc)}`
              : "") +
            (settings.useCpm
              ? ` · CPM ${money(Math.floor(row.cpm))} > ${money(lim.maxCpm)}`
              : "");

          newlyPaused.push({
            adsetId: String(row.adsetId),
            accountId: row.accountId,
            accountName: row.accountName,
            name: row.name,
            campaignName: row.campaignName,
            spend: row.spend,
            price: row.price,
            cpm: row.cpm,
            cpcNum: row.cpcNum,
            result: row.resultCount,
            // (H) Lưu thêm số theo kênh Inbox để tính "KQ mới" đúng kênh
            raiseResult:
              row.raiseChannel === CHANNEL_INBOX
                ? num(row.raiseCount, 0)
                : num(row.resultCount, 0),
            resultLabel: row.resultLabel,
            maxSpend: lim.maxSpend,
            maxPrice: lim.maxPrice,
            maxCpm: lim.maxCpm,
            maxCpc: lim.maxCpc,
            reason,
            pausedAt: Date.now(),
            // (F) Dùng ngày HIỆN TẠI — KHÔNG dùng state.dayStamp vì
            //     camp_core_state.dayStamp có thể đã đóng băng từ hôm trước
            //     → bản ghi sẽ mang ngày cũ và bị purge xoá ngay.
            dayStamp: dayKey(),
          });

          pushLog(state, "auto_pause", row.name, row.campaignName, `Tự động tắt — ${reason}`);
          await notifyTelegram(
            `⛔ <b>TỰ ĐỘNG TẮT NHÓM QUẢNG CÁO</b> ⛔\n` +
            `- TK: ${esc(row.accountName || "-")}\n` +
            `- Chiến dịch: ${esc(row.campaignName || "-")}\n` +
            `- Nhóm: ${esc(row.name)}\n` +
              `- Chế độ: ${modeTag}\n` +
              `- Đã tiêu: ${money(row.spend)} đ\n` +
              `- ${row.resultLabel || "Kết quả"}: ${money(row.resultCount)}\n` +
              `- Giá/KQ: ${money(row.price)} đ (ngưỡng ${money(lim.maxPrice)} đ)\n` +
              (settings.useCpcCombo
                ? `- CPC: ${money(row.cpcNum)} đ (ngưỡng ${money(lim.maxCpc)} đ)\n`
                : "") +
              (settings.useCpm
                ? `- CPM: ${money(Math.floor(row.cpm))} đ (ngưỡng ${money(lim.maxCpm)} đ)\n`
                : "") +
              `- Lý do: <b>${reason}</b>`,
          );
        }
      }

      // Ghi danh sách "đã tắt tự động" về nguồn chung (cc_camp_state)
      if (newlyPaused.length > 0) {
        const merged = [...newlyPaused, ...ccState.autoPaused].slice(
          0,
          MAX_AUTO_PAUSED,
        );
        await setCcState({ autoPaused: merged });
      }

      // ---- 4. BẬT LẠI NHÓM ĐÃ TẮT TỰ ĐỘNG ----
      // (J) readOnly → BỎ QUA bước bật lại (không đụng trạng thái FB).
      const ccState2 = await getCcState();
      // ---- 4.1 Thu thập ứng viên BẬT LẠI ----
      // ⚠️ BƯỚC 4: quyết định BẬT LẠI do SERVER quyết định (Worker).
      const resumeList = READ_ONLY ? [] : ccState2.autoPaused;
      const resumeCandidates = [];
      for (const p of resumeList) {
        const row = allRows.find(
          (r) => String(r.adsetId) === String(p.adsetId),
        );
        if (!row || row.error) continue;
        if (!row.isCampaignActive) continue;

        const baseLim = {
          maxSpend: num(p.maxSpend, settings.maxSpend),
          maxPrice: num(p.maxPrice, settings.maxPrice),
          maxCpm: num(p.maxCpm, settings.maxCpm),
          maxCpc: num(p.maxCpc, settings.maxCpc),
        };
        // (H) Số KQ dùng để tính "KQ MỚI" phải theo ĐÚNG kênh số đang dùng.
        //   - Kênh "inbox" → dùng số hội thoại Inbox.
        //   - Kênh "unknown" (chế độ CPL nhưng chưa xác định được số) →
        //     KHÔNG tính KQ mới (newResults = 0) để không nâng ngưỡng oan.
        const resumeChannel = row.raiseChannel || "";
        const useInboxChannel = resumeChannel === CHANNEL_INBOX;
        const unknownChannel = resumeChannel === CHANNEL_UNKNOWN;
        const currentCount = useInboxChannel
          ? num(row.raiseCount, 0)
          : num(row.resultCount, 0);
        // Mốc KQ lúc nhóm bị tắt (lưu theo cùng kênh)
        const prevResult = useInboxChannel
          ? num(p.raiseResult, num(p.result, 0))
          : num(p.result, 0);
        const newResults = unknownChannel
          ? 0
          : Math.max(0, currentCount - prevResult);
        const newPrice =
          !unknownChannel && currentCount > 0
            ? Math.round(row.spend / currentCount)
            : Infinity;

        // Nâng ngưỡng tiêu theo số KQ mới phát sinh lúc đang bị tắt
        const shared = await limitsFor(p.adsetId, settings);

        resumeCandidates.push({
          p,
          row,
          baseLim,
          resumeChannel,
          currentCount,
          newResults,
          newPrice,
          sharedMaxSpend: shared.maxSpend || 0,
        });
      }

      // ---- 4.2 HỎI SERVER (1 lần cho cả vòng quét) ----
      let resumeDecisions = {};
      if (resumeCandidates.length > 0) {
        const DE = global.DecisionEngine;
        if (DE && typeof DE.decideResume === "function") {
          try {
            const resDec = await DE.decideResume(
              resumeCandidates.map((c) => ({
                id: String(c.p.adsetId),
                maxSpend: c.baseLim.maxSpend,
                maxPrice: c.baseLim.maxPrice,
                maxCpc: c.baseLim.maxCpc,
                newResults: c.newResults,
                newPrice:
                  c.newPrice === Infinity ? Number.MAX_SAFE_INTEGER : c.newPrice,
                spend: c.row.spend,
                sharedMaxSpend: c.sharedMaxSpend,
                cpcNum: c.row.cpcNum,
              })),
              settings,
            );
            if (resDec && resDec.ok) {
              resumeDecisions = resDec.decisions || {};
            }
          } catch (e) {
            console.warn(
              "[CAMP CORE] Lỗi khi hỏi server quyết định BẬT LẠI → dùng luật cục bộ:",
              e?.message || e,
            );
          }
        }
      }

      // ---- 4.3 Thực thi quyết định ----
      for (const cand of resumeCandidates) {
        const p = cand.p;
        const row = cand.row;
        const baseLim = cand.baseLim;
        const newResults = cand.newResults;
        const newPrice = cand.newPrice;
        const currentCount = cand.currentCount;
        const resumeChannel = cand.resumeChannel;

        // Quyết định từ server (fallback cục bộ nếu thiếu).
        let d = resumeDecisions[String(p.adsetId)];
        if (!d) {
          const DE = global.DecisionEngine;
          if (DE && typeof DE.localResumeDecision === "function") {
            d = DE.localResumeDecision(
              {
                maxSpend: baseLim.maxSpend,
                maxPrice: baseLim.maxPrice,
                maxCpc: baseLim.maxCpc,
                newResults,
                newPrice:
                  newPrice === Infinity ? Number.MAX_SAFE_INTEGER : newPrice,
                spend: row.spend,
                sharedMaxSpend: cand.sharedMaxSpend,
                cpcNum: row.cpcNum,
              },
              settings,
            );
          } else {
            const newMaxSpendLocal = Math.max(
              baseLim.maxSpend + baseLim.maxPrice * newResults,
              cand.sharedMaxSpend || 0,
            );
            const priceOk = newResults > 0 && newPrice <= baseLim.maxPrice;
            const spendOk = row.spend <= newMaxSpendLocal;
            d = {
              canResume: settings.useCpcCombo
                ? row.cpcNum > 0 && row.cpcNum <= baseLim.maxCpc && priceOk && spendOk
                : priceOk || spendOk,
              newMaxSpend: newMaxSpendLocal,
              priceOk,
              spendOk,
            };
          }
        }

        const canResume = !!d.canResume;
        const newMaxSpend = num(d.newMaxSpend, 0);
        const priceOk = !!d.priceOk;
        if (!canResume) continue;

        const res4 = await setAdsetStatus(token, p.adsetId, "ACTIVE");
        if (!res4.success) continue;

        resumed++;
        // Cập nhật DANH SÁCH CỤC BỘ trước khi ghi — nếu không, khi có nhiều
        // nhóm được bật lại trong cùng 1 lần quét, các lần ghi sau sẽ dùng
        // lại danh sách cũ và đưa nhóm đã bật lại trở lại vào autoPaused.
        ccState2.autoPaused = ccState2.autoPaused.filter(
          (x) => String(x.adsetId) !== String(p.adsetId),
        );
        await setCcState({
          autoPaused: ccState2.autoPaused,
        });

        // Ghi ngưỡng mới vào nguồn cấu hình chung
        const cfg = await getConfigs();
        const cid = String(p.adsetId);
        const old = cfg[cid] || {};
        cfg[cid] = {
          ...old,
          maxSpend: newMaxSpend,
          maxPrice: baseLim.maxPrice,
          maxCpm: baseLim.maxCpm,
          maxCpc: baseLim.maxCpc,
          originalMaxSpend: old.originalMaxSpend || baseLim.maxSpend,
          originalMaxPrice: old.originalMaxPrice || baseLim.maxPrice,
          originalMaxCpm: old.originalMaxCpm || baseLim.maxCpm,
          originalMaxCpc: old.originalMaxCpc || baseLim.maxCpc,
        };
        await setConfigs(cfg);

        // Đồng bộ mốc đếm KQ → lần sau không nâng ngưỡng 2 lần cho KQ này
        // (H) Ghi vào map của ĐÚNG kênh số đang dùng (inbox/messages/click)
        //     `resumeChannel` đã khai báo ở trên.
        if (resumeChannel && resumeChannel !== CHANNEL_UNKNOWN) {
          await setPrevForAdset(cid, currentCount, resumeChannel);
        }

        // (F) Lý do bật lại (KHÔNG dùng CPM — CPM chỉ dùng để TẮT nhóm)
        const resumeReason = priceOk
          ? `có KQ mới (${money(newResults)}) với giá ${money(newPrice)} đ ≤ ngưỡng ${money(baseLim.maxPrice)} đ`
          : `tổng chi tiêu ${money(row.spend)} đ ≤ ngưỡng tiêu ${money(newMaxSpend)} đ`;

        pushLog(
          state,
          "auto_resume",
          p.name,
          p.campaignName,
          `Đã bật lại — ${resumeReason}. Nâng ngưỡng tiêu ${money(baseLim.maxSpend)} → ${money(newMaxSpend)} (+${newResults} KQ).`,
        );
        await notifyTelegram(
          `✅ <b>TỰ ĐỘNG BẬT LẠI NHÓM QUẢNG CÁO</b> ✅\n` +
            `- TK: ${esc(row.accountName || p.accountName || "-")}\n` +
            `- Chiến dịch: ${esc(row.campaignName || p.campaignName || "-")}\n` +
            `- Nhóm: ${esc(row.name || p.name)}\n` +
            `- KQ mới: ${money(newResults)}\n` +
            `- Giá mới: ${money(newPrice)} đ (ngưỡng ${money(baseLim.maxPrice)} đ)\n` +
            `- Lý do bật lại: ${resumeReason}\n` +
            `- Ngưỡng tiêu: ${money(baseLim.maxSpend)} → <b>${money(newMaxSpend)} đ</b>`,
        );
      }

      state.paused = paused;
      state.resumed = resumed;
      state.running = true;
      state.error = "";
      state.scannedAt = Date.now();
      state.nextScanAt = Date.now() + SCAN_INTERVAL_MS;
      state.progress = null; // quét xong → xoá tiến độ
      await setState(state);

      // Báo dashboard biết có dữ liệu mới
      try {
        chrome.runtime.sendMessage({ type: "camp-core-updated" }).catch(() => {});
      } catch (e) {
        /* bỏ qua */
      }

      console.log(
        READ_ONLY
          ? `[CAMP CORE] ✅ Quét xong (CHỈ ĐỌC) trong ${Date.now() - startedAt}ms — ${allRows.length} nhóm · không nâng ngưỡng, không tắt/bật`
          : `[CAMP CORE] ✅ Quét xong trong ${Date.now() - startedAt}ms — ` +
            `${allRows.length} nhóm · tắt ${paused} · bật lại ${resumed}`,
      );
      return { ok: true, rows: allRows.length, paused, resumed, readOnly: READ_ONLY };
    } catch (e) {
      state.error = e?.message || String(e);
      state.nextScanAt = Date.now() + SCAN_INTERVAL_MS;
      state.progress = null; // lỗi → xoá tiến độ
      await setState(state);
      console.error("[CAMP CORE] ❌ Lỗi quét:", e);
      return { ok: false, error: state.error };
    } finally {
      // (A1) Ghi gộp toàn bộ thay đổi xuống storage (1 lần duy nhất).
      try {
        await flushStorageSession();
      } catch (e) {
        /* bỏ qua */
      }
      _scanInFlight = false;
    }
  }

  /* ------------------------------------------------------------------
   * ĐIỀU KHIỂN ALARM (D)
   * ---------------------------------------------------------------- */
  function scheduleAlarm(minutes = SCAN_INTERVAL_MINUTES) {
    try {
      chrome.alarms.create(KEY_ALARM, {
        periodInMinutes: Math.max(1, minutes),
      });
    } catch (e) {
      console.warn("[CAMP CORE] Không tạo được alarm:", e?.message);
    }
  }

  function clearAlarm() {
    try {
      chrome.alarms.clear(KEY_ALARM);
    } catch (e) {
      /* bỏ qua */
    }
  }

  /* ------------------------------------------------------------------
   * API PUBLIC
   * ---------------------------------------------------------------- */
  const api = {
    GRAPH,
    GRAPH_VERSION,
    SCAN_INTERVAL_MS,
    SCAN_INTERVAL_MINUTES,
    KEY_STATE,
    KEY_PREV,
    KEY_CONFIGS,
    KEY_CC_STATE,
    KEY_AUTO_PAUSE,
    KEY_ALARM,
    KEY_DAY,
    KEY_RAISE_LOCK,

    // storage helpers
    storageGet,
    storageSet,

    // tiện ích
    num,
    money,
    esc,
    dayKey,
    normalizeIds,

    // (H) nâng ngưỡng
    raiseThresholdForAdset,
    getPrevMap,
    getPrevMapDay,
    setPrevMap,
    setPrevForAdset,
    migrateLegacyPrevMap,
    getConfigs,
    setConfigs,
    limitsFor,

    // (I) sang ngày mới — reset mốc so sánh + đưa ngưỡng riêng về ngưỡng chung
    rolloverDayIfNeeded,
    resetAllPrevMaps,
    resetConfigsToGlobal,
    // (K) lan ngưỡng chung xuống các nhóm chưa tự đặt ngưỡng riêng
    applyGlobalThresholdsToGroups,
    getDayStamp,

    // (H) kênh số — dùng để tách mốc so sánh theo nguồn số
    CHANNEL_INBOX,
    CHANNEL_MESSAGES,
    CHANNEL_CLICK,
    CHANNEL_UNKNOWN,
    PREV_KEYS,
    PREV_DAY_FIELD,

    // inbox
    countInboxConversationsByTag,
    // (A2) index tag inbox trong RAM
    getInboxTagIndex,
    preloadInboxTagIndex,
    invalidateInboxTagIndex,
    // (A1) phiên gộp storage
    startStorageSession,
    flushStorageSession,

    // (F) state dùng chung
    getState,
    setState,
    getCcState,
    setCcState,
    // tên tài khoản (cache RAM)
    getAccountName,
    // gọi Meta Graph API (có phân trang tự động)
    graphGet,
    // danh sách chiến dịch đang bật (dùng để lọc quét)
    fetchActiveCampaigns,
    getAutoPauseState,
    setAutoPauseState,
    collectMonitored,

    // (D) quét
    runScan,
    scheduleAlarm,
    clearAlarm,

    // hàm nâng ngưỡng đồng bộ cho code cũ (fallback khi chưa có storage)
    syncRaiseThreshold: async (adsetId, effectiveCount, opts) =>
      raiseThresholdForAdset(adsetId, effectiveCount, opts),
  };

  global.CampCore = api;
})(typeof window !== "undefined" ? window : self);
