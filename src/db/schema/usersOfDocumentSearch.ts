import {db} from "../db/db"; 

export const createUsersOfDocumentSearchTable = db.createTable("usersOfDocumentSearch", {
        id: { type: "serial", primaryKey: true },
        applicant_name: { type: "varchar", notNull: true },
        phone_number: { type: "varchar", notNull: true },
        created_at: { type: "timestamp", default: () => "CURRENT_TIMESTAMP" }
    });