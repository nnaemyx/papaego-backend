/**
 * FV Bank GMA Live Operations Controller (Workstreams 2 & 3)
 * ─────────────────────────────────────────────────────────────────────────────
 * Exposes live FV Bank GMA endpoints for:
 *  - Transaction preview / execution / sandbox simulation (accept, deny, cancel)
 *  - Sandbox deposit types & deposit simulation
 *  - Stablecoin customer wallet creation & address retrieval
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { Request, Response } from "express";
import prisma from "../../config/db";
import { fvBankGmaClient } from "./fvbank.gma.client";
import { lookupAccountFromGma } from "./fvbank.banking.adapter";

/** Helper: resolve the FV Bank userId for an organization (or fall back to master account) */
async function resolveFvUserId(organizationId?: string, explicitUserId?: string): Promise<string> {
    if (explicitUserId) return explicitUserId;
    if (organizationId) {
        const bankAcc = await prisma.bankAccount.findUnique({ where: { organizationId } });
        const fvId = bankAcc?.fvAccountId;
        if (fvId && !fvId.startsWith("fv_acc_sim_") && !fvId.startsWith("fv_pending_")) {
            return fvId;
        }
        // Try looking up the real ACTIVE user in FV Bank GMA by organization email/name
        const org = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: { contactEmail: true, businessName: true },
        });
        if (org) {
            const match = await lookupAccountFromGma(org.contactEmail, org.businessName);
            if (match.found && match.fvAccountId) {
                if (bankAcc) {
                    await prisma.bankAccount.update({
                        where: { id: bankAcc.id },
                        data: {
                            fvAccountId: match.fvAccountId,
                            ...(match.accountNumber ? { accountNumber: match.accountNumber } : {}),
                            ...(match.routingNumber ? { routingNumber: match.routingNumber } : {}),
                            status: "ACTIVE",
                        },
                    }).catch(() => {});
                }
                return match.fvAccountId;
            }
        }
        throw new Error(
            "This organization's FV Bank account is not yet ACTIVE in FV Bank Sandbox. Run the 6-step approval & Simulate Create Account first (and ensure required documents are uploaded & approved)."
        );
    }
    const usersRes: any = await fvBankGmaClient.getUsers();
    const users = usersRes?.ResponseData?.Data || (Array.isArray(usersRes) ? usersRes : []);
    const activeUser = users.find((u: any) => (u.Status || u.status) === "ACTIVE") || users[0];
    if (!activeUser) {
        throw new Error("No active FV Bank GMA user found.");
    }
    return String(activeUser.Id || activeUser.id);
}

/** POST /banking/fvbank/transactions/preview */
export async function previewFvTransaction(req: Request, res: Response) {
    try {
        const { organizationId, fvUserId, ...payload } = req.body;
        fvBankGmaClient.resetSimulation();
        const userId = await resolveFvUserId(organizationId, fvUserId);
        const result = payload.DestinationCurrency
            ? await fvBankGmaClient.previewCrossBorderPayment(userId, payload)
            : await fvBankGmaClient.previewPayment(userId, payload);
        res.json({ userId, preview: result });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/** POST /banking/fvbank/transactions/execute */
export async function executeFvTransaction(req: Request, res: Response) {
    try {
        const { organizationId, fvUserId, tradeId, ...payload } = req.body;
        fvBankGmaClient.resetSimulation();
        const userId = await resolveFvUserId(organizationId, fvUserId);
        const result = payload.DestinationCurrency
            ? await fvBankGmaClient.executeCrossBorderPayment(userId, payload)
            : await fvBankGmaClient.executePayment(userId, payload);

        if (tradeId) {
            await prisma.trade.update({
                where: { id: tradeId },
                data: { status: "UNDER_REVIEW" }
            }).catch(() => {});
        }

        res.status(201).json({ userId, transaction: result });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/**
 * POST /banking/fvbank/transactions/simulate
 * Body: { action: "accept" | "deny" | "cancel", transactionNumber: string, comments?: string, tradeId?: string }
 */
export async function simulateFvTransaction(req: Request, res: Response) {
    try {
        const { action, transactionNumber, comments, tradeId } = req.body;
        if (!transactionNumber) {
            return res.status(400).json({ error: "transactionNumber is required." });
        }

        fvBankGmaClient.resetSimulation();

        let result: { message: string; raw: any };
        switch (action) {
            case "accept":
                result = await fvBankGmaClient.acceptSandboxTransaction(transactionNumber, comments || "sandbox accept");
                break;
            case "deny":
                result = await fvBankGmaClient.denySandboxTransaction(transactionNumber, comments || "sandbox deny");
                break;
            case "cancel":
                result = await fvBankGmaClient.cancelSandboxTransaction(transactionNumber, comments || "sandbox cancel");
                break;
            default:
                return res.status(400).json({ error: "Invalid action. Must be 'accept', 'deny', or 'cancel'." });
        }

        if (tradeId) {
            const targetStatus = action === "accept" ? "COMPLETED" : "CANCELLED";
            await prisma.trade.update({
                where: { id: tradeId },
                data: { status: targetStatus as any }
            }).catch(() => {});
        }

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user?.id || "ADMIN",
                role: (req as any).user?.role || "ADMIN",
                action: `FV_BANK_SANDBOX_TX_${String(action).toUpperCase()}`,
                entity: "Transaction",
                entityId: transactionNumber,
                ip: req.ip || "127.0.0.1",
                metadata: { transactionNumber, action, message: result.message, tradeId }
            }
        }).catch(() => {});

        res.json({ action, transactionNumber, message: result.message, data: result.raw });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/** GET /banking/fvbank/deposit-types */
export async function listFvDepositTypes(_req: Request, res: Response) {
    try {
        fvBankGmaClient.resetSimulation();
        const result = await fvBankGmaClient.getSandboxDepositTypes();
        res.json(result);
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/** POST /banking/fvbank/sandbox-deposit */
export async function createFvSandboxDeposit(req: Request, res: Response) {
    try {
        const { organizationId, fvUserId, PaymentType, Amount, ...rest } = req.body;
        if (!PaymentType || !Amount) {
            return res.status(400).json({ error: "PaymentType and Amount are required." });
        }
        fvBankGmaClient.resetSimulation();
        const userId = await resolveFvUserId(organizationId, fvUserId);
        const result = await fvBankGmaClient.createSandboxDeposit(userId, {
            PaymentType,
            Amount: String(Amount),
            ...rest,
        });
        res.status(201).json({ userId, deposit: result });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/**
 * POST /banking/fvbank/stablecoin-wallet
 * Provisions or retrieves a stablecoin wallet address (USDC/PYUSD on ETH/SOLANA).
 * Body: { organizationId?: string, fvUserId?: string, blockchain?: "ETH" | "SOLANA", currency?: "USDC" | "PYUSD" | "USDT" }
 */
export async function provisionFvStablecoinWallet(req: Request, res: Response) {
    try {
        const {
            organizationId,
            fvUserId,
            blockchain = "ETH",
            currency = "USDC",
        } = req.body;

        fvBankGmaClient.resetSimulation();
        const userId = await resolveFvUserId(organizationId, fvUserId);
        const wallet = await fvBankGmaClient.createStablecoinWallet(userId, blockchain, currency);

        if (wallet.address) {
            await prisma.auditLog.create({
                data: {
                    actorId: (req as any).user?.id || "SYSTEM",
                    role: (req as any).user?.role || "CUSTOMER",
                    action: "FV_BANK_STABLECOIN_WALLET_PROVISIONED",
                    entity: "StablecoinWallet",
                    entityId: organizationId || userId,
                    ip: req.ip || "127.0.0.1",
                    metadata: {
                        userId,
                        organizationId: organizationId || null,
                        address: wallet.address,
                        blockchain: wallet.blockchain,
                        currency: wallet.currency,
                        updatedAt: new Date().toISOString(),
                    }
                }
            }).catch(() => {});
        }

        res.json({
            userId,
            address: wallet.address || null,
            blockchain: wallet.blockchain,
            currency: wallet.currency,
            status: wallet.address ? "ACTIVE" : "PROVISIONING",
            message: wallet.message || (wallet.address ? "Stablecoin wallet ready" : "Wallet address provisioning in progress"),
            raw: wallet.raw,
        });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/** GET /banking/fvbank/stablecoin-wallet */
export async function getFvStablecoinWallet(req: Request, res: Response) {
    try {
        const organizationId = req.query.organizationId as string | undefined;
        const fvUserId = req.query.fvUserId as string | undefined;
        const userId = await resolveFvUserId(organizationId, fvUserId);

        const latest = await prisma.auditLog.findFirst({
            where: {
                action: "FV_BANK_STABLECOIN_WALLET_PROVISIONED",
                entityId: organizationId || userId,
            },
            orderBy: { createdAt: "desc" },
        });
        const meta = (latest?.metadata || {}) as Record<string, any>;
        if (meta.address) {
            return res.json({
                userId,
                address: meta.address,
                blockchain: meta.blockchain || "ETH",
                currency: meta.currency || "USDC",
                status: "ACTIVE",
            });
        }

        return res.json({
            userId,
            address: null,
            blockchain: "ETH",
            currency: "USDC",
            status: "NOT_PROVISIONED",
            message: "Wallet address not yet available — trigger provisioning to request one.",
        });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/**
 * GET /banking/fvbank/balance
 * Fetches live USD account balances from FV Bank GMA for the partner/master
 * and any provisioned active sub-accounts.
 */
export async function getFvBankBalance(_req: Request, res: Response) {
    try {
        fvBankGmaClient.resetSimulation();
        const usersRes: any = await fvBankGmaClient.liveRequest("GET", "/users?pageSize=50");
        const users: any[] = usersRes?.ResponseData?.Data || (Array.isArray(usersRes) ? usersRes : []);

        const accounts = await Promise.all(
            users.map(async (u: any) => {
                const userId = String(u.Id || u.id);
                let availableBalance = Number(u.Balance || 0);
                let currentBalance = availableBalance;
                try {
                    const balRes: any = await fvBankGmaClient.liveRequest(
                        "POST",
                        `/users/${userId}/accounts/USD/balance`
                    );
                    const rd = balRes?.ResponseData || balRes || {};
                    if (rd.AvailableBalance !== undefined || rd.availableBalance !== undefined) {
                        availableBalance = Number(rd.AvailableBalance ?? rd.availableBalance ?? availableBalance);
                    }
                    if (rd.Balance !== undefined || rd.currentBalance !== undefined) {
                        currentBalance = Number(rd.Balance ?? rd.currentBalance ?? currentBalance);
                    }
                } catch {
                    // fall back to u.Balance from /users
                }
                return {
                    userId,
                    name: u.Name || u.name,
                    email: u.Email || u.email,
                    accountNumber: u.AccountNumber || u.accountNumber,
                    status: u.Status || u.status,
                    isMainAccount: Boolean(u.IsMainAccount),
                    currency: "USD",
                    availableBalance,
                    currentBalance,
                };
            })
        );

        const totalUsdBalance = accounts.reduce((sum, a) => sum + (Number.isFinite(a.availableBalance) ? a.availableBalance : 0), 0);
        res.json({
            currency: "USD",
            totalUsdBalance,
            accountCount: accounts.length,
            accounts,
            fetchedAt: new Date().toISOString(),
        });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/**
 * GET /banking/fvbank/transactions
 * Fetches live transactions across all GMA partner users via POST /transactions
 * so Admin can view and accept/deny/cancel transfers initiated on FV Bank.
 */
export async function listFvBankTransactions(req: Request, res: Response) {
    try {
        const pageNumber = Number(req.query.page || 1);
        const pageSize = Number(req.query.limit || 25);
        fvBankGmaClient.resetSimulation();
        const result: any = await fvBankGmaClient.liveRequest("POST", "/transactions", {
            PageNumber: pageNumber,
            PageSize: pageSize,
        });
        const rd = result?.ResponseData || result || {};
        res.json({
            transactions: Array.isArray(rd.Data) ? rd.Data : [],
            totalCount: rd.TotalCount ?? 0,
            currentPage: rd.CurrentPage ?? pageNumber,
            pageSize: rd.PageSize ?? pageSize,
            fetchedAt: new Date().toISOString(),
        });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}

/**
 * POST /banking/fvbank/counterparties
 * Creates a Counterparty (and optional Payment Instrument) directly in FV Bank GMA Sandbox.
 */
export async function createFvBankCounterparty(req: Request, res: Response) {
    try {
        const {
            organizationId,
            fvUserId,
            name,
            type = "CORPORATE",
            country = "US",
            address,
            instrument,
        } = req.body;

        if (!name) {
            return res.status(400).json({ error: "Counterparty name is required." });
        }

        fvBankGmaClient.resetSimulation();
        const userId = await resolveFvUserId(organizationId, fvUserId);
        const counterparty = await fvBankGmaClient.createCounterparty(userId, {
            name,
            type,
            country,
            address: address || { street: "123 Trade Ave", city: "Miami", state: "FL", postalCode: "33101", country },
        });

        let paymentInstrument = null;
        if (instrument && counterparty.counterpartyId) {
            paymentInstrument = await fvBankGmaClient.createPaymentInstrument(userId, counterparty.counterpartyId, {
                instrumentType: instrument.instrumentType || "ACH",
                accountNumber: instrument.accountNumber,
                routingNumber: instrument.routingNumber,
                swiftBic: instrument.swiftBic,
                bankName: instrument.bankName || "FV Bank",
                bankAddress: instrument.bankAddress,
                currency: instrument.currency || "USD",
                beneficiaryName: instrument.beneficiaryName || name,
            });
        }

        res.status(201).json({
            userId,
            counterparty,
            paymentInstrument,
        });
    } catch (err: any) {
        res.status(400).json({ error: err.message });
    }
}
