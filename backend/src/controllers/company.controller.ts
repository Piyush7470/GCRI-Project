import { Request, Response, NextFunction } from "express";
import { Types } from "mongoose";
import bcrypt from "bcryptjs";
import { Company } from "../models/Company.js";
import { User } from "../models/User.js";
import { AuditLog } from "../models/AuditLog.js";
import { AssessmentSession } from "../models/AssessmentSession.js";
import { sendSuccess, sendError } from "../utils/response.js";
import { signStoredImage } from "../services/imageStorage.service.js";
import { verifyDomainLegitimacy } from "../services/verification.service.js";
import { NotificationService } from "../services/notification.service.js";
import { scopeQueryByCompany, isAuditorAssignedToOrg } from "../middlewares/companyScope.js";
import { normalizeUserRole } from "../middlewares/auth.js";

/**
 * Onboard a new organization with automated DNS domain verification and optional client account creation
 */
export async function createCompany(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      name,
      domain,
      registrationNumber,
      country,
      industry,
      activePlan,
      primaryContact,
      tenantId: tenantIdBody,
      user: userData,
    } = req.body;
    const actorId = req.user?.userId;
    const actorEmail = req.user?.email || "unknown";
    const actorRole = normalizeUserRole(req.user?.role);

    let tenantId: Types.ObjectId | undefined;
    if (actorRole === "TenantAdmin") {
      if (req.user?.tenantId) {
        tenantId = new Types.ObjectId(req.user.tenantId);
      } else if (tenantIdBody) {
        tenantId = new Types.ObjectId(tenantIdBody);
      } else {
        return sendError(
          res,
          "Active tenant context is required to onboard a client organization.",
          400,
          "TENANT_ID_REQUIRED"
        );
      }
    } else if (tenantIdBody) {
      tenantId = new Types.ObjectId(tenantIdBody);
    }

    // Clean and lowercase domain
    const cleanDomain = domain.toLowerCase().trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

  // Check domain uniqueness (scoped per tenant when tenantId is set)
    const domainQuery: { domain: string; tenantId?: Types.ObjectId } = { domain: cleanDomain };
    if (tenantId) domainQuery.tenantId = tenantId;
    const existing = await Company.findOne(domainQuery);
    if (existing) {
      return sendError(
        res,
        `A company with domain '${cleanDomain}' is already onboarded.`,
        409,
        "DOMAIN_EXISTS"
      );
    }

    // Check client user email uniqueness if provided
    if (userData?.email) {
      const cleanEmail = userData.email.toLowerCase().trim();
      const existingUser = await User.findOne({ email: cleanEmail });
      if (existingUser) {
        return sendError(
          res,
          `An account with email '${cleanEmail}' already exists.`,
          409,
          "USER_EXISTS"
        );
      }
    }

    // Run automated DNS legitimacy check
    const verificationResult = await verifyDomainLegitimacy(cleanDomain);

    const contactPayload =
      primaryContact &&
      (primaryContact.name || primaryContact.email || primaryContact.phone)
        ? {
            name: primaryContact.name,
            email: primaryContact.email,
            phone: primaryContact.phone,
          }
        : undefined;

    const company = await Company.create({
      name,
      domain: cleanDomain,
      registrationNumber,
      country,
      industry,
      activePlan: activePlan || "Bronze",
      primaryContact: contactPayload,
      ...(tenantId ? { tenantId } : {}),
      verificationStatus: verificationResult.verificationStatus,
      status: "Active",
      verificationAuditTrail: {
        verifiedAt: new Date(),
        verifiedBy: "SYSTEM_DNS_VERIFIER",
        dnsCheckResult: verificationResult.dnsResolved,
        notes: verificationResult.diagnosticNotes,
      },
    });

    // Create client user account (Role: Assessor) linked to this company — Super Admin only
    let createdUser = null;
    if (userData?.email) {
      if (actorRole !== "SuperAdmin") {
        return sendError(
          res,
          "Only Super Admin can create an Assessor login while onboarding an organization.",
          403,
          "ASSESSOR_ONBOARD_FORBIDDEN"
        );
      }
      const saltRounds = parseInt(process.env.BCRYPT_SALT_ROUNDS || "12", 10);
      const passwordHash = userData.password
        ? await bcrypt.hash(userData.password, saltRounds)
        : undefined;

      createdUser = await User.create({
        name: userData.name || name,
        email: userData.email.toLowerCase().trim(),
        passwordHash,
        role: "Assessor",
        status: "Active",
        companyId: company._id,
      });

      await AuditLog.create({
        actorId,
        actorEmail,
        action: "USER_INVITED",
        entity: "User",
        entityId: createdUser._id.toString(),
        after: {
          name: createdUser.name,
          email: createdUser.email,
          role: createdUser.role,
          companyId: company._id.toString(),
        },
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });
    } else if (req.user?.role === "Assessor" && actorId) {
      // Auto-associate assessor with company if assessor is unassigned
      const user = await User.findById(actorId);
      if (user && !user.companyId) {
        user.companyId = company._id;
        await user.save();
        createdUser = user;
      }
    }

    // Audit Logging
    await AuditLog.create({
      actorId,
      actorEmail,
      action: "COMPANY_ONBOARDED",
      entity: "Company",
      entityId: company._id.toString(),
      after: {
        name: company.name,
        domain: company.domain,
        verificationStatus: company.verificationStatus,
      },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    // Notification Hooks
    await NotificationService.onCompanyOnboarded(company, { id: actorId || "", email: actorEmail });
    if (company.verificationStatus === "Pending") {
      await NotificationService.onDomainVerificationPending(company, verificationResult.diagnosticNotes);
    }

    return sendSuccess(
      res,
      {
        company,
        user: createdUser
          ? {
              _id: createdUser._id,
              name: createdUser.name,
              email: createdUser.email,
              role: createdUser.role,
              status: createdUser.status,
            }
          : null,
        verification: {
          dnsResolved: verificationResult.dnsResolved,
          recordsFound: verificationResult.recordsFound,
          notes: verificationResult.diagnosticNotes,
        },
      },
      201
    );
  } catch (err) {
    next(err);
  }
}

/**
 * List companies with role scoping, search, and pagination
 */
export async function getCompanies(req: Request, res: Response, next: NextFunction) {
  try {
    if (normalizeUserRole(req.user?.role) === "SuperAdmin") {
      return sendError(
        res,
        "Super Admin manages tenants at the platform level and cannot view tenant client organizations.",
        403,
        "SUPER_ADMIN_TENANT_DATA_RESTRICTED"
      );
    }

    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 10));
    const skip = (page - 1) * limit;

    const baseFilter: Record<string, unknown> = {};

    if (req.user?.role !== "SuperAdmin" && !req.user?.companyId && req.user?.userId) {
      const u = await User.findById(req.user.userId);
      if (u?.companyId) {
        req.user.companyId = u.companyId.toString();
      }
    }

    // Apply company scoping for non-Admins using '_id' as the document key
    const scopedFilter = scopeQueryByCompany(req, baseFilter, "_id");

    if (req.query.search && typeof req.query.search === "string") {
      const escaped = req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (escaped) {
        const regex = new RegExp(escaped, "i");
        scopedFilter.$or = [{ name: regex }, { domain: regex }];
      }
    }

    if (req.query.status && typeof req.query.status === "string") {
      scopedFilter.status = req.query.status;
    }

    if (req.query.verificationStatus && typeof req.query.verificationStatus === "string") {
      scopedFilter.verificationStatus = req.query.verificationStatus;
    }

    const activePlan =
      (typeof req.query.activePlan === "string" && req.query.activePlan.trim()) ||
      (typeof req.query.tier === "string" && req.query.tier.trim()) ||
      "";
    if (activePlan && activePlan !== "all") {
      scopedFilter.activePlan = activePlan;
    }

    const [companies, total] = await Promise.all([
      Company.find(scopedFilter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Company.countDocuments(scopedFilter),
    ]);

    // Attach client user for each company
    const companyIds = companies.map((c) => c._id);
    const users = await User.find({ companyId: { $in: companyIds } })
      .select("name email role status companyId");
    const userMap = new Map();
    users.forEach((u) => {
      if (u.companyId) userMap.set(u.companyId.toString(), u);
    });

    const enriched = await Promise.all(companies.map(async (c) => {
      const obj = c.toObject();
      return {
        ...obj,
        logo: await signStoredImage(obj.logo),
        clientUser: userMap.get(c._id.toString()) || null,
      };
    }));

    const totalPages = Math.ceil(total / limit);

    return sendSuccess(res, enriched, 200, {
      page,
      limit,
      total,
      totalPages,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Fetch company profile by ID
 */
export async function getCompanyById(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const company = await Company.findById(id);

    if (!company) {
      return sendError(res, "Company not found", 404, "COMPANY_NOT_FOUND");
    }

    const clientUser = await User.findOne({ companyId: id })
      .select("-passwordHash -mfa.secret -mfa.tempSecret -mfa.recoveryCodes");

    const companyObject = company.toObject();
    return sendSuccess(res, {
      ...companyObject,
      logo: await signStoredImage(companyObject.logo),
      clientUser: clientUser || null,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Update company profile metadata
 */
export async function updateCompany(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const { name, registrationNumber, country, industry, activePlan, primaryContact } = req.body;
    const actorId = req.user?.userId;
    const actorEmail = req.user?.email || "unknown";

    const company = await Company.findById(id);
    if (!company) {
      return sendError(res, "Company not found", 404, "COMPANY_NOT_FOUND");
    }

    const beforeSnapshot = {
      name: company.name,
      registrationNumber: company.registrationNumber,
      country: company.country,
      industry: company.industry,
      activePlan: company.activePlan,
      primaryContact: company.primaryContact,
    };

    if (name) company.name = name;
    if (registrationNumber !== undefined) company.registrationNumber = registrationNumber;
    if (country !== undefined) company.country = country;
    if (industry !== undefined) company.industry = industry;
    if (activePlan !== undefined) company.activePlan = activePlan;
    if (primaryContact !== undefined) {
      company.primaryContact = primaryContact;
    }

    await company.save();

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "COMPANY_UPDATED",
      entity: "Company",
      entityId: company._id.toString(),
      before: beforeSnapshot,
      after: {
        name: company.name,
        registrationNumber: company.registrationNumber,
        country: company.country,
        industry: company.industry,
        activePlan: company.activePlan,
        primaryContact: company.primaryContact,
      },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    const updatedObject = company.toObject();
    return sendSuccess(res, {
      ...updatedObject,
      logo: await signStoredImage(updatedObject.logo),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Administrative verification override (Verified / Pending / Rejected)
 */
export async function verifyCompany(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const { verificationStatus, notes } = req.body;
    const actorId = req.user?.userId;
    const actorEmail = req.user?.email || "unknown";

    const company = await Company.findById(id);
    if (!company) {
      return sendError(res, "Company not found", 404, "COMPANY_NOT_FOUND");
    }

    const previousStatus = company.verificationStatus;
    company.verificationStatus = verificationStatus;
    company.verificationAuditTrail = {
      verifiedAt: new Date(),
      verifiedBy: actorEmail,
      dnsCheckResult: company.verificationAuditTrail?.dnsCheckResult ?? true,
      notes: notes || `Manually marked as ${verificationStatus} by Admin ${actorEmail}`,
    };

    await company.save();

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "COMPANY_VERIFICATION_UPDATED",
      entity: "Company",
      entityId: company._id.toString(),
      before: { verificationStatus: previousStatus },
      after: {
        verificationStatus: company.verificationStatus,
        notes: company.verificationAuditTrail.notes,
      },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(res, {
      message: `Company verification status updated to '${verificationStatus}'`,
      company,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Administrative status toggle (Active / Suspended)
 */
export async function updateCompanyStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;
    const actorId = req.user?.userId;
    const actorEmail = req.user?.email || "unknown";

    const company = await Company.findById(id);
    if (!company) {
      return sendError(res, "Company not found", 404, "COMPANY_NOT_FOUND");
    }

    const previousStatus = company.status;
    company.status = status;
    await company.save();

    // Synchronize client user account status with company status (only affects client Assessors, never staff/Admin)
    const userNewStatus = status === "Active" ? "Active" : "Deactivated";
    await User.updateMany(
      { companyId: id, role: "Assessor" },
      { status: userNewStatus }
    );

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "COMPANY_STATUS_UPDATED",
      entity: "Company",
      entityId: company._id.toString(),
      before: { status: previousStatus },
      after: { status: company.status, reason },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(res, {
      message: `Company operational status updated to '${status}'`,
      company,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Retrieve historical assessment trends and score progression for an organization
 */
export async function getCompanyTrends(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    if (!req.user?.userId) {
      return sendError(res, "Authentication required", 401, "UNAUTHORIZED");
    }

    if (req.user.role === "Admin") {
      if (!req.user.companyId || req.user.companyId.toString() !== id.toString()) {
        return sendError(res, "Access denied. You cannot view trends outside your organization.", 403, "CROSS_COMPANY_ACCESS_DENIED");
      }
    } else if (req.user.role !== "SuperAdmin") {
      const isAssigned = await isAuditorAssignedToOrg(req.user.userId, id);
      if (!isAssigned) {
        return sendError(res, "Access denied. You are not assigned to this organization.", 403, "CROSS_COMPANY_ACCESS_DENIED");
      }
    }

    const company = await Company.findById(id);
    if (!company) {
      return sendError(res, "Company not found", 404, "COMPANY_NOT_FOUND");
    }

    const sessions = await AssessmentSession.find({
      companyId: id,
      status: "Submitted",
      scoreSnapshot: { $exists: true },
    }).sort({ submittedAt: 1 });

    const trends = sessions.map((s) => ({
      assessmentId: s._id,
      assessmentType: s.assessmentType,
      frameworkVersion: s.frameworkVersion,
      submittedAt: s.submittedAt,
      overallPercentage: s.scoreSnapshot?.overallPercentage || 0,
      maturityLevel: s.scoreSnapshot?.maturityLevel || "Initial",
      controlsAssessed: s.scoreSnapshot?.totalControlsAssessed || 0,
      exceptionsNoted: s.scoreSnapshot?.totalExceptionsNoted || 0,
      pillarScores: s.scoreSnapshot?.pillarScores.map((p) => ({
        pillarId: p.pillarId,
        pillarName: p.pillarName,
        percentage: p.percentage,
      })) || [],
    }));

    // Calculate progression delta if multiple sessions exist
    let progressionDelta = 0;
    if (trends.length >= 2) {
      const latest = trends[trends.length - 1].overallPercentage;
      const baseline = trends[0].overallPercentage;
      progressionDelta = Math.round((latest - baseline) * 10) / 10;
    }

    return sendSuccess(res, {
      company: {
        _id: company._id,
        name: company.name,
        domain: company.domain,
        activePlan: company.activePlan || "Bronze",
      },
      totalCompletedAssessments: trends.length,
      progressionDeltaPercentage: progressionDelta,
      history: trends,
    });
  } catch (err) {
    next(err);
  }
}

