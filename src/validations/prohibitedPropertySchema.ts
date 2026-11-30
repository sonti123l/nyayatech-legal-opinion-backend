import { z } from "zod";

// Codes as the IGRS portal sends them: district "07", mandal "34", village (Webland code) "0734009".
const districtCode = z.string().trim().regex(/^\d{1,3}$/, "Select a district");
const mandalCode = z.string().trim().regex(/^\d{1,3}$/, "Select a mandal");
const villageCode = z.string().trim().regex(/^\d{5,10}$/, "Select a village");

export const ppMandalQuerySchema = z.object({ district: districtCode });

export const ppVillageQuerySchema = z.object({ district: districtCode, mandal: mandalCode });

/**
 * Prohibited Properties (Sec. 22-A) search.
 * rural  → by survey number ("10", "10/2", or "*" for every survey number in the village)
 * urban  → by door number ("0-8-40", or "*" for every door number in the village)
 */
export const ppSearchSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("rural"),
        village_code: villageCode,
        survey_no: z.string().trim().min(1, "Enter a survey number, or * for all").max(30),
        sub_survey_no: z.string().trim().max(20).optional(),
    }),
    z.object({
        type: z.literal("urban"),
        village_code: villageCode,
        door_no: z.string().trim().min(1, "Enter a door number, or * for all").max(40),
    }),
]);

export type PpSearchRequest = z.infer<typeof ppSearchSchema>;
