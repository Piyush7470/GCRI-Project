/**
 * Seeds SuperAdmin (with 100 MFA recovery codes), an Active Tenant + Organization,
 * a TenantAdmin (with MFA recovery codes + active TenantMembership),
 * and an Assessor (with active TenantMembership + AuditorOrganization mapping).
 *
 * All emails, passwords, names, and tenant details can be overridden via environment variables.
 *
 * Run from backend/: npm run seed:accounts
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import mongoose, { Types } from "mongoose";
import { User, UserRole } from "../models/User.js";
import { Tenant } from "../models/Tenant.js";
import { TenantMembership } from "../models/TenantMembership.js";
import { Company, SubscriptionTier } from "../models/Company.js";
import { AuditorOrganization } from "../models/AuditorOrganization.js";
import { isPasswordAcceptable } from "../utils/passwordStrength.js";

const envCandidates = [
  path.resolve(__dirname, "../../.env"),
  path.resolve(process.cwd(), ".env"),
  path.resolve(process.cwd(), "backend/.env"),
];
const resolvedEnvPath = envCandidates.find((p) => fs.existsSync(p));
dotenv.config(resolvedEnvPath ? { path: resolvedEnvPath } : undefined);

const SUPER_ADMIN_RECOVERY_CODE_COUNT = 100;
const TENANT_ADMIN_RECOVERY_CODE_COUNT = 10;
// Matches auth.controller.ts recovery code hashing cost so sequential login verification stays fast
const RECOVERY_CODE_BCRYPT_ROUNDS = 10;

interface SeedUserConfig {
  email: string;
  password: string;
  name: string;
  role: UserRole;
  mfaEnabled: boolean;
  recoveryCodePrefix?: string;
  recoveryCodeCount: number;
}

/**
 * Generates N unique, cryptographically secure recovery codes (e.g. GCRAI-SA-A1B2-C3D4).
 */
function generateRecoveryCodes(prefix: string, count: number): string[] {
  const codes = new Set<string>();
  while (codes.size < count) {
    const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
    const formatted = `${prefix}-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
    codes.add(formatted);
  }
  return Array.from(codes);
}

async function hashRecoveryCodes(codes: string[]): Promise<string[]> {
  const hashed: string[] = [];
  for (const code of codes) {
    hashed.push(await bcrypt.hash(code, RECOVERY_CODE_BCRYPT_ROUNDS));
  }
  return hashed;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function formatCodeGrid(codes: string[], columns = 4): string {
  const lines: string[] = [];
  for (let i = 0; i < codes.length; i += columns) {
    const row = codes
      .slice(i, i + columns)
      .map((code, offset) => {
        const idx = String(i + offset + 1).padStart(3, "0");
        return `${idx}. ${code}`;
      })
      .join("   ");
    lines.push(row);
  }
  return lines.join("\n");
}

async function upsertUserAccount(
  cfg: SeedUserConfig,
  options: {
    passwordSaltRounds: number;
    tenantId?: Types.ObjectId;
    companyId?: Types.ObjectId;
    recoveryCodes: string[];
  }
) {
  const normalizedEmail = cfg.email.toLowerCase().trim();
  const passwordHash = await bcrypt.hash(cfg.password, options.passwordSaltRounds);
  const hashedRecoveryCodes = cfg.mfaEnabled
    ? await hashRecoveryCodes(options.recoveryCodes)
    : [];

  const updatePayload: Record<string, unknown> = {
    email: normalizedEmail,
    passwordHash,
    name: cfg.name.trim(),
    role: cfg.role,
    status: "Active" as const,
    authProvider: "credentials" as const,
    loginAttempts: 0,
    mfa: {
      enabled: cfg.mfaEnabled,
      recoveryCodes: hashedRecoveryCodes,
    },
  };

  const unsetFields: Record<string, 1> = {
    lockUntil: 1,
    invitationToken: 1,
    invitationExpires: 1,
    resetPasswordToken: 1,
    resetPasswordExpires: 1,
  };

  if (options.tenantId) {
    updatePayload.tenantId = options.tenantId;
  } else {
    unsetFields.tenantId = 1;
  }

  if (options.companyId) {
    updatePayload.companyId = options.companyId;
  } else {
    unsetFields.companyId = 1;
  }

  const existing = await User.findOne({ email: normalizedEmail }).select("_id").lean();

  const user = await User.findOneAndUpdate(
    { email: normalizedEmail },
    {
      $set: updatePayload,
      $unset: unsetFields,
    },
    { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
  );

  return { user, created: !existing };
}

/**
 * Main seeding execution — creates/updates SuperAdmin (100 MFA recovery codes),
 * Active Tenant + Verified Company, TenantAdmin (MFA enabled), and Assessor accounts.
 */
export async function seedAccounts(): Promise<void> {
  const passwordSaltRounds = parseInt(process.env.BCRYPT_SALT_ROUNDS || "12", 10);

  const superAdminCfg: SeedUserConfig = {
    email: (process.env.SUPER_ADMIN_EMAIL || "gcrai.superadmin@gcrai.com").toLowerCase().trim(),
    password: process.env.SUPER_ADMIN_PASSWORD || "GcraiSuper#2026!",
    name: process.env.SUPER_ADMIN_NAME || "GCRAI Super Administrator",
    role: "SuperAdmin",
    mfaEnabled: true,
    recoveryCodePrefix: "GCRAI-SA",
    recoveryCodeCount: SUPER_ADMIN_RECOVERY_CODE_COUNT,
  };

  const tenantAdminCfg: SeedUserConfig = {
    email: (process.env.TENANT_ADMIN_EMAIL || "gcrai.tenantadmin@gcrai.com").toLowerCase().trim(),
    password: process.env.TENANT_ADMIN_PASSWORD || "GcraiTenant#2026!",
    name: process.env.TENANT_ADMIN_NAME || "GCRAI Tenant Administrator",
    role: "TenantAdmin",
    mfaEnabled: true,
    recoveryCodePrefix: "GCRAI-TA",
    recoveryCodeCount: TENANT_ADMIN_RECOVERY_CODE_COUNT,
  };

  const assessorCfg: SeedUserConfig = {
    email: (process.env.ASSESSOR_EMAIL || "gcrai.assessor@gcrai.com").toLowerCase().trim(),
    password: process.env.ASSESSOR_PASSWORD || "GcraiAssessor#2026!",
    name: process.env.ASSESSOR_NAME || "GCRAI Certified Assessor",
    role: "Assessor",
    mfaEnabled: false,
    recoveryCodeCount: 0,
  };

  const tenantName = (process.env.SEED_TENANT_NAME || "GCRAI Default Tenant").trim();
  const tenantSlug = slugify(process.env.SEED_TENANT_SLUG || tenantName);
  const companyName = (process.env.SEED_COMPANY_NAME || "GCRAI Default Organization").trim();
  const companyDomain = (process.env.SEED_COMPANY_DOMAIN || "gcrai-default.example")
    .toLowerCase()
    .trim();
  const companyPlan = (process.env.SEED_COMPANY_PLAN || "Gold") as SubscriptionTier;

  // 1. Pre-flight validation before touching MongoDB
  const configs = [superAdminCfg, tenantAdminCfg, assessorCfg];
  const emailSet = new Set(configs.map((c) => c.email));
  if (emailSet.size !== configs.length) {
    throw new Error("SuperAdmin, TenantAdmin, and Assessor emails must all be distinct.");
  }
  for (const cfg of configs) {
    if (!cfg.email.includes("@")) {
      throw new Error(`Invalid email address configured for ${cfg.role}: ${cfg.email}`);
    }
    if (!isPasswordAcceptable(cfg.password)) {
      throw new Error(`Password for ${cfg.role} (${cfg.email}) does not meet strength requirements.`);
    }
  }
  if (!tenantSlug) {
    throw new Error("Unable to derive a valid tenant slug from SEED_TENANT_NAME / SEED_TENANT_SLUG.");
  }

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error("MONGODB_URI is not defined in environment variables.");
  }

  // Generate recovery codes upfront
  const superAdminRecoveryCodes = generateRecoveryCodes(
    superAdminCfg.recoveryCodePrefix!,
    superAdminCfg.recoveryCodeCount
  );
  const tenantAdminRecoveryCodes = generateRecoveryCodes(
    tenantAdminCfg.recoveryCodePrefix!,
    tenantAdminCfg.recoveryCodeCount
  );

  // 2. Connect to MongoDB
  const openedConnection = mongoose.connection.readyState === 0;
  if (openedConnection) {
    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });
    console.log(
      `[Seed] Connected to MongoDB (${mongoose.connection.host} / db: ${mongoose.connection.name})`
    );
  }

  try {
    // 3. Upsert SuperAdmin (Global Platform Scope, 100 MFA recovery codes)
    console.log(
      `[Seed] Hashing ${superAdminRecoveryCodes.length} MFA recovery codes for SuperAdmin...`
    );
    const { user: superAdmin, created: superAdminCreated } = await upsertUserAccount(
      superAdminCfg,
      {
        passwordSaltRounds,
        recoveryCodes: superAdminRecoveryCodes,
      }
    );
    console.log(
      `[Seed] ${superAdminCreated ? "✅ Created" : "♻️  Updated"} SuperAdmin: ${superAdmin.email} (ID: ${superAdmin._id}, MFA Recovery Codes: ${superAdmin.mfa.recoveryCodes?.length || 0})`
    );

    // 4. Upsert Active Tenant
    const existingTenant = await Tenant.findOne({ slug: tenantSlug }).select("_id").lean();
    const tenant = await Tenant.findOneAndUpdate(
      { slug: tenantSlug },
      {
        $set: {
          name: tenantName,
          slug: tenantSlug,
          status: "Active",
          createdBy: superAdmin._id,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    );
    console.log(
      `[Seed] ${!existingTenant ? "✅ Created" : "♻️  Updated"} Tenant: ${tenant.name} (slug: ${tenant.slug}, ID: ${tenant._id})`
    );

    // 5. Upsert Verified Company linked to the Tenant
    const existingCompany = await Company.findOne({ domain: companyDomain }).select("_id").lean();
    const company = await Company.findOneAndUpdate(
      { domain: companyDomain },
      {
        $set: {
          name: companyName,
          domain: companyDomain,
          tenantId: tenant._id,
          industry: "Technology",
          country: "United States",
          activePlan: companyPlan,
          verificationStatus: "Verified",
          status: "Active",
          primaryContact: {
            name: tenantAdminCfg.name,
            email: tenantAdminCfg.email,
          },
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    );
    console.log(
      `[Seed] ${!existingCompany ? "✅ Created" : "♻️  Updated"} Organization: ${company.name} (domain: ${company.domain}, ID: ${company._id})`
    );

    // 6. Upsert TenantAdmin (MFA enabled, linked to Tenant + Company)
    const { user: tenantAdmin, created: tenantAdminCreated } = await upsertUserAccount(
      tenantAdminCfg,
      {
        passwordSaltRounds,
        tenantId: tenant._id,
        companyId: company._id,
        recoveryCodes: tenantAdminRecoveryCodes,
      }
    );

    await Tenant.updateOne(
      { _id: tenant._id },
      { $set: { firstTenantAdminId: tenantAdmin._id } }
    );

    await TenantMembership.findOneAndUpdate(
      { tenantId: tenant._id, userId: tenantAdmin._id },
      {
        $set: {
          tenantId: tenant._id,
          userId: tenantAdmin._id,
          role: "TenantAdmin",
          status: "Active",
          invitedBy: superAdmin._id,
          acceptedAt: new Date(),
        },
        $unset: { invitationToken: 1, invitationExpires: 1 },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    );
    console.log(
      `[Seed] ${tenantAdminCreated ? "✅ Created" : "♻️  Updated"} TenantAdmin: ${tenantAdmin.email} (ID: ${tenantAdmin._id}, MFA Recovery Codes: ${tenantAdmin.mfa.recoveryCodes?.length || 0})`
    );

    // 7. Upsert Assessor (Direct password login, linked to Tenant + Company + AuditorOrganization)
    const { user: assessor, created: assessorCreated } = await upsertUserAccount(assessorCfg, {
      passwordSaltRounds,
      tenantId: tenant._id,
      companyId: company._id,
      recoveryCodes: [],
    });

    // TenantMembership enum uses "Auditor" for Assessor/Auditor roles
    await TenantMembership.findOneAndUpdate(
      { tenantId: tenant._id, userId: assessor._id },
      {
        $set: {
          tenantId: tenant._id,
          userId: assessor._id,
          role: "Auditor",
          status: "Active",
          invitedBy: tenantAdmin._id,
          acceptedAt: new Date(),
        },
        $unset: { invitationToken: 1, invitationExpires: 1 },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    );

    await AuditorOrganization.findOneAndUpdate(
      { organizationId: company._id, auditorId: assessor._id },
      {
        $set: {
          organizationId: company._id,
          auditorId: assessor._id,
          assignedBy: tenantAdmin._id,
          status: "Active",
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
    );
    console.log(
      `[Seed] ${assessorCreated ? "✅ Created" : "♻️  Updated"} Assessor: ${assessor.email} (ID: ${assessor._id}, Direct Login — No MFA)`
    );

    // 8. Build summary & persist plaintext recovery codes to local gitignored scratch file
    const summaryLines = [
      "========================================================================",
      "  GCRAI SEEDED ACCOUNTS & MFA RECOVERY CODES",
      `  Generated At: ${new Date().toISOString()}`,
      "========================================================================",
      "",
      `TENANT:       ${tenant.name} (slug: ${tenant.slug}, id: ${tenant._id})`,
      `ORGANIZATION: ${company.name} (domain: ${company.domain}, id: ${company._id})`,
      "",
      "------------------------------------------------------------------------",
      "1. SUPER ADMIN (Global Scope — MFA Enabled)",
      `   Email:    ${superAdmin.email}`,
      `   Password: ${superAdminCfg.password}`,
      `   Role:     ${superAdmin.role}`,
      `   Recovery Codes (${superAdminRecoveryCodes.length} single-use codes):`,
      formatCodeGrid(superAdminRecoveryCodes, 4),
      "",
      "------------------------------------------------------------------------",
      "2. TENANT ADMIN (Tenant Scope — MFA Enabled)",
      `   Email:    ${tenantAdmin.email}`,
      `   Password: ${tenantAdminCfg.password}`,
      `   Role:     ${tenantAdmin.role}`,
      `   Tenant:   ${tenant.slug}`,
      `   Recovery Codes (${tenantAdminRecoveryCodes.length} single-use codes):`,
      formatCodeGrid(tenantAdminRecoveryCodes, 2),
      "",
      "------------------------------------------------------------------------",
      "3. ASSESSOR (Tenant + Organization Scope — Direct Login, No MFA)",
      `   Email:    ${assessor.email}`,
      `   Password: ${assessorCfg.password}`,
      `   Role:     ${assessor.role} (TenantMembership role: Auditor)`,
      `   Tenant:   ${tenant.slug}`,
      `   Org:      ${company.name}`,
      "========================================================================",
    ];

    const summaryText = summaryLines.join("\n");
    console.log("\n" + summaryText + "\n");

    const scratchDir = path.resolve(__dirname, "../../scratch");
    fs.mkdirSync(scratchDir, { recursive: true });
    const credentialsOutPath = path.join(scratchDir, "seeded-account-credentials.txt");
    fs.writeFileSync(credentialsOutPath, summaryText + "\n", { encoding: "utf-8", mode: 0o600 });
    console.log(`[Seed] Saved plaintext credentials & 100 recovery codes to: ${credentialsOutPath}`);
  } finally {
    if (openedConnection && mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      console.log("[Seed] Disconnected from MongoDB.");
    }
  }
}

// Direct CLI execution
if (process.argv[1]?.endsWith("seedAccounts.ts") || process.argv[1]?.endsWith("seedAccounts.js")) {
  seedAccounts()
    .then(() => {
      console.log("[Seed] All accounts seeded successfully. Exiting.");
      process.exit(0);
    })
    .catch((err) => {
      console.error("[Seed] Error seeding accounts:", err);
      process.exit(1);
    });
}
