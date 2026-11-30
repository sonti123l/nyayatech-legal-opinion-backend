import { StatusCodes } from "../helpers/constants/statusCodes.js";
import type { PpSearchRequest } from "../validations/prohibitedPropertySchema.js";
import { EcSearchError } from "./ecSearchService.js";

/**
 * AP IGRS "Prohibited Properties" lookup (https://registration.ap.gov.in/igrs/ppProperty).
 * The page is a React app over a public JSON API with no captcha or session,
 * so we call that API directly instead of driving a browser.
 */
const SITE_BASE = "https://registration.ap.gov.in/igrspi/v1/mvHandle";
const SITE_PAGE = "https://registration.ap.gov.in/igrs/ppProperty";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 3;
// District / mandal / village lists change rarely; cache them in memory.
const MASTER_TTL_MS = 12 * 60 * 60 * 1000;

interface SiteEnvelope<T> {
    status: boolean;
    message: string;
    code: string;
    data: T;
}

interface SiteDistrict { DISTRICT_CODE: string; DISTRICT_NAME: string }
interface SiteMandal { MANDAL_CODE: string; MANDAL_NAME: string }
interface SiteVillage { VILLAGE_NAME: string; WEBLAND_CODE: string }

interface SiteRecord {
    SURVEY_NO?: string | null;
    SUB_SURVEY_NO?: string | null;
    DOOR_NO?: string | null;
    EXTENT: number | null;
    NOTI_GAZ_NO: string | null;
    NOTI_GAZ_DT: string | null;
    OTH_REF: string | null;
    H_NAME: string | null;
    VILLAGE_CODE: string;
    VILLAGE_NAME: string;
}

export interface PpOption { code: string; name: string }

export interface PpRecord {
    /** Survey no. (rural, e.g. "4/0") or door no. (urban, e.g. "0-8-40"). */
    property_no: string;
    extent: number | null;
    /** Acres for rural land, square yards for urban property. */
    unit: "Acres" | "Sq.Yards";
    village_code: string;
    village_name: string;
    notification_no: string | null;
    notification_date: string | null;
    other_reference: string | null;
    holder_name: string | null;
}

export interface PpSearchResult {
    type: PpSearchRequest["type"];
    village_code: string;
    query: string;
    prohibited: boolean;
    total: number;
    records: PpRecord[];
    source_url: string;
    checked_at: string;
}

/** The portal fills empty cells with "-"; treat those as missing. */
function clean(value: string | null | undefined): string | null {
    const v = value?.trim();
    return v && v !== "-" ? v : null;
}

function toRecord(row: SiteRecord, type: PpSearchRequest["type"]): PpRecord {
    const propertyNo =
        type === "rural"
            ? [clean(row.SURVEY_NO), clean(row.SUB_SURVEY_NO)].filter(Boolean).join("/")
            : clean(row.DOOR_NO) ?? "";

    return {
        property_no: propertyNo,
        extent: row.EXTENT,
        unit: type === "rural" ? "Acres" : "Sq.Yards",
        village_code: row.VILLAGE_CODE,
        village_name: row.VILLAGE_NAME,
        notification_no: clean(row.NOTI_GAZ_NO),
        notification_date: clean(row.NOTI_GAZ_DT),
        other_reference: clean(row.OTH_REF),
        holder_name: clean(row.H_NAME),
    };
}

/** "10/2" or "10-2" → survey 10, sub-survey 2; an explicit sub_survey_no wins. */
function splitSurvey(surveyNo: string, subSurveyNo?: string) {
    if (surveyNo === "*") return { survey: "*", sub: "" };
    const [survey, sub = ""] = surveyNo.split(/[/-]/, 2).map((s) => s.trim());
    return { survey, sub: subSurveyNo?.trim() || sub };
}

class ProhibitedPropertyService {
    private cache = new Map<string, { expires: number; value: unknown }>();

    async districts(): Promise<PpOption[]> {
        return this.cached("districts", async () => {
            const rows = await this.get<SiteDistrict[]>("/getDist");
            return rows
                .map((r) => ({ code: r.DISTRICT_CODE, name: r.DISTRICT_NAME }))
                .sort((a, b) => a.name.localeCompare(b.name));
        });
    }

    async mandals(district: string): Promise<PpOption[]> {
        return this.cached(`mandals:${district}`, async () => {
            const rows = await this.get<SiteMandal[]>("/getMandal", { DISTRICT_CODE: district });
            return rows
                .map((r) => ({ code: r.MANDAL_CODE, name: r.MANDAL_NAME }))
                .sort((a, b) => a.name.localeCompare(b.name));
        });
    }

    async villages(district: string, mandal: string): Promise<PpOption[]> {
        return this.cached(`villages:${district}:${mandal}`, async () => {
            const rows = await this.get<SiteVillage[]>("/getVillage", {
                DISTRICT_CODE: district,
                MANDAL_CODE: mandal,
            });
            return rows
                .map((r) => ({ code: r.WEBLAND_CODE, name: r.VILLAGE_NAME }))
                .sort((a, b) => a.name.localeCompare(b.name));
        });
    }

    async search(input: PpSearchRequest): Promise<PpSearchResult> {
        let rows: SiteRecord[];
        let query: string;

        // The portal's own page leaves out the number parameter(s) when "*" is entered.
        if (input.type === "rural") {
            const { survey, sub } = splitSurvey(input.survey_no, input.sub_survey_no);
            query = survey === "*" ? "*" : [survey, sub].filter(Boolean).join("/");
            rows = await this.get<SiteRecord[]>(
                "/getProbhitedRuralReport",
                survey === "*"
                    ? { VILL_CODE: input.village_code }
                    : { SURVEY_NO: survey, SUB_SURVEY_NO: sub, VILL_CODE: input.village_code }
            );
        } else {
            query = input.door_no;
            rows = await this.get<SiteRecord[]>(
                "/getProbhitedUrbanReport",
                input.door_no === "*"
                    ? { VILL_CODE: input.village_code }
                    : { VILL_CODE: input.village_code, DOOR_NO: input.door_no }
            );
        }

        const records = (rows ?? []).map((row) => toRecord(row, input.type));

        return {
            type: input.type,
            village_code: input.village_code,
            query,
            prohibited: records.length > 0,
            total: records.length,
            records,
            source_url: SITE_PAGE,
            checked_at: new Date().toISOString(),
        };
    }

    private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
        const hit = this.cache.get(key);
        if (hit && hit.expires > Date.now()) return hit.value as T;

        const value = await load();
        this.cache.set(key, { value, expires: Date.now() + MASTER_TTL_MS });
        return value;
    }

    /** GET a portal endpoint and unwrap its {status, message, data} envelope, retrying transient failures. */
    private async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
        const url = new URL(SITE_BASE + path);
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

        let lastError: EcSearchError | undefined;

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                const response = await fetch(url, {
                    headers: { accept: "application/json, text/plain, */*", referer: SITE_PAGE },
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });

                const body = (await response.json().catch(() => null)) as SiteEnvelope<T> | null;

                if (response.status >= 500) {
                    throw new EcSearchError(`IGRS portal returned HTTP ${response.status}.`, StatusCodes.BAD_GATEWAY);
                }
                if (!body) {
                    throw new EcSearchError("IGRS portal sent an unreadable response.", StatusCodes.BAD_GATEWAY);
                }
                if (!response.ok || !body.status) {
                    // A business rejection: retrying won't change it.
                    throw new EcSearchError(
                        body.message || "IGRS portal rejected the request.",
                        StatusCodes.UNPROCESSABLE_ENTITY,
                        { site_code: body.code, http_status: response.status },
                        false
                    );
                }

                return body.data;
            } catch (error) {
                const ppError =
                    error instanceof EcSearchError
                        ? error
                        : error instanceof DOMException && error.name === "TimeoutError"
                          ? new EcSearchError("The IGRS portal did not respond in time.", StatusCodes.GATEWAY_TIMEOUT)
                          : new EcSearchError("Could not reach the IGRS portal.", StatusCodes.BAD_GATEWAY, {
                                cause: error instanceof Error ? error.message : String(error),
                                // undici hides the real reason (ECONNRESET, ETIMEDOUT, ...) in error.cause
                                detail:
                                    error instanceof Error && error.cause instanceof Error
                                        ? `${(error.cause as NodeJS.ErrnoException).code ?? ""} ${error.cause.message}`.trim()
                                        : undefined,
                            });

                if (!ppError.retryable) throw ppError;
                lastError = ppError;
                console.warn(`Prohibited-property ${path} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${ppError.message}`);
                if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, 500 * attempt));
            }
        }

        throw lastError!;
    }
}

export const prohibitedPropertyService = new ProhibitedPropertyService();
