
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { scrappingController } from '../controllers/scrappingController.js';
import type { ControllerResponse } from '../controllers/scrappingController.js';
import { getStatusMessage } from '../helpers/constants/messageForStatusCodes.js';
import { StatusCodes } from '../helpers/constants/statusCodes.js';
import type { EcSearchOptions } from '../services/ecSearchService.js';
import { ecSessionStore } from '../services/ecSessionStore.js';

const app = new Hono();

async function readJson(c: Context): Promise<{ ok: true; body: unknown } | { ok: false }> {
    try {
        return { ok: true, body: await c.req.json() };
    } catch {
        return { ok: false };
    }
}

const badJson = {
    message: getStatusMessage(StatusCodes.BAD_REQUEST),
    status: StatusCodes.BAD_REQUEST
};

/**
 * Streams a long-running EC task as Server-Sent Events so the UI can show live progress:
 *   event: progress  data: { step, message, attempt, screenshot? }
 *   event: result    data: { message, status, data }   (always last)
 * Add ?screenshots=false to skip the per-step screenshots.
 */
function streamTask(c: Context, task: (options: EcSearchOptions) => Promise<ControllerResponse>) {
    const screenshots = c.req.query('screenshots') !== 'false';

    return streamSSE(c, async (stream) => {
        const response = await task({
            screenshots,
            onProgress: async (progress) => {
                if (stream.aborted) return;
                await stream.writeSSE({ event: 'progress', data: JSON.stringify(progress) });
            }
        });

        if (!stream.aborted) {
            await stream.writeSSE({ event: 'result', data: JSON.stringify(response) });
        }
    });
}

// Plain request/response: waits for the whole search, returns the result.
app.post('/scrap', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json(badJson, StatusCodes.BAD_REQUEST);

    const response = await scrappingController.ECSearch(parsed.body);
    return c.json(response, response.status);
});

// Search with live progress. With mobile_number, ends with an OTP sent and an ec_session to continue.
app.post('/scrap/stream', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json(badJson, StatusCodes.BAD_REQUEST);

    return streamTask(c, (options) => scrappingController.ECSearch(parsed.body, options));
});

// Submit the OTP for a parked session; streams progress and ends with the EC PDF link.
app.post('/ec/:sessionId/otp/stream', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json(badJson, StatusCodes.BAD_REQUEST);

    const sessionId = c.req.param('sessionId');
    return streamTask(c, (options) => scrappingController.ECSubmitOtp(sessionId, parsed.body, options));
});

app.post('/ec/:sessionId/resend-otp', async (c) => {
    const response = await scrappingController.ECResendOtp(c.req.param('sessionId'));
    return c.json(response, response.status);
});

app.delete('/ec/:sessionId', async (c) => {
    const response = await scrappingController.ECCancel(c.req.param('sessionId'));
    return c.json(response, response.status);
});

// The generated EC as a PDF (inline, so it can be shown in an iframe). ?download=1 to save.
app.get('/ec/pdf/:pdfId', async (c) => {
    const pdf = await ecSessionStore.getPdf(c.req.param('pdfId'));
    if (!pdf) {
        return c.json({
            message: 'This EC PDF has expired or does not exist.',
            status: StatusCodes.NOT_FOUND
        }, StatusCodes.NOT_FOUND);
    }

    const disposition = c.req.query('download') ? 'attachment' : 'inline';
    return c.body(new Uint8Array(pdf.data), 200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${disposition}; filename="${pdf.fileName}"`,
        'Cache-Control': 'private, no-store'
    });
});

/* -------------------- Prohibited Properties (Sec. 22-A) -------------------- */

app.get('/pp/districts', async (c) => {
    const response = await scrappingController.PPDistricts();
    return c.json(response, response.status);
});

// ?district=07
app.get('/pp/mandals', async (c) => {
    const response = await scrappingController.PPMandals(c.req.query());
    return c.json(response, response.status);
});

// ?district=07&mandal=34
app.get('/pp/villages', async (c) => {
    const response = await scrappingController.PPVillages(c.req.query());
    return c.json(response, response.status);
});

// { type: "rural", village_code, survey_no, sub_survey_no? } | { type: "urban", village_code, door_no }
app.post('/pp/search', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json(badJson, StatusCodes.BAD_REQUEST);

    const response = await scrappingController.PPSearch(parsed.body);
    return c.json(response, response.status);
});

export const scrappingRouter = app;

