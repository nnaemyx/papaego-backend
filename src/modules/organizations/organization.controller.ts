import { Request, Response, NextFunction } from "express";
import * as OrgService from "./organization.service";
import prisma from "../../config/db";
import { submitBusinessPlusApplication, getApplicationStatus } from "../banking/fvbank.onboarding.adapter";

export async function createOrganization(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const org = await OrgService.createOrganization(userId, req.body);
        res.status(201).json({ organization: org });
    } catch (error: any) {
        if (error.message?.includes("already created")) {
            return res.status(409).json({ error: error.message });
        }
        next(error);
    }
}

export async function getOrganization(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const org = await OrgService.getOrganizationById(req.params.id, userId);
        res.json({ organization: org });
    } catch (error: any) {
        if (error.message?.includes("not found") || error.message?.includes("denied")) {
            return res.status(404).json({ error: error.message });
        }
        next(error);
    }
}

export async function getMyOrganization(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const org = await OrgService.getMyOrganization(userId);
        res.json({ organization: org || null });
    } catch (error) {
        next(error);
    }
}

export async function updateOrganization(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const org = await OrgService.updateOrganization(req.params.id, userId, req.body);
        res.json({ organization: org });
    } catch (error: any) {
        if (error.message?.includes("not found") || error.message?.includes("denied") || error.message?.includes("activation")) {
            return res.status(400).json({ error: error.message });
        }
        next(error);
    }
}

export async function getOrganizationMembers(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const members = await OrgService.getOrganizationMembers(req.params.id, userId);
        res.json({ members });
    } catch (error: any) {
        if (error.message?.includes("denied")) {
            return res.status(403).json({ error: error.message });
        }
        next(error);
    }
}

export async function inviteMember(req: Request, res: Response, next: NextFunction) {
    try {
        const userId = (req as any).user.id;
        const { email, role } = req.body;
        const member = await OrgService.inviteMember(req.params.id, userId, email, role || "MEMBER");
        res.status(201).json({ member });
    } catch (error: any) {
        if (error.message?.includes("not found") || error.message?.includes("denied") || error.message?.includes("already a member")) {
            return res.status(400).json({ error: error.message });
        }
        next(error);
    }
}

// ─────────────────────────────────────────────────────
// POST /organizations/:id/submit-fvbank
// Direct FV Bank Business Plus onboarding (bypasses internal KYC/KYB forms).
// ─────────────────────────────────────────────────────
export async function submitOrganizationToFvBank(req: Request, res: Response, next: NextFunction) {
    try {
        const { id } = req.params;
        const userId = (req as any).user.id;

        const org = await prisma.organization.findUnique({
            where: { id },
            include: {
                owner: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
                qualification: true,
                kybRequest: true,
                members: { where: { userId } },
            },
        });

        if (!org || (org.ownerId !== userId && org.members.length === 0)) {
            return res.status(404).json({ error: "Organization not found or access denied." });
        }

        if (!org.qualification) {
            return res.status(400).json({ error: "Please complete Business Qualification before submitting to FV Bank." });
        }

        let fvApplicationId = org.kybRequest?.fvBankApplicationId || "";
        let fvStatus = "SUBMITTED";

        if (!fvApplicationId || fvApplicationId.startsWith("fv_app_")) {
            const { fvBankGmaClient } = await import("../banking/fvbank.gma.client");
            fvBankGmaClient.resetSimulation();

            const fvAppRes = await submitBusinessPlusApplication({
                partnerReferenceId: org.id,
                preFillForm: false,
                business: {
                    businessName: org.businessName,
                    businessRegistrationNumber: org.registrationNumber || undefined,
                    countryOfRegistration: org.countryOfRegistration,
                    businessType: org.businessType,
                    industry: org.industry || undefined,
                    taxIdentification: org.taxIdentification || undefined,
                    businessAddress: org.businessAddress || org.countryOfRegistration,
                },
                primaryContact: {
                    fullName: org.owner
                        ? `${org.owner.firstName || ""} ${org.owner.lastName || ""}`.trim() || org.authorizedRepName || org.businessName
                        : org.authorizedRepName || org.businessName,
                    email: org.contactEmail,
                    phone: org.contactPhone || org.owner?.phone || undefined,
                },
            });

            fvApplicationId = fvAppRes.applicationId;
            fvStatus = fvAppRes.status;

            await prisma.kybRequest.upsert({
                where: { organizationId: org.id },
                update: {
                    fvBankApplicationId: fvApplicationId,
                    taxIdentification: org.taxIdentification || undefined,
                    status: "PROCESSING",
                },
                create: {
                    organizationId: org.id,
                    companyName: org.businessName,
                    registrationNumber: org.registrationNumber || `REG-${org.id.slice(-6)}`,
                    countryOfIncorporation: org.countryOfRegistration,
                    businessAddress: org.businessAddress || org.countryOfRegistration,
                    taxIdentification: org.taxIdentification || undefined,
                    directors: [],
                    ubos: [],
                    fvBankApplicationId: fvApplicationId,
                    status: "PROCESSING",
                },
            });
        }

        let kycLink: string | undefined;
        if (fvApplicationId && !fvApplicationId.startsWith("fv_app_")) {
            const detail = await getApplicationStatus(fvApplicationId).catch(() => null);
            kycLink = detail?.kycIndividuals?.[0]?.link;
        }

        const onboardingPortalBase = (
            process.env.FV_BANK_ONBOARDING_URL || "https://sandbox.gma-onboarding.fvbank.us"
        ).replace(/\/$/, "");
        const onboardingUrl = kycLink || onboardingPortalBase;

        res.json({
            message: "Compliance registration initiated.",
            fvBankApplicationId: fvApplicationId,
            fvBankStatus: fvStatus,
            kycLink,
            onboardingUrl,
            isSimulation: fvApplicationId.startsWith("fv_app_"),
        });
    } catch (error) {
        next(error);
    }
}
