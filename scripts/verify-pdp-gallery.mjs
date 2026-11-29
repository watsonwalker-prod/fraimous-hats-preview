#!/usr/bin/env node
/**
 * Headless verification that every PDP gallery:
 * 1) autoplays to a different stage src
 * 2) thumbnail click updates the large stage image
 * 3) stage src assignment is not silently blocked
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const PDPS = [
  "haiter",
  "em-dash",
  "dot-dot-dot",
  "sparkle",
  "raige-bait",
  "youre-absolutely-right",
  "many-are-saying",
  "i-got-that-doj-in-me",
];

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".webp")) return "image/webp";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".mp4")) return "video/mp4";
  if (file.endsWith(".webm")) return "video/webm";
  return "application/octet-stream";
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      if (urlPath.endsWith("/")) urlPath += "index.html";
      const file = path.join(root, urlPath.replace(/^\//, ""));
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": contentType(file) });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

async function visibleStageSrc(page) {
  return page.evaluate(() => {
    const on = document.querySelector("[data-stage-a].is-on, [data-stage-b].is-on");
    if (!on) return "";
    try {
      return new URL(on.currentSrc || on.src, location.origin).pathname;
    } catch {
      return on.getAttribute("src") || "";
    }
  });
}

async function verifyPdp(page, base, slug) {
  const url = `${base}/hats/${slug}/`;
  await page.goto(url, { waitUntil: "networkidle" });
  // On narrow layouts member-popover moves the stage out and hides the original gallery shell.
  await page.waitForSelector("figure.pdp-stage", { state: "visible", timeout: 10000 });
  await page.waitForTimeout(300);

  const heroGuard = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll("[data-stage-a], [data-stage-b]"));
    return stages.some((img) => img.hasAttribute("data-hero-guard"));
  });
  if (heroGuard) throw new Error("stage still has data-hero-guard src hijack");

  const thumbs = await page.$$(".pdp-thumb");
  if (thumbs.length < 2) throw new Error(`expected >=2 thumbs, got ${thumbs.length}`);

  const firstSrc = await visibleStageSrc(page);
  if (!firstSrc) throw new Error("no visible stage src");

  // Wait for autoplay (~4s) with buffer
  let flipped = false;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(500);
    const src = await visibleStageSrc(page);
    if (src && src !== firstSrc) {
      flipped = true;
      break;
    }
  }
  if (!flipped) throw new Error(`autoplay did not change stage (stuck on ${firstSrc})`);

  // Click a thumb that is not currently selected
  const clickTarget = await page.evaluate(() => {
    const list = Array.from(document.querySelectorAll(".pdp-thumb"));
    const off = list.find((t) => !t.classList.contains("is-on")) || list[list.length - 1];
    return {
      src: off.getAttribute("data-src"),
      index: list.indexOf(off),
    };
  });
  await page.locator(".pdp-thumb").nth(clickTarget.index).click();
  await page.waitForTimeout(600);
  const afterClick = await visibleStageSrc(page);
  if (afterClick !== clickTarget.src) {
    throw new Error(`thumb click expected ${clickTarget.src}, got ${afterClick}`);
  }

  // Confirm unsafe src cannot be injected via data-src
  const blocked = await page.evaluate(() => {
    const thumb = document.querySelector(".pdp-thumb");
    if (!thumb) return false;
    thumb.setAttribute("data-src", "javascript:alert(1)");
    thumb.click();
    const on = document.querySelector("[data-stage-a].is-on, [data-stage-b].is-on");
    const src = (on && (on.getAttribute("src") || "")) || "";
    return !src.toLowerCase().startsWith("javascript:");
  });
  if (!blocked) throw new Error("unsafe javascript: data-src was applied to stage");

  return { slug, thumbs: thumbs.length, autoplayFrom: firstSrc, clicked: clickTarget.src };
}

async function main() {
  const { server, base } = await startServer();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const results = [];
  try {
    for (const slug of PDPS) {
      const result = await verifyPdp(page, base, slug);
      results.push(result);
      console.log("OK", slug, `thumbs=${result.thumbs}`);
    }
    // Also verify mobile narrow layout path
    await page.setViewportSize({ width: 390, height: 844 });
    for (const slug of ["haiter", "i-got-that-doj-in-me"]) {
      const result = await verifyPdp(page, base, slug);
      results.push({ ...result, mobile: true });
      console.log("OK mobile", slug);
    }
    console.log(JSON.stringify({ ok: true, results }, null, 2));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error("FAIL", err);
  process.exit(1);
});
