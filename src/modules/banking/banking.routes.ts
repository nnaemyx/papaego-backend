/**
 * Banking API Routes
 * ─────────────────────────────────────────────────────────────────────────────
 * Route declarations for Papa Ego Managed Banking Layer.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { Router } from "express";
import { auth } from "../../middlewares/auth.middleware";
import {
    getEligibility,
    createAccount,
    getAccount,
    getAccountStatus,
    syncAccount,
    handleBankingWebhook
} from "./banking.controller";
import {
    previewFvTransaction,
    executeFvTransaction,
    simulateFvTransaction,
    listFvDepositTypes,
    createFvSandboxDeposit,
    provisionFvStablecoinWallet,
    getFvStablecoinWallet,
    getFvBankBalance,
    listFvBankTransactions,
    createFvBankCounterparty
} from "./fvbank.controller";

const router = Router();

// Public webhook endpoint from FV Bank
router.post("/webhook", handleBankingWebhook);

// Protected routes (Require Authentication)
router.use(auth);

router.get("/eligibility", getEligibility);
router.post("/account", createAccount);
router.get("/account", getAccount);
router.get("/account/status", getAccountStatus);
router.post("/sync", syncAccount);

// FV Bank GMA Live Operations (Transactions, Sandbox Simulation, Stablecoin Wallets)
router.post("/fvbank/transactions/preview", previewFvTransaction);
router.post("/fvbank/transactions/execute", executeFvTransaction);
router.post("/fvbank/transactions/simulate", simulateFvTransaction);
router.get("/fvbank/deposit-types", listFvDepositTypes);
router.post("/fvbank/sandbox-deposit", createFvSandboxDeposit);
router.get("/fvbank/balance", getFvBankBalance);
router.get("/fvbank/transactions", listFvBankTransactions);
router.post("/fvbank/counterparties", createFvBankCounterparty);
router.get("/fvbank/stablecoin-wallet", getFvStablecoinWallet);
router.post("/fvbank/stablecoin-wallet", provisionFvStablecoinWallet);

export default router;
