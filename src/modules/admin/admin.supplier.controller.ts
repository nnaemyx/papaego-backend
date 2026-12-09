import { Request, Response } from "express";
import prisma from "../../config/db";
import { fvBankGmaClient } from "../banking/fvbank.gma.client";

/**
 * GET /api/admin/suppliers
 */
export async function getSuppliers(req: Request, res: Response) {
    try {
        const { search, sector, page = "1", limit = "20" } = req.query;
        const take = parseInt(limit as string, 10);
        const skip = (parseInt(page as string, 10) - 1) * take;

        const where: any = {};
        if (sector && sector !== "All") where.sector = sector;
        if (search) {
            where.OR = [
                { businessName: { contains: search as string, mode: "insensitive" } },
                { bankName: { contains: search as string, mode: "insensitive" } },
                { accountNumber: { contains: search as string, mode: "insensitive" } },
            ];
        }

        const personalWhere: any = {};
        if (search) {
            personalWhere.OR = [
                { beneficiaryName: { contains: search as string, mode: "insensitive" } },
                { bankName: { contains: search as string, mode: "insensitive" } },
                { accountNumber: { contains: search as string, mode: "insensitive" } },
            ];
        }

        const [adminSuppliers, personalSuppliers] = await Promise.all([
            prisma.adminSupplier.findMany({
                where,
                include: {
                    linkedCustomers: {
                        include: {
                            customer: { select: { id: true, fullName: true, email: true } },
                        },
                    },
                },
                orderBy: { createdAt: "desc" },
            }),
            prisma.supplier.findMany({
                where: personalWhere,
                include: {
                    customer: { select: { id: true, fullName: true, email: true } },
                },
                orderBy: { createdAt: "desc" },
            }),
        ]);

        const formattedAdmin = adminSuppliers.map((s) => ({
            ...s,
            isCustomerInputted: false,
            linkedCustomers: s.linkedCustomers.map((sc) => ({
                id: sc.customer.id,
                fullName: sc.customer.fullName,
                email: sc.customer.email,
            })),
        }));

        const formattedPersonal = personalSuppliers.map((s) => ({
            id: s.id, // ID collision? Very unlikely, using UUIDs
            businessName: s.beneficiaryName,
            bankName: s.bankName || "",
            accountNumber: s.accountNumber || "",
            sector: "Personal (Customer Added)",
            address: s.address || "",
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            isCustomerInputted: true,
            linkedCustomers: s.customer ? [{ id: s.customer.id, fullName: s.customer.fullName, email: s.customer.email }] : [],
        }));

        let combined = [...formattedAdmin, ...formattedPersonal]
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

        // Apply sector filter to combined if needed (Admin logic already filtered, this filters personal just in case)
        if (sector && sector !== "All") {
            combined = combined.filter((c) => c.sector === sector);
        }

        const paginated = combined.slice(skip, skip + take);

        res.json({ suppliers: paginated, total: combined.length });
    } catch (error) {
        console.error("Error fetching suppliers:", error);
        res.status(500).json({ error: "Failed to fetch suppliers" });
    }
}

/**
 * GET /api/admin/suppliers/:id
 */
export async function getSupplier(req: Request, res: Response) {
    try {
        const supplier = await prisma.adminSupplier.findUnique({
            where: { id: req.params.id },
            include: {
                linkedCustomers: {
                    include: {
                        customer: { select: { id: true, fullName: true, email: true } },
                    },
                },
            },
        });

        if (supplier) {
            return res.json({
                ...supplier,
                isCustomerInputted: false,
                linkedCustomers: supplier.linkedCustomers.map((sc) => ({
                    id: sc.customer.id,
                    fullName: sc.customer.fullName,
                    email: sc.customer.email,
                })),
            });
        }

        // Fall back to customer-created Supplier record so Admin can view & push it to FV Bank
        const personal = await prisma.supplier.findUnique({
            where: { id: req.params.id },
            include: {
                customer: { select: { id: true, fullName: true, email: true } },
            },
        });

        if (!personal) return res.status(404).json({ error: "Supplier not found" });

        return res.json({
            id: personal.id,
            businessName: personal.beneficiaryName,
            bankName: personal.bankName || "",
            accountNumber: personal.accountNumber || personal.iban || "",
            sector: "Personal (Customer Added)",
            address: personal.address || "",
            iban: personal.iban,
            swiftBic: personal.swiftBic,
            routingCode: personal.routingCode,
            currency: personal.currency,
            isCustomerInputted: true,
            createdAt: personal.createdAt,
            updatedAt: personal.updatedAt,
            linkedCustomers: personal.customer
                ? [{ id: personal.customer.id, fullName: personal.customer.fullName, email: personal.customer.email }]
                : [],
        });
    } catch (error) {
        console.error("Error fetching supplier:", error);
        res.status(500).json({ error: "Failed to fetch supplier" });
    }
}

/**
 * POST /api/admin/suppliers/:id/push-to-fvbank
 * Pushes either an AdminSupplier or a customer-created Supplier to FV Bank Sandbox
 * as a Counterparty + Payment Instrument.
 */
export async function pushSupplierToFvBank(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const [adminSup, personalSup] = await Promise.all([
            prisma.adminSupplier.findUnique({ where: { id } }),
            prisma.supplier.findUnique({
                where: { id },
                include: { customer: { select: { userId: true } } },
            }),
        ]);

        if (!adminSup && !personalSup) {
            return res.status(404).json({ error: "Supplier not found" });
        }

        const name = adminSup ? adminSup.businessName : personalSup!.beneficiaryName;
        const bankName = (adminSup ? adminSup.bankName : personalSup!.bankName) || "FV Bank";
        const accountNumber = (adminSup ? adminSup.accountNumber : (personalSup!.accountNumber || personalSup!.iban)) || "000000000";
        const addressStr = (adminSup ? adminSup.address : personalSup!.address) || "123 Trade Ave";
        const routingNumber = personalSup?.routingCode || "021000021";
        const swiftBic = personalSup?.swiftBic || undefined;
        const currency = personalSup?.currency || "USD";

        fvBankGmaClient.resetSimulation();

        // Resolve live FV Bank GMA userId (check customer's org first, else active master GMA user)
        let fvUserId: string | undefined;
        if (personalSup?.customer?.userId) {
            const member = await prisma.organizationMember.findFirst({
                where: { userId: personalSup.customer.userId },
                include: { organization: { include: { bankAccount: true } } },
            });
            const orgFvId = member?.organization?.bankAccount?.fvAccountId;
            if (orgFvId && !orgFvId.startsWith("fv_pending_") && !orgFvId.startsWith("fv_acc_sim_")) {
                fvUserId = orgFvId;
            }
        }

        if (!fvUserId) {
            const usersRes: any = await fvBankGmaClient.getUsers();
            const users: any[] = usersRes?.ResponseData?.Data || (Array.isArray(usersRes) ? usersRes : []);
            const activeUser = users.find((u: any) => (u.Status || u.status) === "ACTIVE") || users[0];
            if (activeUser) fvUserId = String(activeUser.Id || activeUser.id);
        }

        if (!fvUserId || fvBankGmaClient.isSimulationMode()) {
            return res.status(400).json({ error: "FV Bank GMA API unavailable or no active GMA user found." });
        }

        const cpty = await fvBankGmaClient.createCounterparty(fvUserId, {
            name,
            type: "CORPORATE",
            country: "US",
            address: { street: addressStr, city: "Miami", state: "FL", postalCode: "33101", country: "US" },
            ...(personalSup?.iban ? { identification: { type: "IBAN", number: personalSup.iban } } : {}),
        });

        let instrumentId: string | null = null;
        if (cpty?.counterpartyId && !cpty.counterpartyId.startsWith("cpty_fv_")) {
            const inst = await fvBankGmaClient.createPaymentInstrument(fvUserId, cpty.counterpartyId, {
                instrumentType: swiftBic ? "WIRE" : "ACH",
                accountNumber,
                routingNumber,
                swiftBic,
                bankName,
                currency,
                beneficiaryName: name,
            }).catch((err: Error) => {
                console.warn(`⚠️  [FV Bank Counterparty Instrument Warning] ${err.message}`);
                return null;
            });
            instrumentId = inst?.instrumentId || null;
        }

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user?.id || "ADMIN",
                role: "ADMIN",
                action: "SUPPLIER_PUSHED_TO_FVBANK",
                entity: adminSup ? "AdminSupplier" : "Supplier",
                entityId: id,
                ip: req.ip || "127.0.0.1",
                metadata: { fvUserId, counterpartyId: cpty.counterpartyId, instrumentId, name },
            },
        }).catch(() => {});

        return res.json({
            message: `Supplier "${name}" pushed to FV Bank Sandbox as Counterparty (${cpty.counterpartyId}).`,
            fvUserId,
            counterpartyId: cpty.counterpartyId,
            instrumentId,
        });
    } catch (error: any) {
        console.error("Error pushing supplier to FV Bank:", error);
        return res.status(400).json({ error: error.message || "Failed to push supplier to FV Bank" });
    }
}

/**
 * POST /api/admin/suppliers
 */
export async function createSupplier(req: Request, res: Response) {
    try {
        const { businessName, bankName, accountNumber, sector, address, customerIds = [] } = req.body;

        if (!businessName || !bankName || !accountNumber || !sector) {
            return res.status(400).json({ error: "businessName, bankName, accountNumber and sector are required" });
        }

        const supplier = await prisma.adminSupplier.create({
            data: {
                businessName,
                bankName,
                accountNumber,
                sector,
                address: address || null,
                linkedCustomers: (customerIds as string[]).length > 0
                    ? {
                          create: (customerIds as string[]).map((cid) => ({ customerId: cid })),
                      }
                    : undefined,
            },
            include: {
                linkedCustomers: {
                    include: {
                        customer: { select: { id: true, fullName: true, email: true } },
                    },
                },
            },
        });

        // Push to FV Bank GMA Sandbox as Counterparty & Payment Instrument
        try {
            fvBankGmaClient.resetSimulation();
            const usersRes: any = await fvBankGmaClient.getUsers();
            const users: any[] = usersRes?.ResponseData?.Data || (Array.isArray(usersRes) ? usersRes : []);
            const activeUser = users.find((u: any) => (u.Status || u.status) === "ACTIVE") || users[0];
            const fvUserId = activeUser ? String(activeUser.Id || activeUser.id) : null;

            if (!fvUserId || fvBankGmaClient.isSimulationMode()) {
                console.log(`ℹ️  [FV Bank Sandbox] Skipping counterparty push for "${businessName}" — no live GMA user available.`);
            } else {
                const cpty = await fvBankGmaClient.createCounterparty(fvUserId, {
                    name: businessName,
                    type: "CORPORATE",
                    country: "US",
                    address: { street: address || "123 Trade Ave", city: "Miami", state: "FL", postalCode: "33101", country: "US" }
                });
                if (cpty && cpty.counterpartyId) {
                    await fvBankGmaClient.createPaymentInstrument(fvUserId, cpty.counterpartyId, {
                        instrumentType: "ACH",
                        accountNumber: accountNumber,
                        routingNumber: "021000021",
                        bankName: bankName,
                        currency: "USD",
                        beneficiaryName: businessName
                    });
                    console.log(`🔌 [FV Bank Sandbox] Admin registered supplier "${businessName}" as Counterparty: ${cpty.counterpartyId}`);
                }
            }
        } catch (fvErr: any) {
            console.warn(`⚠️ [FV Bank Sandbox Counterparty Notice]: ${fvErr.message}`);
        }

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user.id,
                role: "ADMIN",
                action: "SUPPLIER_CREATED",
                entity: "AdminSupplier",
                entityId: supplier.id,
                ip: req.ip || "127.0.0.1",
            },
        });

        res.status(201).json({
            ...supplier,
            linkedCustomers: supplier.linkedCustomers.map((sc) => ({
                id: sc.customer.id,
                fullName: sc.customer.fullName,
                email: sc.customer.email,
            })),
        });
    } catch (error) {
        console.error("Error creating supplier:", error);
        res.status(500).json({ error: "Failed to create supplier" });
    }
}

/**
 * PATCH /api/admin/suppliers/:id
 */
export async function updateSupplier(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const { businessName, bankName, accountNumber, sector, address } = req.body;

        const updateData: any = {};
        if (businessName !== undefined) updateData.businessName = businessName;
        if (bankName !== undefined) updateData.bankName = bankName;
        if (accountNumber !== undefined) updateData.accountNumber = accountNumber;
        if (sector !== undefined) updateData.sector = sector;
        if (address !== undefined) updateData.address = address;

        const supplier = await prisma.adminSupplier.update({
            where: { id },
            data: updateData,
            include: {
                linkedCustomers: {
                    include: {
                        customer: { select: { id: true, fullName: true, email: true } },
                    },
                },
            },
        });

        res.json({
            ...supplier,
            linkedCustomers: supplier.linkedCustomers.map((sc) => ({
                id: sc.customer.id,
                fullName: sc.customer.fullName,
                email: sc.customer.email,
            })),
        });
    } catch (error) {
        console.error("Error updating supplier:", error);
        res.status(500).json({ error: "Failed to update supplier" });
    }
}

/**
 * DELETE /api/admin/suppliers/:id
 */
export async function deleteSupplier(req: Request, res: Response) {
    try {
        const { id } = req.params;
        await prisma.adminSupplier.delete({ where: { id } });

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user.id,
                role: "ADMIN",
                action: "SUPPLIER_DELETED",
                entity: "AdminSupplier",
                entityId: id,
                ip: req.ip || "127.0.0.1",
            },
        });

        res.json({ success: true });
    } catch (error) {
        console.error("Error deleting supplier:", error);
        res.status(500).json({ error: "Failed to delete supplier" });
    }
}

/**
 * POST /api/admin/suppliers/:id/link-customer
 */
export async function linkCustomerToSupplier(req: Request, res: Response) {
    try {
        const { id: supplierId } = req.params;
        const { customerId } = req.body;

        if (!customerId) return res.status(400).json({ error: "customerId required" });

        await prisma.adminSupplierCustomer.upsert({
            where: { supplierId_customerId: { supplierId, customerId } },
            create: { supplierId, customerId },
            update: {},
        });

        res.json({ success: true });
    } catch (error) {
        console.error("Error linking customer:", error);
        res.status(500).json({ error: "Failed to link customer" });
    }
}

/**
 * DELETE /api/admin/suppliers/:id/link-customer/:customerId
 */
export async function unlinkCustomerFromSupplier(req: Request, res: Response) {
    try {
        const { id: supplierId, customerId } = req.params;

        await prisma.adminSupplierCustomer.deleteMany({
            where: { supplierId, customerId },
        });

        res.json({ success: true });
    } catch (error) {
        console.error("Error unlinking customer:", error);
        res.status(500).json({ error: "Failed to unlink customer" });
    }
}

/**
 * GET /api/admin/suppliers/by-customer/:customerId
 */
export async function getSuppliersByCustomer(req: Request, res: Response) {
    try {
        const { customerId } = req.params;

        const links = await prisma.adminSupplierCustomer.findMany({
            where: { customerId },
            include: { supplier: true },
        });

        res.json(links.map((l) => l.supplier));
    } catch (error) {
        console.error("Error fetching suppliers by customer:", error);
        res.status(500).json({ error: "Failed to fetch suppliers" });
    }
}
