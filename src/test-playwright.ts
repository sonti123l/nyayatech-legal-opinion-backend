
import { chromium } from "playwright";
import type { Page } from "playwright";

const selectors = {
    documentTypeSelect: "#typeSelectId",
    documentNumberInput: '[name="docNo"]',
    documentYearInput: '#yearOfRegistration, [name="yearOfRegistration"]',
    sroInput: '#registeredAtSRO, [name="registeredAtSRO"]',
    captchaElement: ".captchaText",
};

async function main() {
    const browser = await chromium.launch({
        headless: true,
    });

    try {
        const page = await browser.newPage();

        await page.goto("https://registration.ec.ap.gov.in/ecSearch", {
            waitUntil: "domcontentloaded",
        });

        console.log("PAGE TITLE:", await page.title());
        console.log("PAGE URL:", page.url());

        // Allow initial JavaScript execution.
        await page.waitForTimeout(2000);

        // Inspect all configured form elements.
        const elementData = await inspectFormElements(page);

        console.log(
            "\n========== PAGE ELEMENT DATA ==========",
            elementData
        );

        // Inspect CAPTCHA separately.
        await inspectCaptcha(page);

    } finally {
        await browser.close();
    }
}

async function inspectFormElements(page: Page) {
    const results: Record<string, unknown> = {};

    for (const [elementName, selector] of Object.entries(selectors)) {
        const locator = page.locator(selector);
        const count = await locator.count();

        if (count === 0) {
            results[elementName] = {
                found: false,
                selector,
                message: "Element not found",
            };

            continue;
        }

        results[elementName] = {
            found: true,
            count,
            data: await locator.first().evaluate((element) => {
                const attributes: Record<string, string> = {};

                for (const attribute of Array.from(element.attributes)) {
                    attributes[attribute.name] = attribute.value;
                }

                const data: Record<string, unknown> = {
                    tagName: element.tagName,
                    attributes,
                    text: element.textContent?.trim() ?? "",
                    value: (element as HTMLInputElement).value ?? null,
                    placeholder: element.getAttribute("placeholder"),
                    className: element.getAttribute("class"),
                };

                if (element instanceof HTMLSelectElement) {
                    data.options = Array.from(element.options).map(
                        (option) => ({
                            text: option.text.trim(),
                            value: option.value,
                            selected: option.selected,
                            disabled: option.disabled,
                        })
                    );
                }

                return data;
            }),
        };
    }

    console.log(
        "\n========== FORM ELEMENT INSPECTION ==========\n",
        JSON.stringify(results, null, 2)
    );

    return results;
}

async function inspectCaptcha(page: Page) {
    const captcha = page.locator(selectors.captchaElement);

    console.log("\n========== CAPTCHA INSPECTION ==========");

    const count = await captcha.count();

    console.log("CAPTCHA COUNT:", count);

    if (count === 0) {
        console.log("CAPTCHA element not found.");
        return;
    }

    // Check the CAPTCHA element over multiple intervals.
    for (let i = 0; i < 5; i++) {
        const captchaData = await captcha.first().evaluate((element) => {
            const htmlElement = element as HTMLElement;
            const style = window.getComputedStyle(element);

            return {
                tagName: element.tagName,
                outerHTML: element.outerHTML,
                innerHTML: element.innerHTML,
                textContent: element.textContent?.trim() ?? "",
                innerText: htmlElement.innerText ?? "",
                visible: !!(
                    htmlElement.offsetWidth ||
                    htmlElement.offsetHeight ||
                    htmlElement.getClientRects().length
                ),
                display: style.display,
                visibility: style.visibility,
                backgroundImage: style.backgroundImage,
                childElements: Array.from(element.children).map((child) => ({
                    tagName: child.tagName,
                    outerHTML: child.outerHTML,
                })),
            };
        });

        console.log(
            `\nCAPTCHA CHECK ${i + 1}:`,
            JSON.stringify(captchaData, null, 2)
        );

        await page.waitForTimeout(1000);
    }

    // Check whether an image or canvas is present elsewhere.
    const captchaVisuals = await page.evaluate(() => {
        return {
            images: Array.from(document.querySelectorAll("img")).map(
                (img) => ({
                    src: img.getAttribute("src"),
                    alt: img.getAttribute("alt"),
                    className: img.className,
                    id: img.id,
                })
            ),

            canvases: Array.from(document.querySelectorAll("canvas")).map(
                (canvas) => ({
                    id: canvas.id,
                    className: canvas.className,
                    width: canvas.width,
                    height: canvas.height,
                })
            ),
        };
    });

    console.log(
        "\n========== CAPTCHA VISUAL ELEMENTS ==========",
        JSON.stringify(captchaVisuals, null, 2)
    );
}

main().catch((error) => {
    console.error("PLAYWRIGHT ERROR:", error);
    process.exitCode = 1;
});
