import { chromium } from "playwright";
/** HEADLESS=false opens a real Chromium window so you can watch the scraper work. */
export function isHeadless() {
    return process.env.HEADLESS !== "false";
}
// Headless: one shared Chromium process; each request gets its own isolated context.
let browserPromise = null;
export function getBrowser() {
    if (!browserPromise) {
        browserPromise = chromium
            .launch({ headless: true })
            .then((browser) => {
            browser.on("disconnected", () => {
                browserPromise = null;
            });
            return browser;
        })
            .catch((error) => {
            browserPromise = null;
            throw error;
        });
    }
    return browserPromise;
}
/**
 * Visible mode: a fresh window per search, so it opens when you click Retrieve
 * and closes when the search ends. SLOW_MO (ms) slows each action down to watch.
 */
export function launchVisibleBrowser() {
    return chromium.launch({
        headless: false,
        slowMo: Number(process.env.SLOW_MO ?? 150),
    });
}
export async function closeBrowser() {
    if (!browserPromise)
        return;
    const browser = await browserPromise;
    browserPromise = null;
    await browser.close();
}
