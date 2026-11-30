import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";

// A search that has sent an OTP stays parked here (browser page still open on the
// EC portal) until the user submits the OTP, cancels, or the session times out.
const SESSION_TTL_MS = 10 * 60_000;
// Generated EC PDFs are cached in memory and also written to disk, so the
// download link keeps working after a backend restart (tsx watch restarts on every save).
const PDF_TTL_MS = 30 * 60_000;
const PDF_DIR = path.resolve(process.env.EC_PDF_DIR ?? "storage/ec-pdfs");
const PDF_ID_RE = /^[0-9a-f-]{36}$/;

export interface EcSession {
    id: string;
    page: Page;
    context: BrowserContext;
    /** Set in visible mode, where each search owns its browser window. */
    ownBrowser?: Browser;
    requestNumber: string;
    mobileNumber: string;
    busy: boolean;
    timer: NodeJS.Timeout;
}

type NewSession = Omit<EcSession, "id" | "busy" | "timer">;

const sessions = new Map<string, EcSession>();
const pdfs = new Map<string, { data: Buffer; fileName: string; timer: NodeJS.Timeout }>();

function expireAfter(ms: number, fn: () => void): NodeJS.Timeout {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
}

export const ecSessionStore = {
    create(input: NewSession): EcSession {
        const id = randomUUID();
        const session: EcSession = {
            ...input,
            id,
            busy: false,
            timer: expireAfter(SESSION_TTL_MS, () => void ecSessionStore.close(id)),
        };
        sessions.set(id, session);
        return session;
    },

    /** Returns the session and extends its lifetime. */
    get(id: string): EcSession | undefined {
        const session = sessions.get(id);
        if (session) {
            clearTimeout(session.timer);
            session.timer = expireAfter(SESSION_TTL_MS, () => void ecSessionStore.close(id));
        }
        return session;
    },

    async close(id: string): Promise<void> {
        const session = sessions.get(id);
        if (!session) return;

        sessions.delete(id);
        clearTimeout(session.timer);
        await session.context.close().catch(() => {});
        if (session.ownBrowser) await session.ownBrowser.close().catch(() => {});
    },

    async closeAll(): Promise<void> {
        await Promise.all([...sessions.keys()].map((id) => ecSessionStore.close(id)));
    },

    async savePdf(data: Buffer, fileName: string): Promise<string> {
        const id = randomUUID();
        pdfs.set(id, { data, fileName, timer: expireAfter(PDF_TTL_MS, () => pdfs.delete(id)) });

        try {
            await mkdir(PDF_DIR, { recursive: true });
            await writeFile(path.join(PDF_DIR, `${id}.pdf`), data);
            await writeFile(path.join(PDF_DIR, `${id}.json`), JSON.stringify({ fileName, createdAt: new Date().toISOString() }));
        } catch (error) {
            console.error("Could not write EC PDF to disk:", error);
        }

        return id;
    },

    /** From memory, else from disk (e.g. after a restart). */
    async getPdf(id: string): Promise<{ data: Buffer; fileName: string } | undefined> {
        const cached = pdfs.get(id);
        if (cached) return cached;
        if (!PDF_ID_RE.test(id)) return undefined;

        try {
            const data = await readFile(path.join(PDF_DIR, `${id}.pdf`));
            const meta = JSON.parse(await readFile(path.join(PDF_DIR, `${id}.json`), "utf8").catch(() => "{}"));
            return { data, fileName: meta.fileName ?? `EC-${id}.pdf` };
        } catch {
            return undefined;
        }
    },
};
