import { z } from "zod";

export const ecSearchSchema = z
    .object({
        name: z.string().trim().min(1, "Applicant name is required").max(60),
        // Only "Document No" search is automated so far; "None" uses a different form.
        document_type: z.enum(["DocNo"]).default("DocNo"),
        document_number: z.coerce.number().int().positive(),
        document_year: z.coerce.number().int().min(1900).max(new Date().getFullYear()),
        sro_no: z.coerce.number().int().positive(),
        // Schedule to search when a document covers several properties (A, B, ...). Defaults to the first.
        schedule_no: z.string().trim().min(1).optional(),
        period_from: z.iso.date().optional(),
        period_to: z.iso.date().optional(),
        // When given, the search continues: selects all documents and sends an OTP to this number.
        mobile_number: z
            .string()
            .trim()
            .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit mobile number")
            .optional(),
    })
    .refine(
        (v) => !v.period_from || !v.period_to || v.period_from <= v.period_to,
        { message: "period_from must be on or before period_to", path: ["period_from"] }
    );

export type EcSearchRequest = z.infer<typeof ecSearchSchema>;

export const ecOtpSchema = z.object({
    otp: z.string().trim().regex(/^\d{4,6}$/, "Enter the OTP sent to your mobile"),
});

export type EcOtpRequest = z.infer<typeof ecOtpSchema>;
