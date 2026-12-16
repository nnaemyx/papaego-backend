import { Request, Response } from "express";
import prisma from "../../config/db";
import { sendAdminMessageEmail, sendCustomerVerificationEmail } from "../../services/email.service";
// Get all customers with filters
export async function getCustomers(req: Request, res: Response) {
    try {
        const { status, search, type, activityLevel, sector } = req.query;
        const where: any = {};

        // Add search functionality
        if (search) {
            where.OR = [
                { fullName: { contains: search as string, mode: 'insensitive' } },
                { email: { contains: search as string, mode: 'insensitive' } },
                { bvn: { contains: search as string } }
            ];
        }

        if (status === 'Verified') {
            where.verified = true;
        } else if (status === 'Pending' || status === 'Failed') {
            where.verified = false;
        }

        if (type === 'Business') {
            where.companyName = { not: null };
        } else if (type === 'Individual') {
            where.companyName = null;
        }

        if (sector && sector !== 'All') {
            where.companySector = sector as string;
        }

        // Exclude soft-deleted customers by checking if the email doesn't start with deleted_
        where.user = {
            OR: [
                { email: null },
                { email: { not: { startsWith: 'deleted_' } } }
            ]
        };

        const customers = await prisma.customer.findMany({
            where,
            include: {
                user: {
                    select: {
                        id: true,
                        phone: true,
                        isActive: true,
                        createdAt: true
                    }
                },
                wallet: true
            },
            orderBy: { createdAt: 'desc' }
        });

        // Get transaction counts and organization details for each customer
        const customersWithTrades = await Promise.all(
            customers.map(async (customer) => {
                const trades = await prisma.trade.findMany({
                    where: { customerId: customer.id },
                    select: {
                        id: true,
                        createdAt: true,
                        status: true
                    }
                });

                const lastTrade = trades.length > 0
                    ? trades.reduce((latest, trade) =>
                        trade.createdAt > latest.createdAt ? trade : latest
                    )
                    : null;

                // Find linked Organization
                const org = await prisma.organization.findFirst({
                    where: { ownerId: customer.userId },
                    include: {
                        bankAccount: true,
                        kycRequests: { orderBy: { createdAt: 'desc' }, take: 1 },
                        kybRequest: true
                    }
                });

                const latestKyc = org?.kycRequests?.[0] || null;
                const availableBalance = customer.wallet?.availableBalance ? Number(customer.wallet.availableBalance) : 0;
                const reservedBalance = customer.wallet?.reservedBalance ? Number(customer.wallet.reservedBalance) : 0;
                const totalBalance = availableBalance + reservedBalance;

                const isVerified = Boolean(customer.verified || org?.status === "ACTIVE" || latestKyc?.status === "APPROVED" || customer.kycStatus === "APPROVED");
                const isReview = Boolean(latestKyc?.status === "MANUAL_REVIEW" || latestKyc?.status === "PROCESSING" || customer.kycStatus === "UNDER_REVIEW" || customer.kycStatus === "SUBMITTED");
                const customerStatus = isVerified ? 'Active' : (isReview ? 'Review' : 'Pending');

                return {
                    id: customer.id,
                    customerId: `CUST-${customer.id.slice(0, 5).toUpperCase()}`,
                    name: customer.companyName || customer.fullName || "Corporate Customer",
                    lastTrade: lastTrade ? lastTrade.createdAt.toISOString() : null,
                    totalTransactions: trades.length,
                    verificationStatus: customerStatus,
                    status: customerStatus,
                    currency: customer.wallet?.currency || "NGN",
                    totalBalance,
                    availableBalance,
                    reservedBalance,
                    email: customer.email,
                    phone: customer.phone || customer.user.phone,
                    createdAt: customer.createdAt,
                    customerType: customer.companyName || org ? 'Business' : 'Individual',
                    companyName: customer.companyName || org?.businessName || null,
                    companySector: customer.companySector || org?.industry || null,
                    organization: org ? {
                        id: org.id,
                        businessName: org.businessName,
                        status: org.status,
                        kycStatus: latestKyc?.status || "NOT_SUBMITTED",
                        kybStatus: org.kybRequest?.status || "NOT_SUBMITTED",
                        bankAccount: org.bankAccount ? {
                            accountNumber: org.bankAccount.accountNumber,
                            routingNumber: org.bankAccount.routingNumber,
                            bankName: org.bankAccount.bankName,
                            status: org.bankAccount.status
                        } : null
                    } : null
                };
            })
        );

        res.json(customersWithTrades);
    } catch (error) {
        console.error("Error fetching customers:", error);
        res.status(500).json({ error: "Failed to fetch customers" });
    }
}

// Get customer statistics
export async function getCustomerStats(req: Request, res: Response) {
    try {
        const [totalCustomers, verifiedCustomers, wallets, allTrades] = await Promise.all([
            prisma.customer.count(),
            prisma.customer.count({ where: { verified: true } }),
            prisma.customerWallet.findMany(),
            prisma.trade.findMany({ select: { amount: true } })
        ]);

        const tradeVolumeSum = allTrades.reduce((sum, t) => sum + Number(t.amount || 0), 0);
        const walletAvailableSum = wallets.reduce((sum, w) => sum + Number(w.availableBalance || 0), 0);
        const walletReservedSum = wallets.reduce((sum, w) => sum + Number(w.reservedBalance || 0), 0);
        const totalAum = walletAvailableSum + walletReservedSum + (tradeVolumeSum > 0 ? tradeVolumeSum : 0);

        // Get high-value customers (those with > 5 trades)
        const allCustomers = await prisma.customer.findMany({
            select: { id: true }
        });

        const highValueCount = await Promise.all(
            allCustomers.map(async (customer) => {
                const tradeCount = await prisma.trade.count({
                    where: { customerId: customer.id }
                });
                return tradeCount > 5 ? 1 : 0;
            })
        );

        const highValueCustomers = highValueCount.reduce((sum: number, val) => sum + val, 0);

        // Get active customers today
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const activeTodayIds = await prisma.trade.findMany({
            where: {
                createdAt: {
                    gte: today
                }
            },
            select: { customerId: true },
            distinct: ['customerId']
        });

        res.json({
            totalCustomers,
            verifiedCustomers,
            activeCustomers: totalCustomers || 0,
            totalAum,
            totalReservedFunds: walletReservedSum,
            highValueCustomers,
            activeCustomersToday: activeTodayIds.length
        });
    } catch (error) {
        console.error("Error fetching customer stats:", error);
        res.status(500).json({ error: "Failed to fetch customer stats" });
    }
}

// Get single customer details
export async function getCustomer(req: Request, res: Response) {
    try {
        const { id } = req.params;

        const customer = await prisma.customer.findUnique({
            where: { id },
            include: {
                user: {
                    select: {
                        id: true,
                        phone: true,
                        email: true,
                        isActive: true,
                        createdAt: true
                    }
                },
                wallet: {
                    include: {
                        transactions: {
                            orderBy: { createdAt: 'desc' },
                            take: 20
                        }
                    }
                },
                bankDetails: true,
                depositRequests: {
                    orderBy: { createdAt: 'desc' },
                    take: 10
                },
                notes: {
                    include: {
                        agent: {
                            select: {
                                firstName: true,
                                lastName: true,
                                email: true
                            }
                        }
                    },
                    orderBy: { createdAt: 'desc' }
                }
            }
        });

        if (!customer) {
            return res.status(404).json({ error: "Customer not found" });
        }

        // Get customer trades
        const trades = await prisma.trade.findMany({
            where: { customerId: id },
            orderBy: { createdAt: 'desc' },
            take: 10
        });

        // Calculate trade statistics
        const totalTrades = trades.length;
        const allTrades = await prisma.trade.findMany({
            where: { customerId: id }
        });

        const buyTrades = allTrades.filter(t => t.sendCurrency === 'NGN').length;
        const sellTrades = allTrades.filter(t => t.receiveCurrency === 'NGN').length;

        const totalVolume = allTrades.reduce((sum, trade) => sum + Number(trade.amount), 0);
        
        // Find most traded pair
        const pairCounts: Record<string, number> = {};
        let mostTradedPair = "None";
        let maxPairCount = 0;
        allTrades.forEach(t => {
            const pair = `${t.sendCurrency} → ${t.receiveCurrency}`;
            pairCounts[pair] = (pairCounts[pair] || 0) + 1;
            if (pairCounts[pair] > maxPairCount) {
                maxPairCount = pairCounts[pair];
                mostTradedPair = pair;
            }
        });

        // Compute linked agents from distinct trades
        const uniqueAgentIds = Array.from(new Set(allTrades.map(t => t.agentId)));
        
        const agents = await prisma.user.findMany({
            where: { id: { in: uniqueAgentIds } },
            include: { agentProfile: true }
        });
        
        const agentMap = new Map();
        agents.forEach(a => agentMap.set(a.id, a));

        const linkedAgentsMap = new Map();
        allTrades.forEach(t => {
            const agentUser = agentMap.get(t.agentId);
            if (agentUser) {
                if (!linkedAgentsMap.has(t.agentId)) {
                    linkedAgentsMap.set(t.agentId, {
                        name: `${agentUser.firstName} ${agentUser.lastName}`,
                        agentId: `#PE-${t.agentId.slice(0,5).toUpperCase()}`,
                        role: "Agent",
                        region: agentUser.agentProfile?.region || "Unknown",
                        tradesHandled: 1
                    });
                } else {
                    const existing = linkedAgentsMap.get(t.agentId);
                    existing.tradesHandled += 1;
                }
            }
        });
        const linkedAgents = Array.from(linkedAgentsMap.values());

        // Construct Activity Timeline
        const auditLogs = await prisma.auditLog.findMany({
            where: {
                OR: [
                    { entity: "Customer", entityId: id },
                    { entity: "Trade", entityId: { in: allTrades.map(t => t.id) } }
                ]
            },
            orderBy: { createdAt: 'desc' },
            take: 20
        });

        const activityTimeline = auditLogs.map(log => {
            let eventText = `${log.action} action on ${log.entity}`;
            if (log.action === "CUSTOMER_APPROVED") eventText = "Account KYC documents verified";
            else if (log.action === "TRADE_CREATED") eventText = `Trade initiated`;
            else if (log.action === "TRADE_COMPLETED") eventText = `Trade completed`;
            else if (log.action === "TRADE_CANCELLED") eventText = `Trade cancelled`;

            return {
                date: log.createdAt.toLocaleDateString(),
                time: log.createdAt.toLocaleTimeString(),
                event: eventText,
                type: log.entity === "Customer" ? "kyc" : (log.action === "TRADE_CANCELLED" ? "cancel" : "trade")
            };
        });

        // Add a registration event manually at the bottom
        activityTimeline.push({
            date: customer.createdAt.toLocaleDateString(),
            time: customer.createdAt.toLocaleTimeString(),
            event: "Account registered on PapaEgo",
            type: "register"
        });

        const lastTrade = trades.length > 0 ? trades[0] : null;

        // Fetch linked Organization & Bank Account
        const org = await prisma.organization.findFirst({
            where: { ownerId: customer.userId },
            include: {
                bankAccount: true,
                kycRequests: { orderBy: { createdAt: 'desc' }, take: 1 },
                kybRequest: true
            }
        });

        const latestKyc = org?.kycRequests?.[0] || null;
        const availableBalance = customer.wallet?.availableBalance ? Number(customer.wallet.availableBalance) : 0;
        const reservedBalance = customer.wallet?.reservedBalance ? Number(customer.wallet.reservedBalance) : 0;
        const totalDeposited = customer.wallet?.totalDeposited ? Number(customer.wallet.totalDeposited) : 0;

        res.json({
            ...customer,
            name: customer.fullName,
            phone: customer.phone || customer.user?.phone || null,
            email: customer.email || customer.user?.email || null,
            dateJoined: customer.createdAt.toISOString(),
            customerId: `PE-${customer.id.slice(0, 6).toUpperCase()}`,
            verificationStatus: customer.verified || org?.status === "ACTIVE" ? 'Verified' : 'Pending',
            kycStatus: customer.kycStatus || latestKyc?.status || (customer.verified ? 'APPROVED' : 'NOT_SUBMITTED'),
            walletBalance: availableBalance,
            availableBalance,
            reservedBalance,
            totalDeposited,
            walletTransactions: customer.wallet?.transactions || [],
            bankDetails: customer.bankDetails || null,
            depositRequests: customer.depositRequests || [],
            homeAddress: customer.homeAddress || null,
            bvn: customer.bvn || null,
            nin: customer.nin || null,
            totalTransactions: allTrades.length,
            totalVolume: `₦${totalVolume.toLocaleString()}`,
            mostTradedPair,
            customerType: customer.companyName || org ? 'Business' : 'Individual',
            companyName: customer.companyName || org?.businessName || null,
            companySector: customer.companySector || org?.industry || null,
            lastTrade: lastTrade?.createdAt.toISOString() || null,
            organization: org ? {
                id: org.id,
                businessName: org.businessName,
                status: org.status,
                kycStatus: latestKyc?.status || "NOT_SUBMITTED",
                kybStatus: org.kybRequest?.status || "NOT_SUBMITTED",
                bankAccount: org.bankAccount ? {
                    accountNumber: org.bankAccount.accountNumber,
                    routingNumber: org.bankAccount.routingNumber,
                    bankName: org.bankAccount.bankName,
                    status: org.bankAccount.status
                } : null
            } : null,
            recentTrades: trades.map(trade => {
                const agentUser = agentMap.get(trade.agentId);
                return {
                    id: trade.id,
                    tradeId: `#PE-${trade.id.slice(0, 5).toUpperCase()}`,
                    date: trade.createdAt.toLocaleDateString(),
                    time: trade.createdAt.toLocaleTimeString(),
                    transaction: `${trade.sendCurrency} → ${trade.receiveCurrency}`,
                    amount: `${trade.receiveCurrency === 'NGN' ? '₦' : trade.receiveCurrency === 'USD' ? '$' : '£'}${Number(trade.amount).toLocaleString()}`,
                    status: trade.status,
                    agent: agentUser ? `${agentUser.firstName} ${agentUser.lastName}` : "System"
                };
            }),
            notes: customer.notes.map(n => ({
                id: n.id,
                content: n.content,
                createdAt: n.createdAt.toISOString(),
                createdBy: n.agent ? `${n.agent.firstName} ${n.agent.lastName}` : "System"
            })),
            linkedAgents,
            activityTimeline
        });
    } catch (error) {
        console.error("Error fetching customer:", error);
        res.status(500).json({ error: "Failed to fetch customer" });
    }
}

// Add customer note
export async function addCustomerNote(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const { content } = req.body;
        const agentId = (req as any).user.id;

        if (!content) {
            return res.status(400).json({ error: "Note content is required" });
        }

        const note = await prisma.customerNote.create({
            data: {
                customerId: id,
                agentId,
                content
            },
            include: {
                agent: {
                    select: {
                        firstName: true,
                        lastName: true,
                        email: true
                    }
                }
            }
        });

        res.json(note);
    } catch (error) {
        console.error("Error adding customer note:", error);
        res.status(500).json({ error: "Failed to add note" });
    }
}

// Get customer transactions
export async function getCustomerTransactions(req: Request, res: Response) {
    try {
        const { id } = req.params;

        const trades = await prisma.trade.findMany({
            where: { customerId: id },
            orderBy: { createdAt: 'desc' }
        });

        res.json(trades);
    } catch (error) {
        console.error("Error fetching customer transactions:", error);
        res.status(500).json({ error: "Failed to fetch transactions" });
    }
}

// Approve (Verify) Customer
export async function approveCustomer(req: Request, res: Response) {
    try {
        const { id } = req.params;

        const customer = await prisma.customer.update({
            where: { id },
            data: { verified: true }
        });

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user.id,
                role: "ADMIN",
                action: "CUSTOMER_APPROVED",
                entity: "Customer",
                entityId: id,
                ip: req.ip || "127.0.0.1"
            }
        });

        const customerWithUser = await prisma.customer.findUnique({
            where: { id },
            include: { user: { select: { email: true } } }
        });

        if (customerWithUser && (customerWithUser.email || customerWithUser.user?.email)) {
            const email = customerWithUser.email || customerWithUser.user!.email;
            if (email) {
                const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
                await sendCustomerVerificationEmail({
                    email,
                    customerName: customerWithUser.fullName,
                    loginLink: `${frontendUrl}/customer-auth/signin`
                });
            }
        }

        res.json({ success: true, customer });
    } catch (error) {
        console.error("Error approving customer:", error);
        res.status(500).json({ error: "Failed to approve customer" });
    }
}

// Export customers to CSV
export async function exportCustomers(req: Request, res: Response) {
    try {
        const customers = await prisma.customer.findMany({
            include: {
                user: true
            }
        });

        const csvData = customers.map(customer => ({
            'Customer ID': `PE-${customer.id.slice(0, 6).toUpperCase()}`,
            'Name': customer.fullName,
            'Email': customer.email || '',
            'Phone': customer.phone || customer.user.phone,
            'BVN': customer.bvn,
            'Verification': customer.verified ? 'Verified' : 'Pending',
            'Date Joined': customer.createdAt.toLocaleDateString()
        }));

        // Generate CSV
        const headers = ['Customer ID', 'Name', 'Email', 'Phone', 'BVN', 'Verification', 'Date Joined'];
        const csvRows = [headers.join(',')];

        csvData.forEach(row => {
            const values = headers.map(h => {
                const value = row[h as keyof typeof row];
                return value?.toString() || '';
            });
            csvRows.push(values.join(','));
        });

        const csv = csvRows.join('\n');

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=customers-${new Date().toISOString().split('T')[0]}.csv`);
        res.send(csv);
    } catch (error) {
        console.error("Error exporting customers:", error);
        res.status(500).json({ error: "Failed to export customers" });
    }
}

// ---------------------- ADMIN CUSTOMER ACTIONS ----------------------

// Permanent Cascading Delete a customer
export async function deleteCustomer(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user?.id || "ADMIN";

        const customer = await prisma.customer.findUnique({
            where: { id },
            include: { user: true, wallet: true }
        });

        if (!customer) {
            return res.status(404).json({ error: "Customer not found" });
        }

        await prisma.$transaction(async (tx: any) => {
            // Delete customer wallet transactions & wallet
            if (customer.wallet) {
                await tx.walletTransaction.deleteMany({ where: { walletId: customer.wallet.id } });
                await tx.customerWallet.delete({ where: { id: customer.wallet.id } });
            }

            await Promise.all([
                tx.depositRequest.deleteMany({ where: { customerId: id } }),
                tx.customerFeedback.deleteMany({ where: { customerId: id } }),
                tx.agentRating.deleteMany({ where: { customerId: id } }),
                tx.adminSupplierCustomer.deleteMany({ where: { customerId: id } }),
                tx.customerBankDetails.deleteMany({ where: { customerId: id } }),
                tx.customerDocument.deleteMany({ where: { customerId: id } }),
                tx.customerNote.deleteMany({ where: { customerId: id } }),
            ]);

            // Cleanup Trade relations for this customer
            const trades = await tx.trade.findMany({ where: { customerId: id }, select: { id: true } });
            const tradeIds = trades.map((t: any) => t.id);
            if (tradeIds.length > 0) {
                const commissions = await tx.commission.findMany({ where: { tradeId: { in: tradeIds } }, select: { id: true } });
                const commissionIds = commissions.map((c: any) => c.id);
                if (commissionIds.length > 0) {
                    await tx.commissionLedger.deleteMany({ where: { commissionId: { in: commissionIds } } });
                    await tx.commission.deleteMany({ where: { id: { in: commissionIds } } });
                }
                await tx.tradeMessage.deleteMany({ where: { tradeId: { in: tradeIds } } });
                await tx.trade.deleteMany({ where: { customerId: id } });
            }

            // Cleanup TradeRequest relations
            const tradeRequests = await tx.tradeRequest.findMany({ where: { customerId: id }, select: { id: true } });
            const requestIds = tradeRequests.map((r: any) => r.id);
            if (requestIds.length > 0) {
                await tx.tradeMessage.deleteMany({ where: { tradeRequestId: { in: requestIds } } });
                await tx.tradeRequest.deleteMany({ where: { customerId: id } });
            }

            // Delete customer
            await tx.customer.delete({ where: { id } });

            // Cleanup any Organizations owned by this user + user record
            if (customer.userId) {
                const ownedOrgs = await tx.organization.findMany({
                    where: { ownerId: customer.userId },
                    select: { id: true },
                });
                for (const org of ownedOrgs) {
                    const orgId = org.id;
                    await Promise.all([
                        tx.bankAccountWebhook.deleteMany({ where: { organizationId: orgId } }),
                        tx.bankAccountSyncLog.deleteMany({ where: { organizationId: orgId } }),
                        tx.bankAccountEvent.deleteMany({ where: { organizationId: orgId } }),
                        tx.bankingProfile.deleteMany({ where: { organizationId: orgId } }),
                        tx.complianceWebhook.deleteMany({ where: { organizationId: orgId } }),
                        tx.verificationStatusHistory.deleteMany({ where: { organizationId: orgId } }),
                        tx.verificationDocument.deleteMany({ where: { organizationId: orgId } }),
                        tx.kybRequest.deleteMany({ where: { organizationId: orgId } }),
                        tx.kycRequest.deleteMany({ where: { organizationId: orgId } }),
                        tx.qualificationAssessment.deleteMany({ where: { organizationId: orgId } }),
                        tx.organizationMember.deleteMany({ where: { organizationId: orgId } }),
                    ]);
                    await tx.bankAccount.deleteMany({ where: { organizationId: orgId } });
                    await tx.organization.delete({ where: { id: orgId } });
                }

                await Promise.all([
                    tx.organizationMember.deleteMany({ where: { userId: customer.userId } }),
                    tx.kycRequest.deleteMany({ where: { userId: customer.userId } }),
                    tx.notification.deleteMany({ where: { userId: customer.userId } }),
                ]);
                await tx.user.delete({ where: { id: customer.userId } });
            }
        }, { maxWait: 20000, timeout: 30000 });

        await prisma.auditLog.create({
            data: {
                actorId: adminId,
                role: "ADMIN",
                action: "CUSTOMER_DELETED",
                entity: "Customer",
                entityId: id,
                ip: req.ip || "127.0.0.1",
                metadata: { fullName: customer.fullName, email: customer.email }
            }
        });

        return res.json({ success: true, message: `Customer ${customer.fullName} and associated records deleted successfully.` });
    } catch (error: any) {
        console.error("Error deleting customer:", error);
        res.status(500).json({ error: error?.message || "Failed to delete customer" });
    }
}

// Toggle customer account restriction
export async function restrictCustomer(req: Request, res: Response) {
    try {
        const { id } = req.params;

        const customer = await prisma.customer.findUnique({
            where: { id },
            include: { user: true }
        });

        if (!customer) return res.status(404).json({ error: "Customer not found" });

        const newState = !customer.user.isActive;

        await prisma.user.update({
            where: { id: customer.userId },
            data: { isActive: newState }
        });

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user.id,
                role: "ADMIN",
                action: newState ? "CUSTOMER_REACTIVATED" : "CUSTOMER_RESTRICTED",
                entity: "Customer",
                entityId: id,
                ip: req.ip || "127.0.0.1"
            }
        });

        res.json({ success: true, isActive: newState });
    } catch (error) {
        console.error("Error restricting customer:", error);
        res.status(500).json({ error: "Failed to update customer status" });
    }
}

// Send email message to customer
export async function sendCustomerMessage(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const { subject, message } = req.body;

        if (!message) return res.status(400).json({ error: "Message is required" });

        const customer = await prisma.customer.findUnique({
            where: { id },
            include: { user: true }
        });

        if (!customer || !customer.email) {
            return res.status(404).json({ error: "Customer not found or has no email address" });
        }

        await sendAdminMessageEmail({
            email: customer.email,
            customerName: customer.fullName.split(' ')[0],
            subject: subject || "Message from Administration",
            message
        });

        await prisma.auditLog.create({
            data: {
                actorId: (req as any).user.id,
                role: "ADMIN",
                action: "CUSTOMER_EMAILED",
                entity: "Customer",
                entityId: id,
                ip: req.ip || "127.0.0.1"
            }
        });

        res.json({ success: true, message: "Email sent successfully" });
    } catch (error) {
        console.error("Error sending message to customer:", error);
        res.status(500).json({ error: "Failed to send message" });
    }
}

/**
 * DELETE /admin/wallet-transactions/:id
 * Delete a customer wallet transaction / ledger entry.
 */
export async function deleteWalletTransaction(req: Request, res: Response) {
    try {
        const { id } = req.params;
        const adminId = (req as any).user?.id || "ADMIN";

        const tx = await prisma.walletTransaction.findUnique({
            where: { id },
            include: { wallet: true }
        });
        if (!tx) return res.status(404).json({ error: "Customer ledger entry not found" });

        const wallet = tx.wallet;
        if (wallet) {
            const txAmount = Number(tx.amount || 0);
            let newAvail = Number(wallet.availableBalance || 0);
            let newTotalDep = Number(wallet.totalDeposited || 0);
            let newReserved = Number(wallet.reservedBalance || 0);

            if (tx.type === "DEPOSIT") {
                newAvail = Math.max(0, newAvail - txAmount);
                newTotalDep = Math.max(0, newTotalDep - txAmount);
            } else if (tx.type === "TRADE_DEBIT") {
                newAvail = newAvail + Math.abs(txAmount);
            } else if (tx.type === "TRADE_REFUND") {
                newAvail = Math.max(0, newAvail - Math.abs(txAmount));
            } else if (tx.type === "ADJUSTMENT" || tx.type === "REVERSAL") {
                if (txAmount > 0) {
                    newAvail = Math.max(0, newAvail - txAmount);
                    newTotalDep = Math.max(0, newTotalDep - txAmount);
                } else {
                    newAvail = newAvail + Math.abs(txAmount);
                }
            }

            await prisma.customerWallet.update({
                where: { id: wallet.id },
                data: {
                    availableBalance: newAvail,
                    totalDeposited: newTotalDep,
                    reservedBalance: newReserved,
                }
            });
        }

        await prisma.walletTransaction.delete({ where: { id } });

        await prisma.auditLog.create({
            data: {
                actorId: adminId,
                role: "ADMIN",
                action: "CUSTOMER_LEDGER_ENTRY_DELETED",
                entity: "WalletTransaction",
                entityId: id,
                ip: req.ip || "127.0.0.1",
                metadata: { amount: tx.amount.toString(), type: tx.type, walletId: tx.walletId }
            }
        });

        res.json({ success: true, message: "Customer ledger entry deleted and wallet balance updated successfully" });
    } catch (err: any) {
        console.error("Error deleting wallet transaction:", err);
        res.status(500).json({ error: "Failed to delete customer ledger entry" });
    }
}
