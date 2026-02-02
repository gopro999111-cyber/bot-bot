import { chromium } from "playwright";
import fs from "fs";
import fetch from "node-fetch";
import crypto from "crypto";
import { login } from "./login.js";

const WEBHOOK_URL = "https://discord.com/api/webhooks/1462854392570183702/fNoEyNK3qJ8XqEovBjL76rTn3WZoIU_Rpv5b5j5aVRLXACg3wB1PqMLjyg4P7E5R7MVd";
const CHECK_INTERVAL = 30_000; // 30 сек
const NOTIFIED_FILE = "./notified_ids.json";
const TARGET_URL = "https://grnd.gg/admin/complaints";

if (!fs.existsSync(NOTIFIED_FILE)) {
  fs.writeFileSync(NOTIFIED_FILE, JSON.stringify([]));
}

const notifiedIds = new Set(JSON.parse(fs.readFileSync(NOTIFIED_FILE, "utf8")));

// Railway/Node can terminate the process on unhandled promise rejections.
process.on("unhandledRejection", (err) => {
  console.error("❌ UNHANDLED REJECTION:", err);
});

process.on("uncaughtException", (err) => {
  console.error("❌ UNCAUGHT EXCEPTION:", err);
});

function stableId(rawId, text) {
  const id = (rawId ?? "").toString().trim();
  if (id) return id;
  return crypto.createHash("sha1").update(String(text ?? "")).digest("hex");
}

function clampForDiscord(text, max = 1800) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, max) + "\n…(обрезано)";
}

async function postToWebhook(content) {
  const res = await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content })
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Webhook failed: ${res.status} ${res.statusText} ${body}`);
  }
}

async function debugPage(page, prefix = "") {
  const url = page.url();
  let title = "";
  try { title = await page.title(); } catch {}
  let snippet = "";
  try {
    const txt = await page.locator("body").innerText({ timeout: 2000 });
    snippet = (txt || "").replace(/\s+/g, " ").slice(0, 200);
  } catch {}
  console.warn(`${prefix}URL: ${url}`);
  if (title) console.warn(`${prefix}TITLE: ${title}`);
  if (snippet) console.warn(`${prefix}BODY: ${snippet}...`);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"]
  });

  const context = await browser.newContext();
  const page = await context.newPage();

  await login(page);

  console.log("✅ Бот запущен и мониторит жалобы");

  while (true) {
    try {
      await page.goto(TARGET_URL, { waitUntil: "networkidle" });

      // If we got redirected away, refresh the session.
      const url = page.url();
      if (!url.includes("/admin/complaints")) {
        console.warn("⚠️ Не на странице жалоб после перехода. Пробую перелогиниться…");
        await debugPage(page, "   ");
        try { fs.unlinkSync("./auth.json"); } catch {}
        await login(page);
        await page.goto(TARGET_URL, { waitUntil: "networkidle" });
      }

      // SPA sometimes renders complaints later on slow infra.
      await page.waitForSelector(".complaint", { timeout: 20000 }).catch(() => {});

      const complaints = await page.$$eval(".complaint", els =>
        els.map(el => ({ id: el.getAttribute("data-id"), text: el.innerText || "" }))
      );

      if (complaints.length === 0) {
        console.warn("⚠️ На странице 0 жалоб. Если это не норма — возможно, разлогинило или поменялся селектор.");
        await debugPage(page, "   ");

        // If selector changed, try a fallback: any element that looks like a complaint card.
        const fallback = await page.$$eval("[data-id]", els =>
          els.slice(0, 50).map(el => ({ id: el.getAttribute("data-id"), text: (el.innerText || "").trim() }))
        ).catch(() => []);

        if (fallback.length) {
          console.warn(`   ℹ️ Fallback: найдено элементов с data-id: ${fallback.length}`);
        }
      }

      for (const c of complaints) {
        const id = stableId(c.id, c.text);
        if (notifiedIds.has(id)) continue;

        const safeText = clampForDiscord(c.text);
        const message = `🚨 **Новая жалоба** (id: ${id})\n\
\`\`\`\n${safeText}\n\`\`\``;

        try {
          await postToWebhook(message);
          notifiedIds.add(id);
          fs.writeFileSync(NOTIFIED_FILE, JSON.stringify([...notifiedIds], null, 2));
          console.log("📨 Отправлено:", id);
        } catch (e) {
          // IMPORTANT: don't mark it as notified if webhook failed (Discord 400/429/etc)
          console.error("❌ Не отправилось (вебхук):", e.message);
        }
      }

    } catch (err) {
      console.error("❌ Ошибка:", err.message);
    }

    await new Promise(r => setTimeout(r, CHECK_INTERVAL));
  }
})();
