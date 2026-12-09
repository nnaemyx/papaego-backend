/**
 * Admin Business Organizations & Onboarding Compliance Controller
 * ─────────────────────────────────────────────────────────────────────────────
 * Endpoints for Admin to view, inspect, review, and manage all Business
 * Onboardings, Qualifications, KYC/KYB requests, Documents, and Bank Accounts.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { Request, Response, NextFunction } from "express";
import fs from "fs/promises";
import prisma from "../../config/db";
import { recordStatusChange, mapFvBankStatus } from "../compliance/status.service";
import { provisionManagedAccount } from "../banking/banking.provisioning.service";
import { syncBankAccount } from "../banking/banking.sync.service";
import {
    submitBusinessPlusApplication,
    getApplicationStatus,
    getApplicationDetail,
    uploadApplicationDocument,
    simulateFormStatus,
    simulateKycStatus,
    simulateDocumentStatus,
    simulateSanctionStatus,
    simulateRiskStatus,
    simulateCreateAccount,
    runSandboxApprovalSequence,
    type FvSimulationStatusCode,
} from "../banking/fvbank.onboarding.adapter";

// ─────────────────────────────────────────────────────
// GET /admin/organizations
// List all registered business organizations
// ─────────────────────────────────────────────────────
export async function getOrganizations(req: Request, res: Response, next: NextFunction) {
    try {
        const { status, search } = req.query;

        const where: any = {};
        if (status && typeof status === "string" && status !== "ALL") {
            where.status = status;
        }

        if (search && typeof search === "string") {
            where.OR = [
                { businessName: { contains: search, mode: "insensitive" } },
                { contactEmail: { contains: search, mode: "insensitive" } },
                { registrationNumber: { contains: search, mode: "insensitive" } },
                { authorizedRepName: { contains: search, mode: "insensitive" } }
            ];
        }

        const organizations = await prisma.organization.findMany({
            where,
            include: {
                owner: {
                    select: { id: true, email: true, firstName: true, lastName: true, phone: true }
                },
                qualification: true,
                kycRequests: {
                    orderBy: { createdAt: "desc" },
                    take: 1
                },
                kybRequest: true,
                bankAccount: true
            },
            orderBy: { createdAt: "desc" }
        });

        const formatted = organizations.map(org => {
            const latestKyc = org.kycRequests[0] || null;
            return {
                id: org.id,
                businessName: org.businessName,
                businessType: org.businessType,
                countryOfRegistration: org.countryOfRegistration,
                registrationNumber: org.registrationNumber,
                industry: org.industry,
                contactEmail: org.contactEmail,
                contactPhone: org.contactPhone,
                authorizedRepName: org.authorizedRepName,
                status: org.status,
                createdAt: org.createdAt,
                owner: org.owner,
                qualificationOutcome: org.qualification?.outcome || "NOT_SUBMITTED",
                kycStatus: latestKyc?.status || "NOT_SUBMITTED",
                kybStatus: org.kybRequest?.status || "NOT_SUBMITTED",
                hasBankAccount: !!org.bankAccount,
                bankAccountStatus: org.bankAccount?.status || null
            };
        });

        res.json({ organizations: formatted, total: formatted.length });
    } catch (error) {
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// GET /admin/organizations/:id
// Get full details of a specific organization
// ─────────────────────────────────────────────────────
export async function getOrganizationDetail(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;

        const org = await prisma.organization.findUnique({
            where: { id },
            include: {
                owner: {
                    select: { id: true, email: true, firstName: true, lastName: true, phone: true, role: true }
                },
                members: {
                    include: {
                        user: { select: { id: true, email: true, firstName: true, lastName: true, role: true } }
                    }
                },
                qualification: true,
                kycRequests: {
                    orderBy: { createdAt: "desc" },
                    include: { documents: true }
                },
                kybRequest: {
                    include: { documents: true }
                },
                documents: true,
                statusHistory: {
                    orderBy: { createdAt: "desc" }
                },
                bankAccount: {
                    include: {
                        events: { orderBy: { createdAt: "desc" } },
                        syncLogs: { orderBy: { createdAt: "desc" } }
                    }
                },
                bankingProfile: true
            }
        });

        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        res.json({ organization: org });
    } catch (error) {
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// Helper: Activate Organization & Push to FV Bank when both KYC and KYB are APPROVED
// ─────────────────────────────────────────────────────
async function activateOrganizationIfCompliant(organizationId: string, adminId: string) {
    const [org, latestKyc, kyb] = await Promise.all([
        prisma.organization.findUnique({ where: { id: organizationId } }),
        prisma.kycRequest.findFirst({
            where: { organizationId },
            orderBy: { createdAt: "desc" }
        }),
        prisma.kybRequest.findUnique({ where: { organizationId } })
    ]);

    if (!org || latestKyc?.status !== "APPROVED" || kyb?.status !== "APPROVED") {
        return;
    }

    if (org.status !== "ACTIVE") {
        await prisma.organization.update({
            where: { id: organizationId },
            data: { status: "ACTIVE" }
        });
        await recordStatusChange({
            organizationId,
            entityType: "ORGANIZATION",
            fromStatus: org.status,
            toStatus: "ACTIVE",
            changedBy: adminId,
            reason: "Both KYC and KYB approved. Admin activated organization."
        });
    }

    // Push to FV Bank Onboarding (Applications v2) if not already pushed
    if (!kyb.fvBankApplicationId) {
        try {
            const fullOrg = await prisma.organization.findUnique({
                where: { id: organizationId },
                include: {
                    owner: { select: { email: true, firstName: true, lastName: true, phone: true } },
                    kybRequest: true,
                    kycRequests: { orderBy: { createdAt: "desc" }, take: 1 }
                }
            });

            if (fullOrg) {
                const fullKyb = fullOrg.kybRequest;
                const directors: any[] = Array.isArray(fullKyb?.directors) ? (fullKyb!.directors as any[]) : [];
                const ubos: any[] = Array.isArray(fullKyb?.ubos) ? (fullKyb!.ubos as any[]) : [];

                const fvAppRes = await submitBusinessPlusApplication({
                    partnerReferenceId: fullOrg.id,
                    business: {
                        businessName: fullOrg.businessName,
                        businessRegistrationNumber: fullOrg.registrationNumber || undefined,
                        countryOfRegistration: fullOrg.countryOfRegistration,
                        businessType: fullOrg.businessType,
                        industry: fullOrg.industry || undefined,
                        taxIdentification: fullKyb?.taxIdentification || undefined,
                        businessAddress: fullKyb?.businessAddress || fullOrg.countryOfRegistration,
                    },
                    primaryContact: {
                        fullName: fullOrg.owner
                            ? `${fullOrg.owner.firstName} ${fullOrg.owner.lastName}`.trim()
                            : fullOrg.authorizedRepName || fullOrg.businessName,
                        email: fullOrg.contactEmail,
                        phone: fullOrg.contactPhone || fullOrg.owner?.phone || undefined,
                    },
                    directors: directors.map((d: any) => ({
                        fullName: d.name || d.fullName || "Director",
                        role: "DIRECTOR" as const,
                        email: d.email,
                        nationality: d.nationality,
                        dateOfBirth: d.dateOfBirth,
                        residentialAddress: d.address,
                        identityType: d.identityType,
                        identityNumber: d.identityNumber,
                    })),
                    ubos: ubos.map((u: any) => ({
                        fullName: u.name || u.fullName || "UBO",
                        role: "UBO" as const,
                        email: u.email,
                        nationality: u.nationality,
                        dateOfBirth: u.dateOfBirth,
                        residentialAddress: u.address,
                        ownershipPercentage: u.ownershipPercentage || u.percentage,
                    })),
                });

                if (fullKyb && fvAppRes.applicationId) {
                    await prisma.kybRequest.update({
                        where: { organizationId },
                        data: { fvBankApplicationId: fvAppRes.applicationId }
                    });
                }

                console.log(
                    `🏦 [FV Bank Onboarding] Business Plus application submitted for org "${fullOrg.businessName}" ` +
                    `(ID: ${fullOrg.id}). FV App ID: ${fvAppRes.applicationId}, Status: ${fvAppRes.status}`
                );
            }
        } catch (fvErr: any) {
            console.warn(
                `⚠️  [FV Bank Onboarding] Failed to submit Business Plus application for org ${organizationId}: ${fvErr.message}`
            );
        }
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/kyc/status
// Admin review & update KYC Status (Accept, Reject, or Continue with FV Bank Verdict)
// ─────────────────────────────────────────────────────
export async function updateKycStatus(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params; // orgId
        const adminId = (req as any).user.id;
        const { kycRequestId, status, reason, note, useFvBankVerdict } = req.body;

        const kyc = await prisma.kycRequest.findFirst({
            where: { id: kycRequestId, organizationId: id }
        });

        if (!kyc) {
            return res.status(404).json({ error: "KYC request not found." });
        }

        let targetStatus = status;
        let finalReason = reason;
        let finalNote = note;

        if (useFvBankVerdict) {
            if (!kyc.fvBankVerdict || !["APPROVED", "REJECTED", "ADDITIONAL_INFO_REQUIRED"].includes(kyc.fvBankVerdict)) {
                return res.status(400).json({ error: "No finalized FV Bank verdict available to apply." });
            }
            targetStatus = kyc.fvBankVerdict;
            if (targetStatus === "REJECTED" && !finalReason) {
                finalReason = kyc.fvBankVerdictReason || "Rejected per FV Bank compliance verdict.";
            }
            if (!finalNote) {
                finalNote = `Admin continued with FV Bank verdict (${targetStatus}).`;
            }
        }

        if (!targetStatus) {
            return res.status(400).json({ error: "Status is required." });
        }

        const updatedKyc = await prisma.kycRequest.update({
            where: { id: kyc.id },
            data: {
                status: targetStatus,
                rejectionReason: targetStatus === "REJECTED" ? (finalReason || "Rejected by compliance admin.") : null,
                additionalInfoNote: finalNote,
                reviewedAt: new Date()
            }
        });

        await recordStatusChange({
            organizationId: id,
            entityType: "KYC",
            fromStatus: kyc.status,
            toStatus: targetStatus,
            changedBy: adminId,
            kycRequestId: kyc.id,
            reason: finalReason || finalNote || `Admin updated KYC status to ${targetStatus}`
        });

        if (targetStatus === "APPROVED") {
            await activateOrganizationIfCompliant(id, adminId);
        }

        res.json({
            message: useFvBankVerdict
                ? `Applied FV Bank verdict: KYC ${targetStatus}`
                : `KYC status updated to ${targetStatus}`,
            kyc: updatedKyc
        });
    } catch (error) {
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/kyb/status
// Admin review & update KYB Status (Accept, Reject, or Continue with FV Bank Verdict)
// ─────────────────────────────────────────────────────
export async function updateKybStatus(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params; // orgId
        const adminId = (req as any).user.id;
        const { kybRequestId, status, reason, note, useFvBankVerdict } = req.body;

        const kyb = await prisma.kybRequest.findFirst({
            where: { id: kybRequestId, organizationId: id }
        });

        if (!kyb) {
            return res.status(404).json({ error: "KYB request not found." });
        }

        let targetStatus = status;
        let finalReason = reason;
        let finalNote = note;

        if (useFvBankVerdict) {
            if (!kyb.fvBankVerdict || !["APPROVED", "REJECTED", "ADDITIONAL_INFO_REQUIRED"].includes(kyb.fvBankVerdict)) {
                return res.status(400).json({ error: "No finalized FV Bank verdict available to apply." });
            }
            targetStatus = kyb.fvBankVerdict;
            if (targetStatus === "REJECTED" && !finalReason) {
                finalReason = kyb.fvBankVerdictReason || "Rejected per FV Bank compliance verdict.";
            }
            if (!finalNote) {
                finalNote = `Admin continued with FV Bank verdict (${targetStatus}).`;
            }
        }

        if (!targetStatus) {
            return res.status(400).json({ error: "Status is required." });
        }

        const updatedKyb = await prisma.kybRequest.update({
            where: { id: kyb.id },
            data: {
                status: targetStatus,
                rejectionReason: targetStatus === "REJECTED" ? (finalReason || "Rejected by compliance admin.") : null,
                additionalInfoNote: finalNote,
                reviewedAt: new Date()
            }
        });

        await recordStatusChange({
            organizationId: id,
            entityType: "KYB",
            fromStatus: kyb.status,
            toStatus: targetStatus,
            changedBy: adminId,
            kybRequestId: kyb.id,
            reason: finalReason || finalNote || `Admin updated KYB status to ${targetStatus}`
        });

        if (targetStatus === "APPROVED") {
            await activateOrganizationIfCompliant(id, adminId);
        }

        res.json({
            message: useFvBankVerdict
                ? `Applied FV Bank verdict: KYB ${targetStatus}`
                : `KYB status updated to ${targetStatus}`,
            kyb: updatedKyb
        });
    } catch (error) {
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/compliance/sync-fvbank
// Poll FV Bank for the latest KYC/KYB verification verdict without auto-approving.
// Uses the Business Plus Applications v2 endpoint (getApplicationStatus) which
// returns both the overall application status (KYB) and the individual's KYC status
// in a single call — matching the FV Bank Onboarding Portal data.
// ─────────────────────────────────────────────────────
export async function syncFvBankCompliance(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user.id;

        const [latestKyc, kyb] = await Promise.all([
            prisma.kycRequest.findFirst({ where: { organizationId: id }, orderBy: { createdAt: "desc" } }),
            prisma.kybRequest.findUnique({ where: { organizationId: id } })
        ]);

        const results: { kyc?: any; kyb?: any; source?: string } = {};

        // ── Primary path: use KYB's fvBankApplicationId (Business Plus App v2) ──
        // This is what the FV Bank Onboarding Portal shows under "Applications".
        // The same application detail holds the overall (KYB) status AND the
        // primary individual's KYC status — so we extract both in one call.
        if (kyb?.fvBankApplicationId) {
            const appDetail = await getApplicationStatus(kyb.fvBankApplicationId);

            // Map overall application status → KYB verdict
            const kybMapped = mapFvBankStatus(appDetail.status);
            // Map individual KYC status → KYC verdict (fall back to overall if not present)
            const kycMapped = appDetail.kycStatus
                ? mapFvBankStatus(appDetail.kycStatus)
                : kybMapped;
            const reason = appDetail.message || null;

            const isFinalKyb = ["APPROVED", "REJECTED"].includes(kybMapped);
            const isFinalKyc = ["APPROVED", "REJECTED"].includes(kycMapped);

            console.log(
                `[Sync FV Bank] Org ${id} — appStatus: ${appDetail.status} (→ ${kybMapped}), ` +
                `kycStatus: ${appDetail.kycStatus ?? "N/A"} (→ ${kycMapped})`
            );

            // Update KYB record
            {
                const alreadyDecided = ["APPROVED", "REJECTED"].includes(kyb.status);
                const nextStatus = isFinalKyb && !alreadyDecided ? "MANUAL_REVIEW" : kyb.status;

                results.kyb = await prisma.kybRequest.update({
                    where: { id: kyb.id },
                    data: {
                        fvBankVerdict: kybMapped,
                        fvBankVerdictReason: reason,
                        fvBankVerifiedAt: isFinalKyb ? new Date() : kyb.fvBankVerifiedAt,
                        status: nextStatus as any
                    }
                });

                if (isFinalKyb && !alreadyDecided) {
                    await recordStatusChange({
                        organizationId: id,
                        entityType: "KYB",
                        fromStatus: kyb.status,
                        toStatus: nextStatus,
                        changedBy: adminId,
                        kybRequestId: kyb.id,
                        reason: `Synced FV Bank verdict: ${kybMapped} — awaiting admin decision`
                    });
                }
            }

            // Update KYC record (using KYC status extracted from the same Business Plus application)
            if (latestKyc) {
                const alreadyDecided = ["APPROVED", "REJECTED"].includes(latestKyc.status);
                const nextStatus = isFinalKyc && !alreadyDecided ? "MANUAL_REVIEW" : latestKyc.status;

                results.kyc = await prisma.kycRequest.update({
                    where: { id: latestKyc.id },
                    data: {
                        fvBankVerdict: kycMapped,
                        fvBankVerdictReason: reason,
                        fvBankVerifiedAt: isFinalKyc ? new Date() : latestKyc.fvBankVerifiedAt,
                        status: nextStatus as any
                    }
                });

                if (isFinalKyc && !alreadyDecided) {
                    await recordStatusChange({
                        organizationId: id,
                        entityType: "KYC",
                        fromStatus: latestKyc.status,
                        toStatus: nextStatus,
                        changedBy: adminId,
                        kycRequestId: latestKyc.id,
                        reason: `Synced FV Bank verdict: ${kycMapped} — awaiting admin decision`
                    });
                }
            }

            results.source = appDetail.applicationId.startsWith("fv_app_")
                ? "simulation"
                : "fvbank_live";

        } else if (!kyb?.fvBankApplicationId && !latestKyc?.fvBankApplicationId) {
            // No FV Bank application IDs on record — nothing to sync
            return res.status(400).json({
                error: "No FV Bank application ID found on this organization's compliance records. " +
                       "Push the organization to FV Bank first."
            });
        }

        // Also sync BankAccount from FV Bank GMA if one exists and is pending
        const bankAcc = await prisma.bankAccount.findUnique({ where: { organizationId: id } });
        if (bankAcc) {
            (results as any).bankSync = await syncBankAccount(bankAcc.id, "MANUAL").catch((err: Error) => ({
                synced: false,
                error: err.message,
            }));
        }

        res.json({
            message: "FV Bank compliance status synchronized.",
            ...results
        });
    } catch (error) {
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/compliance/simulate-fvbank
// Trigger FV Bank Sandbox Simulation endpoints (/simulate/form-status,
// /simulate/kyc-status, /simulate/document-status, /simulate/sanction-status,
// /simulate/risk-status, /simulate/create-account, or FULL_SEQUENCE).
// ─────────────────────────────────────────────────────
export async function simulateFvBankCompliance(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const { action, status, remark } = req.body as {
            action: "KYC" | "FORM" | "DOCUMENT" | "SANCTION" | "RISK" | "CREATE_ACCOUNT" | "FULL_SEQUENCE";
            status?: "APPROVED" | "REJECTED" | "MISSING";
            remark?: string;
        };

        const allowedActions = ["KYC", "FORM", "DOCUMENT", "SANCTION", "RISK", "CREATE_ACCOUNT", "FULL_SEQUENCE"];
        if (!allowedActions.includes(action)) {
            return res.status(400).json({ error: `Invalid simulation action. Use one of: ${allowedActions.join(", ")}.` });
        }

        const [latestKyc, kyb] = await Promise.all([
            prisma.kycRequest.findFirst({ where: { organizationId: id }, orderBy: { createdAt: "desc" } }),
            prisma.kybRequest.findUnique({ where: { organizationId: id } }),
        ]);

        if (!kyb?.fvBankApplicationId) {
            return res.status(400).json({
                error: "No FV Bank Application ID found. Push the organization to FV Bank Sandbox first."
            });
        }

        // Force live sandbox call when admin explicitly triggers simulation
        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();

        if (action === "FULL_SEQUENCE") {
            const seqRes = await runSandboxApprovalSequence(
                kyb.fvBankApplicationId,
                remark || "Approved via PapaEgo Admin"
            );
            await prisma.kybRequest.update({
                where: { id: kyb.id },
                data: { fvBankVerdict: "APPROVED", fvBankVerifiedAt: new Date() },
            });
            if (latestKyc) {
                await prisma.kycRequest.update({
                    where: { id: latestKyc.id },
                    data: { fvBankVerdict: "APPROVED", fvBankVerifiedAt: new Date() },
                });
            }
            return res.json({
                message: "Executed full FV Bank Sandbox approval & create-account sequence.",
                ...seqRes,
            });
        }

        const statusCodeMap: Record<string, FvSimulationStatusCode> = {
            MISSING: 2,
            APPROVED: 3,
            REJECTED: 4,
        };

        if (action === "CREATE_ACCOUNT") {
            const simRes = await simulateCreateAccount(kyb.fvBankApplicationId);
            return res.json({
                message: "FV Bank Sandbox account creation requested.",
                fvBankResponse: simRes,
            });
        }

        const targetVerdict = status || "APPROVED";
        const statusCode = statusCodeMap[targetVerdict];
        if (!statusCode) {
            return res.status(400).json({ error: "Invalid status. Use APPROVED, REJECTED, or MISSING." });
        }

        const mappedVerdict =
            targetVerdict === "MISSING" ? "ADDITIONAL_INFO_REQUIRED" : targetVerdict;

        if (action === "FORM") {
            const simRes = await simulateFormStatus(kyb.fvBankApplicationId, statusCode, remark);
            const updatedKyb = await prisma.kybRequest.update({
                where: { id: kyb.id },
                data: {
                    fvBankVerdict: mappedVerdict,
                    fvBankVerdictReason: remark || null,
                    fvBankVerifiedAt: ["APPROVED", "REJECTED"].includes(mappedVerdict)
                        ? new Date()
                        : kyb.fvBankVerifiedAt,
                },
            });
            return res.json({
                message: `FV Bank Sandbox Form status simulated to ${targetVerdict}.`,
                kyb: updatedKyb,
                fvBankResponse: simRes,
            });
        }

        if (action === "SANCTION") {
            const simRes = await simulateSanctionStatus(kyb.fvBankApplicationId, statusCode, { remark });
            return res.json({
                message: `FV Bank Sandbox Sanctions status simulated to ${targetVerdict}.`,
                fvBankResponse: simRes,
            });
        }

        if (action === "RISK") {
            const simRes = await simulateRiskStatus(kyb.fvBankApplicationId, statusCode, remark);
            return res.json({
                message: `FV Bank Sandbox Risk status simulated to ${targetVerdict}.`,
                fvBankResponse: simRes,
            });
        }

        if (action === "DOCUMENT") {
            const appDetail = await getApplicationStatus(kyb.fvBankApplicationId);
            const docs = appDetail.documents || [];
            if (docs.length === 0) {
                return res.status(400).json({ error: "No Documents[].RecordId found on FV Bank application detail." });
            }
            const docResults = [];
            for (const doc of docs) {
                docResults.push(await simulateDocumentStatus(doc.recordId, statusCode, remark));
            }
            return res.json({
                message: `FV Bank Sandbox Document status simulated to ${targetVerdict} (${docs.length} document(s)).`,
                fvBankResponse: docResults,
            });
        }

        // action === "KYC"
        const appDetail = await getApplicationStatus(kyb.fvBankApplicationId);
        const individuals = appDetail.kycIndividuals || [];
        if (individuals.length === 0) {
            return res.status(400).json({
                error: "Could not find IndividualId on FV Bank application detail (Kyc[] / Individuals[])."
            });
        }

        const kycResults = [];
        for (const ind of individuals) {
            kycResults.push(await simulateKycStatus(ind.individualId, statusCode, remark));
        }

        let updatedKyc = null;
        if (latestKyc) {
            updatedKyc = await prisma.kycRequest.update({
                where: { id: latestKyc.id },
                data: {
                    fvBankVerdict: mappedVerdict,
                    fvBankVerdictReason: remark || null,
                    fvBankVerifiedAt: ["APPROVED", "REJECTED"].includes(mappedVerdict)
                        ? new Date()
                        : latestKyc.fvBankVerifiedAt,
                },
            });
        }

        return res.json({
            message: `FV Bank Sandbox KYC status simulated to ${targetVerdict} (${individuals.length} individual(s)).`,
            kyc: updatedKyc,
            fvBankResponse: kycResults,
        });
    } catch (error: any) {
        res.status(400).json({ error: error.message || "FV Bank simulation failed." });
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/status
// Admin update Organization Status (ACTIVE, SUSPENDED, REJECTED)
// ─────────────────────────────────────────────────────
export async function updateOrganizationStatus(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user.id;
        const { status, reason } = req.body;

        if (!["DRAFT", "ACTIVE", "SUSPENDED", "REJECTED"].includes(status)) {
            return res.status(400).json({ error: "Invalid organization status." });
        }

        const org = await prisma.organization.findUnique({ where: { id } });
        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        const updatedOrg = await prisma.organization.update({
            where: { id },
            data: { status }
        });

        await recordStatusChange({
            organizationId: id,
            entityType: "ORGANIZATION",
            fromStatus: org.status,
            toStatus: status,
            changedBy: adminId,
            reason: reason || `Admin changed status to ${status}`
        });

        res.json({ message: `Organization status updated to ${status}`, organization: updatedOrg });
    } catch (error) {
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/provision-bank
// Admin manual trigger managed bank account provisioning
// ─────────────────────────────────────────────────────
export async function adminProvisionBank(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user.id;

        const org = await prisma.organization.findUnique({ where: { id } });
        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        const result = await provisionManagedAccount(id, org.ownerId);
        res.status(201).json({
            message: "Managed U.S. bank account provisioned successfully.",
            bankAccount: result.bankAccount,
            bankingProfile: result.bankingProfile
        });
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/sync-bank
// Synchronizes the organization's BankAccount with FV Bank GMA (resolves pending placeholders)
// ─────────────────────────────────────────────────────
export async function adminSyncBank(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const bankAcc = await prisma.bankAccount.findUnique({ where: { organizationId: id } });
        if (!bankAcc) {
            return res.status(404).json({ error: "No bank account found for this organization. Provision one first." });
        }
        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();
        const result = await syncBankAccount(bankAcc.id, "MANUAL");
        const updated = await prisma.bankAccount.findUnique({ where: { id: bankAcc.id } });
        return res.json({
            message: updated?.accountNumber && updated.accountNumber !== "PENDING_FV_BANK_APPROVAL"
                ? `Bank account synced! Account Number: ${updated.accountNumber}`
                : "Synced with FV Bank — account is still pending activation in FV Bank.",
            bankAccount: updated,
            ...result,
        });
    } catch (error: any) {
        return res.status(400).json({ error: error.message });
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/push-to-fvbank
// Admin manually (re-)submits a Business Plus application to FV Bank so that
// an already-approved organization appears in the Sandbox Portal.
// Safe to call multiple times — FV Bank uses PartnerReferenceId for deduplication.
// ─────────────────────────────────────────────────────
export async function adminPushToFvBank(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        console.log(`[Admin] Initiating FV Bank Push for Org ID: ${id}`);

        const org = await prisma.organization.findUnique({
            where: { id },
            include: {
                owner: { select: { email: true, firstName: true, lastName: true, phone: true } },
                kybRequest: true,
            }
        });

        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        console.log(`[Admin] Found Org: ${org.businessName}. Submitting Business Plus Application...`);

        // Force a live retry when admin explicitly pushes from UI
        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();

        const kyb     = org.kybRequest;
        const directors: any[] = Array.isArray(kyb?.directors) ? (kyb!.directors as any[]) : [];
        const ubos: any[]       = Array.isArray(kyb?.ubos)      ? (kyb!.ubos      as any[]) : [];

        const fvAppRes = await submitBusinessPlusApplication({
            partnerReferenceId: org.id,
            preFillForm: true,
            business: {
                businessName:              org.businessName,
                businessRegistrationNumber: org.registrationNumber || undefined,
                countryOfRegistration:     org.countryOfRegistration,
                businessType:              org.businessType,
                industry:                  org.industry || undefined,
                taxIdentification:         kyb?.taxIdentification || undefined,
                businessAddress:           kyb?.businessAddress   || org.countryOfRegistration,
            },
            primaryContact: {
                fullName: org.owner
                    ? `${org.owner.firstName} ${org.owner.lastName}`.trim()
                    : org.authorizedRepName || org.businessName,
                email: org.contactEmail,
                phone: org.contactPhone || org.owner?.phone || undefined,
            },
            directors: directors.map((d: any) => ({
                fullName:           d.name || d.fullName || "Director",
                role:               "DIRECTOR" as const,
                email:              d.email,
                nationality:        d.nationality,
                dateOfBirth:        d.dateOfBirth,
                residentialAddress: d.address,
                identityType:       d.identityType,
                identityNumber:     d.identityNumber,
            })),
            ubos: ubos.map((u: any) => ({
                fullName:            u.name || u.fullName || "UBO",
                role:                "UBO" as const,
                email:               u.email,
                nationality:         u.nationality,
                dateOfBirth:         u.dateOfBirth,
                residentialAddress:  u.address,
                ownershipPercentage: u.ownershipPercentage || u.percentage,
            })),
        });

        console.log(`[Admin] FV Bank Push result:`, fvAppRes);

        // Store the returned applicationId on the KYB record
        if (kyb && fvAppRes.applicationId) {
            await prisma.kybRequest.update({
                where: { organizationId: id },
                data: { fvBankApplicationId: fvAppRes.applicationId }
            });
        }

        res.status(201).json({
            message: `Business Plus application submitted to FV Bank for "${org.businessName}".`,
            fvBankApplicationId: fvAppRes.applicationId,
            fvBankStatus: fvAppRes.status,
            kycUrl: fvAppRes.kycUrl,
            requiredDocuments: fvAppRes.requiredDocuments || [],
            isSimulation: fvAppRes.applicationId.startsWith("fv_app_"),
        });
    } catch (error: any) {
        console.error(`[Admin] FV Bank Push failed with error:`, error);
        res.status(400).json({ error: error.message });
    }
}

// ─────────────────────────────────────────────────────
// GET /admin/organizations/:id/fvbank-status
// Fetches live Business Plus detail from FV Bank (Documents[], Kyc[], Asks[], ApplicationState)
// ─────────────────────────────────────────────────────
export async function adminGetFvBankStatus(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const org = await prisma.organization.findUnique({
            where: { id },
            include: { kybRequest: true, documents: { orderBy: { createdAt: "desc" } } },
        });
        if (!org) return res.status(404).json({ error: "Organization not found." });

        const appId = org.kybRequest?.fvBankApplicationId;
        if (!appId || appId.startsWith("dc_") || appId.startsWith("fv_app_")) {
            return res.json({
                organizationId: org.id,
                fvBankApplicationId: appId || null,
                live: false,
                documents: [],
                kyc: [],
                asks: [],
                localDocs: org.documents,
            });
        }

        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();
        const detail = await getApplicationDetail(appId);

        res.json({
            organizationId: org.id,
            fvBankApplicationId: appId,
            applicationNo: detail.ApplicationNo,
            live: true,
            applicationState: detail.ApplicationState || null,
            accountOpeningStatus: detail.AccountOpeningStatus || null,
            kyc: detail.Kyc || [],
            documents: detail.Documents || [],
            asks: detail.Asks || [],
            individuals: detail.Individuals || [],
            localDocs: org.documents,
        });
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/fvbank-documents
// Uploads a required compliance document to FV Bank for this organization
// ─────────────────────────────────────────────────────
export async function adminUploadFvBankDocument(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const { documentType, individualId } = req.body;
        const file = (req as any).file;
        const adminId = (req as any).user?.id || "ADMIN";

        if (!file) return res.status(400).json({ error: "No file uploaded." });
        if (!documentType) return res.status(400).json({ error: "documentType is required." });

        const org = await prisma.organization.findUnique({
            where: { id },
            include: { kybRequest: true },
        });
        if (!org) return res.status(404).json({ error: "Organization not found." });

        const appId = org.kybRequest?.fvBankApplicationId;
        if (!appId || appId.startsWith("dc_") || appId.startsWith("fv_app_")) {
            return res.status(400).json({ error: "Organization does not have a live FV Bank application yet." });
        }

        const fileUrl = file.path || file.secure_url || file.url || file.filename || `/uploads/${file.originalname}`;
        let fileBuffer: Buffer;
        if (file.buffer && Buffer.isBuffer(file.buffer)) {
            fileBuffer = file.buffer;
        } else if (/^https?:\/\//i.test(fileUrl)) {
            const r = await fetch(fileUrl);
            if (!r.ok) throw new Error(`Failed to fetch uploaded file (${r.status})`);
            fileBuffer = Buffer.from(await r.arrayBuffer());
        } else {
            fileBuffer = await fs.readFile(fileUrl);
        }

        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();

        const fvRes = await uploadApplicationDocument({
            applicationId: appId,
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
                uploadedBy: adminId,
                fvBankDocId: fvRes.documentId || null,
            }
        });

        res.status(201).json({
            message: `Document (${documentType}) uploaded to FV Bank.`,
            document: doc,
            fvBankDocumentId: fvRes.documentId || null,
        });
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/simulate-complete-onboarding
// One-click Admin simulation: pushes to FV Bank (if needed), runs the 6-step
// FV Bank Sandbox approval sequence, approves KYC/KYB, activates the
// organization, and provisions the managed bank account.
// ─────────────────────────────────────────────────────
export async function adminSimulateCompleteOnboarding(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user?.id || "ADMIN";
        const { remark } = (req.body || {}) as { remark?: string };

        const org = await prisma.organization.findUnique({
            where: { id },
            include: {
                owner: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
                kybRequest: true,
                kycRequests: { orderBy: { createdAt: "desc" }, take: 1 },
                qualification: true,
                bankAccount: true,
            }
        });

        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();

        // 1. Ensure QualificationAssessment is QUALIFIED
        if (!org.qualification || org.qualification.outcome === "NOT_QUALIFIED") {
            await prisma.qualificationAssessment.upsert({
                where: { organizationId: id },
                create: {
                    organizationId: id,
                    hasInternationalPayments: true,
                    expectedMonthlyVolume: 100000,
                    countriesOfOperation: ["US", "NG"],
                    outcome: "QUALIFIED",
                    reviewNotes: "Approved via Admin onboarding simulation",
                    reviewedAt: new Date(),
                },
                update: { outcome: "QUALIFIED", reviewedAt: new Date() },
            });
        }

        // 2. Ensure KycRequest exists and is APPROVED
        const latestKyc = org.kycRequests[0];
        if (latestKyc) {
            await prisma.kycRequest.update({
                where: { id: latestKyc.id },
                data: {
                    status: "APPROVED",
                    fvBankVerdict: "APPROVED",
                    fvBankVerifiedAt: new Date(),
                    reviewedAt: new Date(),
                }
            });
        } else if (org.owner) {
            await prisma.kycRequest.create({
                data: {
                    organizationId: id,
                    userId: org.owner.id,
                    fullName: `${org.owner.firstName} ${org.owner.lastName}`.trim() || org.businessName,
                    dateOfBirth: new Date("1990-01-01"),
                    email: org.owner.email || org.contactEmail,
                    phone: org.contactPhone || org.owner.phone || "+12025550100",
                    idType: "PASSPORT",
                    nationality: org.countryOfRegistration || "NG",
                    residentialAddress: org.countryOfRegistration || "N/A",
                    status: "APPROVED",
                    fvBankVerdict: "APPROVED",
                    fvBankVerifiedAt: new Date(),
                    submittedAt: new Date(),
                    reviewedAt: new Date(),
                }
            });
        }

        // 3. Ensure KybRequest exists
        let kyb = org.kybRequest;
        if (!kyb) {
            kyb = await prisma.kybRequest.create({
                data: {
                    organizationId: id,
                    companyName: org.businessName,
                    registrationNumber: org.registrationNumber || `REG-${id.slice(-6)}`,
                    countryOfIncorporation: org.countryOfRegistration,
                    businessAddress: org.countryOfRegistration,
                    taxIdentification: "SIM-TAX-001",
                    directors: [],
                    ubos: [],
                    status: "SUBMITTED",
                    submittedAt: new Date(),
                }
            });
        }

        // 4. Push to FV Bank Sandbox if not already a live FV Bank application ID
        let fvAppId = kyb.fvBankApplicationId || "";
        let fvBankPushWarning: string | undefined;
        if (!fvAppId || fvAppId.startsWith("dc_") || fvAppId.startsWith("fv_app_")) {
            const directors: any[] = Array.isArray(kyb.directors) ? (kyb.directors as any[]) : [];
            const ubos: any[] = Array.isArray(kyb.ubos) ? (kyb.ubos as any[]) : [];
            try {
                const pushRes = await submitBusinessPlusApplication({
                    partnerReferenceId: org.id,
                    preFillForm: true,
                    business: {
                        businessName: org.businessName,
                        businessRegistrationNumber: org.registrationNumber || undefined,
                        countryOfRegistration: org.countryOfRegistration,
                        businessType: org.businessType,
                        industry: org.industry || undefined,
                        taxIdentification: kyb.taxIdentification || undefined,
                        businessAddress: kyb.businessAddress || org.countryOfRegistration,
                    },
                    primaryContact: {
                        fullName: org.owner
                            ? `${org.owner.firstName} ${org.owner.lastName}`.trim()
                            : org.authorizedRepName || org.businessName,
                        email: org.contactEmail,
                        phone: org.contactPhone || org.owner?.phone || undefined,
                    },
                    directors: directors.map((d: any) => ({
                        fullName: d.name || d.fullName || "Director",
                        role: "DIRECTOR" as const,
                        email: d.email,
                    })),
                    ubos: ubos.map((u: any) => ({
                        fullName: u.name || u.fullName || "UBO",
                        role: "UBO" as const,
                        email: u.email,
                        ownershipPercentage: u.ownershipPercentage || u.percentage,
                    })),
                });
                fvAppId = pushRes.applicationId;
            } catch (pushErr: any) {
                fvBankPushWarning = pushErr.message;
                console.warn(`⚠️  [Admin Sim Onboarding] FV Bank push warning for "${org.businessName}": ${pushErr.message}`);
            }
        }

        // 5. Run FV Bank 6-step sandbox sequence (best-effort)
        let sequenceSteps: any[] = [];
        if (fvAppId && !fvAppId.startsWith("dc_") && !fvAppId.startsWith("fv_app_")) {
            try {
                const seq = await runSandboxApprovalSequence(fvAppId, remark || "Completed via PapaEgo Admin Simulation");
                sequenceSteps = seq.steps;
            } catch (seqErr: any) {
                console.warn(`⚠️  [Admin Sim Onboarding] FV Bank sequence warning for ${fvAppId}:`, seqErr.message);
            }
        }

        // 6. Approve KYB and Activate Organization in PapaEgo
        await prisma.kybRequest.update({
            where: { id: kyb.id },
            data: {
                fvBankApplicationId: fvAppId || kyb.fvBankApplicationId,
                status: "APPROVED",
                fvBankVerdict: "APPROVED",
                fvBankVerifiedAt: new Date(),
                reviewedAt: new Date(),
            }
        });

        await prisma.organization.update({
            where: { id },
            data: { status: "ACTIVE" }
        });

        await recordStatusChange({
            organizationId: id,
            entityType: "ORGANIZATION",
            fromStatus: org.status,
            toStatus: "ACTIVE",
            changedBy: adminId,
            reason: remark || "Onboarding simulated & completed by Admin",
        });

        // 7. Provision managed bank account if missing
        let bankAccount = org.bankAccount;
        if (!bankAccount || bankAccount.status === "CLOSED") {
            const prov = await provisionManagedAccount(id, org.ownerId).catch((err: Error) => {
                console.warn("⚠️  [Admin Sim Onboarding] Bank provisioning warning:", err.message);
                return null;
            });
            if (prov) bankAccount = prov.bankAccount;
        }

        return res.json({
            message: fvBankPushWarning
                ? `Onboarding simulated and completed for "${org.businessName}" (FV Bank note: ${fvBankPushWarning}).`
                : `Onboarding simulated and completed for "${org.businessName}".`,
            organizationStatus: "ACTIVE",
            fvBankApplicationId: fvAppId || null,
            fvBankPushWarning: fvBankPushWarning || null,
            sequenceSteps,
            bankAccount,
        });
    } catch (error: any) {
        console.error("[Admin] Simulate complete onboarding error:", error);
        return res.status(400).json({ error: error.message || "Failed to simulate onboarding completion." });
    }
}

// ─────────────────────────────────────────────────────
// POST /admin/organizations/:id/fvbank-simulate
// Sandbox-only: Trigger FV Bank compliance status simulation (form, document, kyc, create-account)
// ─────────────────────────────────────────────────────
export async function adminSimulateFvBankCompliance(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const { action, targetId, status = 3, remark } = req.body;

        const org = await prisma.organization.findUnique({
            where: { id },
            include: { kybRequest: true },
        });
        if (!org) return res.status(404).json({ error: "Organization not found." });

        const appId = org.kybRequest?.fvBankApplicationId;
        if (!appId || appId.startsWith("dc_") || appId.startsWith("fv_app_")) {
            return res.status(400).json({ error: "Organization does not have a live FV Bank application yet." });
        }

        const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
        fvBankGmaClient.resetSimulation();

        let result: any;
        switch (action) {
            case "form":
                result = await simulateFormStatus(appId, Number(status) as 2 | 3 | 4, remark);
                break;
            case "document":
                if (!targetId) return res.status(400).json({ error: "targetId (Documents[].RecordId) is required for document simulation." });
                result = await simulateDocumentStatus(targetId, Number(status) as 2 | 3 | 4, remark);
                break;
            case "kyc":
                if (!targetId) return res.status(400).json({ error: "targetId (Kyc[].IndividualId) is required for kyc simulation." });
                result = await simulateKycStatus(targetId, Number(status) as 2 | 3 | 4, remark);
                break;
            case "create-account":
                result = await simulateCreateAccount(appId);
                break;
            default:
                return res.status(400).json({ error: "Invalid action. Must be one of: form, document, kyc, create-account." });
        }

        res.json({ message: `FV Bank sandbox simulation '${action}' executed.`, result });
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
}

// ─────────────────────────────────────────────────────
// DELETE /admin/organizations/:id
// Admin delete business organization and all related onboarding records
// ─────────────────────────────────────────────────────
export async function deleteOrganization(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user?.id || "ADMIN";

        const org = await prisma.organization.findUnique({ where: { id } });
        if (!org) {
            return res.status(404).json({ error: "Organization not found." });
        }

        await prisma.$transaction(async (tx: any) => {
            await Promise.all([
                tx.bankAccountWebhook.deleteMany({ where: { organizationId: id } }),
                tx.bankAccountSyncLog.deleteMany({ where: { organizationId: id } }),
                tx.bankAccountEvent.deleteMany({ where: { organizationId: id } }),
                tx.bankingProfile.deleteMany({ where: { organizationId: id } }),
                tx.complianceWebhook.deleteMany({ where: { organizationId: id } }),
                tx.verificationStatusHistory.deleteMany({ where: { organizationId: id } }),
                tx.verificationDocument.deleteMany({ where: { organizationId: id } }),
                tx.kybRequest.deleteMany({ where: { organizationId: id } }),
                tx.kycRequest.deleteMany({ where: { organizationId: id } }),
                tx.qualificationAssessment.deleteMany({ where: { organizationId: id } }),
                tx.organizationMember.deleteMany({ where: { organizationId: id } }),
            ]);
            await tx.bankAccount.deleteMany({ where: { organizationId: id } });
            await tx.organization.delete({ where: { id } });
        }, { maxWait: 20000, timeout: 30000 });

        await prisma.auditLog.create({
            data: {
                actorId: adminId,
                role: "ADMIN",
                action: "ORGANIZATION_DELETED",
                entity: "Organization",
                entityId: id,
                ip: req.ip || "127.0.0.1",
                metadata: { businessName: org.businessName, contactEmail: org.contactEmail }
            }
        });

        res.json({ success: true, message: `Organization "${org.businessName}" deleted successfully.` });
    } catch (error) {
        next(error);
    }
}
