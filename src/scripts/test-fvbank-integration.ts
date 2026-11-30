import "dotenv/config";
import { fvBankGmaClient } from "../modules/banking/fvbank.gma.client";
import * as FvBankAdapter from "../modules/banking/fvbank.banking.adapter";
import { FvBankProvider } from "../modules/treasury/treasury.sync.service";
import crypto from "crypto";

async function runFvBankIntegrationTest() {
    console.log("============================================================");
    console.log("🏦 TESTING FV BANK (GMA) INTEGRATION & FUNCTIONALITY");
    console.log("============================================================\n");

    let testsPassed = 0;
    let totalTests = 0;

    function assert(name: string, condition: boolean, extraInfo?: string) {
        totalTests++;
        if (condition) {
            console.log(`  ✅ [PASS] ${name}${extraInfo ? " (" + extraInfo + ")" : ""}`);
            testsPassed++;
        } else {
            console.error(`  ❌ [FAIL] ${name}${extraInfo ? " (" + extraInfo + ")" : ""}`);
        }
    }

    // ─────────────────────────────────────────────────────────
    // TEST 1: GMA Client Configuration & Credentials
    // ─────────────────────────────────────────────────────────
    console.log("▶ TEST 1: Client Configuration & Environment");
    assert("GMA Client configured", fvBankGmaClient.isConfigured());
    console.log(`     Target URL: ${process.env.FV_BANK_GMA_URL || "https://sandbox.gma-api.fvbank.us"}`);
    console.log(`     Client ID:  ${(process.env.FV_BANK_CLIENT_ID || "").slice(0, 8)}...`);

    // ─────────────────────────────────────────────────────────
    // TEST 2: Session Token Authentication Flow
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 2: Session Token Exchange & JWT Generation");
    try {
        const token = await fvBankGmaClient.getSessionToken();
        assert("Session Token obtained successfully", typeof token === "string" && token.length > 0, `Token: ${token.slice(0, 25)}...`);
    } catch (err: any) {
        assert("Session Token obtained", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // TEST 3: Users & Account Balances (GMA Core)
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 3: Querying Users & Sub-Account Balances");
    let testUserId = "usr_fv_papaego_treasury_01";
    try {
        const users = await fvBankGmaClient.getUsers();
        assert("List corporate users", Array.isArray(users) && users.length > 0, `Users found: ${users.length}`);
        if (users.length > 0) {
            testUserId = users[0].id;
            console.log(`     Primary Treasury User: ${users[0].name} (${users[0].email}) - Status: ${users[0].status}`);
        }

        const balance = await fvBankGmaClient.getUserAccountBalance(testUserId, "USD");
        assert("Fetch user sub-account balance", typeof balance.availableBalance === "number", `Available: $${balance.availableBalance.toLocaleString()} ${balance.currency}`);
    } catch (err: any) {
        assert("Query Users & Balances", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // TEST 4: Counterparty & Payment Rails Registration
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 4: Beneficiary / Counterparty & Payment Rail Creation");
    let counterpartyId = "";
    try {
        const cpty = await fvBankGmaClient.createCounterparty(testUserId, {
            name: "Shanghai Global Maritime Supplies Ltd",
            email: "finance@shanghaimaritime.cn",
            type: "CORPORATE",
            country: "China",
            address: {
                street: "88 Century Avenue, Pudong",
                city: "Shanghai",
                country: "China"
            }
        });
        counterpartyId = cpty.counterpartyId;
        assert("Create cross-border counterparty", !!cpty.counterpartyId, `ID: ${cpty.counterpartyId}, Name: ${cpty.name}`);

        const rail = await fvBankGmaClient.createPaymentInstrument(testUserId, counterpartyId, {
            instrumentType: "WIRE",
            accountNumber: "987654321098",
            swiftBic: "BKCHCNBJ110",
            bankName: "Bank of China Shanghai Branch",
            currency: "USD",
            beneficiaryName: "Shanghai Global Maritime Supplies Ltd"
        });
        assert("Configure beneficiary banking rail (SWIFT / Wire)", !!rail.instrumentId, `Rail: ${rail.bankName} (${rail.currency})`);
    } catch (err: any) {
        assert("Counterparty & Rail setup", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // TEST 5: Payment Pre-flight & Execution
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 5: Pre-Flight Fee Estimation & Payout Disbursement");
    try {
        const preview = await fvBankGmaClient.previewPayment(testUserId, {
            counterpartyId,
            amount: 50000,
            currency: "USD",
            paymentRail: "SWIFT"
        });
        assert("Generate payment preview / fee estimate", !!preview.previewId, `Est Fee: $${preview.estimatedFee}, Rail: ${preview.settlementRail}`);

        const payment = await fvBankGmaClient.executePayment(testUserId, {
            previewId: preview.previewId,
            counterpartyId,
            amount: 50000,
            currency: "USD",
            reference: "EXP-INV-2026-904"
        });
        assert("Disburse cross-border settlement", !!payment.paymentId, `Payment ID: ${payment.paymentId}, Status: ${payment.status}, Ref: ${payment.reference}`);
    } catch (err: any) {
        assert("Payment Preview & Execution", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // TEST 6: Managed U.S. Account Provisioning (Banking Adapter)
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 6: Dedicated Managed Account Provisioning for Customer Org");
    let provisionedAcc: FvBankAdapter.FvCreateAccountResponse | null = null;
    try {
        provisionedAcc = await FvBankAdapter.requestManagedAccount({
            organizationId: "org_test_papaego_123",
            companyName: "Acme Global Imports LLC",
            accountHolderName: "Acme Global Imports LLC",
            businessType: "LLC",
            countryOfRegistration: "United States",
            registrationNumber: "US-DE-892318",
            contactEmail: "admin@acmeglobal.com"
        });

        assert("Managed account provisioned", !!provisionedAcc.fvAccountId);
        assert("Valid FV Bank Routing Number (021000021)", provisionedAcc.routingNumber === "021000021", `Routing: ${provisionedAcc.routingNumber}`);
        assert("Bank name is FV Bank", provisionedAcc.bankName === "FV Bank", `Bank: ${provisionedAcc.bankName}`);
        assert("Valid 10-digit U.S. Account Number", provisionedAcc.accountNumber.length === 10, `Acc No: ${provisionedAcc.accountNumber}`);
        assert("SWIFT BIC is FVBKUS33XXX", provisionedAcc.swiftBic === "FVBKUS33XXX", `BIC: ${provisionedAcc.swiftBic}`);
    } catch (err: any) {
        assert("Account Provisioning", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // TEST 7: Account Status & Balance Sync (Banking Adapter)
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 7: Managed Account Details & Real-Time Sync");
    if (provisionedAcc) {
        try {
            const details = await FvBankAdapter.getAccountDetails(provisionedAcc.fvAccountId);
            assert("Fetch account details", details.status === "ACTIVE", `Currency: ${details.currency}`);

            const syncResult: any = await FvBankAdapter.syncAccountData(provisionedAcc.fvAccountId);
            assert("Sync account with FV Bank", syncResult.status === "ACTIVE", `Synced status: ${syncResult.status}`);
        } catch (err: any) {
            assert("Account sync & details", false, err.message);
        }
    }

    // ─────────────────────────────────────────────────────────
    // TEST 8: Webhook Cryptographic HMAC Verification
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 8: Inbound Webhook Cryptographic Verification (HMAC-SHA256)");
    try {
        const webhookPayload = JSON.stringify({
            event: "ACCOUNT_ACTIVATED",
            fvAccountId: provisionedAcc?.fvAccountId || "fv_acc_demo_01",
            status: "ACTIVE",
            details: "KYC/KYB Cleared. Account is operational."
        });

        const secret = process.env.FV_BANK_CLIENT_SECRET || "1c73b9ce-2ebd-4fd2-858f-95b58c914640";
        const validSignature = crypto.createHmac("sha256", secret).update(webhookPayload).digest("hex");
        const tamperedSignature = crypto.createHmac("sha256", "wrong_secret").update(webhookPayload).digest("hex");

        const isValid = FvBankAdapter.verifyBankingWebhookSignature(webhookPayload, validSignature);
        const isTamperedRejected = !FvBankAdapter.verifyBankingWebhookSignature(webhookPayload, tamperedSignature);

        assert("Valid FV Bank HMAC signature accepted", isValid);
        assert("Tampered / malicious signature rejected", isTamperedRejected);
    } catch (err: any) {
        assert("Webhook HMAC verification", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // TEST 9: Treasury Ledger Provider Sync
    // ─────────────────────────────────────────────────────────
    console.log("\n▶ TEST 9: Central Treasury Provider Integration");
    try {
        const treasuryProvider = new FvBankProvider();
        const balances = await treasuryProvider.fetchBalances(["treasury_usd_pool_01"]);
        assert("Treasury sync adapter for FV Bank", balances.length > 0, `Provider: ${balances[0]?.provider}, Balance: $${balances[0]?.balance.toLocaleString()}`);
    } catch (err: any) {
        assert("Treasury sync adapter", false, err.message);
    }

    // ─────────────────────────────────────────────────────────
    // Summary
    // ─────────────────────────────────────────────────────────
    console.log("\n============================================================");
    console.log(`📊 FV BANK TEST RESULTS: ${testsPassed} / ${totalTests} TESTS PASSED`);
    console.log("============================================================\n");

    if (testsPassed === totalTests) {
        console.log("🎉 All FV Bank operations and endpoints are working properly!");
    } else {
        process.exitCode = 1;
    }
}

runFvBankIntegrationTest().catch(console.error);

