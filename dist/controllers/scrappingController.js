import { z } from "zod";
import { getStatusMessage } from "../helpers/constants/messageForStatusCodes.js";
import { StatusCodes } from "../helpers/constants/statusCodes.js";
import { EcSearchError, ecSearchService } from "../services/ecSearchService.js";
import { ecOtpSchema, ecSearchSchema } from "../validations/ecSearchSchema.js";
import { prohibitedPropertyService } from "../services/prohibitedPropertyService.js";
import { ppMandalQuerySchema, ppSearchSchema, ppVillageQuerySchema } from "../validations/prohibitedPropertySchema.js";
function validationFailed(error) {
    return {
        message: getStatusMessage(StatusCodes.UNPROCESSABLE_ENTITY),
        status: StatusCodes.UNPROCESSABLE_ENTITY,
        data: z.flattenError(error).fieldErrors,
    };
}
async function run(task) {
    try {
        const data = await task();
        return { message: getStatusMessage(StatusCodes.OK), status: StatusCodes.OK, data };
    }
    catch (error) {
        if (error instanceof EcSearchError) {
            return { message: error.message, status: error.status, data: error.details };
        }
        console.error("IGRS request failed:", error);
        return {
            message: getStatusMessage(StatusCodes.INTERNAL_SERVER_ERROR),
            status: StatusCodes.INTERNAL_SERVER_ERROR,
        };
    }
}
class ScrappingController {
    async ECSearch(body, options = {}) {
        const parsed = ecSearchSchema.safeParse(body);
        if (!parsed.success)
            return validationFailed(parsed.error);
        return run(() => ecSearchService.search(parsed.data, options));
    }
    async ECSubmitOtp(sessionId, body, options = {}) {
        const parsed = ecOtpSchema.safeParse(body);
        if (!parsed.success)
            return validationFailed(parsed.error);
        return run(() => ecSearchService.submitOtp(sessionId, parsed.data.otp, options));
    }
    async ECResendOtp(sessionId) {
        return run(() => ecSearchService.resendOtp(sessionId));
    }
    async ECCancel(sessionId) {
        return run(() => ecSearchService.cancel(sessionId));
    }
    /* ---------------------- Prohibited Properties (22-A) ---------------------- */
    async PPDistricts() {
        return run(() => prohibitedPropertyService.districts());
    }
    async PPMandals(query) {
        const parsed = ppMandalQuerySchema.safeParse(query);
        if (!parsed.success)
            return validationFailed(parsed.error);
        return run(() => prohibitedPropertyService.mandals(parsed.data.district));
    }
    async PPVillages(query) {
        const parsed = ppVillageQuerySchema.safeParse(query);
        if (!parsed.success)
            return validationFailed(parsed.error);
        return run(() => prohibitedPropertyService.villages(parsed.data.district, parsed.data.mandal));
    }
    async PPSearch(body) {
        const parsed = ppSearchSchema.safeParse(body);
        if (!parsed.success)
            return validationFailed(parsed.error);
        return run(() => prohibitedPropertyService.search(parsed.data));
    }
    async GetPersonSearchThroughPhoneNumber(phone_number) {
    }
}
export const scrappingController = new ScrappingController();
