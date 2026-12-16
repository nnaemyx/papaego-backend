/**
 * FV Bank GMA Applications v2 — Onboarding Adapter
 * ─────────────────────────────────────────────────────────────────────────────
 * Submits PapaEgo business customer applications to FV Bank's sandbox
 * onboarding system (Applications v2 / "Business Plus" tier) so that
 * customers provisioned in PapaEgo appear in the FV Bank Sandbox Portal
 * under Users / Accounts — ready for UAT transactions.
 *
 * Authentication: Same two-step JWT → SessionToken flow as the GMA API.
 * Base URL: FV_BANK_GMA_URL (e.g. https://sandbox.gma-api.fvbank.us)
 *
 * Flow triggered by: Admin approves both KYC + KYB for an organization.
 *   1. POST /v2/application/business/create         → creates application, returns ApplicationId
 *   2. POST /v2/application/business/update         → pre-fills business form details
 *   3. POST /v2/application/business/officer/create → registers directors / UBOs
 *   4. FV Bank reviews → webhook: account.created → customer visible in portal
 *
 * References: https://gma-docs.fvbank.us/guides/home
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { fvBankGmaClient, fvBankDispatcher } from "./fvbank.gma.client";
import { fetch as undiciFetch } from "undici";

// ── Payload & Response Types ─────────────────────────────────────────────────

export interface FvBusinessPlusApplicationPayload {
    /** PapaEgo's internal organization ID — stored as partner reference */
    partnerReferenceId: string;
    /**
     * When true, pre-fills business/signer fields via /v2/application/business/update.
     * Keep false (default) for customer-initiated onboarding so FV Bank presents
     * the full KYC/KYB, UBO, document upload, and signature forms instead of skipping them.
     */
    preFillForm?: boolean;
    business: {
        businessName: string;
        businessRegistrationNumber?: string;
        countryOfRegistration: string;
        businessType: string;
        /** e.g. "IMPORT_EXPORT" | "TRADING" | "SERVICES" */
        industry?: string;
        taxIdentification?: string;
        businessAddress: string;
    };
    primaryContact: {
        fullName: string;
        email: string;
        phone?: string;
    };
    directors?: FvOfficerPayload[];
    ubos?: FvOfficerPayload[];
}

export interface FvOfficerPayload {
    fullName: string;
    role: "DIRECTOR" | "UBO" | "AUTHORIZED_SIGNATORY";
    email?: string;
    nationality?: string;
    /** ISO date string e.g. "1985-04-22" */
    dateOfBirth?: string;
    identityType?: string;
    identityNumber?: string;
    residentialAddress?: string;
    /** Ownership percentage (for UBOs) */
    ownershipPercentage?: number;
}

export interface FvApplicationDocumentItem {
    State: string;
    NeedForFormExtraction?: boolean;
    RecordType?: string;
    RecordId?: string;
    IndividualId?: string;
    Title: string;
    DocumentType: string;
    DocumentLabel?: string;
    Remark?: string;
}

export interface FvApplicationKycItem {
    State: string;
    IndividualId: string;
    Title: string;
    Link?: string;
}

export interface FvApplicationDetailData {
    ApplicationId: string;
    ApplicationNo?: string;
    ApplicationType?: string;
    AccountOpeningStatus?: string;
    Business?: Record<string, any>;
    Individuals?: Array<Record<string, any>>;
    ApplicationState?: {
        State: string;
        RecordType?: string;
        RecordId?: string;
        Title?: string;
        StatusChangedAt?: number;
    };
    Asks?: Array<Record<string, any>>;
    Kyc?: FvApplicationKycItem[];
    Documents?: FvApplicationDocumentItem[];
}

export interface FvBusinessApplicationUpdatePayload {
    business: {
        businessName: string;
        doingBusinessAs?: string;
        entityType?: string;
        countryOfRegistration: string;
        registrationState?: string;
        businessRegistrationNumber?: string;
        taxIdentification?: string;
        formationDate?: string; // YYYY-MM-DD or YYYYMMDD
        industryType?: string;
        inOperation?: boolean;
        isFinancialInstitution?: boolean;
        hasWebsite?: boolean;
        websiteUrl?: string;
        countriesOfOperations?: string[];
        sourceOfFunds?: string[];
        sourceOfWealth?: string[];
        illegalImmoralDisclosure?: string[];
        depositLocations?: string[];
        paymentLocations?: string[];
        customersInSanctionedCountries?: boolean;
        hasSanctionedCountryExposure?: boolean;
        primaryBusinessActivities?: string;
        customerDescription?: string;
        purposeOfAccount?: string;
        annualRevenue?: string;
        expectedDepositVolumeTier?: string;
        expectedDepositVolumeTierOther?: string;
        expectedPaymentVolumeTier?: string;
        expectedPaymentVolumeTierOther?: string;
        buildingNumber?: string;
        street?: string;
        city?: string;
        state?: string;
        postalCode?: string;
        country?: string;
        registeredAddress?: {
            buildingNumber?: string;
            street?: string;
            city?: string;
            state?: string;
            postalCode?: string;
            country?: string;
        };
        mailingAddress?: {
            buildingNumber?: string;
            street?: string;
            city?: string;
            state?: string;
            postalCode?: string;
            country?: string;
        };
        mobileCountryCode?: number;
        mobilePhone?: string;
        landlinePhone?: string;
        hasEntity?: boolean;
        relatedEntities?: Array<{
            relationship: string;
            name: string;
            countryOfIncorporation: string;
            website?: string;
            natureOfBusiness: string;
            yearOfIncorporation: string;
        }>;
        signature?: string;
    };
    primaryIndividual: {
        firstName: string;
        middleName?: string;
        lastName: string;
        username: string;
        gender: "male" | "female" | "Gender_X";
        motherMaidenName?: string;
        dateOfBirth: string; // YYYY-MM-DD or YYYYMMDD
        nationality: string;
        countryOfBirth: string;
        email: string;
        mobileCountryCode?: number;
        mobilePhone: string;
        passportNumber?: string;
        countryOfIssuance?: string;
        taxId?: string;
        ssn?: string;
        role?: string;
        accessType?: string;
        ownershipPercentage?: number;
        isShareHolder?: boolean;
        isAuthorizedUser?: boolean;
        isControlPerson?: boolean;
        isDirector?: boolean;
        isAuthorizedContact?: boolean;
        isAgentWithAttorneyPower?: boolean;
        sourceOfWealthList?: string[];
        buildingNumber?: string;
        street?: string;
        city?: string;
        state?: string;
        postalCode?: string;
        country?: string;
    };
    additionalPeople?: Array<{
        fullName: string;
        role: "DIRECTOR" | "UBO" | "AUTHORIZED_SIGNATORY";
        email?: string;
        nationality?: string;
        dateOfBirth?: string;
        ownershipPercentage?: number;
    }>;
}

export interface FvBusinessPlusApplicationResponse {
    applicationId: string;
    applicationNo?: string;
    status: "DRAFT" | "SUBMITTED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | string;
    message?: string;
    submittedAt: string;
    kycUrl?: string;
    requiredDocuments?: FvApplicationDocumentItem[];
}

export interface FvOfficerResponse {
    officerId: string;
    applicationId: string;
    fullName: string;
    role: string;
    status: string;
}

// ── Internal helper: authenticated request via GMA client session token ───────

async function gmaRequest<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown
): Promise<T> {
    // If already in simulation mode, skip the network call entirely
    if (fvBankGmaClient.isSimulationMode()) {
        throw new Error("FV Bank API in simulation mode — skipping live call");
    }

    const baseUrl = (
        process.env.FV_BANK_GMA_URL ||
        process.env.FV_BANK_API_URL ||
        "https://sandbox.gma-api.fvbank.us"
    ).replace(/\/$/, "");

    const sessionToken = await fvBankGmaClient.getSessionToken();

    // If getSessionToken() just flipped to simulation, bail out
    if (fvBankGmaClient.isSimulationMode()) {
        throw new Error("FV Bank API in simulation mode after auth attempt — skipping live call");
    }

    const res = await undiciFetch(`${baseUrl}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            "session-token": sessionToken,
            "Accept": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        ...(fvBankDispatcher ? { dispatcher: fvBankDispatcher } : {}),
    });

    if (!res.ok) {
        const err = await res.json().catch(() => ({ message: res.statusText }));
        const errList = Array.isArray((err as any).ResponseErrors)
            ? (err as any).ResponseErrors.map((e: any) => e?.CustomMessage || e?.Message || JSON.stringify(e)).join("; ")
            : "";
        const msg = errList || (err as any).message || (err as any).ResponseMessage || res.statusText;
        throw new Error(`FV Bank Onboarding API error (${res.status} on ${path}): ${msg}`);
    }

    return res.json() as Promise<T>;
}

// ── Simulation fallback (mirrors GMA client's simulation logic) ───────────────

function simulateApplicationResponse(
    partnerReferenceId: string,
    businessName: string
): FvBusinessPlusApplicationResponse {
    return {
        applicationId: `fv_app_${Date.now()}_${partnerReferenceId.slice(-6)}`,
        status: "SUBMITTED",
        message: `Business Plus application for "${businessName}" submitted (simulation — IP whitelist pending).`,
        submittedAt: new Date().toISOString(),
    };
}

const COUNTRY_NAME_TO_ISO2: Record<string, string> = {
    nigeria: "NG",
    "united states": "US",
    "united states of america": "US",
    usa: "US",
    "united kingdom": "GB",
    uk: "GB",
    "great britain": "GB",
    ghana: "GH",
    kenya: "KE",
    "south africa": "ZA",
    canada: "CA",
    "united arab emirates": "AE",
    uae: "AE",
    china: "CN",
    india: "IN",
    germany: "DE",
    france: "FR",
    netherlands: "NL",
    singapore: "SG",
    "hong kong": "HK",
    brazil: "BR",
    mexico: "MX",
    australia: "AU",
};

function toIso2Country(input?: string): string {
    const trimmed = (input || "").trim();
    if (!trimmed) return "US";
    if (trimmed.length === 2) return trimmed.toUpperCase();
    const mapped = COUNTRY_NAME_TO_ISO2[trimmed.toLowerCase()];
    if (mapped) return mapped;
    return trimmed.slice(0, 2).toUpperCase();
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Submit a Business Plus onboarding application to FV Bank.
 * This makes the organization visible in the FV Bank Sandbox Portal
 * under Users / Accounts once FV Bank approves it.
 *
 * Returns the FV Bank applicationId to store against the organization's
 * KYB record so we can correlate the account.created webhook later.
 */
export async function submitBusinessPlusApplication(
    payload: FvBusinessPlusApplicationPayload
): Promise<FvBusinessPlusApplicationResponse> {
    try {
        // Step 1: Create Business Plus Application (Applications v2)
        const createRes = await gmaRequest<{
            ResponseData?: { ApplicationId?: string; ApplicationNo?: string };
            applicationId?: string;
        }>(
            "POST",
            "/v2/application/business/create",
            {
                Email: payload.primaryContact.email,
                BrokerReferenceId: payload.partnerReferenceId,
                Type: 1,
            }
        );

        const applicationId =
            createRes.ResponseData?.ApplicationId ||
            createRes.applicationId ||
            "";
        const applicationNo = createRes.ResponseData?.ApplicationNo;

        if (!applicationId) {
            throw new Error("FV Bank did not return an ApplicationId from /v2/application/business/create");
        }

        console.log(
            `✅ [FV Bank Onboarding] Business Plus application created for "${payload.business.businessName}". Application ID: ${applicationId} (${applicationNo || "N/A"})`
        );

        const detailRes = await gmaRequest<{
            ResponseData?: {
                Individuals?: Array<{ Id?: string }>;
                Kyc?: Array<{ Link?: string }>;
                Documents?: FvApplicationDocumentItem[];
            };
        }>("GET", `/v2/application/business/detail/${encodeURIComponent(applicationId)}`).catch(() => null);

        // Step 2: Only pre-fill /v2/application/business/update when explicitly requested.
        // For customer-initiated onboarding, leave the form unsubmitted so FV Bank presents
        // all KYC/KYB, beneficial ownership, compliance, document, and signature steps.
        if (payload.preFillForm) {
            const primaryIndividualId = detailRes?.ResponseData?.Individuals?.[0]?.Id;

            const nameParts = (payload.primaryContact.fullName || "Primary Signer").trim().split(/\s+/);
            const signerFirstName = nameParts[0] || "Primary";
            const signerLastName = nameParts.slice(1).join(" ") || "Signer";
            const countryCode = toIso2Country(payload.business.countryOfRegistration);
            const addressObj = {
                Street: payload.business.businessAddress || "123 Main Street",
                BuildingNumber: "1",
                City: "New York",
                State: "NY",
                PinCode: "10001",
                Country: countryCode,
            };
            const rawPhoneDigits = (payload.primaryContact.phone || "").replace(/\D/g, "");
            const fallbackPhone = () => `202555${String(Math.floor(1000 + Math.random() * 9000))}`;
            const bizPhone = rawPhoneDigits.length >= 7 ? rawPhoneDigits.slice(-10) : fallbackPhone();
            const indPhone = fallbackPhone();

            await gmaRequest("POST", "/v2/application/business/update", {
                Business: {
                    Id: applicationId,
                    Type: 1,
                    EntityType: "Limited_Liability_Company",
                    BusinessName: payload.business.businessName,
                    DoingBusinessAs: payload.business.businessName,
                    BusinessRegistrationCountry: countryCode,
                    BusinessRegistrationState: "NY",
                    BusinessRegistrationNumber: payload.business.businessRegistrationNumber || `REG-${payload.partnerReferenceId.slice(-6)}`,
                    BusinessTaxId: payload.business.taxIdentification || "12-3456789",
                    Ein: (payload.business.taxIdentification || "123456789").replace(/\D/g, "").slice(0, 9) || "123456789",
                    BusinessFormationDate: "20200101",
                    InOperation: true,
                    HasEntity: false,
                    BusinessIndustryType: "wholesale",
                    PrimaryBusinessActivities: payload.business.industry || "Cross-border trade and commercial operations.",
                    CustomerDescription: "Commercial and wholesale trade partners.",
                    BusSourceOfFunds: ["revenue_from_business_operations"],
                    BusSourceOfWealth: ["employment_compensation"],
                    BusPurposeOfAccount: "operational",
                    IllegalImmoralDisclosure: ["none_of_the_above"],
                    DepositLocations: ["usa"],
                    PaymentLocations: ["usa"],
                    CountriesOfOperations: [countryCode],
                    AnnualRevenue: "tier2",
                    ExpectedDepositVolumeTier: "low",
                    ExpectedPaymentVolumeTier: "low",
                    IsFinancialInstitution: false,
                    CustomersInSanctionedCountries: false,
                    HasSanctionedCountryExposure: false,
                    Website: false,
                    MobileCountryCode: 1,
                    MobilePhone: bizPhone,
                    SignerFirstName: signerFirstName,
                    SignerLastName: signerLastName,
                    Tnc: true,
                    AcceptDelarationAggrement: true,
                    Signature: payload.primaryContact.fullName || payload.business.businessName,
                    Address: addressObj,
                    AddressList: [
                        { ...addressObj, Type: "MAILING" },
                        { ...addressObj, Type: "REGISTERED" },
                    ],
                },
                ...(primaryIndividualId
                    ? {
                          PrimaryIndividual: {
                              Id: primaryIndividualId,
                              FirstName: signerFirstName,
                              LastName: signerLastName,
                              Username: `${signerFirstName}${signerLastName}`.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 14) + "01",
                              Gender: "male",
                              MotherMaidenName: "NA",
                              Dob: "19900101",
                              Nationality: countryCode,
                              CountryOfBirth: countryCode,
                              Email: payload.primaryContact.email,
                              MobileCountryCode: 1,
                              MobilePhone: indPhone,
                              ...(countryCode === "US" ? { TaxId: "TIN12345678", Ssn: "123456789" } : {}),
                              CountryOfIssuance: countryCode,
                              IsPrimaryUser: true,
                              IsShareHolder: true,
                              PercentOwner: 100,
                              IsAuthorizedUser: true,
                              Role: "ceo",
                              AccessType: "StdViewer",
                              IsAuthorizedContact: true,
                              IsAgentWithAttorneyPower: false,
                              IsDirector: true,
                              IsIndependentDirector: false,
                              IsControlPerson: true,
                              HaveControlOverEntity: true,
                              SourceOfWealthList: ["employment_compensation"],
                              Address: addressObj,
                              MailingAddress: addressObj,
                          },
                      }
                    : {}),
            }).catch((err: Error) => {
                console.warn(
                    `⚠️  [FV Bank Onboarding] Form pre-fill warning for ${applicationId}: ${err.message}`
                );
            });
        }

        const response: FvBusinessPlusApplicationResponse = {
            applicationId,
            applicationNo,
            status: "SUBMITTED",
            message: applicationNo
                ? `Business Plus application ${applicationNo} created in FV Bank Sandbox.`
                : `Business Plus application created in FV Bank Sandbox.`,
            submittedAt: new Date().toISOString(),
            kycUrl: (detailRes as any)?.ResponseData?.Kyc?.[0]?.Link,
            requiredDocuments: (detailRes as any)?.ResponseData?.Documents || [],
        };

        // Step 3: Register directors and UBOs as officers
        const officers = [
            ...(payload.directors || []).map(d => ({ ...d, role: "DIRECTOR" as const })),
            ...(payload.ubos || []).map(u => ({ ...u, role: "UBO" as const })),
        ];

        for (const officer of officers) {
            await registerOfficer(response.applicationId, officer).catch((err: Error) => {
                console.warn(
                    `⚠️  [FV Bank Onboarding] Officer registration failed for "${officer.fullName}": ${err.message}`
                );
            });
        }

        return response;
    } catch (err: any) {
        // If this is a 403 (IP whitelist) or network error, fall back to simulation
        if (
            err.message.includes("403") ||
            err.message.includes("401") ||
            err.message.includes("ENOTFOUND") ||
            err.message.includes("network")
        ) {
            console.warn(
                `⚠️  [FV Bank Onboarding] Live API unavailable (${err.message}). Using simulation fallback.`
            );
            return simulateApplicationResponse(
                payload.partnerReferenceId,
                payload.business.businessName
            );
        }
        throw err;
    }
}

function toCompactDate(input?: string, fallback = "19900101"): string {
    const digits = (input || "").replace(/\D/g, "");
    if (digits.length >= 8) return digits.slice(0, 8);
    return fallback;
}

function normalizeFvAccessType(input?: string): "StdViewer" | "StdBasic" | "StdApprover" | "NoGroup" {
    const val = (input || "").trim();
    switch (val) {
        case "StdViewer":
        case "Viewer":
            return "StdViewer";
        case "StdBasic":
        case "BasicUser":
        case "Basic":
            return "StdBasic";
        case "StdApprover":
        case "Approver":
            return "StdApprover";
        case "NoGroup":
        case "PowerUser":
        case "Power User":
        default:
            return "NoGroup";
    }
}

/**
 * Update an existing Business Plus application with customer-entered
 * Business + PrimaryIndividual details (called from customer dashboard form).
 */
export async function updateBusinessPlusApplication(
    applicationId: string,
    input: FvBusinessApplicationUpdatePayload
): Promise<{ applicationId: string; updated: boolean }> {
    const detailRes = await gmaRequest<{
        ResponseData?: {
            Business?: Record<string, any>;
            Individuals?: Array<Record<string, any>>;
        };
    }>("GET", `/v2/application/business/detail/${encodeURIComponent(applicationId)}`).catch(() => null);

    const existingBusiness = detailRes?.ResponseData?.Business || {};
    const primaryIndividual = detailRes?.ResponseData?.Individuals?.[0];
    const primaryIndividualId = primaryIndividual?.Id;

    const bizCountry = toIso2Country(input.business.country || input.business.countryOfRegistration);
    const regCountry = toIso2Country(input.business.countryOfRegistration);
    const clip40 = (val: string | undefined, fallback: string) => (val || fallback).trim().slice(0, 40);
    const ensureMin2Max40 = (val: string | undefined, fallback: string) => {
        const cleaned = (val || fallback).trim().slice(0, 40);
        return cleaned.length >= 2 ? cleaned : fallback;
    };

    const bizAddressObj = {
        Street: clip40(input.business.street, "123 Main Street"),
        BuildingNumber: clip40(input.business.buildingNumber, "1"),
        City: ensureMin2Max40(input.business.city, "Lagos"),
        State: ensureMin2Max40(input.business.state || input.business.registrationState, "LA"),
        PinCode: (input.business.postalCode || "100001").trim().slice(0, 40),
        Country: bizCountry,
    };

    const indCountry = toIso2Country(input.primaryIndividual.country || input.primaryIndividual.nationality);
    const indAddressObj = {
        Street: clip40(input.primaryIndividual.street, bizAddressObj.Street),
        BuildingNumber: clip40(input.primaryIndividual.buildingNumber, bizAddressObj.BuildingNumber),
        City: ensureMin2Max40(input.primaryIndividual.city, bizAddressObj.City),
        State: ensureMin2Max40(input.primaryIndividual.state, bizAddressObj.State),
        PinCode: (input.primaryIndividual.postalCode || bizAddressObj.PinCode).trim().slice(0, 40),
        Country: indCountry,
    };

    const bizPhone = (input.business.mobilePhone || input.primaryIndividual.mobilePhone || "").replace(/\D/g, "").slice(-10) || "2025550101";
    const indPhone = (input.primaryIndividual.mobilePhone || "").replace(/\D/g, "").slice(-10) || bizPhone;
    const landlineDigits = (input.business.landlinePhone || "").replace(/\D/g, "").slice(-10);
    const taxDigits = (input.business.taxIdentification || "123456789").replace(/\D/g, "").slice(0, 9) || "123456789";

    const regAddressObj = input.business.registeredAddress?.street
        ? {
              Street: clip40(input.business.registeredAddress.street, bizAddressObj.Street),
              BuildingNumber: clip40(input.business.registeredAddress.buildingNumber, "1"),
              City: ensureMin2Max40(input.business.registeredAddress.city, bizAddressObj.City),
              State: ensureMin2Max40(input.business.registeredAddress.state, bizAddressObj.State),
              PinCode: (input.business.registeredAddress.postalCode || bizAddressObj.PinCode).trim().slice(0, 40),
              Country: toIso2Country(input.business.registeredAddress.country || bizCountry),
          }
        : bizAddressObj;

    const mailAddressObj = input.business.mailingAddress?.street
        ? {
              Street: clip40(input.business.mailingAddress.street, bizAddressObj.Street),
              BuildingNumber: clip40(input.business.mailingAddress.buildingNumber, "1"),
              City: ensureMin2Max40(input.business.mailingAddress.city, bizAddressObj.City),
              State: ensureMin2Max40(input.business.mailingAddress.state, bizAddressObj.State),
              PinCode: (input.business.mailingAddress.postalCode || bizAddressObj.PinCode).trim().slice(0, 40),
              Country: toIso2Country(input.business.mailingAddress.country || bizCountry),
          }
        : bizAddressObj;

    const cleanUsername = (input.primaryIndividual.username || "")
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, "")
        || `${input.primaryIndividual.firstName}${input.primaryIndividual.lastName}`.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 14) + "01";

    const relatedEntities = (input.business.relatedEntities || []).map((ent) => {
        const rel = (ent.relationship || "subsidiary").toLowerCase();
        return {
            Relations: rel,
            Name: ent.name,
            IncorpCountry: toIso2Country(ent.countryOfIncorporation),
            ...(ent.website ? { Website: ent.website } : {}),
            BusinessNature: ent.natureOfBusiness,
            YearOfIncorporation: Number(ent.yearOfIncorporation) || 2020,
            ...(rel === "shareholder" ? { PercentOwner: 100, SourceOfWealthList: ["employment_compensation"] } : {}),
        };
    });

    await gmaRequest("POST", "/v2/application/business/update", {
        Business: {
            Id: applicationId,
            ...(existingBusiness.Version !== undefined ? { Version: existingBusiness.Version } : {}),
            Type: 1,
            EntityType: input.business.entityType || "Limited_Liability_Company",
            BusinessName: input.business.businessName,
            DoingBusinessAs: input.business.doingBusinessAs || input.business.businessName,
            BusinessRegistrationCountry: regCountry,
            BusinessRegistrationState: input.business.registrationState || bizAddressObj.State,
            BusinessRegistrationNumber: (input.business.businessRegistrationNumber || `REG-${applicationId.slice(-6)}`).trim().slice(0, 50),
            ...(regCountry === "US"
                ? { Ein: taxDigits.length >= 5 ? taxDigits : "123456789" }
                : { BusinessTaxId: (input.business.taxIdentification || "12-3456789").trim().slice(0, 20) }),
            BusinessFormationDate: toCompactDate(input.business.formationDate, "20200101"),
            InOperation: input.business.inOperation ?? true,
            HasEntity: Boolean(input.business.hasEntity && relatedEntities.length > 0),
            Entities: relatedEntities,
            BusinessIndustryType: input.business.industryType || "wholesale",
            PrimaryBusinessActivities: input.business.primaryBusinessActivities || "Cross-border trade and commercial operations.",
            CustomerDescription: input.business.customerDescription || "Commercial and wholesale trade partners.",
            BusSourceOfFunds: input.business.sourceOfFunds?.length ? input.business.sourceOfFunds : ["revenue_from_business_operations"],
            BusSourceOfWealth: input.business.sourceOfWealth?.length ? input.business.sourceOfWealth : ["employment_compensation"],
            BusPurposeOfAccount: input.business.purposeOfAccount || "operational",
            IllegalImmoralDisclosure: input.business.illegalImmoralDisclosure?.length ? input.business.illegalImmoralDisclosure : ["none_of_the_above"],
            DepositLocations: input.business.depositLocations?.length ? input.business.depositLocations : ["usa"],
            PaymentLocations: input.business.paymentLocations?.length ? input.business.paymentLocations : ["usa"],
            CountriesOfOperations: input.business.countriesOfOperations?.length
                ? input.business.countriesOfOperations.map((c) => toIso2Country(c))
                : [regCountry],
            AnnualRevenue: input.business.annualRevenue || "tier2",
            ExpectedDepositVolumeTier: input.business.expectedDepositVolumeTier || "low",
            ...(input.business.expectedDepositVolumeTier === "other" && input.business.expectedDepositVolumeTierOther?.trim()
                ? { ExpectedDepositVolumeTierOther: input.business.expectedDepositVolumeTierOther.trim() }
                : {}),
            ExpectedPaymentVolumeTier: input.business.expectedPaymentVolumeTier || "low",
            ...(input.business.expectedPaymentVolumeTier === "other" && input.business.expectedPaymentVolumeTierOther?.trim()
                ? { ExpectedPaymentVolumeTierOther: input.business.expectedPaymentVolumeTierOther.trim() }
                : {}),
            IsFinancialInstitution: input.business.isFinancialInstitution ?? false,
            CustomersInSanctionedCountries: input.business.customersInSanctionedCountries ?? false,
            HasSanctionedCountryExposure: input.business.hasSanctionedCountryExposure ?? false,
            Website: Boolean(input.business.hasWebsite && input.business.websiteUrl),
            ...(input.business.hasWebsite && input.business.websiteUrl ? { Url: input.business.websiteUrl } : {}),
            MobileCountryCode: input.business.mobileCountryCode || 1,
            MobilePhone: bizPhone,
            ...(landlineDigits ? { LandlinePhone: landlineDigits } : {}),
            SignerFirstName: input.primaryIndividual.firstName,
            SignerLastName: input.primaryIndividual.lastName,
            Tnc: true,
            AcceptDelarationAggrement: true,
            Signature: input.business.signature || `${input.primaryIndividual.firstName} ${input.primaryIndividual.lastName}`.trim(),
            Address: bizAddressObj,
            AddressList: [
                { ...mailAddressObj, Type: "MAILING" },
                { ...regAddressObj, Type: "REGISTERED" },
            ],
        },
        ...(primaryIndividualId
            ? {
                  PrimaryIndividual: {
                      Id: primaryIndividualId,
                      ...(primaryIndividual?.Version !== undefined ? { Version: primaryIndividual.Version } : {}),
                      FirstName: input.primaryIndividual.firstName,
                      ...(input.primaryIndividual.middleName ? { MiddleName: input.primaryIndividual.middleName } : {}),
                      LastName: input.primaryIndividual.lastName,
                      Username: cleanUsername,
                      Gender: input.primaryIndividual.gender || "male",
                      MotherMaidenName: input.primaryIndividual.motherMaidenName || "NA",
                      Dob: toCompactDate(input.primaryIndividual.dateOfBirth, "19900101"),
                      Nationality: toIso2Country(input.primaryIndividual.nationality),
                      CountryOfBirth: toIso2Country(input.primaryIndividual.countryOfBirth),
                      Email: input.primaryIndividual.email,
                      MobileCountryCode: input.primaryIndividual.mobileCountryCode || 1,
                      MobilePhone: indPhone,
                      ...(input.primaryIndividual.passportNumber?.trim()
                          ? { PassportNumber: input.primaryIndividual.passportNumber.replace(/[^a-zA-Z0-9]/g, "").toUpperCase() }
                          : {}),
                      CountryOfIssuance: toIso2Country(input.primaryIndividual.countryOfIssuance || input.primaryIndividual.nationality),
                      ...(input.primaryIndividual.taxId?.trim()
                          ? { TaxId: input.primaryIndividual.taxId.trim().slice(0, 20) }
                          : (input.primaryIndividual.passportNumber?.trim()
                              ? { TaxId: input.primaryIndividual.passportNumber.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20) }
                              : {})),
                      ...((() => {
                          const indNat = toIso2Country(input.primaryIndividual.nationality);
                          const cleanSsn = (input.primaryIndividual.ssn || "").replace(/\D/g, "").slice(0, 9);
                          if (cleanSsn.length === 9) return { Ssn: cleanSsn };
                          if (indNat === "US") return { Ssn: "123456789" };
                          return {};
                      })()),
                      IsPrimaryUser: true,
                      IsShareHolder: input.primaryIndividual.isShareHolder ?? true,
                      PercentOwner: input.primaryIndividual.ownershipPercentage ?? 100,
                      IsAuthorizedUser: input.primaryIndividual.isAuthorizedUser ?? true,
                      Role: input.primaryIndividual.role || "ceo",
                      AccessType: normalizeFvAccessType(input.primaryIndividual.accessType),
                      IsAuthorizedContact: input.primaryIndividual.isAuthorizedContact ?? true,
                      IsAgentWithAttorneyPower: input.primaryIndividual.isAgentWithAttorneyPower ?? false,
                      IsDirector: input.primaryIndividual.isDirector ?? true,
                      IsIndependentDirector: false,
                      IsControlPerson: input.primaryIndividual.isControlPerson ?? true,
                      HaveControlOverEntity: input.primaryIndividual.isControlPerson ?? true,
                      SourceOfWealthList: input.primaryIndividual.sourceOfWealthList?.length
                          ? input.primaryIndividual.sourceOfWealthList
                          : ["employment_compensation"],
                      Address: indAddressObj,
                      MailingAddress: indAddressObj,
                  },
              }
            : {}),
    });

    if (input.additionalPeople && input.additionalPeople.length > 0) {
        for (const person of input.additionalPeople) {
            if (!person.fullName?.trim()) continue;
            await registerOfficer(applicationId, {
                fullName: person.fullName.trim(),
                role: person.role,
                email: person.email,
                nationality: person.nationality ? toIso2Country(person.nationality) : undefined,
                dateOfBirth: person.dateOfBirth,
                ownershipPercentage: person.ownershipPercentage,
            }).catch((err: any) => {
                console.warn(`⚠️ [FV Bank Onboarding] Additional person (${person.fullName}) notice: ${err.message}`);
            });
        }
    }

    console.log(`✅ [FV Bank Onboarding] Customer updated Business Plus application ${applicationId}`);
    return { applicationId, updated: true };
}

/**
 * Register a director or UBO as an Officer on an existing FV Bank application.
 * Called automatically by submitBusinessPlusApplication for each director/UBO.
 */
export async function registerOfficer(
    applicationId: string,
    officer: FvOfficerPayload
): Promise<FvOfficerResponse> {
    if (fvBankGmaClient.isSimulationMode()) {
        return {
            officerId: `fv_off_${Date.now()}`,
            applicationId,
            fullName: officer.fullName,
            role: officer.role,
            status: "SUBMITTED",
        };
    }

    const nameParts = (officer.fullName || "Officer").trim().split(/\s+/);
    const firstName = nameParts[0] || "Officer";
    const lastName = nameParts.slice(1).join(" ") || "Representative";

    const response = await gmaRequest<FvOfficerResponse>("POST", "/v2/application/business/officer/create", {
        ApplicationId: applicationId,
        Type: "1",
        FirstName: firstName,
        LastName: lastName,
        Email: officer.email,
        Role: officer.role === "DIRECTOR" ? "director" : "owner",
        IsDirector: officer.role === "DIRECTOR",
        IsShareHolder: officer.role === "UBO",
        IsControlPerson: officer.role === "DIRECTOR" || officer.role === "AUTHORIZED_SIGNATORY",
        Nationality: officer.nationality,
        Dob: officer.dateOfBirth ? officer.dateOfBirth.replace(/-/g, "") : undefined,
        PercentOwner: officer.ownershipPercentage,
    });

    console.log(
        `✅ [FV Bank Onboarding] Officer "${officer.fullName}" (${officer.role}) registered for application ${applicationId}.`
    );

    return response;
}

export interface FvBusinessPlusApplicationDetailResponse extends FvBusinessPlusApplicationResponse {
    kycStatus?: string;
    applicationNo?: string;
    primaryIndividualId?: string;
    kycIndividuals?: Array<{ individualId: string; status?: string; link?: string }>;
    documents?: Array<{ recordId: string; documentType?: string; status?: string }>;
    accountOpeningStatus?: string;
}

/**
 * Retrieve the full Business Plus application detail from FV Bank
 * (ApplicationState, Kyc links, required Documents[], Asks, AccountOpeningStatus).
 */
export async function getApplicationDetail(
    applicationId: string
): Promise<FvApplicationDetailData> {
    const res = await gmaRequest<{ ResponseData?: FvApplicationDetailData }>(
        "GET",
        `/v2/application/business/detail/${encodeURIComponent(applicationId)}`
    );
    return (res.ResponseData || (res as unknown as FvApplicationDetailData));
}

/**
 * Retrieve the status of an existing FV Bank Business Plus application.
 * Extracts ApplicationId, Kyc[].IndividualId, Documents[].RecordId, and AccountOpeningStatus.
 */
export async function getApplicationStatus(
    applicationId: string
): Promise<FvBusinessPlusApplicationDetailResponse> {
    if (fvBankGmaClient.isSimulationMode()) {
        return {
            applicationId,
            status: "UNDER_REVIEW",
            message: "Application under review (simulation).",
            submittedAt: new Date().toISOString(),
        };
    }

    const raw = await gmaRequest<any>(
        "GET",
        `/v2/application/business/detail/${encodeURIComponent(applicationId)}`
    );

    const rd = raw?.ResponseData || raw?.data || raw || {};
    const status =
        rd.Status ||
        rd.ApplicationStatus ||
        rd.status ||
        raw?.status ||
        "UNDER_REVIEW";

    const rawKycList = Array.isArray(rd.Kyc) ? rd.Kyc : [];
    const rawIndList = Array.isArray(rd.Individuals) ? rd.Individuals : [];

    const kycIndividuals: Array<{ individualId: string; status?: string; link?: string }> =
        rawKycList.length > 0
            ? rawKycList
                  .filter((k: any) => k?.IndividualId || k?.Id)
                  .map((k: any) => ({
                      individualId: String(k.IndividualId || k.Id),
                      status: k.Status ? String(k.Status) : undefined,
                      link: k.Link ? String(k.Link) : undefined,
                  }))
            : rawIndList
                  .filter((i: any) => i?.Id || i?.IndividualId)
                  .map((i: any) => ({
                      individualId: String(i.Id || i.IndividualId),
                      status: i.KycStatus || i.Status ? String(i.KycStatus || i.Status) : undefined,
                  }));

    const documents: Array<{ recordId: string; documentType?: string; status?: string }> = (
        Array.isArray(rd.Documents) ? rd.Documents : []
    )
        .filter((d: any) => d?.RecordId || d?.Id)
        .map((d: any) => ({
            recordId: String(d.RecordId || d.Id),
            documentType: d.DocumentType ? String(d.DocumentType) : undefined,
            status: d.Status ? String(d.Status) : undefined,
        }));

    const primaryInd = rawIndList[0];
    const primaryKyc = rawKycList[0];
    const primaryIndividualId = kycIndividuals[0]?.individualId;

    const kycStatus =
        rd.KycStatus ||
        rd.KYCStatus ||
        rd.kycStatus ||
        primaryKyc?.Status ||
        primaryInd?.KycStatus ||
        primaryInd?.KYCStatus ||
        primaryInd?.Status ||
        undefined;

    const reason =
        rd.RejectionReason ||
        rd.Reason ||
        rd.SubStatus ||
        rd.Comment ||
        (Array.isArray(rd.Comments) && rd.Comments[0]?.Comment) ||
        undefined;

    return {
        applicationId: rd.ApplicationId || rd.Id || applicationId,
        applicationNo: rd.ApplicationNo || undefined,
        primaryIndividualId,
        kycIndividuals,
        documents,
        accountOpeningStatus: rd.AccountOpeningStatus || rd.accountOpeningStatus || undefined,
        status: String(status),
        kycStatus: kycStatus ? String(kycStatus) : undefined,
        message: reason ? String(reason) : undefined,
        submittedAt: rd.CreatedAt || rd.UpdatedAt || new Date().toISOString(),
    };
}

// ── FV Bank Sandbox Simulation Endpoints ─────────────────────────────────────
// Status codes: 2 = missing, 3 = approved, 4 = rejected

export type FvSimulationStatusCode = 2 | 3 | 4;

/**
 * POST /simulate/form-status
 * Simulates an application/form status change in FV Bank Sandbox and fires
 * form.missing (2), form.approved (3), or form.rejected (4) webhook.
 */
export async function simulateFormStatus(
    applicationId: string,
    status: FvSimulationStatusCode,
    remark?: string
): Promise<any> {
    return gmaRequest<any>("POST", "/simulate/form-status", {
        Id: applicationId,
        Status: status,
        ...(remark ? { Remark: remark } : {}),
    });
}

/**
 * POST /simulate/kyc-status
 * Simulates an individual's KYC status change in FV Bank Sandbox and fires
 * kyc.missing (2), kyc.approved (3), or kyc.rejected (4) webhook.
 */
export async function simulateKycStatus(
    individualId: string,
    status: FvSimulationStatusCode,
    remark?: string
): Promise<any> {
    return gmaRequest<any>("POST", "/simulate/kyc-status", {
        IndividualId: individualId,
        Status: status,
        ...(remark ? { Remark: remark } : {}),
    });
}

/**
 * POST /simulate/document-status
 * Simulates a document status change in FV Bank Sandbox and fires
 * document.missing (2), document.approved (3), or document.rejected (4) webhook.
 */
export async function simulateDocumentStatus(
    recordId: string,
    status: FvSimulationStatusCode,
    remark?: string
): Promise<any> {
    return gmaRequest<any>("POST", "/simulate/document-status", {
        Id: recordId,
        Status: status,
        ...(remark ? { Remark: remark } : {}),
    });
}

/**
 * POST /simulate/sanction-status
 * Sets the sandbox sanctions screening verdict (no webhook fired).
 */
export async function simulateSanctionStatus(
    applicationId: string,
    status: FvSimulationStatusCode,
    options?: { individualId?: string; remark?: string }
): Promise<any> {
    return gmaRequest<any>("POST", "/simulate/sanction-status", {
        Id: applicationId,
        Status: status,
        ...(options?.individualId ? { IndividualId: options.individualId } : {}),
        ...(options?.remark ? { Remark: options.remark } : {}),
    });
}

/**
 * POST /simulate/risk-status
 * Sets the sandbox risk assessment verdict (no webhook fired).
 */
export async function simulateRiskStatus(
    applicationId: string,
    status: FvSimulationStatusCode,
    remark?: string
): Promise<any> {
    return gmaRequest<any>("POST", "/simulate/risk-status", {
        Id: applicationId,
        Status: status,
        ...(remark ? { Remark: remark } : {}),
    });
}

/**
 * POST /simulate/create-account
 * Triggers sandbox account opening once form, documents, KYC, sanctions,
 * and risk are all approved.
 */
export async function simulateCreateAccount(applicationId: string): Promise<any> {
    return gmaRequest<any>("POST", "/simulate/create-account", {
        Id: applicationId,
    });
}

export interface SandboxSequenceStepResult {
    step: string;
    targetId: string;
    ok: boolean;
    response?: any;
    error?: string;
}

/**
 * Executes the full FV Bank Sandbox approval sequence:
 *   1. POST /simulate/form-status (3)
 *   2. POST /simulate/kyc-status (3) for each Kyc[].IndividualId
 *   3. POST /simulate/document-status (3) for each Documents[].RecordId
 *   4. POST /simulate/sanction-status (3) for business + individuals
 *   5. POST /simulate/risk-status (3)
 *   6. POST /simulate/create-account
 */
export async function runSandboxApprovalSequence(
    applicationId: string,
    remark = "Approved via PapaEgo Admin"
): Promise<{
    applicationId: string;
    steps: SandboxSequenceStepResult[];
    createAccountResponse?: any;
}> {
    const steps: SandboxSequenceStepResult[] = [];
    const detail = await getApplicationStatus(applicationId);

    const runStep = async (step: string, targetId: string, fn: () => Promise<any>) => {
        try {
            const response = await fn();
            steps.push({ step, targetId, ok: true, response });
            return response;
        } catch (err: any) {
            steps.push({ step, targetId, ok: false, error: err?.message || String(err) });
            return null;
        }
    };

    // 1. Form approval
    await runStep("form-status", applicationId, () =>
        simulateFormStatus(applicationId, 3, remark)
    );

    // 2. KYC approval for each individual/UBO
    for (const ind of detail.kycIndividuals || []) {
        await runStep("kyc-status", ind.individualId, () =>
            simulateKycStatus(ind.individualId, 3, remark)
        );
    }

    // 3. Document approval for each document
    for (const doc of detail.documents || []) {
        await runStep("document-status", doc.recordId, () =>
            simulateDocumentStatus(doc.recordId, 3, remark)
        );
    }

    // 4. Sanctions approval (business + individuals)
    await runStep("sanction-status:business", applicationId, () =>
        simulateSanctionStatus(applicationId, 3, { remark })
    );
    for (const ind of detail.kycIndividuals || []) {
        await runStep("sanction-status:individual", ind.individualId, () =>
            simulateSanctionStatus(applicationId, 3, { individualId: ind.individualId, remark })
        );
    }

    // 5. Risk assessment approval
    await runStep("risk-status", applicationId, () =>
        simulateRiskStatus(applicationId, 3, remark)
    );

    // 6. Request account creation
    const createAccountResponse = await runStep("create-account", applicationId, () =>
        simulateCreateAccount(applicationId)
    );

    return { applicationId, steps, createAccountResponse };
}

/**
 * Upload a compliance document directly to FV Bank Applications v2.
 * Per GMA spec: POST /v2/application/document/upload?applicationId=...&type=...(&individualId=...)
 * Body is raw binary file bytes with matching Content-Type (application/pdf | image/png | image/jpeg).
 */
export async function uploadApplicationDocument(params: {
    applicationId: string;
    type: string;
    fileBuffer: Buffer;
    contentType: string;
    individualId?: string;
}): Promise<{ documentId?: string; raw: any }> {
    if (fvBankGmaClient.isSimulationMode()) {
        throw new Error("FV Bank API in simulation mode — cannot upload document");
    }

    const baseUrl = (
        process.env.FV_BANK_GMA_URL ||
        process.env.FV_BANK_API_URL ||
        "https://sandbox.gma-api.fvbank.us"
    ).replace(/\/$/, "");

    const sessionToken = await fvBankGmaClient.getSessionToken();
    if (fvBankGmaClient.isSimulationMode()) {
        throw new Error("FV Bank API in simulation mode after auth attempt — cannot upload document");
    }

    const qs = new URLSearchParams({
        applicationId: params.applicationId,
        type: params.type,
    });
    if (params.individualId) {
        qs.set("individualId", params.individualId);
    }

    // Detect actual content from magic bytes so Content-Type always matches FV Bank's binary check
    const buf = params.fileBuffer;
    let detectedMime: string | null = null;
    if (buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
        detectedMime = "application/pdf";
    } else if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        detectedMime = "image/png";
    } else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        detectedMime = "image/jpeg";
    }

    const allowedMime = ["application/pdf", "image/png", "image/jpeg"];
    const normalizedMime = params.contentType === "image/jpg" ? "image/jpeg" : params.contentType;
    const contentType = detectedMime || (allowedMime.includes(normalizedMime) ? normalizedMime : "application/pdf");

    const res = await undiciFetch(`${baseUrl}/v2/application/document/upload?${qs.toString()}`, {
        method: "POST",
        headers: {
            "Content-Type": contentType,
            "session-token": sessionToken,
            "Accept": "application/json",
        },
        body: params.fileBuffer,
        ...(fvBankDispatcher ? { dispatcher: fvBankDispatcher } : {}),
    });

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
        const errList = Array.isArray(data?.ResponseErrors)
            ? data.ResponseErrors.map((e: any) => e?.CustomMessage || e?.Message || JSON.stringify(e)).join("; ")
            : "";
        const msg = errList || data?.message || data?.ResponseMessage || res.statusText;
        throw new Error(`FV Bank Document Upload error (${res.status}): ${msg}`);
    }

    const documentId =
        data?.ResponseData?.DocumentId ||
        data?.ResponseData?.RecordId ||
        data?.ResponseData?.Id ||
        (typeof data?.ResponseData === "string" ? data.ResponseData : undefined);

    console.log(`✅ [FV Bank Onboarding] Document uploaded (${params.type}) for app ${params.applicationId}: ${documentId || "OK"}`);
    return { documentId, raw: data };
}
