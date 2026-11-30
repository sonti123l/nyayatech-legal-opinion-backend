import { errors } from "playwright";
import type { Page } from "playwright";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { getBrowser, isHeadless, launchVisibleBrowser } from "../helpers/browser.js";
import { StatusCodes } from "../helpers/constants/statusCodes.js";
import type { EcSearchRequest } from "../validations/ecSearchSchema.js";
import { ecSessionStore } from "./ecSessionStore.js";

const EC_SEARCH_URL = "https://registration.ec.ap.gov.in/ecSearch";

// Backend endpoints the EC site's own frontend calls; we read their JSON instead of scraping HTML.
const SITE_API = {
    sroList: "/getSroList",
    properties: "/getPropertiesByDocNumAndSroCodeAndRegYear",
    linkDocuments: "/getLinkDocumentsByPropertyDetails",
    sendOtp: "/triggerOTPForVerification",
    ecStatement: "/getEcSearchDataByDocIdsAndSro",
};

const STEP_TIMEOUT_MS = 20_000;
// Building the statement for hundreds of documents can take the portal a while.
const STATEMENT_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 3;
// In visible mode, keep the final page on screen briefly before the window closes.
const VISIBLE_HOLD_MS = 3_000;
// What the EC portal enforces for its OTP.
const OTP_VALID_SECONDS = 180;
const OTP_RESEND_SECONDS = 20;

interface SiteApiEnvelope<T> {
    status: boolean;
    message: string;
    code: number;
    data: T;
}

type SiteProperty = Record<string, unknown> & { scheduleno: string };

interface SiteLinkDocuments {
    requestedData: Record<string, unknown>;
    documentList: Record<string, string[]>;
    totalRecords: number;
    requestNumber: string;
    sroCodes: string;
    sroName: string;
}

export type EcSearchStep =
    | "opening"
    | "document_form"
    | "schedules"
    | "applicant_form"
    | "records"
    | "done"
    | "otp_sending"
    | "otp_sent"
    | "otp_verifying"
    | "statement"
    | "pdf"
    | "ec_done"
    | "retrying";

export interface EcSearchProgress {
    step: EcSearchStep;
    message: string;
    attempt: number;
    /** JPEG data URL of what the browser shows at this step. */
    screenshot?: string;
}

export interface EcSearchOptions {
    onProgress?: (progress: EcSearchProgress) => void | Promise<void>;
    /** Attach a screenshot to each progress event. */
    screenshots?: boolean;
}

export class EcSearchError extends Error {
    public readonly retryable: boolean;

    constructor(
        message: string,
        public readonly status: ContentfulStatusCode,
        public readonly details?: unknown,
        retryable?: boolean
    ) {
        super(message);
        this.name = "EcSearchError";
        this.retryable =
            retryable ?? (status === StatusCodes.BAD_GATEWAY || status === StatusCodes.GATEWAY_TIMEOUT);
    }
}

type Reporter = (step: EcSearchStep, message: string, page?: Page) => Promise<void>;

function maskMobile(mobile: string): string {
    return `${mobile.slice(0, 2)}******${mobile.slice(-2)}`;
}

class EcSearchService {
    /**
     * Phase 1. Runs the AP e-Encumbrance search:
     * page 1 (doc no / year / SRO / captcha) → page 2 (pick schedule, Next)
     * → page 3 (applicant name / period / captcha) → linked document list.
     * With a mobile number it then selects all documents, sends the OTP and parks
     * the open browser page in a session until submitOtp() is called.
     * The site fails intermittently (5xx / steps never loading), so transient
     * failures retry the whole flow in a fresh context.
     */
    async search(input: EcSearchRequest, options: EcSearchOptions = {}) {
        const headless = isHeadless();
        const browser = headless ? await getBrowser() : await launchVisibleBrowser();
        let keepBrowser = false;
        let lastError: EcSearchError | undefined;

        try {
            for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                const report = this.createReporter(options, attempt);
                const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                let keepContext = false;

                try {
                    const page = await context.newPage();
                    page.setDefaultTimeout(STEP_TIMEOUT_MS);

                    const data = await this.runSearch(page, input, report);

                    if (!input.mobile_number) {
                        if (!headless) await page.waitForTimeout(VISIBLE_HOLD_MS);
                        return data;
                    }

                    await this.sendOtp(page, input.mobile_number, report);

                    const session = ecSessionStore.create({
                        page,
                        context,
                        ownBrowser: headless ? undefined : browser,
                        requestNumber: data.request_number,
                        mobileNumber: input.mobile_number,
                    });
                    keepContext = true;
                    keepBrowser = !headless;

                    return {
                        ...data,
                        ec_session: {
                            session_id: session.id,
                            mobile_masked: maskMobile(input.mobile_number),
                            otp_sent_at: new Date().toISOString(),
                            otp_valid_seconds: OTP_VALID_SECONDS,
                            resend_after_seconds: OTP_RESEND_SECONDS,
                        },
                    };
                } catch (error) {
                    const ecError = this.toEcError(error);
                    if (!ecError.retryable) throw ecError;
                    lastError = ecError;
                    console.warn(`EC search attempt ${attempt}/${MAX_ATTEMPTS} failed: ${ecError.message}`);

                    if (attempt < MAX_ATTEMPTS) {
                        await report("retrying", `EC portal error (${ecError.message}). Retrying, attempt ${attempt + 1} of ${MAX_ATTEMPTS}…`);
                    }
                } finally {
                    if (!keepContext) await context.close().catch(() => {});
                }
            }

            throw lastError!;
        } finally {
            if (!headless && !keepBrowser) await browser.close().catch(() => {});
        }
    }

    /**
     * Phase 2. Enters the OTP on the parked page, opens the EC statement and
     * renders it to PDF (what the portal's "Print" button prints).
     * A wrong OTP keeps the session so the user can retry or resend.
     */
    async submitOtp(sessionId: string, otp: string, options: EcSearchOptions = {}) {
        const session = this.getSession(sessionId);
        session.busy = true;
        const { page } = session;
        const report = this.createReporter(options, 1);
        let succeeded = false;

        try {
            // A previous attempt may already have reached the statement page (e.g. the
            // PDF step failed): then go straight to printing instead of re-submitting.
            if (!/\/GenerateDetails/.test(page.url())) {
                await report("otp_verifying", "Verifying the OTP on the EC portal…");
                await page.locator('[name="otp"]').fill(otp);

                try {
                    await this.captureSiteApi(
                        page,
                        SITE_API.ecStatement,
                        () => page.getByRole("button", { name: "Submit", exact: true }).click(),
                        StatusCodes.UNPROCESSABLE_ENTITY,
                        STATEMENT_TIMEOUT_MS
                    );
                } catch (error) {
                    if (error instanceof EcSearchError && error.status === StatusCodes.UNPROCESSABLE_ENTITY) {
                        throw new EcSearchError(
                            `The EC portal rejected the OTP ("${error.message}"). Check the OTP, or resend a new one if it has expired.`,
                            StatusCodes.UNPROCESSABLE_ENTITY,
                            error.details,
                            false
                        );
                    }
                    throw error;
                }

                await page.waitForURL(/\/GenerateDetails/, { timeout: 60_000 });
            }

            await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
            await report("statement", "EC statement generated. Preparing the printable PDF…", page);

            const pdf = await this.renderPdf(page);
            const fileName = `EC-${session.requestNumber}.pdf`;
            const pdfId = await ecSessionStore.savePdf(pdf, fileName);
            await report("ec_done", "Encumbrance certificate ready.", page);

            if (session.ownBrowser) await page.waitForTimeout(VISIBLE_HOLD_MS);
            succeeded = true;

            return {
                request_number: session.requestNumber,
                pdf_id: pdfId,
                pdf_url: `/igrs/ec/pdf/${pdfId}`,
                file_name: fileName,
                size_bytes: pdf.length,
                // Sent inline so viewing/downloading never depends on server memory.
                pdf_base64: pdf.toString("base64"),
            };
        } catch (error) {
            const ecError = this.toEcError(error, false);
            // Keep the portal page open for a retry/resend unless the browser is gone.
            const sessionAlive = !page.isClosed();
            throw new EcSearchError(
                ecError.message,
                ecError.status,
                { ...(typeof ecError.details === "object" && ecError.details ? ecError.details : {}), session_alive: sessionAlive },
                false
            );
        } finally {
            session.busy = false;
            if (succeeded || page.isClosed()) await ecSessionStore.close(sessionId);
        }
    }

    /** Clicks "Resend OTP" on the parked page (the portal allows it every 20 s). */
    async resendOtp(sessionId: string) {
        const session = this.getSession(sessionId);
        session.busy = true;

        try {
            const button = session.page.getByRole("button", { name: /Resend/ });
            if ((await button.count()) === 0 || (await button.isDisabled())) {
                const label = (await button.first().innerText().catch(() => "")).trim();
                throw new EcSearchError(
                    label ? `Please wait: ${label}.` : "OTP cannot be resent yet.",
                    StatusCodes.TOO_MANY_REQUESTS
                );
            }

            await this.captureSiteApi(session.page, SITE_API.sendOtp, () => button.click(), StatusCodes.UNPROCESSABLE_ENTITY);

            return {
                mobile_masked: maskMobile(session.mobileNumber),
                otp_sent_at: new Date().toISOString(),
                otp_valid_seconds: OTP_VALID_SECONDS,
                resend_after_seconds: OTP_RESEND_SECONDS,
            };
        } catch (error) {
            throw this.toEcError(error, false);
        } finally {
            session.busy = false;
        }
    }

    async cancel(sessionId: string) {
        await ecSessionStore.close(sessionId);
    }

    private getSession(sessionId: string) {
        const session = ecSessionStore.get(sessionId);
        if (!session) {
            throw new EcSearchError(
                "This EC session is no longer open (it timed out after 10 minutes, was cancelled, or the backend restarted). Please run the search again.",
                StatusCodes.GONE,
                undefined,
                false
            );
        }
        if (session.busy) {
            throw new EcSearchError("This EC session is busy. Please wait.", StatusCodes.CONFLICT, undefined, false);
        }
        return session;
    }

    private createReporter(options: EcSearchOptions, attempt: number): Reporter {
        return async (step, message, page) => {
            if (!options.onProgress) return;

            let screenshot: string | undefined;
            if (options.screenshots && page) {
                try {
                    const image = await page.screenshot({ type: "jpeg", quality: 55 });
                    screenshot = `data:image/jpeg;base64,${image.toString("base64")}`;
                } catch {
                    // A failed screenshot must never break the search.
                }
            }

            await options.onProgress({ step, message, attempt, screenshot });
        };
    }

    private toEcError(error: unknown, retryable?: boolean): EcSearchError {
        if (error instanceof EcSearchError) {
            return retryable === false && error.retryable
                ? new EcSearchError(error.message, error.status, error.details, false)
                : error;
        }
        if (error instanceof errors.TimeoutError) {
            return new EcSearchError(
                "The EC site did not respond in time.",
                StatusCodes.GATEWAY_TIMEOUT,
                { cause: error.message },
                retryable
            );
        }
        return new EcSearchError(
            "Failed while navigating the EC site.",
            StatusCodes.BAD_GATEWAY,
            { cause: error instanceof Error ? error.message : String(error) },
            retryable
        );
    }

    private async runSearch(page: Page, input: EcSearchRequest, report: Reporter) {
        await report("opening", "Opening the AP e-Encumbrance portal…");
        const properties = await this.submitDocumentForm(page, input, report);

        const scheduleIndex = this.pickSchedule(properties, input.schedule_no);
        const schedule = properties[scheduleIndex]!.scheduleno;
        await report("schedules", `Found ${properties.length} schedule(s). Opening schedule ${schedule}…`, page);
        await this.openSchedule(page, scheduleIndex);

        const result = await this.submitApplicantForm(page, input, report);
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

        const documents = Object.entries(result.documentList).map(([documentId, linked]) => ({
            document_id: documentId,
            linked_documents: linked,
        }));
        await report("done", `Retrieved ${documents.length} documents (${result.totalRecords} records).`, page);

        return {
            request_number: result.requestNumber,
            sro_code: result.sroCodes,
            sro_name: result.sroName,
            selected_schedule: schedule,
            schedules: properties.map((p) => deepTrim(p)),
            property: deepTrim(result.requestedData),
            total_records: result.totalRecords,
            documents,
        };
    }

    // Page 1: encumbrance type, document number, year, SRO, captcha.
    private async submitDocumentForm(page: Page, input: EcSearchRequest, report: Reporter): Promise<SiteProperty[]> {
        // "networkidle" sometimes never arrives on this portal; instead wait for the
        // form and for the SRO list the dropdown is filled from.
        const sroListLoaded = page.waitForResponse(
            (r) => r.url().includes(SITE_API.sroList) && r.request().method() === "POST"
        );
        await page.goto(EC_SEARCH_URL, { waitUntil: "domcontentloaded" });
        await sroListLoaded;

        const form = page.locator("#encumbranceServiceForm");
        await form.locator("#typeSelectId").waitFor();
        await form.locator("#typeSelectId").selectOption(input.document_type);
        await form.locator('[name="docMemoNo"]').fill(String(input.document_number));
        await form.locator('[name="yearOfRegistration"]').fill(String(input.document_year));
        await this.selectSro(page, input.sro_no);
        await form.locator('[name="captchaVal"]').fill(await this.readCaptcha(page));

        await report(
            "document_form",
            `Searching document ${input.document_number}/${input.document_year} at SRO ${input.sro_no}…`,
            page
        );

        const body = await this.captureSiteApi<{ propertyList: SiteProperty[] }>(
            page,
            SITE_API.properties,
            () => form.locator('button[type="submit"]').click()
        );

        const properties = body.data?.propertyList ?? [];
        if (properties.length === 0) {
            throw new EcSearchError(
                `No property found for document ${input.document_number}/${input.document_year} at SRO ${input.sro_no}.`,
                StatusCodes.NOT_FOUND
            );
        }

        await page.waitForURL(/\/EDetails/);
        await page.getByRole("button", { name: "Next", exact: true }).first().waitFor();
        return properties;
    }

    // SRO is a react-select; options look like "REPALLI(712)".
    private async selectSro(page: Page, sroCode: number) {
        const input = page.locator("#sroSelectId input.react-select__input");
        await input.fill(String(sroCode));

        // The /getSroList response lands before React renders the options, so the menu
        // briefly shows "No options". Wait for the matching option itself, not the first menu state.
        const option = page.locator(".react-select__option", { hasText: `(${sroCode})` });
        const found = await option
            .first()
            .waitFor({ timeout: 10_000 })
            .then(() => true)
            .catch(() => false);

        if (!found) {
            throw new EcSearchError(
                `SRO code ${sroCode} is not in the EC site's SRO list.`,
                StatusCodes.UNPROCESSABLE_ENTITY,
                { sro_no: "Unknown SRO code" }
            );
        }

        await option.first().click();
    }

    private pickSchedule(properties: SiteProperty[], scheduleNo?: string): number {
        if (!scheduleNo) return 0;

        const index = properties.findIndex(
            (p) => String(p.scheduleno).trim().toUpperCase() === scheduleNo.toUpperCase()
        );

        if (index === -1) {
            throw new EcSearchError(
                `Schedule ${scheduleNo} not found for this document.`,
                StatusCodes.UNPROCESSABLE_ENTITY,
                { schedule_no: "Unknown schedule", available: properties.map((p) => p.scheduleno) }
            );
        }

        return index;
    }

    // Page 2: one row per schedule, each with its own "Next" button (same order as propertyList).
    private async openSchedule(page: Page, index: number) {
        await page.getByRole("button", { name: "Next", exact: true }).nth(index).click();
    }

    // Page 3: applicant name, optional period of search, captcha.
    private async submitApplicantForm(page: Page, input: EcSearchRequest, report: Reporter): Promise<SiteLinkDocuments> {
        const nameInput = page.locator('[name="applicantName"]');
        await nameInput.waitFor();

        // Page 3 loads the SRO's server dates and regenerates the captcha after it
        // renders; filling too early submits a stale captcha / empty period.
        await page.waitForFunction(() => {
            const from = document.querySelector<HTMLInputElement>('[name="periodOfSearchFrom"]');
            return !!from?.value;
        });
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

        const form = page.locator("form", { has: nameInput });
        await nameInput.fill(input.name);
        if (input.period_from) await form.locator('[name="periodOfSearchFrom"]').fill(input.period_from);
        if (input.period_to) await form.locator('[name="periodOfSearchTo"]').fill(input.period_to);
        await form.locator('[name="captchaVal"]').fill(await this.readCaptcha(page));

        await report("applicant_form", `Submitting applicant "${input.name}" and fetching records…`, page);

        const body = await this.captureSiteApi<SiteLinkDocuments>(
            page,
            SITE_API.linkDocuments,
            () => form.locator('button[type="submit"]').click()
        );

        await report("records", "Records received. Rendering the document list…");
        return body.data;
    }

    // Results page: select every document for the statement, enter mobile, send OTP.
    private async sendOtp(page: Page, mobile: string, report: Reporter) {
        await report("otp_sending", `Selecting all documents and sending an OTP to ${maskMobile(mobile)}…`);

        await page.locator("#selectAllId").check();
        await page.locator('[name="mobileNumber"]').fill(mobile);

        // Dev/testing only: answer "Send OTP" locally so no SMS is sent. Any OTP
        // submitted afterwards is rejected by the portal, which exercises the error path.
        if (process.env.EC_FAKE_OTP_SEND === "true") {
            await page.route(`**${SITE_API.sendOtp}`, (route) =>
                route.fulfill({
                    status: 200,
                    contentType: "application/json",
                    body: JSON.stringify({ status: true, message: "OTP sent (EC_FAKE_OTP_SEND)", code: 200, data: null }),
                })
            );
        }

        try {
            const body = await this.captureSiteApi(
                page,
                SITE_API.sendOtp,
                () => page.getByRole("button", { name: "Send OTP", exact: true }).click(),
                StatusCodes.UNPROCESSABLE_ENTITY
            );
            // The portal can report success without an SMS arriving; keep its exact reply for diagnosis.
            console.info(`EC Send OTP to ${maskMobile(mobile)}: code=${body.code} message="${body.message}"`);
        } catch (error) {
            console.warn(`EC Send OTP to ${maskMobile(mobile)} failed:`, error instanceof Error ? error.message : error);
            // Never retry the whole search here: that would send the user a second OTP.
            const ecError = this.toEcError(error, false);
            throw new EcSearchError(`Could not send the OTP: ${ecError.message}`, ecError.status, ecError.details, false);
        }

        await report("otp_sent", `OTP sent to ${maskMobile(mobile)}. Enter it to download the EC.`, page);
    }

    /**
     * Prints the EC statement page to PDF. Visible (headed) Chromium cannot print
     * to PDF, so in that mode the page's rendered HTML is re-printed headlessly.
     */
    private async renderPdf(page: Page): Promise<Buffer> {
        const pdfOptions = {
            format: "A4",
            printBackground: true,
            margin: { top: "10mm", bottom: "10mm", left: "8mm", right: "8mm" },
        } as const;

        if (isHeadless()) {
            await page.emulateMedia({ media: "print" });
            return page.pdf(pdfOptions);
        }

        const origin = new URL(page.url()).origin;
        // Drop scripts (the SPA would re-route without its state) and `crossorigin`
        // (stylesheets would be CORS-blocked from about:blank); resolve assets via <base>.
        const html = (await page.content())
            .replace(/<script\b[\s\S]*?<\/script>/gi, "")
            .replace(/\scrossorigin(="[^"]*")?/gi, "")
            .replace(/<head>/i, `<head><base href="${origin}/">`);

        const headless = await getBrowser();
        const context = await headless.newContext();
        try {
            const printPage = await context.newPage();
            await printPage.setContent(html, { waitUntil: "networkidle" });
            await printPage.emulateMedia({ media: "print" });
            return await printPage.pdf(pdfOptions);
        } finally {
            await context.close();
        }
    }

    // The captcha is rendered as plain text, so we read it straight from the DOM.
    private async readCaptcha(page: Page): Promise<string> {
        const captcha = page.locator(".captchaText").last();
        await page.waitForFunction(
            () => {
                const spans = document.querySelectorAll(".captchaText");
                return (spans[spans.length - 1]?.textContent?.trim().length ?? 0) > 0;
            }
        );
        return (await captcha.innerText()).trim();
    }

    /**
     * Performs `action` and returns the JSON of the matching site API response.
     * `rejectedStatus` is used when the site answers `status: false`.
     */
    private async captureSiteApi<T>(
        page: Page,
        endpoint: string,
        action: () => Promise<void>,
        rejectedStatus: ContentfulStatusCode = StatusCodes.BAD_GATEWAY,
        timeoutMs: number = STEP_TIMEOUT_MS
    ): Promise<SiteApiEnvelope<T>> {
        const [response] = await Promise.all([
            page.waitForResponse(
                (r) => r.url().includes(endpoint) && r.request().method() === "POST",
                { timeout: timeoutMs }
            ),
            action(),
        ]);

        // The portal answers business errors (e.g. a wrong OTP) with HTTP 400 and a JSON
        // body like {"status":false,"message":"Invalid data to process request."}.
        const body = (await response.json().catch(() => null)) as SiteApiEnvelope<T> | null;

        if (!response.ok()) {
            if (response.status() < 500 && body && body.status === false && body.message) {
                throw new EcSearchError(body.message, rejectedStatus, {
                    site_code: body.code,
                    http_status: response.status(),
                });
            }
            throw new EcSearchError(
                `EC site returned HTTP ${response.status()} for ${endpoint}.`,
                StatusCodes.BAD_GATEWAY
            );
        }

        if (!body) {
            throw new EcSearchError(`EC site sent an unreadable response for ${endpoint}.`, StatusCodes.BAD_GATEWAY);
        }
        if (!body.status) {
            throw new EcSearchError(
                body.message || "EC site rejected the request.",
                rejectedStatus,
                { site_code: body.code }
            );
        }

        return body;
    }
}

// The site pads many string fields with trailing spaces.
function deepTrim<T>(value: T): T {
    if (typeof value === "string") return value.trim() as T;
    if (Array.isArray(value)) return value.map(deepTrim) as T;
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, deepTrim(v)])
        ) as T;
    }
    return value;
}

export const ecSearchService = new EcSearchService();
