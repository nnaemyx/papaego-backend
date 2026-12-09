import { Request, Response } from "express";
import prisma from "../../config/db";
import { fvBankGmaClient } from "../banking/fvbank.gma.client";

// GET /api/suppliers
// Get all suppliers for the authenticated customer
export const getSuppliers = async (req: Request, res: Response) => {
    try {
        const userId = (req as any).user.id;
        const customer = await prisma.customer.findUnique({
            where: { userId }
        });

        if (!customer) {
            return res.status(404).json({ error: "Customer profile not found" });
        }

        const { includeArchived } = req.query;
        const where: any = { customerId: customer.id };
        if (includeArchived !== "true") {
            where.isArchived = false;
        }

        const suppliers = await prisma.supplier.findMany({
            where,
            orderBy: { createdAt: "desc" }
        });

        res.json(suppliers);
    } catch (error) {
        console.error("Error fetching suppliers:", error);
        res.status(500).json({ error: "Failed to fetch suppliers" });
    }
};

// POST /api/suppliers
// Create a new supplier
export const createSupplier = async (req: Request, res: Response) => {
    try {
        const userId = (req as any).user.id;
        const customer = await prisma.customer.findUnique({
            where: { userId }
        });

        if (!customer) {
            return res.status(404).json({ error: "Customer profile not found" });
        }

        const {
            beneficiaryName,
            bankName,
            accountNumber,
            iban,
            swiftBic,
            routingCode,
            currency,
            address,
            bankAddress,
            bankCity,
            bankState,
            bankPostalCode,
            bankCountry,
            accountType,
        } = req.body;

        // Check for duplicate supplier under this customer
        const duplicate = await prisma.supplier.findFirst({
            where: {
                customerId: customer.id,
                bankName: bankName,
                accountNumber: accountNumber
            }
        });

        if (duplicate) {
            return res.status(409).json({
                error: "A supplier with this bank name and account number already exists for this customer."
            });
        }

        const supplier = await prisma.supplier.create({
            data: {
                customerId: customer.id,
                beneficiaryName,
                bankName,
                accountNumber,
                iban,
                swiftBic,
                routingCode,
                currency,
                address
            }
        });

        // ── PUSH TO FV BANK SANDBOX AS A COUNTERPARTY ─────────────────────────
        // In FV Bank GMA, suppliers/beneficiaries are registered as Counterparties
        // with payment instruments (ACH or SWIFT wire rails).
        // Only attempt if the live API is accessible (skip in simulation mode).
        try {
            fvBankGmaClient.resetSimulation();
            if (fvBankGmaClient.isSimulationMode()) {
                console.log(`ℹ️  [FV Bank Sandbox] Skipping counterparty push for "${beneficiaryName}" — API in simulation mode (IP whitelist pending).`);
            } else {
                const member = await prisma.organizationMember.findFirst({
                    where: { userId },
                    include: { organization: { include: { bankAccount: true } } }
                });
                let fvUserId = member?.organization?.bankAccount?.fvAccountId;
                if (!fvUserId || fvUserId.startsWith("fv_pending_") || fvUserId.startsWith("fv_acc_sim_")) {
                    // Fall back to main active GMA partner account so counterparty still registers in sandbox
                    const usersRes: any = await fvBankGmaClient.getUsers();
                    const users: any[] = usersRes?.ResponseData?.Data || (Array.isArray(usersRes) ? usersRes : []);
                    const mainUser = users.find((u: any) => (u.Status || u.status) === "ACTIVE") || users[0];
                    fvUserId = mainUser ? String(mainUser.Id || mainUser.id) : undefined;
                }

                if (!fvUserId) {
                    console.warn(`⚠️  [FV Bank Sandbox] No live FV Bank user ID found. Skipping counterparty push for "${beneficiaryName}".`);
                } else {
                    const cpty = await fvBankGmaClient.createCounterparty(fvUserId, {
                        name: beneficiaryName,
                        type: "CORPORATE",
                        country: "US",
                        address: { street: address || "123 Trade Ave", city: "Miami", state: "FL", postalCode: "33101", country: "US" },
                        identification: iban ? { type: "IBAN", number: iban } : undefined
                    });

                    if (cpty && cpty.counterpartyId) {
                        await fvBankGmaClient.createPaymentInstrument(fvUserId, cpty.counterpartyId, {
                            instrumentType: (swiftBic || iban) ? "WIRE" : "ACH",
                            accountNumber: accountNumber || iban || "N/A",
                            routingNumber: routingCode || "021000021",
                            swiftBic: swiftBic || undefined,
                            bankName: bankName || "Chase Bank",
                            bankAddress: bankAddress || address || "270 Park Avenue",
                            bankCity: bankCity || "New York",
                            bankState: bankState || "NY",
                            bankPostalCode: bankPostalCode || "10017",
                            bankCountry: bankCountry || "US",
                            accountType: accountType || "Checking",
                            currency: currency || "USD",
                            beneficiaryName
                        });
                        console.log(`🔌 [FV Bank Sandbox] Registered supplier "${beneficiaryName}" as Counterparty: ${cpty.counterpartyId}`);
                    }
                }
            }
        } catch (fvErr: any) {
            console.warn(`⚠️ [FV Bank Sandbox Counterparty Notice]: ${fvErr.message}`);
        }

        res.status(201).json(supplier);
    } catch (error) {
        console.error("Error creating supplier:", error);
        res.status(500).json({ error: "Failed to create supplier" });
    }
};

// PUT /api/suppliers/:id
// Update a supplier
export const updateSupplier = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const userId = (req as any).user.id;
        const customer = await prisma.customer.findUnique({
            where: { userId }
        });

        if (!customer) {
            return res.status(404).json({ error: "Customer profile not found" });
        }

        const existing = await prisma.supplier.findFirst({
            where: { id, customerId: customer.id }
        });

        if (!existing) {
            return res.status(404).json({ error: "Supplier not found or unauthorized" });
        }

        const { bankName, accountNumber } = req.body;
        if (bankName || accountNumber) {
            // Check if any other supplier has the same bankName and accountNumber
            const duplicate = await prisma.supplier.findFirst({
                where: {
                    customerId: customer.id,
                    bankName: bankName !== undefined ? bankName : existing.bankName,
                    accountNumber: accountNumber !== undefined ? accountNumber : existing.accountNumber,
                    NOT: { id }
                }
            });

            if (duplicate) {
                return res.status(409).json({
                    error: "A supplier with this bank name and account number already exists for this customer."
                });
            }
        }

        const updated = await prisma.supplier.update({
            where: { id },
            data: req.body
        });

        res.json(updated);
    } catch (error) {
        console.error("Error updating supplier:", error);
        res.status(500).json({ error: "Failed to update supplier" });
    }
};

// DELETE /api/suppliers/:id
// Delete a supplier
export const deleteSupplier = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const userId = (req as any).user.id;
        const customer = await prisma.customer.findUnique({
            where: { userId }
        });

        if (!customer) {
            return res.status(404).json({ error: "Customer profile not found" });
        }

        const existing = await prisma.supplier.findFirst({
            where: { id, customerId: customer.id }
        });

        if (!existing) {
            return res.status(404).json({ error: "Supplier not found or unauthorized" });
        }

        await prisma.supplier.delete({
            where: { id }
        });

        res.json({ message: "Supplier deleted successfully" });
    } catch (error) {
        console.error("Error deleting supplier:", error);
        res.status(500).json({ error: "Failed to delete supplier" });
    }
};
