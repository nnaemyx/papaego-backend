import { Request, Response, NextFunction } from "express";
import fs from "fs/promises";
import prisma from "../../config/db";
import * as FvBank from "./fvbank.adapter";
import {
    getApplicationDetail,
    uploadApplicationDocument,
    updateBusinessPlusApplication,
} from "../banking/fvbank.onboarding.adapter";

async function readUploadedFileBuffer(file: any, fileUrl: string): Promise<Buffer> {
    if (file?.buffer && Buffer.isBuffer(file.buffer)) {
        return file.buffer;
    }
    if (/^https?:\/\//i.test(fileUrl)) {
        const res = await fetch(fileUrl);
        if (!res.ok) {
            throw new Error(`Failed to fetch uploaded file from storage (${res.status})`);
        }
        return Buffer.from(await res.arrayBuffer());
    }
    return fs.readFile(fileUrl);
}

function isLiveFvBankAppId(appId?: string | null): appId is string {
    return !!appId && !appId.startsWith("dc_") && !appId.startsWith("fv_app_");
}

// Upload a verification document (KYC or KYB)
// The file should already be uploaded to Cloudinary via the existing upload middleware
export async function uploadDocument(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const { organizationId, kycRequestId, kybRequestId, documentType, individualId } = req.body;
        const file = (req as any).file;

        if (!file) return res.status(400).json({ error: "No file uploaded." });
        if (!kycRequestId && !kybRequestId) {
            return res.status(400).json({ error: "Either kycRequestId or kybRequestId is required." });
        }

        // Verify membership
        const membership = await prisma.organizationMember.findFirst({ where: { organizationId, userId } });
        if (!membership) return res.status(403).json({ error: "Access denied." });

        // Save document record
        const doc = await prisma.verificationDocument.create({
            data: {
                organizationId,
                kycRequestId: kycRequestId || null,
                kybRequestId: kybRequestId || null,
                documentType,
                fileUrl: file.path || file.secure_url || file.url || file.filename || `/uploads/${file.originalname}`,
                fileName: file.originalname,
                fileSize: file.size,
                mimeType: file.mimetype,
                uploadedBy: userId
            }
        });

        // Resolve FV Bank application ID (prefer KYB Business Plus app ID)
        const kybAppId = kybRequestId
            ? (await prisma.kybRequest.findUnique({ where: { id: kybRequestId } }))?.fvBankApplicationId
            : (await prisma.kybRequest.findUnique({ where: { organizationId } }))?.fvBankApplicationId;
        const kycAppId = kycRequestId
            ? (await prisma.kycRequest.findUnique({ where: { id: kycRequestId } }))?.fvBankApplicationId
            : null;
        const applicationId = isLiveFvBankAppId(kybAppId) ? kybAppId : (kycAppId || kybAppId);

        if (applicationId) {
            try {
                if (isLiveFvBankAppId(applicationId)) {
                    const fileBuffer = await readUploadedFileBuffer(file, doc.fileUrl);
                    const fvRes = await uploadApplicationDocument({
                        applicationId,
                        type: documentType,
                        fileBuffer,
                        contentType: doc.mimeType || "application/pdf",
                        individualId: individualId || undefined,
                    });
                    if (fvRes.documentId) {
                        await prisma.verificationDocument.update({
                            where: { id: doc.id },
                            data: { fvBankDocId: fvRes.documentId }
                        });
                    }
                } else {
                    const fvResponse = await FvBank.uploadDocument(
                        applicationId,
                        kycRequestId ? "KYC" : "KYB",
                        documentType,
                        doc.fileUrl,
                        doc.fileName
                    );
                    await prisma.verificationDocument.update({
                        where: { id: doc.id },
                        data: { fvBankDocId: fvResponse.documentId }
                    });
                }
            } catch (fvErr: any) {
                console.error("⚠️  Failed to forward document to FV Bank:", fvErr.message);
                // Don't fail the upload — document is saved and can be re-sent
            }
        }

        res.status(201).json({
            message: "Document uploaded successfully.",
            document: doc
        });
    } catch (error) {
        next(error);
    }
}

/**
 * GET /compliance/fvbank/status
 * Returns live FV Bank Business Plus application state, KYC link(s),
 * and the exact list of required Documents[] for the user's organization.
 */
export async function getFvBankComplianceStatus(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const requestedOrgId = req.query.organizationId as string | undefined;

        const membership = await prisma.organizationMember.findFirst({
            where: requestedOrgId ? { userId, organizationId: requestedOrgId } : { userId },
        });

        if (!membership) {
            return res.status(404).json({ error: "Organization not found." });
        }

        const org = await prisma.organization.findUnique({
            where: { id: membership.organizationId },
            include: {
                kybRequest: true,
                documents: { orderBy: { createdAt: "desc" } },
            }
        });
        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        const appId = org.kybRequest?.fvBankApplicationId;

        if (!isLiveFvBankAppId(appId)) {
            return res.json({
                organizationId: org.id,
                fvBankApplicationId: appId || null,
                live: false,
                applicationState: null,
                kyc: [],
                documents: [],
                asks: [],
                localDocs: org.documents,
            });
        }

        const detail = await getApplicationDetail(appId);
        return res.json({
            organizationId: org.id,
            fvBankApplicationId: appId,
            applicationNo: detail.ApplicationNo,
            live: true,
            applicationState: detail.ApplicationState || null,
            accountOpeningStatus: detail.AccountOpeningStatus || null,
            kyc: detail.Kyc || [],
            documents: detail.Documents || [],
            asks: detail.Asks || [],
            localDocs: org.documents,
        });
    } catch (error) {
        next(error);
    }
}

/**
 * POST /compliance/fvbank/documents
 * Uploads a required FV Bank Business Plus document directly to FV Bank
 * (POST /v2/application/document/upload) and records it in VerificationDocument.
 */
export async function uploadFvBankComplianceDocument(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const { organizationId, documentType, individualId } = req.body;
        const file = (req as any).file;

        if (!file) return res.status(400).json({ error: "No file uploaded." });
        if (!documentType) return res.status(400).json({ error: "documentType is required." });

        const membership = await prisma.organizationMember.findFirst({
            where: organizationId ? { organizationId, userId } : { userId },
        });
        if (!membership) return res.status(403).json({ error: "Access denied." });

        const org = await prisma.organization.findUnique({
            where: { id: membership.organizationId },
            include: { kybRequest: true },
        });
        if (!org) return res.status(404).json({ error: "Organization not found." });
        const applicationId = org.kybRequest?.fvBankApplicationId;
        if (!isLiveFvBankAppId(applicationId)) {
            return res.status(400).json({ error: "Organization does not have a live FV Bank application yet." });
        }

        const fileUrl = file.path || file.secure_url || file.url || file.filename || `/uploads/${file.originalname}`;
        const fileBuffer = await readUploadedFileBuffer(file, fileUrl);

        const fvRes = await uploadApplicationDocument({
            applicationId,
            type: documentType,
            fileBuffer,
            contentType: file.mimetype || "application/pdf",
            individualId: individualId || undefined,
        });

        const VALID_PRISMA_DOC_TYPES = new Set([
            "PASSPORT", "NATIONAL_ID", "DRIVERS_LICENSE", "SELFIE",
            "PROOF_OF_ADDRESS", "CERTIFICATE_OF_INCORPORATION",
            "MEMORANDUM_OF_ASSOCIATION", "ARTICLES_OF_ASSOCIATION",
            "TAX_ID_DOCUMENT", "DIRECTOR_ID", "UBO_DOCUMENT", "OTHER",
        ]);
        const mapFvDocType = (rawType: string) => {
            if (VALID_PRISMA_DOC_TYPES.has(rawType)) return rawType as any;
            const lower = rawType.toLowerCase();
            if (lower.includes("tax")) return "TAX_ID_DOCUMENT" as any;
            if (lower.includes("address")) return "PROOF_OF_ADDRESS" as any;
            if (lower.includes("incorporation")) return "CERTIFICATE_OF_INCORPORATION" as any;
            if (lower.includes("6ad1c4912571871d0d48e5a8")) return "ARTICLES_OF_ASSOCIATION" as any;
            if (lower.includes("6ad1c4822571871d0d48e584")) return "DIRECTOR_ID" as any;
            if (lower.includes("6ad1c4812571871d0d48e582")) return "UBO_DOCUMENT" as any;
            return "OTHER" as any;
        };

        const doc = await prisma.verificationDocument.create({
            data: {
                organizationId: org.id,
                kybRequestId: org.kybRequest?.id || null,
                documentType: mapFvDocType(documentType),
                fileUrl,
                fileName: `[${documentType}] ${file.originalname}`,
                fileSize: file.size,
                mimeType: file.mimetype,
                uploadedBy: userId,
                fvBankDocId: fvRes.documentId || null,
            }
        });

        res.status(201).json({
            message: `Document (${documentType}) uploaded to FV Bank successfully.`,
            document: doc,
            fvBankDocumentId: fvRes.documentId || null,
        });
    } catch (error) {
        next(error);
    }
}

/**
 * POST /compliance/fvbank/application
 * Allows the authenticated customer to submit/update the full Business Plus +
 * Primary Individual fields directly to FV Bank (/v2/application/business/update).
 */
export async function submitFvBankApplicationForm(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const { organizationId, business, primaryIndividual, additionalPeople } = req.body;

        if (!business?.businessName || !primaryIndividual?.firstName || !primaryIndividual?.lastName || !primaryIndividual?.email) {
            return res.status(400).json({ error: "Business name and primary individual details are required." });
        }

        const membership = await prisma.organizationMember.findFirst({
            where: organizationId ? { organizationId, userId } : { userId },
        });
        if (!membership) return res.status(403).json({ error: "Access denied." });

        const org = await prisma.organization.findUnique({
            where: { id: membership.organizationId },
            include: { kybRequest: true },
        });
        if (!org) return res.status(404).json({ error: "Organization not found." });

        const applicationId = org.kybRequest?.fvBankApplicationId;
        if (!isLiveFvBankAppId(applicationId)) {
            return res.status(400).json({ error: "Organization does not have a live FV Bank application yet. Please start onboarding first." });
        }

        await updateBusinessPlusApplication(applicationId, { business, primaryIndividual, additionalPeople });

        const formattedBizAddress = [
            business.buildingNumber,
            business.street,
            business.city,
            business.state,
            business.postalCode,
            business.country || business.countryOfRegistration,
        ].filter(Boolean).join(", ");

        await prisma.organization.update({
            where: { id: org.id },
            data: {
                businessName: business.businessName,
                ...(formattedBizAddress ? { businessAddress: formattedBizAddress } : {}),
                ...(business.countryOfRegistration ? { country: business.countryOfRegistration } : {}),
                ...(business.businessRegistrationNumber ? { registrationNumber: business.businessRegistrationNumber } : {}),
                ...(business.taxIdentification ? { taxIdentification: business.taxIdentification } : {}),
            },
        });

        res.json({
            success: true,
            applicationId,
            message: "Business Plus application details submitted to FV Bank successfully.",
        });
    } catch (error) {
        next(error);
    }
}
