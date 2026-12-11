/* =========================================================================
 * 🔨 BUILD SCRIPT — Đóng gói extension thành bản "phát tán cho nhân viên"
 * -------------------------------------------------------------------------
 * MỤC TIÊU
 *   1. Copy các file CẦN THIẾT (KHÔNG copy worker.js, test_*.js, source map...)
 *   2. Minify (terser) + Obfuscate (javascript-obfuscator) các file JS
 *   3. Chèn WATERMARK riêng cho từng người dùng (nếu có) — dùng để truy
 *      vết khi file bị lậu ra ngoài.
 *   4. Xuất ra dist/ + đóng gói thành .zip để gửi.
 *
 * CÁCH DÙNG
 *   node build.js                 -> build thường (không watermark)
 *   node build.js --user=ten     -> build có watermark cho người "ten"
 *   node build.js --user=ten --no-obfuscate  -> bỏ obfuscate (dễ debug)
 *
 * ⚠️ QUAN TRỌNG: KHÔNG BAO GIỜ gửi thư mục gốc cho nhân viên.
 *    Chỉ gửi file .zip sinh ra từ dist/.
 * ========================================================================= */
"use strict";

const fs = require("fs");
const path = require("path");
const { minify } = require("terser");
const JavaScriptObfuscator = require("javascript-obfuscator");

const ROOT = __dirname;

/* -------------------------------------------------------------------------
 * THAM SỐ CLI
 * ------------------------------------------------------------------------- */
const args = process.argv.slice(2);
const argOf = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : "";
};
const USER_TAG = argOf("user").trim();
const NO_OBFUSCATE = args.includes("--no-obfuscate");
const NO_MINIFY = args.includes("--no-minify");
const MAKE_ZIP = !args.includes("--no-zip");
// Ghi đè khoá công xác minh chữ ký TRƯỚC khi obfuscate.
// Dùng khi admin đổi cặp khoá, hoặc khi test (dùng khoá test).
const OVERRIDE_PUBKEY = argOf("public-key").trim();
// Thư mục output (mặc định dist/) — test dùng thư mục riêng
const OUT_DIR = argOf("out").trim();

const DIST = path.join(ROOT, OUT_DIR || "dist");
const STAGE = path.join(DIST, "_stage");

/* -------------------------------------------------------------------------
 * DANH SÁCH FILE ĐƯỢC PHÁT TÁN
 * -------------------------------------------------------------------------
 * CHỈ những file này được đưa vào bản phát tán. Mọi thứ khác (worker.js,
 * test_*.js, script build, README nội bộ) KHÔNG được copy.
 * ------------------------------------------------------------------------- */
const FILES = {
  js: [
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
  ],
  html: ["dashboard.html", "popup.html"],
  css: ["theme_3d.css", "theme_3d_popup.css"],
  img: ["icon16.png", "icon48.png", "icon128.png"],
  json: ["manifest.json"],
};

/* -------------------------------------------------------------------------
 * TÊN GLOBAL PHẢI GIỮ NGUYÊN (module khác gọi vào)
 * -------------------------------------------------------------------------
 * javascript-obfuscator sẽ đổi tên mọi thứ. Nhưng các file khác gọi
 * window.LicenseCore / window.CampCore / window.TelegramConfig ... nên
 * PHẢI giữ đúng tên này, nếu không extension sẽ vỡ.
 * ------------------------------------------------------------------------- */
const RESERVED_NAMES = [
  "LicenseCore",
  "LicenseGate",
  "CampCore",
  "TelegramConfig",
  "DecisionEngine",
  "__apiCounter",
  "__apiCounterUi",
  "__API_COUNTER_INSTALLED__",
  // các hàm window.* mà care_camp.js / dashboard.js gọi chéo
  "setBtnLabel",
  "updateTokenChip",
  "showGlobalLoading",
  "hideGlobalLoading",
  "getHieuQuaCount",
  "countInboxConversationsByTag",
  "checkAndRaiseThresholdForTag",
  "fetchAccountCampaigns",
  "getModeFlags",
  "getGlobalMaxCpc",
  "persistLocalConfigs",
  "raiseThresholdForAdset",
  "saveLocalConfig",
  "resetLocalConfig",
  "renderCampaignTable",
  "toggleCampaign",
  "sendTelegramAlert",
  "renderScanFromCache",
  "updateCampaignSelectionUI",
  "renderCampaignStatusTable",
  "autoPauseConfig",
  "careCampRefreshThresholds",
  "localConfigs",
  "prevHieuQua",
  "prevHieuQuaByChannel",
  "lastRaiseResult",
  "apInboxPollInterval",
  "_lastMouseActivity",
];

/* -------------------------------------------------------------------------
 * TIỆN ÍCH
 * ------------------------------------------------------------------------- */
function rmrf(dir) {
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function kb(n) {
  return (n / 1024).toFixed(1) + " KB";
}

/* -------------------------------------------------------------------------
 * WATERMARK — truy vết file bị lậu
 * -------------------------------------------------------------------------
 * Mỗi người dùng nhận 1 mã riêng. Mã được:
 *   - nhúng vào 1 biến "vô hại" trong 1 file JS
 *   - chia nhỏ + base64 để khó tìm
 * Khi phát hiện file lậu, đọc mã này là biết do ai.
 * ------------------------------------------------------------------------- */
function buildWatermark(userTag) {
  if (!userTag) return null;
  // hash ngắn + kiểm tra chữ hợp lệ
  const safe = userTag.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  if (!safe) return null;
  const b64 = Buffer.from("WM:" + safe, "utf8").toString("base64");
  // chia thành 3 đoạn để khó grep
  const cut = Math.ceil(b64.length / 3);
  const parts = [
    b64.slice(0, cut),
    b64.slice(cut, cut * 2),
    b64.slice(cut * 2),
  ];
  return { user: safe, b64, parts };
}

/** Chèn watermark vào mã đã build. */
function injectWatermark(code, wm) {
  if (!wm) return code;
  const [p1, p2, p3] = wm.parts;
  // Dạng "vô hại": biến const không dùng, đặt trong IIFE riêng
  const stamp =
    `\n/* build ${wm.user} */\n` +
    `(function(){try{var _w=${JSON.stringify(p1)}+${JSON.stringify(p2)}+${JSON.stringify(p3)};` +
    `if(typeof window!=="undefined"){window.__BUILD_STAMP__=String.fromCharCode.apply(null,[].concat(_w.split("").map(function(c){return c.charCodeAt(0);})));}` +
    `}catch(e){}})();\n`;
  return code + stamp;
}

/* -------------------------------------------------------------------------
 * BUILD 1 FILE JS
 * ------------------------------------------------------------------------- */
async function buildJsFile(name, wm) {
  const srcPath = path.join(ROOT, name);
  const destPath = path.join(STAGE, name);
  let code = fs.readFileSync(srcPath, "utf8");

  // 0) Ghi đè khoá công (trước khi obfuscate để còn tìm được chuỗi)
  if (OVERRIDE_PUBKEY && name === "license_core.js") {
    const re =
      /const LICENSE_PUBLIC_KEY_B64\s*=\s*"[^"]*";/;
    if (re.test(code)) {
      code = code.replace(
        re,
        `const LICENSE_PUBLIC_KEY_B64 =\n    "${OVERRIDE_PUBKEY}";`,
      );
    } else {
      console.warn(
        `  ⚠️ Không tìm thấy LICENSE_PUBLIC_KEY_B64 trong ${name} → không ghi đè.`,
      );
    }
  }

  // 1) Minify
  if (!NO_MINIFY) {
    const res = await minify(code, {
      compress: {
        passes: 2,
        // Giữ tên hàm để dễ debug khi có lỗi
        keep_fnames: false,
        keep_infinity: true,
      },
      mangle: {
        reserved: RESERVED_NAMES,
        keep_fnames: false,
      },
      format: {
        comments: false,
      },
      sourceMap: false,
    });
    if (res.error) {
      console.error(`  ❌ ${name}: minify lỗi ->`, res.error);
      throw res.error;
    }
    code = res.code;
  }

  // 2) Obfuscate
  if (!NO_OBFUSCATE) {
    try {
      code = JavaScriptObfuscator.obfuscate(code, {
        compact: true,
        target: "browser",
        // ⚠️ Giữ tên global để các module khác gọi được
        reservedNames: RESERVED_NAMES,
        renameGlobals: false,
        stringArray: true,
        stringArrayEncoding: ["base64"],
        stringArrayThreshold: 0.75,
        identifierNamesGenerator: "mangled",
        // Classic scripts share a global scope in MV3 pages and importScripts.
        // Give generated decoder/helpers a unique namespace per file.
        identifiersPrefix: "amp_" + path.basename(name, ".js") + "_",
        transformObjectKeys: false,
        numbersToExpressions: false,
        simplify: true,
        // ⚠️ BỎ controlFlowFlattening + deadCodeInjection:
        //    rất nặng và dễ làm chậm/vỡ các file >100KB (dashboard.js).
        controlFlowFlattening: false,
        deadCodeInjection: false,
        debugProtection: false,
        disableConsoleOutput: false,
        selfDefending: false,
      }).getObfuscatedCode();
    } catch (e) {
      console.error(`  ⚠️ ${name}: obfuscate lỗi -> dùng bản minify.`, e.message);
    }
  }

  // 3) Watermark (chỉ 1 file, để không lộ dấu vết quá nhiều)
  if (wm && name === "license_core.js") {
    code = injectWatermark(code, wm);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, code, "utf8");

  const rawSize = fs.statSync(srcPath).size;
  const outSize = fs.statSync(destPath).size;
  return { raw: rawSize, out: outSize };
}

/* -------------------------------------------------------------------------
 * BUILD 1 FILE HTML
 * -------------------------------------------------------------------------
 * Minify HTML nhẹ (bỏ comment + thu gọn khoảng trắng thừa).
 * KHÔNG đụng vào nội dung script/style inline để không làm hỏng.
 * ------------------------------------------------------------------------- */
function buildHtmlFile(name) {
  const srcPath = path.join(ROOT, name);
  const destPath = path.join(STAGE, name);
  let html = fs.readFileSync(srcPath, "utf8");

  // Bỏ comment HTML (không đụng comment trong <script>/<style>)
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  // Thu gọn khoảng trắng nhiều dòng
  html = html.replace(/\n\s*\n+/g, "\n");
  html = html.replace(/[ \t]{2,}/g, " ");

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, html, "utf8");

  const rawSize = fs.statSync(srcPath).size;
  const outSize = fs.statSync(destPath).size;
  return { raw: rawSize, out: outSize };
}

/* -------------------------------------------------------------------------
 * BUILD 1 FILE CSS
 * ------------------------------------------------------------------------- */
function buildCssFile(name) {
  const srcPath = path.join(ROOT, name);
  const destPath = path.join(STAGE, name);
  let css = fs.readFileSync(srcPath, "utf8");
  css = css.replace(/\/\*[\s\S]*?\*\//g, "");
  css = css.replace(/\s*([{}:;,>])\s*/g, "$1");
  css = css.replace(/;}/g, "}");
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, css, "utf8");
  const rawSize = fs.statSync(srcPath).size;
  const outSize = fs.statSync(destPath).size;
  return { raw: rawSize, out: outSize };
}

/* -------------------------------------------------------------------------
 * ĐÓNG GÓI ZIP
 * ------------------------------------------------------------------------- */
function zipStage(outName) {
  // Dùng PowerShell Compress-Archive (Windows sẵn có, không cần thêm dep)
  const { spawnSync } = require("child_process");
  const zipPath = path.join(DIST, outName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${STAGE}\\*' -DestinationPath '${zipPath}' -Force`,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    console.error("  ❌ Đóng gói ZIP thất bại:", r.stderr || r.stdout);
    return null;
  }
  return zipPath;
}

/* -------------------------------------------------------------------------
 * MAIN
 * ------------------------------------------------------------------------- */
async function main() {
  console.log("\n" + "=".repeat(62));
  console.log("  🔨 BUILD EXTENSION — BẢN PHÁT TÁN");
  console.log("=".repeat(62));
  console.log(`  Người dùng (watermark): ${USER_TAG || "(không — build chung)"}`);
  console.log(`  Obfuscate: ${NO_OBFUSCATE ? "TẮT" : "BẬT"}`);
  console.log(`  Minify:    ${NO_MINIFY ? "TẮT" : "BẬT"}`);
  console.log("-".repeat(62));

  rmrf(STAGE);
  fs.mkdirSync(STAGE, { recursive: true });

  const wm = buildWatermark(USER_TAG);

  const report = [];

  // ---- JS ----
  for (const name of FILES.js) {
    const srcPath = path.join(ROOT, name);
    if (!fs.existsSync(srcPath)) {
      console.log(`  ⚠️ BỎ QUA (không tồn tại): ${name}`);
      continue;
    }
    process.stdout.write(`  → ${name.padEnd(24)}`);
    const r = await buildJsFile(name, wm);
    console.log(`${kb(r.raw)} → ${kb(r.out)}  (${Math.round((1 - r.out / r.raw) * 100)}% nhỏ hơn)`);
    report.push({ file: name, ...r });
  }

  // ---- HTML ----
  for (const name of FILES.html) {
    const srcPath = path.join(ROOT, name);
    if (!fs.existsSync(srcPath)) continue;
    process.stdout.write(`  → ${name.padEnd(24)}`);
    const r = buildHtmlFile(name);
    console.log(`${kb(r.raw)} → ${kb(r.out)}`);
    report.push({ file: name, ...r });
  }

  // ---- CSS ----
  for (const name of FILES.css) {
    const srcPath = path.join(ROOT, name);
    if (!fs.existsSync(srcPath)) continue;
    process.stdout.write(`  → ${name.padEnd(24)}`);
    const r = buildCssFile(name);
    console.log(`${kb(r.raw)} → ${kb(r.out)}`);
    report.push({ file: name, ...r });
  }

  // ---- ẢNH + JSON (copy nguyên vẹn) ----
  for (const name of [...FILES.img, ...FILES.json]) {
    const srcPath = path.join(ROOT, name);
    if (!fs.existsSync(srcPath)) continue;
    process.stdout.write(`  → ${name.padEnd(24)}`);
    copyFile(srcPath, path.join(STAGE, name));
    const sz = fs.statSync(srcPath).size;
    console.log(`${kb(sz)} (copy)`);
    report.push({ file: name, raw: sz, out: sz });
  }

  console.log("-".repeat(62));

  // ---- Kiểm tra an toàn: KHÔNG được còn secret trong bản build ----
  // ⚠️ Chỉ kiểm tra GIÁ TRỊ secret thật (token, app secret, khoá bí mật),
  //    KHÔNG kiểm tra TÊN biến như "LICENSE_PRIVATE_KEY" — tên này xuất hiện
  //    hợp lệ trong thông báo lỗi hướng dẫn admin và gây cảnh báo giả.
  //    Khoá công khai (public key) vốn KHÔNG phải secret → không kiểm tra.
  const FORBIDDEN = ["8709933422", "AAGz6LiC", "FB_APP_SECRET_VALUE"];
  const FORBIDDEN_PATTERNS = [
    // Giá trị khoá riêng dạng PEM nếu ai đó dán thẳng vào code
    /-----BEGIN (EC |RSA |)PRIVATE KEY-----/,
  ];
  let leaked = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|html|json|css)$/.test(e.name)) {
        const content = fs.readFileSync(p, "utf8");
        for (const f of FORBIDDEN) {
          if (content.includes(f)) leaked.push(`${e.name} chứa "${f}"`);
        }
        for (const re of FORBIDDEN_PATTERNS) {
          if (re.test(content)) leaked.push(`${e.name} chứa khoá riêng (${re})`);
        }
      }
    }
  };
  walk(STAGE);
  if (leaked.length) {
    console.log("  🚨 CẢNH BÁO: bản build còn chứa chuỗi nhạy cảm:");
    for (const l of leaked) console.log("      - " + l);
  } else {
    console.log("  ✅ Kiểm tra secret: sạch (không còn token/khoá trong bản build).");
  }

  // ---- ZIP ----
  let zipPath = null;
  if (MAKE_ZIP) {
    const stamp = USER_TAG ? `-${USER_TAG}` : "";
    const zipName = `ads-manager-pro-tl${stamp}.zip`;
    zipPath = zipStage(zipName);
    if (zipPath) {
      console.log(`  📦 Đã đóng gói: ${path.basename(zipPath)} (${kb(fs.statSync(zipPath).size)})`);
    }
  }

  console.log("=".repeat(62));
  console.log(`  ✅ Hoàn tất. Thư mục bản build: ${path.relative(ROOT, STAGE)}`);
  if (zipPath) {
    console.log(`  📤 FILE ĐỂ GỬI CHO NHÂN VIÊN: ${path.basename(zipPath)}`);
  }
  console.log("  ⚠️  KHÔNG gửi thư mục gốc / file .js trong repo.");
  console.log("=".repeat(62) + "\n");
}

main().catch((e) => {
  console.error("\n❌ BUILD LỖI:", e);
  process.exit(1);
});
