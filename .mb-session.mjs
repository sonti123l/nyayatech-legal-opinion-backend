// Temporary: interactive Meebhoomi session driven by command files (<dir>/cmd-N.json → out-N.txt).
import { chromium } from "playwright";
import fs from "node:fs";

const S = process.argv[2];
const MOBILE = process.argv[3];
fs.mkdirSync(S, { recursive: true });
const log = (m) => fs.appendFileSync(`${S}/log.txt`, `[${new Date().toISOString()}] ${m}\n`);

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1366, height: 900 } });
const p = await ctx.newPage();
p.on("dialog", async (d) => { log("DIALOG: " + d.message()); await d.accept(); });
p.on("request", (r) => {
  if (["xhr", "fetch", "document"].includes(r.resourceType()))
    log(`REQ ${r.method()} ${r.url()} ${(r.postData() || "").slice(0, 400)}`);
});

try {
  await p.goto("https://meebhoomi.ap.gov.in/", { waitUntil: "networkidle", timeout: 60000 });
  await p.fill("#txtMobileNumber", MOBILE);
  await Promise.all([p.waitForLoadState("networkidle").catch(() => {}), p.click("#btnGetOtp")]);
  await p.waitForTimeout(3000);
  await p.screenshot({ path: `${S}/after-otp.png` });
  const img = p.locator("#CitcaptchaImg");
  if (await img.isVisible().catch(() => false)) {
    await img.screenshot({ path: `${S}/captcha.png` });
    log("CAPTCHA_SAVED");
  } else {
    log("NO_CAPTCHA_VISIBLE; text=" + (await p.evaluate(() => document.body.innerText.slice(0, 800))).replace(/\n+/g, " | "));
  }
} catch (e) {
  log("ERR " + e.message);
}

let n = 0;
for (;;) {
  const f = `${S}/cmd-${n}.json`;
  if (!fs.existsSync(f)) { await new Promise((r) => setTimeout(r, 500)); continue; }
  let out = "";
  try {
    const c = JSON.parse(fs.readFileSync(f, "utf8"));
    if (c.op === "quit") { fs.writeFileSync(`${S}/out-${n}.txt`, "bye"); break; }
    if (c.op === "eval") out = JSON.stringify(await p.evaluate(new Function(`return (async () => { ${c.js} })()`)), null, 1);
    if (c.op === "pw") out = String(await new Function("p", `return (async () => { ${c.js} })()`)(p));
    if (c.op === "goto") { await p.goto(c.url, { waitUntil: "networkidle", timeout: 60000 }); out = p.url(); }
    if (c.shot) await p.screenshot({ path: `${S}/${c.shot}.png`, fullPage: !!c.full });
    if (c.html) fs.writeFileSync(`${S}/${c.html}.html`, await p.content());
  } catch (e) {
    out = "ERR " + e.message;
  }
  fs.writeFileSync(`${S}/out-${n}.txt`, out + `\nURL: ${p.url()}`);
  n++;
}
await b.close();
