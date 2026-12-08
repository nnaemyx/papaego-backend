/**
 * Banking Webhook Processing Service
 * ─────────────────────────────────────────────────────────────────────────────
 * Processes inbound banking webhooks from FV Bank (Account Created, Activated,
 * Suspended, Frozen, Closed, Info Updated).
 *
 * Hardening (Sprint 2 strengthening):
 *   • HMAC signature verification (mirrors Compliance webhook pattern).
 *   • Idempotent: every delivery is persisted for audit, but state mutations
 *     are skipped when the target status was already applied (dedupe / replay
 *     safety) so FV Bank retries never corrupt account state.
 *   • Banking state machine: illegal transitions (e.g. CLOSED → ACTIVE) are
 *     rejected instead of silently applied.
 *   • Atomic: BankAccount + BankingProfile + BankAccountEvent are updated inside
 *     a single Prisma transaction.
 *   • Customer notification fired on every real status change.
 *   • The webhook row is ALWAYS marked processed (even for no-op / unknown
 *     account) so the endpoint can safely return 200 and stop retry storms;
 *     genuine processing errors are recorded with retryCount for reprocessing.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import prisma from "../../config/db";
import * as FvBankBanking from "./fvbank.banking.adapter";
import { BankAccountStatus, BankingWebhookEvent } from "@prisma/client";
import { notifyAccountStatusChange } from "./banking.notification.service";

export interface BankingWebhookPayload {
    event: BankingWebhookEvent;
    fvAccountId: string;
    partnerOrgId?: string;
    status?: string;
    accountNumber?: string;
    routingNumber?: string;
    accountHolder?: string;
    details?: string;
    reason?: string;
    // Optional idempotency key supplied by FV Bank
    eventId?: string;
    deliveryId?: string;
}

// ─────────────────────────────────────────────────────
// Banking State Machine
// Governs which target statuses are reachable from a given
// current status. Prevents illegal regressions like a stale
// ACCOUNT_ACTIVATED reviving a CLOSED account.
// ─────────────────────────────────────────────────────
const BANK_ACCOUNT_TRANSITIONS: Record<BankAccountStatus, BankAccountStatus[]> = {
    PENDING_CREATION: ["PENDING_CREATION", "CREATING", "ACTIVE", "RESTRICTED", "SUSPENDED", "FROZEN", "CLOSED"],
    CREATING: ["CREATING", "ACTIVE", "RESTRICTED", "SUSPENDED", "FROZEN", "CLOSED"],
    ACTIVE: ["ACTIVE", "RESTRICTED", "SUSPENDED", "FROZEN", "CLOSED"],
    RESTRICTED: ["RESTRICTED", "ACTIVE", "SUSPENDED", "FROZEN", "CLOSED"],
    SUSPENDED: ["SUSPENDED", "ACTIVE", "RESTRICTED", "FROZEN", "CLOSED"],
    FROZEN: ["FROZEN", "ACTIVE", "RESTRICTED", "SUSPENDED", "CLOSED"],
    CLOSED: ["CLOSED"] // Terminal
};

function isValidBankTransition(from: BankAccountStatus, to: BankAccountStatus): boolean {
    const allowed = BANK_ACCOUNT_TRANSITIONS[from];
    if (!allowed) return true; // defensive default
    return allowed.includes(to);
}

function eventToTargetStatus(event: BankingWebhookEvent): BankAccountStatus | null {
    switch (event) {
        case "ACCOUNT_CREATED":
        case "ACCOUNT_ACTIVATED":
            return "ACTIVE";
        case "ACCOUNT_SUSPENDED":
            return "SUSPENDED";
        case "ACCOUNT_FROZEN":
            return "FROZEN";
        case "ACCOUNT_CLOSED":
            return "CLOSED";
        case "BANKING_INFO_UPDATED":
        default:
            return null;
    }
}

export async function processBankingWebhook(
    rawBody: string,
    signature: string | undefined,
    payload: BankingWebhookPayload | Record<string, any>
) {
    // 1. Verify HMAC signature (throws for tampered payloads).
    const isValidSig = FvBankBanking.verifyBankingWebhookSignature(rawBody, signature || "");
    if (!isValidSig) {
        throw new Error("Invalid banking webhook HMAC signature");
    }

    // 1b. Handle FV Bank GMA Transaction & Deposit Webhooks (TRANSACTION_*, DEPOSIT_*)
    const rawAnyEarly = payload as any;
    const txEventName = String(rawAnyEarly.Event || rawAnyEarly.event || "");
    if (txEventName.startsWith("TRANSACTION_") || txEventName.startsWith("DEPOSIT_")) {
        const txData = rawAnyEarly.Data || rawAnyEarly.data || {};
        const txNumber = String(txData.TransactionNumber || "");
        const deliveryId = String(rawAnyEarly.Id || "");
        const fvUserId = String(txData.FromUserId || txData.ToUserId || "");

        // Deduplicate by delivery UUID
        if (deliveryId) {
            const existingAudit = await prisma.auditLog.findFirst({
                where: {
                    action: { startsWith: "FV_BANK_WEBHOOK_" },
                    metadata: { path: ["deliveryId"], equals: deliveryId } as any,
                }
            });
            if (existingAudit) {
                return { success: true, applied: false, duplicate: true, event: txEventName, transactionNumber: txNumber };
            }
        }

        const matchedBank = fvUserId
            ? await prisma.bankAccount.findFirst({ where: { fvAccountId: fvUserId } })
            : null;

        await prisma.auditLog.create({
            data: {
                actorId: "SYSTEM",
                role: "ADMIN",
                action: `FV_BANK_WEBHOOK_${txEventName}`,
                entity: "Transaction",
                entityId: txNumber || deliveryId || "UNKNOWN",
                ip: "fvbank-webhook",
                metadata: {
                    deliveryId,
                    event: txEventName,
                    transactionNumber: txNumber,
                    type: txData.Type,
                    amount: txData.Amount,
                    currency: txData.Currency,
                    balance: txData.Balance,
                    oldStatus: txData.OldStatus,
                    newStatus: txData.NewStatus,
                    fromUserId: txData.FromUserId,
                    toUserId: txData.ToUserId,
                    additionalData: txData.AdditionalData,
                }
            }
        }).catch(() => {});

        if (matchedBank) {
            await prisma.bankAccountEvent.create({
                data: {
                    bankAccountId: matchedBank.id,
                    organizationId: matchedBank.organizationId,
                    event: txEventName,
                    source: "FV_BANK_WEBHOOK",
                    statusFrom: matchedBank.status,
                    statusTo: matchedBank.status,
                    details: `${txEventName}: ${txData.Type || "Transfer"} ${txData.Currency || "USD"} ${txData.Amount || ""} (${txNumber})`,
                    metadata: txData,
                }
            }).catch(() => {});
        }

        // Sync matching Trade status if TransactionNumber is referenced in Trade.recipientDetails
        if (txNumber) {
            const newStatusUpper = String(txData.NewStatus || "").toUpperCase();
            let tradeTarget: "UNDER_REVIEW" | "COMPLETED" | "CANCELLED" | null = null;
            if (
                txEventName === "DEPOSIT_AUTHORIZED" ||
                (txEventName === "TRANSACTION_STATUS_UPDATED" && newStatusUpper === "COMPLETED")
            ) {
                tradeTarget = "COMPLETED";
            } else if (
                txEventName === "TRANSACTION_AUTHORIZED" ||
                (txEventName === "TRANSACTION_STATUS_UPDATED" && (newStatusUpper === "IN PROCESS" || newStatusUpper === "BEGIN PROCESSING"))
            ) {
                tradeTarget = "UNDER_REVIEW";
            } else if (
                txEventName === "TRANSACTION_DENIED" ||
                txEventName === "TRANSACTION_CANCELLED" ||
                txEventName === "TRANSACTION_EXPIRED" ||
                txEventName === "TRANSACTION_RETURNED" ||
                txEventName === "DEPOSIT_DENIED" ||
                txEventName === "DEPOSIT_CANCELLED" ||
                txEventName === "DEPOSIT_EXPIRED" ||
                (txEventName === "TRANSACTION_STATUS_UPDATED" && (newStatusUpper === "RETURNED" || newStatusUpper === "FAILED"))
            ) {
                tradeTarget = "CANCELLED";
            }

            if (tradeTarget) {
                await prisma.trade.updateMany({
                    where: { recipientDetails: { contains: txNumber } },
                    data: { status: tradeTarget },
                }).catch(() => {});
            }
        }

        return {
            success: true,
            applied: true,
            event: txEventName,
            transactionNumber: txNumber,
            balance: txData.Balance ?? null,
        };
    }

    // Normalize FV Bank GMA dot-notation events (e.g. "account.created") as well as internal enum names
    const rawAny = payload as any;
    const rawEvent = String(rawAny.event || rawAny.Event || "");
    const lowerEvent = rawEvent.toLowerCase();
    const dotEventMap: Record<string, BankingWebhookEvent> = {
        "account.created": "ACCOUNT_CREATED",
        "account.activated": "ACCOUNT_ACTIVATED",
        "account.suspended": "ACCOUNT_SUSPENDED",
        "account.frozen": "ACCOUNT_FROZEN",
        "account.closed": "ACCOUNT_CLOSED",
    };
    const dataObj = rawAny.data || rawAny.Data || rawAny;

    const event: BankingWebhookEvent = (dotEventMap[lowerEvent] || rawEvent || "BANKING_INFO_UPDATED") as BankingWebhookEvent;
    const fvAccountId: string =
        rawAny.fvAccountId || dataObj.AccountId || dataObj.accountId || dataObj.ApplicationId || dataObj.Id || "";
    const partnerOrgId: string | undefined =
        rawAny.partnerOrgId || dataObj.BrokerReferenceId || dataObj.partnerReferenceId;
    const normalizedPayload: BankingWebhookPayload = {
        event,
        fvAccountId,
        partnerOrgId,
        status: rawAny.status || dataObj.Status,
        accountNumber: rawAny.accountNumber || dataObj.AccountNumber,
        routingNumber: rawAny.routingNumber || dataObj.RoutingNumber,
        accountHolder: rawAny.accountHolder || dataObj.AccountHolder || dataObj.BusinessName,
        details: rawAny.details || dataObj.Details,
        reason: rawAny.reason || dataObj.Reason,
        eventId: rawAny.eventId || rawAny.messageId,
        deliveryId: rawAny.deliveryId,
    };

    // 2. Resolve local bank account (by FV account id, then partner org id).
    let bankAccount = fvAccountId
        ? await prisma.bankAccount.findFirst({ where: { fvAccountId }, include: { bankingProfile: true } })
        : null;

    if (!bankAccount && partnerOrgId) {
        bankAccount = await prisma.bankAccount.findUnique({
            where: { organizationId: partnerOrgId },
            include: { bankingProfile: true }
        });
    }

    // 3. Persist the raw delivery for audit (always).
    const webhookRecord = await prisma.bankAccountWebhook.create({
        data: {
            organizationId: bankAccount?.organizationId || partnerOrgId || null,
            bankAccountId: bankAccount?.id || null,
            event,
            payload: payload as any,
            signature: signature || null,
            processed: false
        }
    });

    // Helper: mark this delivery processed (idempotent ack).
    const markProcessed = (note?: string) =>
        prisma.bankAccountWebhook.update({
            where: { id: webhookRecord.id },
            data: {
                processed: true,
                processedAt: new Date(),
                errorMessage: note || null
            }
        });

    try {
        // 4. Unknown account → ack (nothing to mutate). Prevents infinite retries.
        if (!bankAccount) {
            await markProcessed("No matching local bank account; delivery stored for audit.");
            return { success: true, webhookId: webhookRecord.id, applied: false, reason: "NO_LOCAL_ACCOUNT" };
        }

        const previousStatus = bankAccount.status;
        const details = normalizedPayload.details || normalizedPayload.reason || `FV Bank webhook event: ${event}`;

        // 5. BANKING_INFO_UPDATED — patch mutable fields, no status change.
        if (event === "BANKING_INFO_UPDATED") {
            if (normalizedPayload.accountHolder || normalizedPayload.routingNumber) {
                await prisma.$transaction(async (tx) => {
                    await tx.bankAccount.update({
                        where: { id: bankAccount!.id },
                        data: {
                            accountHolder: normalizedPayload.accountHolder || bankAccount!.accountHolder,
                            routingNumber: normalizedPayload.routingNumber || bankAccount!.routingNumber
                        }
                    });
                    if (bankAccount!.bankingProfile) {
                        await tx.bankingProfile.update({
                            where: { id: bankAccount!.bankingProfile.id },
                            data: {
                                accountHolder: normalizedPayload.accountHolder || bankAccount!.accountHolder,
                                routingNumber: normalizedPayload.routingNumber || bankAccount!.routingNumber
                            }
                        });
                    }
                    await tx.bankAccountEvent.create({
                        data: {
                            bankAccountId: bankAccount!.id,
                            organizationId: bankAccount!.organizationId,
                            event: "BANKING_INFO_UPDATED",
                            source: "FV_BANK_WEBHOOK",
                            statusFrom: previousStatus,
                            statusTo: previousStatus,
                            details,
                            metadata: { webhookId: webhookRecord.id, payload: payload as any }
                        }
                    });
                });
            }
            await markProcessed();
            return { success: true, webhookId: webhookRecord.id, applied: true, event };
        }

        // 6. Status-changing events.
        const targetStatus = eventToTargetStatus(event);

        // Unknown event type → ack for audit only.
        if (!targetStatus) {
            await markProcessed(`Unhandled event type '${event}'.`);
            return { success: true, webhookId: webhookRecord.id, applied: false, reason: "UNHANDLED_EVENT" };
        }

        const isPlaceholderAccount =
            !bankAccount.accountNumber ||
            bankAccount.accountNumber === "PENDING" ||
            bankAccount.accountNumber === "PENDING_FV_BANK_APPROVAL";

        let incomingAccountNumber = normalizedPayload.accountNumber;
        let incomingRoutingNumber = normalizedPayload.routingNumber;
        let incomingFvAccountId = normalizedPayload.fvAccountId && !normalizedPayload.fvAccountId.startsWith("fv_pending_")
            ? normalizedPayload.fvAccountId
            : undefined;

        // If webhook didn't include AccountNumber on ACCOUNT_CREATED/ACTIVATED, look it up from FV Bank GMA
        if ((event === "ACCOUNT_CREATED" || event === "ACCOUNT_ACTIVATED") && isPlaceholderAccount && !incomingAccountNumber) {
            const org = await prisma.organization.findUnique({
                where: { id: bankAccount.organizationId },
                select: { contactEmail: true, businessName: true }
            });
            if (org) {
                const gmaMatch = await FvBankBanking.lookupAccountFromGma(org.contactEmail, org.businessName);
                if (gmaMatch.found) {
                    incomingAccountNumber = gmaMatch.accountNumber;
                    incomingRoutingNumber = incomingRoutingNumber || gmaMatch.routingNumber;
                    incomingFvAccountId = incomingFvAccountId || gmaMatch.fvAccountId;
                }
            }
        }

        const hasNewAccountDetails = Boolean(
            (incomingAccountNumber && isPlaceholderAccount) ||
            (incomingRoutingNumber && bankAccount.routingNumber === "PENDING")
        );

        // 6a. Idempotency / replay: status already applied AND no new account details → no-op ack.
        if (targetStatus === previousStatus && !hasNewAccountDetails) {
            await markProcessed("Duplicate/replay: target status already applied.");
            return {
                success: true,
                webhookId: webhookRecord.id,
                applied: false,
                reason: "ALREADY_APPLIED",
                status: previousStatus
            };
        }

        // 6b. Illegal transition → record + ack (do NOT corrupt state, do NOT retry).
        if (targetStatus !== previousStatus && !isValidBankTransition(previousStatus, targetStatus)) {
            await prisma.bankAccountEvent.create({
                data: {
                    bankAccountId: bankAccount.id,
                    organizationId: bankAccount.organizationId,
                    event: "STATUS_CHANGE_REJECTED",
                    source: "FV_BANK_WEBHOOK",
                    statusFrom: previousStatus,
                    statusTo: targetStatus,
                    details: `Rejected illegal transition ${previousStatus} → ${targetStatus}. ${details}`,
                    metadata: { webhookId: webhookRecord.id, payload: payload as any }
                }
            });
            await markProcessed(`Illegal transition ${previousStatus} → ${targetStatus} ignored.`);
            return {
                success: true,
                webhookId: webhookRecord.id,
                applied: false,
                reason: "ILLEGAL_TRANSITION",
                from: previousStatus,
                to: targetStatus
            };
        }

        const finalAccountNumber = incomingAccountNumber || bankAccount.accountNumber;
        const finalRoutingNumber = incomingRoutingNumber || bankAccount.routingNumber;
        const finalMasked = finalAccountNumber && finalAccountNumber !== "PENDING" && finalAccountNumber !== "PENDING_FV_BANK_APPROVAL"
            ? `•••• ${finalAccountNumber.slice(-4)}`
            : undefined;

        // 6c. Apply status change and/or account details atomically.
        await prisma.$transaction(async (tx) => {
            await tx.bankAccount.update({
                where: { id: bankAccount!.id },
                data: {
                    status: targetStatus,
                    ...(incomingFvAccountId ? { fvAccountId: incomingFvAccountId } : {}),
                    ...(incomingAccountNumber ? { accountNumber: incomingAccountNumber } : {}),
                    ...(incomingRoutingNumber ? { routingNumber: incomingRoutingNumber } : {}),
                    ...(normalizedPayload.accountHolder ? { accountHolder: normalizedPayload.accountHolder } : {}),
                }
            });

            if (bankAccount!.bankingProfile) {
                await tx.bankingProfile.update({
                    where: { id: bankAccount!.bankingProfile.id },
                    data: {
                        status: targetStatus,
                        ...(incomingAccountNumber ? { accountNumber: incomingAccountNumber } : {}),
                        ...(finalMasked ? { maskedAccountNumber: finalMasked } : {}),
                        ...(incomingRoutingNumber ? { routingNumber: incomingRoutingNumber } : {}),
                        ...(normalizedPayload.accountHolder ? { accountHolder: normalizedPayload.accountHolder } : {}),
                    }
                });
            }

            await tx.bankAccountEvent.create({
                data: {
                    bankAccountId: bankAccount!.id,
                    organizationId: bankAccount!.organizationId,
                    event,
                    source: "FV_BANK_WEBHOOK",
                    statusFrom: previousStatus,
                    statusTo: targetStatus,
                    details: finalMasked ? `${details} (Acc: ${finalMasked})` : details,
                    metadata: { webhookId: webhookRecord.id, payload: payload as any }
                }
            });
        });

        // 7. Mark processed BEFORE side-effect notifications.
        await markProcessed();

        // 8. Notify customer (best-effort; never throws).
        await dispatchStatusChangeNotification(
            bankAccount.organizationId,
            previousStatus,
            targetStatus,
            details
        );

        return {
            success: true,
            webhookId: webhookRecord.id,
            applied: true,
            event,
            from: previousStatus,
            to: targetStatus
        };
    } catch (err: any) {
        // Genuine processing failure → keep unprocessed for retry/reprocessing.
        await prisma.bankAccountWebhook.update({
            where: { id: webhookRecord.id },
            data: {
                processed: false,
                errorMessage: err.message,
                retryCount: { increment: 1 }
            }
        });
        throw err;
    }
}

/**
 * Resolves the notification recipient (organization owner member) and fires the
 * customer-facing status change notification. Fully guarded — a failure here
 * must never roll back the (already-committed) status update.
 */
async function dispatchStatusChangeNotification(
    organizationId: string,
    previousStatus: string,
    currentStatus: string,
    reason?: string
) {
    try {
        const org = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: { businessName: true, contactEmail: true, ownerId: true }
        });
        if (!org) return;

        await notifyAccountStatusChange({
            organizationId,
            userId: org.ownerId,
            companyName: org.businessName,
            recipientEmail: org.contactEmail,
            previousStatus,
            currentStatus,
            reason
        });
    } catch (err: any) {
        console.error("❌ dispatchStatusChangeNotification error:", err.message);
    }
}
