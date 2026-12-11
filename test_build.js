/* =========================================================================
 * 🧪 TEST BẢN BUILD (dist/_stage) — đảm bảo bản obfuscate vẫn chạy đúng
 * -------------------------------------------------------------------------
 * Sau khi `node build.js`, chạy `node test_build.js` để kiểm tra:
 *   1. Mọi file JS trong dist/_stage parse được (syntax)
 *   2. Các module export đúng tên global (LicenseCore, CampCore, ...)
 *   3. license_core.js vẫn xác minh chữ ký số đúng
 *   4. telegram_config.js vẫn gửi tin qua proxy Worker
 *   5. Không còn secret trong bản build
 * ========================================================================= */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { execFileSync } = require("child_process");
const { TEST_PRIVATE_KEY, TEST_PUBLIC_KEY } = require("./test_keys.js");

const dir = __dirname;
const TEST_OUT = "dist_test";
const STAGE = path.join(dir, TEST_OUT, "_stage");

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

// Luôn build lại bản test với khoá công TEST để kiểm tra chữ ký hoạt động.
// (Bản cũ có thể được build bằng khoá production → chữ ký test sẽ fail.)
console.log("\n▶ Đang build bản test (khoá công TEST)...");
try {
  execFileSync(
    process.execPath,
    [
      path.join(dir, "build.js"),
      "--out=" + TEST_OUT,
      "--public-key=" + TEST_PUBLIC_KEY,
      "--no-zip",
    ],
    { stdio: "inherit" },
  );
} catch (e) {
  console.error("❌ Build bản test thất bại:", e.message);
  process.exit(1);
}

/* -------------------------------------------------------------------------
 * MOCK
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
        const result = new Promise((resolve) => setTimeout(() => resolve(res), 0));
        if (typeof cb === "function") result.then(cb);
        return result;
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

const navigator = {
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  language: "vi-VN",
  platform: "Win32",
  hardwareConcurrency: 8,
  deviceMemory: 8,
};
const screen = { width: 1920, height: 1080, colorDepth: 24 };

/** Fetch giả lập: Worker license server + Worker proxy Telegram */
let telegramSent = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.endsWith("/telegram/send")) {
    const body = JSON.parse(opts.body);
    telegramSent.push(body);
    return new Response(
      JSON.stringify({ ok: true, sent: body.chatIds.length, total: body.chatIds.length }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  if (u.endsWith("/license/ping")) {
    return new Response(JSON.stringify({ ok: true, hasSigning: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ ok: false }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
};

function makeCtx(extra) {
  const ctx = vm.createContext({
    chrome,
    navigator,
    screen,
    console,
    fetch: global.fetch,
    Response,
    Date,
    Math,
    JSON,
    TextEncoder,
    crypto,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    ...(extra || {}),
  });
  ctx.self = ctx;
  ctx.window = ctx;
  ctx.globalThis = ctx;
  return ctx;
}

/* -------------------------------------------------------------------------
 * MAIN
 * ------------------------------------------------------------------------- */
async function main() {
  console.log("\n=== 1. BẢN BUILD TỒN TẠI ===");
  const JS_FILES = [
    "license_core.js",
    "license_gate.js",
    "api_counter.js",
    "telegram_config.js",
    "decision_engine.js",
    "camp_core.js",
    "dashboard.js",
    "api_counter_ui.js",
    "care_camp.js",
    "background.js",
    "popup.js",
    "content_inbox.js",
  ];
  for (const f of JS_FILES) {
    ok(fs.existsSync(path.join(STAGE, f)), "Có file " + f);
  }
  for (const f of ["dashboard.html", "popup.html", "manifest.json", "theme_3d.css"]) {
    ok(fs.existsSync(path.join(STAGE, f)), "Có file " + f);
  }

  console.log("\n=== 2. KHÔNG CÒN FILE NGUY HIỂM TRONG BẢN BUILD ===");
  const FORBIDDEN_FILES = [
    "worker.js",
    "worker_fb_original.js",
    "test_license.js",
    "test_core.js",
    "test_integration.js",
    "test_keys.js",
    "test_e2e_legacy.js",
    "build.js",
    "gen_keys.js",
    "verify_live_key.js",
    "wrangler.toml",
    "README_LICENSE.md",
  ];
  for (const f of FORBIDDEN_FILES) {
    ok(!fs.existsSync(path.join(STAGE, f)), "KHÔNG có " + f);
  }

  console.log("\n=== 3. KHÔNG CÒN SECRET TRONG BẢN BUILD ===");
  const FORBIDDEN_STRINGS = ["8709933422", "AAGz6LiC"];
  const walk = (d, out = []) => {
    if (!fs.existsSync(d)) return out;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(js|html|json|css)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  let secretLeak = [];
  for (const p of walk(STAGE)) {
    const c = fs.readFileSync(p, "utf8");
    for (const s of FORBIDDEN_STRINGS) {
      if (c.includes(s)) secretLeak.push(path.basename(p) + " chứa " + s);
    }
  }
  ok(secretLeak.length === 0, "Không còn bot token admin trong bản build", secretLeak.join(", "));

  console.log("\n=== 4. SYNTAX TẤT CẢ FILE JS ===");
  for (const f of JS_FILES) {
    const p = path.join(STAGE, f);
    if (!fs.existsSync(p)) continue;
    try {
      execFileSync(process.execPath, ["--check", p], { stdio: "pipe" });
      ok(true, "Parse OK: " + f);
    } catch (e) {
      ok(false, "Parse OK: " + f, String(e.stderr || e).slice(0, 200));
    }
  }

  console.log("\n=== 5. MODULE EXPORT ĐÚNG TÊN GLOBAL ===");
  // license_core (đã build với khoá công TEST nên verify được)
  const coreSrc = fs.readFileSync(path.join(STAGE, "license_core.js"), "utf8");
  const coreCtx = makeCtx();
  vm.runInContext(coreSrc, coreCtx);
  const Core = coreCtx.LicenseCore;
  ok(!!Core, "license_core.js export LicenseCore");
  ok(typeof Core?.check === "function", "LicenseCore.check() tồn tại");
  ok(typeof Core?.activate === "function", "LicenseCore.activate() tồn tại");
  ok(typeof Core?.verifySignature === "function", "LicenseCore.verifySignature() tồn tại");
  ok(typeof Core?.getDeviceId === "function", "LicenseCore.getDeviceId() tồn tại");

  // camp_core
  const campCtx = makeCtx();
  const campSrc = fs.readFileSync(path.join(STAGE, "camp_core.js"), "utf8");
  vm.runInContext(campSrc, campCtx);
  ok(!!campCtx.CampCore, "camp_core.js export CampCore");
  ok(typeof campCtx.CampCore?.runScan === "function", "CampCore.runScan() tồn tại");
  ok(typeof campCtx.CampCore?.getConfigs === "function", "CampCore.getConfigs() tồn tại");

  // telegram_config
  const tgCtx = makeCtx();
  const tgSrc = fs.readFileSync(path.join(STAGE, "telegram_config.js"), "utf8");
  vm.runInContext(tgSrc, tgCtx);
  ok(!!tgCtx.TelegramConfig, "telegram_config.js export TelegramConfig");
  ok(typeof tgCtx.TelegramConfig?.sendMessage === "function", "TelegramConfig.sendMessage() tồn tại");
  ok(
    tgCtx.TelegramConfig?.DEFAULT_BOT_TOKEN === undefined,
    "KHÔNG còn DEFAULT_BOT_TOKEN trong bản build",
  );

  console.log("\n=== 6. LICENSE CORE VẪN XÁC MINH CHỮ KÝ ĐÚNG ===");
  const d1 = await Core.getDeviceId();
  ok(/^[0-9A-F]{32}$/.test(d1), "Device ID vẫn đúng định dạng", d1);

  // Ký payload bằng khoá TEST rồi verify
  const priv = await crypto.subtle.importKey(
    "pkcs8",
    Buffer.from(TEST_PRIVATE_KEY, "base64"),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const payload = JSON.stringify({
    key: "TL_TEST-TEST-TEST-TEST",
    deviceId: d1,
    plan: "30d",
    expiresAt: Date.now() + 30 * 86400000,
    status: "active",
    maxDevices: 1,
    issuedAt: Date.now(),
    nonce: "n-1",
  });
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    priv,
    new TextEncoder().encode(payload),
  );
  const sigB64 = Buffer.from(new Uint8Array(sig)).toString("base64");
  const v = await Core.verifySignature(payload, sigB64);
  ok(v.ok === true, "Xác minh chữ ký hợp lệ vẫn OK", v.reason);

  const v2 = await Core.verifySignature(payload + "x", sigB64);
  ok(v2.ok === false, "Chữ ký sai bị từ chối", v2.reason);

  console.log("\n=== 7. TELEGRAM GỬI QUA PROXY WORKER ===");
  await tgCtx.TelegramConfig.saveConfig("", "123456");
  const sendRes = await tgCtx.TelegramConfig.sendMessage("xin chào");
  ok(sendRes.ok === true, "sendMessage qua proxy thành công", sendRes.error);
  ok(
    telegramSent.length === 1 &&
      telegramSent[0].chatIds[0] === "123456",
    "Gửi đúng chat ID qua proxy (không gọi api.telegram.org)",
    JSON.stringify(telegramSent),
  );

  console.log("\n=== 8. HTML THAM CHIẾU ĐÚNG FILE ===");
  const dashHtml = fs.readFileSync(path.join(STAGE, "dashboard.html"), "utf8");
  const needed = [
    "license_core.js",
    "license_gate.js",
    "api_counter.js",
    "telegram_config.js",
    "decision_engine.js",
    "camp_core.js",
    "dashboard.js",
    "api_counter_ui.js",
    "care_camp.js",
    "theme_3d.css",
  ];
  for (const n of needed) {
    ok(dashHtml.includes(n), "dashboard.html tham chiếu " + n);
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.join(STAGE, "manifest.json"), "utf8"),
  );
  ok(
    manifest.background?.service_worker === "background.js",
    "manifest trỏ đúng background.js",
  );
  ok(
    manifest.content_scripts?.[0]?.js?.includes("content_inbox.js"),
    "manifest trỏ đúng content_inbox.js",
  );

  console.log("\n=== 9. SHARED SERVICE WORKER SCOPE ===");
  const listeners = {};
  const event = (name) => ({ addListener(fn) { (listeners[name] ||= []).push(fn); } });
  const opened = [];
  const workerChrome = {
    ...chrome,
    storage: { ...chrome.storage, onChanged: event("storage") },
    action: { onClicked: event("click") },
    tabs: { create(opts) { opened.push(opts.url); } },
    runtime: {
      ...chrome.runtime,
      onInstalled: event("installed"),
      onStartup: event("startup"),
      onMessage: event("message"),
    },
    alarms: { onAlarm: event("alarm"), create() {}, clear() {} },
  };
  const workerCtx = makeCtx({ chrome: workerChrome });
  delete workerCtx.window;
  const importErrors = [];
  workerCtx.importScripts = (...files) => {
    for (const file of files) {
      try {
        vm.runInContext(fs.readFileSync(path.join(STAGE, file), "utf8"), workerCtx,
          { filename: file, timeout: 3000 });
      } catch (error) {
        importErrors.push(file + ": " + error.message);
        throw error;
      }
    }
  };
  try {
    vm.runInContext(fs.readFileSync(path.join(STAGE, "background.js"), "utf8"),
      workerCtx, { filename: "background.js", timeout: 5000 });
    ok(importErrors.length === 0, "Worker imports all dependencies", importErrors.join("; "));
    ok(!!workerCtx.LicenseCore && !!workerCtx.CampCore && !!workerCtx.DecisionEngine,
      "Worker exports survive shared scope");
    for (const click of listeners.click || []) click();
    ok(opened.includes("dashboard.html"), "Extension icon opens dashboard");
    ok((await workerCtx.LicenseCore.check()).allowed === false,
      "License gate still blocks an inactive worker");
    const decision = workerCtx.DecisionEngine.localPauseDecision(
      { spend: 20000, resultCount: 0 }, {});
    ok(decision.breached === true, "Decision decoder survives subsequent imports");
    ok(workerCtx.CampCore.normalizeIds("123,456").join(",") === "act_123,act_456",
      "CampCore decoder survives subsequent imports");
  } catch (error) {
    ok(false, "Shared worker starts and handles icon click", error.stack);
  }

  console.log("\n=========================================");
  console.log("KET QUA: " + pass + " PASS / " + fail + " FAIL");
  console.log("=========================================\n");

  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("\n❌ LỖI:", e);
  process.exit(1);
});
