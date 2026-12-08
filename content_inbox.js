// ==============================================================================
// 🎯 Content Script: Tự động trích xuất Nhóm Quảng Cáo [N1], [N2]... từ Meta Suite
// ==============================================================================
// 🔐 VAN AN TOAN LICENSE (tầng content script)
//    Content script chạy trong trang của NGƯỜI DÙNG (business.facebook.com).
//    Trước đây nó luôn chạy → ai cũng thấy/copy được, và tool vẫn hoạt động
//    dù đã xoá overlay license.
//
//    Nay: trước khi làm bất cứ việc gì, content script HỎI background xem
//    license còn hợp lệ không.
//      - Không hợp lệ → KHÔNG quét DOM, KHÔNG inject, KHÔNG ghi storage.
//      - Hợp lệ    → chạy bình thường (không đổi hành vi).
//
//    Vì content script nằm trong thế giới ISOLATED, nó không đọc được
//    chrome.storage của extension → dùng chrome.runtime.sendMessage để hỏi
//    background (background có LicenseCore).
// ==============================================================================
(function () {
  "use strict";

  // ---- Kiểm tra license qua background ----
  let _licenseOk = false;
  let _licenseChecked = false;

  function askLicense() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: "content-license-check" },
          (res) => {
            void chrome.runtime.lastError;
            _licenseChecked = true;
            _licenseOk = !!(res && res.allowed);
            resolve(_licenseOk);
          },
        );
      } catch (e) {
        _licenseChecked = true;
        _licenseOk = false;
        resolve(false);
      }
    });
  }

  // ---- Chặn: không làm gì nếu license không hợp lệ ----
  function guardBlocked() {
    console.warn(
      "🔐 [Ads Manager Pro] Chưa kích hoạt bản quyền → bỏ qua trích xuất tag quảng cáo.",
    );
  }

  // ============================================================
  // 1. Trích xuất ID cuộc hội thoại từ URL hoặc DOM
  // ============================================================
  function getSelectedConversationId() {
    try {
      const url = new URL(window.location.href);
      // Dạng 1: selected_item_id=t_1050008964865202_... hoặc selected_item_id=...
      const selectedItemId = url.searchParams.get("selected_item_id");
      if (selectedItemId) {
        // Chuẩn hóa bỏ tiền tố 't_' nếu có
        return selectedItemId.replace(/^t_/, "");
      }
      // Dạng 2: /messages/t/123456789
      const match = window.location.pathname.match(/\/messages\/t\/([^\/?#]+)/);
      if (match) return match[1];
    } catch (e) {}
    return "";
  }

  // ============================================================
  // 2. Quét DOM tìm thông tin Quảng cáo (Banner & Tin nhắn)
  // ============================================================
  function scanAdReferralInfo() {
    // 🔐 Chặn nếu license không hợp lệ (kiểm tra cache, không hỏi lại mỗi lần)
    if (_licenseChecked && !_licenseOk) return;

    try {
      const convId = getSelectedConversationId();
      if (!convId) return;

      // Tìm tất cả các đoạn text có chứa thông tin quảng cáo hoặc đoạn chat
      // Thẻ banner "Đoạn chat này chứa tin trả lời quảng cáo của bạn" hoặc "Quảng cáo đã xem"
      const bodyText = document.body?.innerText || "";

      // Quét các phần tử chứa bài quảng cáo
      const candidateElements = document.querySelectorAll(
        'div[role="main"], div[aria-label*="quảng cáo" i], div[aria-label*="ad" i], div[data-testid], div',
      );

      let foundTag = null;
      let matchedSnippet = "";

      // Quét banner cụ thể
      const allTextNodes = [];
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
        null,
        false,
      );
      let node;
      while ((node = walker.nextNode())) {
        const txt = (node.nodeValue || "").trim();
        if (txt.length > 2 && txt.length < 500) {
          allTextNodes.push(txt);
        }
      }

      for (const txt of allTextNodes) {
        const match = txt.match(TAG_REGEX);
        if (match) {
          const tag = match[1].toUpperCase();
          // Lọc các tag hợp lệ dạng N1, N2, JP1, COMBO1...
          if (/^(N\d+|JP\d+|M\d+|CAMP\d+|[A-Z0-9_\-]+)$/i.test(tag)) {
            foundTag = tag;
            matchedSnippet = txt;
            break;
          }
        }
      }

      if (foundTag) {
        const processKey = `${convId}_${foundTag}`;
        if (processKey === lastProcessedKey) return;
        lastProcessedKey = processKey;

        console.log(
          `🎯 [Ads Manager Pro] Tìm thấy Tag [${foundTag}] cho hội thoại: ${convId}`,
        );
        console.log(`📝 Đoạn text trích xuất: "${matchedSnippet}"`);

        // Lưu vào chrome.storage.local
        chrome.storage.local.get(["inboxAdsetMapping"], (res) => {
          const mapping = res.inboxAdsetMapping || {};
          mapping[convId] = {
            tag: foundTag,
            fullTag: `[${foundTag}]`,
            snippet: matchedSnippet,
            updatedAt: Date.now(),
          };
          chrome.storage.local.set({ inboxAdsetMapping: mapping }, () => {
            console.log(
              `✅ [Ads Manager Pro] Đã lưu mapping [${foundTag}] cho conv ${convId}`,
            );
          });
        });

        // Bắn tin nhắn trực tiếp tới Background / Dashboard
        chrome.runtime
          .sendMessage({
            type: "SYNC_CONV_ADSET_TAG",
            conversationId: convId,
            tag: foundTag,
            fullTag: `[${foundTag}]`,
            snippet: matchedSnippet,
          })
          .catch(() => {});
      }
    } catch (err) {
      console.warn("Lỗi scan ad referral:", err);
    }
  }

  // ============================================================
  // 3. Khởi động — CHỈ chạy sau khi xác nhận license hợp lệ
  // ============================================================
  const TAG_REGEX = /\[([A-Za-z0-9_\-]+)\]/i;
  let lastProcessedKey = "";

  async function init() {
    const ok = await askLicense();
    if (!ok) {
      guardBlocked();
      return; // ❌ KHÔNG cài đặt interval/observer → không quét gì cả
    }

    console.log(
      "🚀 [Ads Manager Pro] Content Inbox Script đã kích hoạt trên Meta Business Suite",
    );

    // Chạy định kỳ và lắng nghe thay đổi DOM
    setInterval(scanAdReferralInfo, 2500);

    const observer = new MutationObserver(() => {
      scanAdReferralInfo();
    });

    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        observer.observe(document.body, { childList: true, subtree: true });
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
