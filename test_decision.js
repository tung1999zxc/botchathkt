/* =========================================================================
 * 🧪 TEST DECISION ENGINE — client fallback phải KHỚP server
 * -------------------------------------------------------------------------
 * Mục tiêu: chứng minh rằng công thức cục bộ trong decision_engine.js
 * (fallback khi Worker lỗi) cho ra KẾT QUẢ GIỐNG HỆT công thức trên
 * Worker (/api/decide). Nếu lệch → client sẽ hành xử khác server.
 * ========================================================================= */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");

const dir = __dirname;

let pass = 0,
  fail = 0;
function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log("  PASS  " + label);
  } else {
    fail++;
    console.log("  FAIL  " + label + (extra ? " -> " + extra : ""));
  }
}

/* -------------------------------------------------------------------------
 * MOCK CHROME + FETCH
 * ------------------------------------------------------------------------- */
const store = {};
const chrome = {
  storage: {
    local: {
      get(keys, cb) {
        const res = {};
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list)
          if (store[k] !== undefined) res[k] = store[k];
        setTimeout(() => cb(res), 0);
      },
      set(obj, cb) {
        Object.assign(store, obj);
        if (cb) setTimeout(cb, 0);
      },
      remove(keys, cb) {
        (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]);
        if (cb) setTimeout(cb, 0);
      },
    },
  },
  runtime: { getManifest: () => ({ version: "10.0" }) },
};

/* -------------------------------------------------------------------------
 * NẠP WORKER (để lấy /api/decide)
 * ------------------------------------------------------------------------- */
const kvStore = new Map();
const KV = {
  async get(k, opts) {
    if (!kvStore.has(k)) return null;
    const v = kvStore.get(k);
    if (opts && opts.type === "json") {
      try {
        return JSON.parse(v);
      } catch (e) {
        return null;
      }
    }
    return v;
  },
  async put(k, v) {
    kvStore.set(k, v);
  },
  async delete(k) {
    kvStore.delete(k);
  },
  async list({ cursor } = {}) {
    return { keys: Array.from(kvStore.keys()).map((name) => ({ name })), list_complete: true, cursor: "" };
  },
};

const env = {
  LICENSE_KV: KV,
  ADMIN_PASSWORD: "test-admin-pass",
  FB_APP_ID: "123456",
  FB_APP_SECRET: "secret",
  REDIRECT_URI: "https://example.workers.dev/callback",
};

const BASE = "https://example.workers.dev";
let worker;

async function loadWorker() {
  const tmp = path.join(dir, "_worker_dec.mjs");
  fs.writeFileSync(tmp, fs.readFileSync(path.join(dir, "worker.js"), "utf8"), "utf8");
  const mod = await import(pathToFileURL(tmp).href + "?t=" + Date.now());
  return mod.default;
}

/* -------------------------------------------------------------------------
 * NẠP decision_engine.js (client) — 2 bản: server OK / server LỖI
 * ------------------------------------------------------------------------- */
const deSrc = fs.readFileSync(path.join(dir, "decision_engine.js"), "utf8");

function makeCtx(fetchImpl) {
  const ctx = vm.createContext({
    chrome,
    console,
    fetch: fetchImpl,
    Response,
    Request,
    Headers,
    URL,
    Date,
    Math,
    JSON,
    TextEncoder,
    crypto,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  ctx.self = ctx;
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(deSrc, ctx);
  return ctx;
}

/* -------------------------------------------------------------------------
 * BỘ TEST CASE — sinh nhiều tổ hợp ngẫu nhiên có hệ thống
 * ------------------------------------------------------------------------- */
function makeCases() {
  const cases = [];
  const settingsVariants = [
    { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800 },
    { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800, useCpm: true },
    { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800, useCpcCombo: true },
    { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800, useCpm: true, useCpcCombo: true },
  ];
  const vals = [0, 100, 800, 801, 5000, 12000, 12001, 40000, 40001, 99999];
  let i = 0;
  for (const s of settingsVariants) {
    for (const spend of vals) {
      for (const price of vals) {
        for (const resultCount of [0, 1, 5]) {
          const cpm = [0, 1000, 40000, 50000][i % 4];
          const cpcNum = [0, 100, 800, 5000][i % 4];
          cases.push({
            id: "C" + i++,
            settings: s,
            pause: {
              id: "X",
              maxSpend: s.maxSpend,
              maxPrice: s.maxPrice,
              maxCpm: s.maxCpm,
              maxCpc: s.maxCpc,
              spend,
              price,
              cpm,
              cpcNum,
              resultCount,
            },
            resume: {
              id: "X",
              maxSpend: s.maxSpend,
              maxPrice: s.maxPrice,
              maxCpc: s.maxCpc,
              newResults: i % 7,
              newPrice: [0, 5000, 12000, 20000][i % 4],
              spend,
              sharedMaxSpend: [0, 5000, 60000][i % 3],
              cpcNum,
            },
          });
        }
      }
    }
  }
  return cases;
}

async function main() {
  worker = await loadWorker();

  // ---- Client với server OK ----
  const serverFetch = async (url, opts) => {
    const u = String(url);
    if (u.endsWith("/api/decide")) {
      const res = await worker.fetch(new Request(u, opts), env, {});
      const body = await res.text();
      return new Response(body, {
        status: res.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: false }), { status: 400 });
  };
  const ctxServer = makeCtx(serverFetch);
  const DE = ctxServer.DecisionEngine;

  ok(!!DE, "decision_engine.js export DecisionEngine");
  ok(typeof DE.decidePause === "function", "decidePause() tồn tại");
  ok(typeof DE.decideResume === "function", "decideResume() tồn tại");
  ok(typeof DE.decideRaise === "function", "decideRaise() tồn tại");
  ok(typeof DE.localPauseDecision === "function", "localPauseDecision() tồn tại");

  // ---- Client với server LỖI (fallback cục bộ) ----
  const deadFetch = async () => {
    throw new Error("network down");
  };
  const ctxDead = makeCtx(deadFetch);
  const DED = ctxDead.DecisionEngine;

  console.log("\n=== 1. SERVER QUYET DINH KHONG LOI ===");
  const cases = makeCases();
  let mismatchPause = 0;
  let mismatchResume = 0;
  let firstMismatch = "";
  let fallbackUsed = 0;

  for (const c of cases) {
    const sR = await DE.decidePause([c.pause], c.settings);
    const sL = await DED.decidePause([c.pause], c.settings);
    if (sL.source !== "local" || sR.source !== "server") fallbackUsed++;

    const a = sR.decisions["X"];
    const b = sL.decisions["X"];
    if (!a || !b || a.breached !== b.breached) {
      mismatchPause++;
      if (!firstMismatch) {
        firstMismatch =
          "pause id=" + c.id +
          " server=" + JSON.stringify(a) +
          " local=" + JSON.stringify(b) +
          " input=" + JSON.stringify(c.pause);
      }
    }

    const rR = await DE.decideResume([c.resume], c.settings);
    const rL = await DED.decideResume([c.resume], c.settings);
    const ra = rR.decisions["X"];
    const rb = rL.decisions["X"];
    if (!ra || !rb || ra.canResume !== rb.canResume || ra.newMaxSpend !== rb.newMaxSpend) {
      mismatchResume++;
      if (!firstMismatch) {
        firstMismatch =
          "resume id=" + c.id +
          " server=" + JSON.stringify(ra) +
          " local=" + JSON.stringify(rb) +
          " input=" + JSON.stringify(c.resume);
      }
    }
  }

  ok(
    mismatchPause === 0,
    "Fallback TẮT khớp server cho " + cases.length + " trường hợp",
    firstMismatch,
  );
  ok(
    mismatchResume === 0,
    "Fallback BẬT LẠI khớp server cho " + cases.length + " trường hợp",
    firstMismatch,
  );
  ok(
    fallbackUsed === 0,
    "Không rơi vào fallback khi server bình thường",
    "fallbackUsed=" + fallbackUsed,
  );

  console.log("\n=== 2. SERVER CHET -> FALLBACK CUC BO DUNG ===");
  const deadRes = await DED.decidePause(
    [
      {
        id: "Z",
        maxSpend: 10000,
        maxPrice: 12000,
        maxCpm: 40000,
        maxCpc: 800,
        spend: 20000,
        price: 15000,
        cpm: 1000,
        cpcNum: 0,
        resultCount: 1,
      },
    ],
    { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800 },
  );
  ok(deadRes.source === "local", "Server chết -> dùng nguon 'local'", deadRes.source);
  ok(deadRes.ok === true, "Server chết -> vẫn trả quyết định (không lỗi)", JSON.stringify(deadRes));
  ok(
    deadRes.decisions.Z.breached === true,
    "Server chết -> vẫn quyết định TẮT đúng (tiền + giá vượt)",
    JSON.stringify(deadRes.decisions.Z),
  );

  console.log("\n=== 3. SERVER QUYET DINH CHO KET QUA KHAC (SERVER LA CHUAN) ===");
  // Giả lập server trả quyết định KHÁC với luật cục bộ → client phải
  // dùng kết quả của server (đây là ý nghĩa của "server là chuẩn").
  const overrideFetch = async (url) => {
    if (String(url).endsWith("/api/decide")) {
      return new Response(
        JSON.stringify({
          ok: true,
          source: "server",
          settings: {},
          pause: { X: { breached: false } },
          resume: {},
          raise: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: false }), { status: 400 });
  };
  const ctxOv = makeCtx(overrideFetch);
  const ovRes = await ctxOv.DecisionEngine.decidePause(
    [
      {
        id: "X",
        maxSpend: 10000,
        maxPrice: 12000,
        maxCpm: 40000,
        maxCpc: 800,
        spend: 20000,
        price: 15000,
        cpm: 1000,
        cpcNum: 0,
        resultCount: 1,
      },
    ],
    { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800 },
  );
  ok(
    ovRes.decisions.X.breached === false,
    "Server quyết định KHÔNG tắt -> client tuân theo server (dù luật cục bộ là tắt)",
    JSON.stringify(ovRes),
  );

  console.log("\n=== 4. NANG NGUONG: CLIENT KHOP SERVER ===");
  const raiseCases = [
    { currentMaxSpend: 0, currentMaxPrice: 1000, diff: 0 },
    { currentMaxSpend: 5000, currentMaxPrice: 1000, diff: 3 },
    { currentMaxSpend: 10000, currentMaxPrice: 12000, diff: 1 },
    { currentMaxSpend: 999999, currentMaxPrice: 500, diff: 10 },
  ];
  let raiseMismatch = "";
  for (const rc of raiseCases) {
    const rR = await DE.decideRaise([{ id: "R", ...rc }], {});
    const rL = await DED.decideRaise([{ id: "R", ...rc }], {});
    if (rR.decisions.R.newMaxSpend !== rL.decisions.R.newMaxSpend) {
      raiseMismatch = JSON.stringify(rc) + " " + rR.decisions.R.newMaxSpend + " vs " + rL.decisions.R.newMaxSpend;
    }
  }
  ok(raiseMismatch === "", "Fallback nâng ngưỡng khớp server", raiseMismatch);

  console.log("\n=========================================");
  console.log("KET QUA: " + pass + " PASS / " + fail + " FAIL");
  console.log("=========================================\n");

  try {
    fs.unlinkSync(path.join(dir, "_worker_dec.mjs"));
  } catch (e) {}

  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("LOI TEST:", e);
  process.exit(1);
});
