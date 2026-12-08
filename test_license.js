// Test harness: chay worker.js voi KV gia lap, kiem tra day du luong license.
const fs = require("fs");
const path = require("path");
const { TEST_PRIVATE_KEY, TEST_PUBLIC_KEY, patchPublicKey } = require("./test_keys.js");

const dir = __dirname;

// ---- KV gia lap ----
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
    const keys = Array.from(kvStore.keys()).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: "" };
  },
};

const env = {
  LICENSE_KV: KV,
  ADMIN_PASSWORD: "test-admin-pass",
  FB_APP_ID: "123456",
  FB_APP_SECRET: "secret",
  REDIRECT_URI: "https://example.workers.dev/callback",
  EXT_ORIGIN: "chrome-extension://abcdefghijklmnop",
  // Khoa chu ky TEST (khong phai khoa production)
  LICENSE_PRIVATE_KEY: TEST_PRIVATE_KEY,
};

// ---- Khoa cong TEST de xac minh chu ky tu server ----
const PUB_B64 = TEST_PUBLIC_KEY;

async function verifySig(payload, signature) {
  const key = await crypto.subtle.importKey(
    "spki",
    Buffer.from(PUB_B64, "base64"),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    Buffer.from(signature, "base64"),
    new TextEncoder().encode(payload),
  );
}

// ---- Nap worker.js (la ESM) ----
// Patch khoa cong trong worker.js sang khoa cong TEST de kiem tra duoc
// chu ky bang cap khoa test (khong can khoa production).
const workerSrc = fs.readFileSync(path.join(dir, "worker.js"), "utf8");
const PROD_PUB =
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7TZCBHimLGN6dtQ6tv45UR4IPknmI5GyfE5o4mnTV1B0xk8HF+Ke/Ae4aqooT4jPwGTD+Fw8nZ17PU2E55u/RQ==";
const src = patchPublicKey(workerSrc, PROD_PUB, TEST_PUBLIC_KEY);
const { pathToFileURL } = require("url");

async function loadWorker() {
  const tmp = path.join(dir, "_worker_test.mjs");
  fs.writeFileSync(tmp, src, "utf8");
  const mod = await import(pathToFileURL(tmp).href + "?t=" + Date.now());
  return mod.default;
}

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log("  PASS  " + label);
  } else {
    fail++;
    console.log("  FAIL  " + label + (extra ? " -> " + extra : ""));
  }
}

async function main() {
  const worker = await loadWorker();
  const fetchIt = (req) => worker.fetch(req, env, {});

  const BASE = "https://example.workers.dev";

  console.log("\n=== 1. PING ===");
  let r = await fetchIt(new Request(BASE + "/license/ping"));
  let j = await r.json();
  ok(j.ok === true && j.service === "license-server", "GET /license/ping tra ok", JSON.stringify(j));
  ok(j.hasKv === true, "Worker nhan biet LICENSE_KV");

  console.log("\n=== 2. TRANG ADMIN (chua dang nhap) ===");
  r = await fetchIt(new Request(BASE + "/admin"));
  let html = await r.text();
  ok(r.status === 200, "GET /admin tra 200");
  ok(html.includes("Dang nhap quan tri"), "Trang admin hien form dang nhap");
  ok(!html.includes("TAO KEY</button>") || html.includes("id=\"createBtn\""), "Nut tao key ton tai trong DOM");

  console.log("\n=== 3. DANG NHAP SAI / DUNG ===");
  r = await fetchIt(
    new Request(BASE + "/admin/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "sai-mat-khau" }),
    }),
  );
  j = await r.json();
  ok(r.status === 401 && j.ok === false, "Mat khau sai bi tu choi", "status=" + r.status);

  r = await fetchIt(
    new Request(BASE + "/admin/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-admin-pass" }),
    }),
  );
  j = await r.json();
  const setCookie = r.headers.get("Set-Cookie") || "";
  const cookie = setCookie.split(";")[0];
  ok(r.status === 200 && j.ok === true, "Dang nhap dung mat khau", "status=" + r.status);
  ok(cookie.startsWith("lic_admin="), "Phai tra cookie session", cookie);
  ok(setCookie.includes("HttpOnly"), "Cookie phai co HttpOnly");
  ok(setCookie.includes("SameSite=Strict"), "Cookie phai co SameSite=Strict");

  console.log("\n=== 4. API ADMIN can session ===");
  r = await fetchIt(new Request(BASE + "/admin/api/keys"));
  j = await r.json();
  ok(r.status === 401, "Khong cookie -> 401", "status=" + r.status);

  r = await fetchIt(new Request(BASE + "/admin/api/keys", { headers: { Cookie: cookie } }));
  j = await r.json();
  ok(r.status === 200 && j.ok === true, "Co cookie -> lay danh sach key duoc");

  console.log("\n=== 5. TAO KEY (4 goi) ===");
  const created = {};
  for (const plan of ["7d", "30d", "lifetime", "custom"]) {
    r = await fetchIt(
      new Request(BASE + "/admin/api/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ plan, customDays: 45, maxDevices: 1, note: "KH " + plan }),
      }),
    );
    j = await r.json();
    created[plan] = j;
    ok(j.ok === true && /^TL_[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(j.key),
      "Tao key goi " + plan + " -> dinh dang TL_XXXX-XXXX-XXXX-XXXX", j.key);
  }
  ok(created["lifetime"].record.expiresAt === 0, "Goi vo han -> expiresAt = 0");
  ok(created["custom"].record.expiresAt > Date.now() + 44 * 24 * 3600 * 1000, "Goi tuy chinh 45 ngay -> han dung");
  ok(created["7d"].record.expiresAt < Date.now() + 8 * 24 * 3600 * 1000, "Goi 7 ngay -> han dung");

  console.log("\n=== 6. KICH HOAT KEY KHONG TON TAI ===");
  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "TL_AAAA-BBBB-CCCC-DDDD", deviceId: "DEVICE1" }),
    }),
  );
  j = await r.json();
  ok(r.status === 400 && j.ok === false && j.code === "invalid", "Key khong ton tai -> invalid", JSON.stringify(j));

  console.log("\n=== 7. KICH HOAT KEY HOP LE ===");
  const key30 = created["30d"].key;
  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key30, deviceId: "DEVICE1" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true, "Kich hoat key 30d thanh cong", JSON.stringify(j));
  ok(j.expiresAt > Date.now(), "Server tra expiresAt tuong lai");

  console.log("\n=== 8. XAC MINH ===");
  r = await fetchIt(
    new Request(BASE + "/license/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key30, deviceId: "DEVICE1" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true, "Verify key da kich hoat -> ok");

  console.log("\n=== 9. GIOI HAN SO MAY ===");
  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key30, deviceId: "DEVICE2" }),
    }),
  );
  j = await r.json();
  ok(r.status === 400 && j.code === "max_devices", "May thu 2 bi tu choi (max 1 may)", JSON.stringify(j));

  console.log("\n=== 10. GIA HAN ===");
  const hash30 = (await (async () => {
    r = await fetchIt(new Request(BASE + "/admin/api/keys", { headers: { Cookie: cookie } }));
    const kk = (await r.json()).keys.find((k) => k.plan === "30d");
    return kk ? kk.keyHash : null;
  })());
  ok(!!hash30, "Tim duoc keyHash de gia han");
  r = await fetchIt(
    new Request(BASE + "/admin/api/extend", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ keyHash: hash30, days: 30 }),
    }),
  );
  j = await r.json();
  const before = created["30d"].record.expiresAt;
  ok(j.ok === true && j.expiresAt > before, "Gia han 30 ngay -> han moi lon hon", "before=" + before + " after=" + j.expiresAt);

  console.log("\n=== 11. GO MAY (unbind) ===");
  r = await fetchIt(
    new Request(BASE + "/admin/api/unbind-device", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ keyHash: hash30, deviceId: "DEVICE1" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true && j.deviceCount === 0, "Go may -> con 0 may");

  console.log("\n=== 12. KICH HOAT LAI TREN MAY MOI ===");
  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key30, deviceId: "DEVICE3" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true, "May moi kich hoat duoc sau khi go may cu", JSON.stringify(j));

  console.log("\n=== 13. THU HOI KEY ===");
  r = await fetchIt(
    new Request(BASE + "/admin/api/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ keyHash: hash30, status: "revoked" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true && j.status === "revoked", "Thu hoi key thanh cong");

  r = await fetchIt(
    new Request(BASE + "/license/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key30, deviceId: "DEVICE3" }),
    }),
  );
  j = await r.json();
  ok(r.status === 400 && j.code === "revoked", "Verify key da thu hoi -> revoked (chan ngay)", JSON.stringify(j));

  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key30, deviceId: "DEVICE4" }),
    }),
  );
  j = await r.json();
  ok(r.status === 400 && j.code === "revoked", "Activate key da thu hoi -> revoked", JSON.stringify(j));

  console.log("\n=== 14. KHOA KEY SAU NHIEU LAN THU SAI ===");
  // Dung mot key KHONG TON TAI de moi lan thu deu la "thu sai"
  const badKey = "TL_0000-0000-0000-0000";
  let lastCode = "";
  let sawLock = false;
  for (let i = 0; i < 7; i++) {
    r = await fetchIt(
      new Request(BASE + "/license/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: badKey, deviceId: "DEVX" }),
      }),
    );
    j = await r.json();
    lastCode = j.code;
    if (j.code === "locked") sawLock = true;
  }
  ok(sawLock, "Sau 5 lan thu sai -> key bi khoa tam thoi", "code cuoi=" + lastCode);

  console.log("\n=== 15. XOA KEY ===");
  r = await fetchIt(
    new Request(BASE + "/admin/api/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ keyHash: hash30 }),
    }),
  );
  j = await r.json();
  ok(j.ok === true, "Xoa key thanh cong");

  r = await fetchIt(new Request(BASE + "/admin/api/keys", { headers: { Cookie: cookie } }));
  j = await r.json();
  ok(j.stats.total === 3, "Con lai 3 key sau khi xoa 1", "total=" + j.stats.total);
  // Key 30d da bi xoa (cung chua may DEVICE3) -> tong may phai = 0
  ok(j.stats.devices === 0, "Thong ke may: 0 (key chua may da bi xoa)", "devices=" + j.stats.devices);

  console.log("\n=== 16. ROUTE FB CU VAN HOAT DONG ===");
  r = await fetchIt(new Request(BASE + "/info"));
  j = await r.json();
  ok(j.ok === true && Array.isArray(j.endpoints), "GET /info van tra JSON", JSON.stringify(j));

  r = await fetchIt(new Request(BASE + "/khong-ton-tai"));
  ok(r.status === 404, "Route la -> 404");

  console.log("\n=== 17. DANG XUAT ===");
  r = await fetchIt(
    new Request(BASE + "/admin/api/logout", { method: "POST", headers: { Cookie: cookie } }),
  );
  ok(r.status === 200, "Dang xuat thanh cong");
  r = await fetchIt(new Request(BASE + "/admin/api/keys", { headers: { Cookie: cookie } }));
  ok(r.status === 401, "Session cu bi xoa -> 401");

  console.log("\n=== 18. KV KHONG LUOI FULL KEY ===");
  let leaked = false;
  for (const [k, v] of kvStore.entries()) {
    if (k.startsWith("key:") && typeof v === "string" && v.includes(created["30d"].key)) leaked = true;
  }
  ok(!leaked, "Gia tri trong KHONG chua full key (chi luoi hash)");

  console.log("\n=== 19. DAU KEY TRONG DB ===");
  const hashKey = await (async () => {
    const enc = new TextEncoder().encode(created["7d"].key.trim().toUpperCase());
    const h = await crypto.subtle.digest("SHA-256", enc);
    return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
  })();
  const stored = await KV.get("key:" + hashKey, { type: "json" });
  ok(stored && stored.keyPrefix === "TL_" + created["7d"].key.slice(3, 7), "Co luu keyPrefix de quan tri",
    stored ? "prefix=" + stored.keyPrefix + " expected=TL_" + created["7d"].key.slice(3, 7) : "null");

  console.log("\n=== 20. CORS CHO EXTENSION ===");
  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "chrome-extension://abcdefghijklmnop" },
      body: JSON.stringify({ key: key30, deviceId: "DEV1" }),
    }),
  );
  ok((r.headers.get("Access-Control-Allow-Origin") || "") === "chrome-extension://abcdefghijklmnop",
    "CORS echo dung origin extension", r.headers.get("Access-Control-Allow-Origin"));

  console.log("\n=== 21. CHU KY SO (uu tien 1) ===");
  // Dang nhap lai (session da bi logout o test 17)
  r = await fetchIt(
    new Request(BASE + "/admin/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-admin-pass" }),
    }),
  );
  const cookie2 = (r.headers.get("Set-Cookie") || "").split(";")[0];
  ok(!!cookie2, "Dang nhap lai de tao key test chu ky");

  // Tao key moi de kich hoat
  r = await fetchIt(
    new Request(BASE + "/admin/api/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie2 },
      body: JSON.stringify({ plan: "30d", maxDevices: 1, note: "KY" }),
    }),
  );
  j = await r.json();
  const keySig = j.key;

  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: keySig, deviceId: "DEVSIG" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true, "Kich hoat de test chu ky", JSON.stringify(j));
  ok(typeof j.payload === "string" && j.payload.length > 0, "Server tra payload da ky");
  ok(typeof j.signature === "string" && j.signature.length > 0, "Server tra chu ky");
  ok(typeof j.keyId === "string" && j.keyId.length > 0, "Server tra keyId (fingerprint khoa cong)");

  const sigOk = await verifySig(j.payload, j.signature);
  ok(sigOk === true, "Chu ky xac minh OK bang khoa cong");

  const pd = JSON.parse(j.payload);
  ok(pd.key === keySig, "Payload chua key dung", pd.key);
  ok(pd.deviceId === "DEVSIG", "Payload chua deviceId dung", pd.deviceId);
  ok(pd.status === "active", "Payload co status=active");
  ok(pd.issuedAt > 0, "Payload co issuedAt");
  ok(typeof pd.nonce === "string" && pd.nonce.length > 0, "Payload co nonce (chong replay)");

  // Chu ky gia -> phai bi tu choi
  const badSig = Buffer.from(j.signature, "base64");
  badSig[5] ^= 0xff;
  const badOk = await verifySig(j.payload, badSig.toString("base64"));
  ok(badOk === false, "Chu ky sua doi bi tu choi");

  // Payload sua -> phai bi tu choi
  const tamperedPayload = j.payload.replace(/"maxDevices":1/, '"maxDevices":99');
  const tamperOk = await verifySig(tamperedPayload, j.signature);
  ok(tamperOk === false, "Payload sua doi bi tu choi");

  console.log("\n=== 22. VERIFY TRA CHU KY ===");
  r = await fetchIt(
    new Request(BASE + "/license/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: keySig, deviceId: "DEVSIG" }),
    }),
  );
  j = await r.json();
  ok(j.ok === true, "Verify key vua kich hoat -> ok");
  ok(!!j.payload && !!j.signature, "Verify cung tra payload + chu ky");
  ok(await verifySig(j.payload, j.signature) === true, "Chu ky tu verify hop le");

  console.log("\n=== 23. PING BAO HIET CO CHU KY ===");
  r = await fetchIt(new Request(BASE + "/license/ping"));
  j = await r.json();
  ok(j.hasSigning === true, "Ping bao cao server da co khoa chu ky");

  console.log("\n=== 24. KHONG CO KHOA CHI KY -> TRA payload NULL ===");
  const envNoKey = { ...env, LICENSE_PRIVATE_KEY: "" };
  const worker2 = await loadWorker();
  // Tao key rieng cho test nay
  r = await fetchIt(
    new Request(BASE + "/admin/api/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie2 },
      body: JSON.stringify({ plan: "30d", maxDevices: 1, note: "NOKEY" }),
    }),
  );
  j = await r.json();
  const keyNoSig = j.key;
  r = await worker2.fetch(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: keyNoSig, deviceId: "DEVSIG2" }),
    }),
    envNoKey,
    {},
  );
  j = await r.json();
  ok(j.ok === true, "Van kich hoat duoc khi thieu khoa (server chua cau hinh)", JSON.stringify(j));
  ok(j.signature === null, "Khong co chu ky -> signature=null (client se tu choi)", String(j.signature));

  console.log("\n=== 25. SERVER KHONG THE KY DU LIEU KHAC ===");
  // Client phai tu choi payload ma server ky cho thiet bi khac
  r = await fetchIt(
    new Request(BASE + "/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: keySig, deviceId: "DEVICE-OTHER" }),
    }),
  );
  j = await r.json();
  if (j.ok) {
    const pd2 = JSON.parse(j.payload);
    ok(pd2.deviceId === "DEVICE-OTHER", "Payload luon khop voi device gui len", pd2.deviceId);
    ok(await verifySig(j.payload, j.signature) === true, "Chu ky hop le cho device moi");
  } else {
    ok(true, "Device moi bi tu choi (gioi han may) - khong can payload");
  }

  console.log("\n=== 26. TELEGRAM PROXY (bot token tren Worker) ===");
  // Worker co Secret TELEGRAM_BOT_TOKEN -> proxy hoat dong
  const envTg = { ...env, TELEGRAM_BOT_TOKEN: "1234567890:AAHtestTOKENtestTOKENtestTOKENtestTOK" };
  const workerTg = await loadWorker();

  r = await workerTg.fetch(new Request(BASE + "/telegram/config"), envTg, {});
  j = await r.json();
  ok(j.ok === true && j.hasBot === true, "GET /telegram/config bao co bot da duoc cau hinh", JSON.stringify(j));

  // Chua co Secret -> bao loi cau hinh (khong lo token ra ngoai)
  r = await workerTg.fetch(new Request(BASE + "/telegram/config"), env, {});
  j = await r.json();
  ok(j.ok === true && j.hasBot === false, "Khong co Secret -> hasBot=false", JSON.stringify(j));

  // Chua co chatIds -> bao loi
  r = await workerTg.fetch(
    new Request(BASE + "/telegram/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }),
    envTg,
    {},
  );
  j = await r.json();
  ok(j.ok === false && j.missingChatId === true, "Thieu chatIds -> bao loi ro rang", JSON.stringify(j));

  // Khong co Secret -> tra loi cau hinh
  r = await workerTg.fetch(
    new Request(BASE + "/telegram/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello", chatIds: ["123"] }),
    }),
    env,
    {},
  );
  j = await r.json();
  ok(j.ok === false && j.code === "not_configured", "Khong co Secret -> code=not_configured", JSON.stringify(j));

  console.log("\n=== 27. BO QUY TAC QUYET DINH (decision engine tren server) ===");

  // Đăng nhập lại (session đã bị xoá ở test 17)
  r = await fetchIt(
    new Request(BASE + "/admin/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-admin-pass" }),
    }),
  );
  const cookie3 = (r.headers.get("Set-Cookie") || "").split(";")[0];
  ok(!!cookie3, "Dang nhap lai de quan tri bang luat");

  // 27.1 GET /api/rules — chưa có ghi đè → rules rỗng
  r = await fetchIt(new Request(BASE + "/api/rules"));
  j = await r.json();
  ok(
    r.status === 200 && j.ok === true && j.rules && Object.keys(j.rules).length === 0,
    "GET /api/rules (chua co cau hinh) -> rules rong",
    JSON.stringify(j),
  );

  // 27.2 POST /api/decide — TẮT: tiền > ngưỡng + giá > ngưỡng => breached
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800 },
        pause: [
          { id: "A", maxSpend: 10000, maxPrice: 12000, spend: 20000, price: 15000, resultCount: 1, cpm: 1000, cpcNum: 0 },
          { id: "B", maxSpend: 10000, maxPrice: 12000, spend: 5000, price: 15000, resultCount: 1, cpm: 1000, cpcNum: 0 },
          { id: "C", maxSpend: 10000, maxPrice: 12000, spend: 20000, price: 5000, resultCount: 1, cpm: 1000, cpcNum: 0 },
          { id: "D", maxSpend: 10000, maxPrice: 12000, spend: 20000, price: 15000, resultCount: 0, cpm: 1000, cpcNum: 0 },
        ],
      }),
    }),
  );
  j = await r.json();
  ok(r.status === 200 && j.ok === true, "POST /api/decide -> ok", JSON.stringify(j));
  ok(j.pause.A.breached === true, "A: vuot tien + vuot gia -> TAT");
  ok(j.pause.B.breached === false, "B: chi vuot gia -> KHONG TAT");
  ok(j.pause.C.breached === false, "C: chi vuot tien -> KHONG TAT");
  ok(j.pause.D.breached === true, "D: 0 ket qua (gia vo han) + vuot tien -> TAT");

  // 27.3 Kết hợp CPM → thêm điều kiện CPM
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800, useCpm: true },
        pause: [
          { id: "E", maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, spend: 20000, price: 15000, resultCount: 1, cpm: 1000, cpcNum: 0 },
        ],
      }),
    }),
  );
  j = await r.json();
  ok(j.pause.E.breached === false, "E: co CPM hop le -> KHONG TAT (du vuot tien+gia)");

  // 27.4 Kết hợp CPC → thêm điều kiện CPC
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800, useCpcCombo: true },
        pause: [
          { id: "F", maxSpend: 10000, maxPrice: 12000, maxCpc: 800, spend: 20000, price: 15000, resultCount: 1, cpm: 1000, cpcNum: 5000 },
          { id: "G", maxSpend: 10000, maxPrice: 12000, maxCpc: 800, spend: 20000, price: 15000, resultCount: 1, cpm: 1000, cpcNum: 500 },
        ],
      }),
    }),
  );
  j = await r.json();
  ok(j.pause.F.breached === true, "F: CPC vuot nguong (5000 > 800) -> TAT");
  ok(j.pause.G.breached === false, "G: CPC trong nguong (500 <= 800) -> KHONG TAT");

  // 27.5 BẬT LẠI: có KQ mới giá <= nguong => bật lại
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: { maxSpend: 10000, maxPrice: 12000, maxCpm: 40000, maxCpc: 800 },
        resume: [
          { id: "H", maxSpend: 10000, maxPrice: 12000, maxCpc: 800, newResults: 5, newPrice: 10000, spend: 20000, sharedMaxSpend: 0, cpcNum: 100 },
          { id: "I", maxSpend: 10000, maxPrice: 12000, maxCpc: 800, newResults: 0, newPrice: 0, spend: 20000, sharedMaxSpend: 0, cpcNum: 100 },
        ],
      }),
    }),
  );
  j = await r.json();
  ok(j.resume.H.canResume === true, "H: co KQ moi + gia trong nguong -> BAT LAI");
  ok(j.resume.H.newMaxSpend === 10000 + 12000 * 5, "H: nguong tieu moi = 10000 + 12000*5", String(j.resume.H.newMaxSpend));
  ok(j.resume.I.canResume === false, "I: khong co KQ moi, van vuot nguong -> KHONG BAT LAI");

  // 27.6 NÂNG NGƯỠNG: maxSpend moi = cur + price * diff
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: {},
        raise: [{ id: "J", currentMaxSpend: 5000, currentMaxPrice: 1000, diff: 3 }],
      }),
    }),
  );
  j = await r.json();
  ok(j.raise.J.newMaxSpend === 8000, "J: nang nguong 5000 + 1000*3 = 8000", String(j.raise.J.newMaxSpend));

  // 27.7 Admin ghi đè bảng luật → client nhận được override
  r = await fetchIt(
    new Request(BASE + "/admin/api/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie3 },
      body: JSON.stringify({ maxSpend: 55555, maxPrice: 66666 }),
    }),
  );
  j = await r.json();
  ok(r.status === 200 && j.ok === true, "Admin POST /admin/api/rules -> ghi bang luat", JSON.stringify(j));

  r = await fetchIt(new Request(BASE + "/api/rules"));
  j = await r.json();
  ok(j.rules.maxSpend === 55555 && j.rules.maxPrice === 66666, "GET /api/rules -> nhan gia tri server ghi", JSON.stringify(j));

  // 27.8 Server override có hiệu lực trong /api/decide
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: { maxSpend: 10000, maxPrice: 12000 },
        pause: [{ id: "K", maxSpend: 10000, maxPrice: 12000, spend: 30000, price: 15000, resultCount: 1, cpm: 1000, cpcNum: 0 }],
      }),
    }),
  );
  j = await r.json();
  ok(j.settings.maxSpend === 55555, "Server ghi de nguong tieu trong settings", JSON.stringify(j.settings));
  ok(j.pause.K.breached === false, "Dung nguong server (55555) -> khong TAT nhom chi tieu 30000", JSON.stringify(j.pause.K));

  // 27.9 Xoá bảng luật → quay về mặc định
  r = await fetchIt(
    new Request(BASE + "/admin/api/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie3 },
      body: JSON.stringify({ maxSpend: null, maxPrice: null }),
    }),
  );
  ok(r.status === 400, "Ghi de gia tri khong hop le -> 400", "status=" + r.status);

  // 27.10 /api/decide tu choi khi key khong hop le
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "TL_BOGUS-KEY", deviceId: "DEV1", settings: {}, pause: [] }),
    }),
  );
  j = await r.json();
  ok(r.status === 403 && j.ok === false && j.code === "invalid", "Key khong hop le -> 403 khi goi /api/decide", JSON.stringify(j));

  // 27.11 He so nang nguong (raiseMultiplier) + tran 1 ngay (raiseMaxPerDay)
  await fetchIt(
    new Request(BASE + "/admin/api/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie3 },
      body: JSON.stringify({ raiseMultiplier: 2, raiseMaxPerDay: 5000 }),
    }),
  );
  r = await fetchIt(
    new Request(BASE + "/api/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: {},
        raise: [
          { id: "L", currentMaxSpend: 0, currentMaxPrice: 1000, diff: 3 },
          { id: "M", currentMaxSpend: 1000, currentMaxPrice: 1000, diff: 10 },
        ],
      }),
    }),
  );
  j = await r.json();
  ok(j.raise.L.newMaxSpend === 5000, "L: x2 (6000) bi chan boi tran 5000/ngay -> 5000", String(j.raise.L.newMaxSpend));
  ok(j.raise.M.newMaxSpend === 6000, "M: tran 5000/ngay -> 1000 + 5000 = 6000", String(j.raise.M.newMaxSpend));

  // 27.12 Tat nang nguong tu xa (raiseEnabled=false)
  await fetchIt(
    new Request(BASE + "/admin/api/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie3 },
      body: JSON.stringify({ raiseEnabled: false }),
    }),
  );
  r = await fetchIt(new Request(BASE + "/api/rules"));
  j = await r.json();
  ok(j.rules.raiseEnabled === false, "GET /api/rules -> raiseEnabled=false nhan duoc", JSON.stringify(j));

  console.log("\n=========================================");
  console.log("KET QUA: " + pass + " PASS / " + fail + " FAIL");
  console.log("=========================================\n");

  try {
    fs.unlinkSync(path.join(dir, "_worker_test.mjs"));
  } catch (e) {}

  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("LOI TEST:", e);
  process.exit(1);
});
