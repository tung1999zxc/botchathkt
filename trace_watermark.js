/* =========================================================================
 * 🔍 TRUY VẾT WATERMARK — tìm ra gói bị lậu là của nhân viên nào
 * -------------------------------------------------------------------------
 * CÁCH DÙNG
 *   node trace_watermark.js <file.js hoặc file.zip>
 *
 * KHI PHÁT HIỆN FILE BỊ LẬU:
 *   1. Copy file đó ra (VD: ads-manager-pro-tl.zip bị bán ngoài)
 *   2. Chạy: node trace_watermark.js <file-bi-lau.zip>
 *   3. Lệnh in ra tên nhân viên đã nhúng trong gói đó.
 *
 * ⚠️ Nếu file lậu KHÔNG có watermark → có thể do:
 *   - Người đó tự build lại từ source (báo admin, không có watermark)
 *   - Hoặc lấy từ bản build chung (chung ta không có watermark riêng)
 * ========================================================================= */
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const target = process.argv[2];
if (!target) {
  console.log("Cách dùng: node trace_watermark.js <file.js hoặc file.zip>");
  process.exit(1);
}

if (!fs.existsSync(target)) {
  console.log("❌ Không tìm thấy file: " + target);
  process.exit(1);
}

/* -------------------------------------------------------------------------
 * Trích watermark từ nội dung text
 * -------------------------------------------------------------------------
 * Watermark được nhúng dạng:  var _w="part1"+"part2"+"part3";
 * → ghép lại → base64 decode → "WM:<tên>"
 * ------------------------------------------------------------------------- */
function findWatermarkInText(text) {
  // Bắt mọi chuỗi "..." được cộng lại liên tiếp (>= 2 phần)
  const re = /(?:var|let|const)\s+[_$A-Za-z][_$A-Za-z0-9]*\s*=\s*((?:"[^"]{4,}"\s*\+\s*)+"[^"]{4,}")/g;
  let m;
  const hits = [];
  while ((m = re.exec(text)) !== null) {
    const parts = m[1].match(/"([^"]*)"/g) || [];
    const joined = parts.map((p) => p.slice(1, -1)).join("");
    try {
      const dec = Buffer.from(joined, "base64").toString("utf8");
      if (dec.startsWith("WM:")) {
        hits.push(dec.slice(3));
      }
    } catch (e) {
      /* ignore */
    }
  }
  return hits;
}

function scanText(text, label, out) {
  const hits = findWatermarkInText(text);
  for (const h of hits) out.push({ file: label, user: h });
}

function main() {
  const found = [];
  const ext = path.extname(target).toLowerCase();

  if (ext === ".zip") {
    // Giải nén ra thư mục tạm rồi quét
    const tmp = path.join(
      path.dirname(target),
      "_wm_" + Date.now().toString(36),
    );
    fs.mkdirSync(tmp, { recursive: true });
    try {
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Expand-Archive -Path '${target}' -DestinationPath '${tmp}' -Force`,
        ],
        { stdio: "pipe" },
      );
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (/\.(js|html|css|json)$/.test(e.name)) {
            scanText(fs.readFileSync(p, "utf8"), e.name, found);
          }
        }
      };
      walk(tmp);
    } catch (e) {
      console.error("❌ Không giải nén được zip:", e.message);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } else {
    scanText(fs.readFileSync(target, "utf8"), path.basename(target), found);
  }

  console.log("\n" + "=".repeat(56));
  console.log("  🔍 KẾT QUẢ TRUY VẾT WATERMARK");
  console.log("=".repeat(56));
  console.log("  File: " + target);

  if (!found.length) {
    console.log("\n  ❌ KHÔNG tìm thấy watermark nào trong file này.");
    console.log("  → File này KHÔNG được build từ gói có watermark riêng.");
    console.log("  → Có thể do tự build lại từ source, hoặc lấy từ bản build chung.");
  } else {
    const users = [...new Set(found.map((f) => f.user))];
    console.log("\n  🚨 WATERMARK PHÁT HIỆN — gói này thuộc về:");
    for (const u of users) {
      console.log("     👤 " + u);
    }
    console.log("\n  Chi tiết:");
    for (const f of found) {
      console.log(`     - ${f.file} → "${f.user}"`);
    }
  }
  console.log("=".repeat(56) + "\n");
}

main();
