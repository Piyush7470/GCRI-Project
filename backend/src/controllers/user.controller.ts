import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Types } from "mongoose";
import { User, IUser } from "../models/User.js";
import { Tenant } from "../models/Tenant.js";
import { TenantMembership } from "../models/TenantMembership.js";
import { AuditLog } from "../models/AuditLog.js";
import { sendSuccess, sendError } from "../utils/response.js";
import { NotificationService } from "../services/notification.service.js";
import { emailService } from "../services/email.service.js";
import {
  normalizeUserRole,
  resolveUserTenantClaims,
} from "../middlewares/auth.js";
import { assertCompanyAllowsUserAssignment } from "../services/companyUserPolicy.service.js";
import { isPasswordAcceptable } from "../utils/passwordStrength.js";
import { signStoredImage } from "../services/imageStorage.service.js";

/**
 * Get profile of currently authenticated user
 */
export async function getMe(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.userId;
    const user = await User.findById(userId).populate(
      "companyId",
      "name domain verificationStatus status logo"
    );

    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    const authenticatorConfigured = Boolean(user.mfa?.secret);
    const recoveryCodesRemaining = user.mfa?.recoveryCodes?.length || 0;
    const data = user.toObject() as unknown as Record<string, unknown> & {
      mfa?: Record<string, unknown>;
      passwordHash?: string;
    };
    delete data.passwordHash;
    data.mfa = {
      enabled: Boolean(user.mfa?.enabled),
      authenticatorConfigured,
      recoveryCodesRemaining,
    };
    data.mfaEnabled = Boolean(user.mfa?.enabled);
    data.avatar = await signStoredImage(
      data.avatar as { url?: string; publicId?: string } | null | undefined
    );
    const company = data.companyId as { logo?: { url?: string; publicId?: string } } | undefined;
    if (company && typeof company === "object" && company.logo) {
      company.logo = await signStoredImage(company.logo);
    }

    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
}

/**
 * Update personal profile of authenticated user
 */
export async function updateMe(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.userId;
    const { name, phone } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    const before = { name: user.name, phone: user.phone };

    if (name) user.name = name;
    if (phone !== undefined) user.phone = phone;
    await user.save();

    await AuditLog.create({
      actorId: user._id,
      actorEmail: user.email,
      action: "USER_PROFILE_UPDATED",
      entity: "User",
      entityId: user._id.toString(),
      before,
      after: { name: user.name, phone: user.phone },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(res, {
      userId: user._id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: user.role,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * List all users with filtering, search, and pagination (SuperAdmin or Admin)
 * SuperAdmins see all users across all organizations.
 * Admins are strictly scoped to users in their own organization.
 */
export async function getUsers(req: Request, res: Response, next: NextFunction) {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 10));
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {};
    const actorRole = normalizeUserRole(req.user?.role);

    // TenantAdmin / legacy Admin: scope to own tenant (preferred) or company
    if (actorRole === "TenantAdmin") {
      if (req.user?.tenantId) {
        filter.tenantId = new Types.ObjectId(req.user.tenantId);
      } else if (req.user?.companyId) {
        filter.companyId = new Types.ObjectId(req.user.companyId);
      } else {
        return sendSuccess(res, [], 200, { page, limit, total: 0, totalPages: 0 });
      }
    } else if (actorRole === "Auditor") {
      // Assessors may list peer auditors in the same tenant for assessment handoff/share.
      if (!req.user?.tenantId) {
        return sendSuccess(res, [], 200, { page, limit, total: 0, totalPages: 0 });
      }
      filter.tenantId = new Types.ObjectId(req.user.tenantId);
      filter.status = "Active";
      filter.role = { $in: ["Auditor", "Assessor"] };
      if (req.user.userId) {
        filter._id = { $ne: new Types.ObjectId(req.user.userId) };
      }
    } else if (req.query.companyId && typeof req.query.companyId === "string") {
      // SuperAdmin can filter by specific organization
      filter.companyId = req.query.companyId;
    }

    // Role filter (Auditors already locked to Auditor/Assessor above)
    if (actorRole !== "Auditor" && req.query.role && typeof req.query.role === "string") {
      const roleQ = req.query.role.trim();
      if (roleQ === "Auditor" || roleQ === "Assessor") {
        filter.role = { $in: ["Auditor", "Assessor"] };
      } else {
        filter.role = roleQ;
      }
    }

    if (
      actorRole !== "Auditor" &&
      req.query.status &&
      typeof req.query.status === "string"
    ) {
      filter.status = req.query.status;
    }

    if (req.query.search && typeof req.query.search === "string") {
      const regex = new RegExp(req.query.search.trim(), "i");
      filter.$or = [{ name: regex }, { email: regex }];
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .select("-passwordHash -mfa.secret -mfa.tempSecret -mfa.recoveryCodes")
        .populate("companyId", "name domain logo")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      User.countDocuments(filter),
    ]);

    const totalPages = Math.ceil(total / limit);

    return sendSuccess(res, users, 200, {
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
 * Get individual user by ID (SuperAdmin or Admin)
 */
export async function getUserById(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const user = await User.findById(id)
      .select("-passwordHash -mfa.secret -mfa.tempSecret -mfa.recoveryCodes")
      .populate("companyId", "name domain verificationStatus status logo");

    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    // Tenant isolation: Org Admins cannot inspect users belonging to other organizations
    if (req.user?.role === "Admin") {
      if (!user.companyId || user.companyId.toString() !== req.user.companyId) {
        return sendError(
          res,
          "Access denied. You cannot view users outside your organization.",
          403,
          "CROSS_COMPANY_ACCESS_DENIED"
        );
      }
    }

    return sendSuccess(res, user);
  } catch (err) {
    next(err);
  }
}

/**
 * Invite a new user, assessor, or admin (SuperAdmin or Admin)
 * SuperAdmins can invite Admins for a specific company or Assessors.
 * Tenant Admins can only invite Assessors for their workspace.
 * SuperAdmin is sole/platform-seeded and cannot be invited.
 */
export async function inviteUser(req: Request, res: Response, next: NextFunction) {
  try {
    const { email, name, role, companyId, tenantId: inviteTenantId } = req.body;
    const actorId = req.user?.userId;
    const actorRole = normalizeUserRole(req.user?.role);
    const actorEmail = req.user?.email || "unknown";
    const targetRole = normalizeUserRole(role);

    if (actorRole === "SuperAdmin" && targetRole === "TenantAdmin" && !inviteTenantId) {
      return sendError(
        res,
        "Tenant ID (tenantId) is required when inviting a Tenant Admin.",
        400,
        "TENANT_ID_REQUIRED"
      );
    }

    if (
      actorRole === "SuperAdmin" &&
      targetRole === "Auditor" &&
      !inviteTenantId &&
      !companyId
    ) {
      return sendError(
        res,
        "Select a tenant workspace (tenantId) or organization when inviting an Assessor.",
        400,
        "TENANT_OR_ORG_REQUIRED"
      );
    }

    if (actorRole === "TenantAdmin" && targetRole !== "Auditor") {
      return sendError(
        res,
        "Tenant Admins can only invite Assessors into their workspace.",
        403,
        "HIERARCHY_VIOLATION"
      );
    }

    let targetCompanyId = companyId;

    // Sole Super Admin — never create additional SuperAdmin accounts via invite
    if (role === "SuperAdmin") {
      return sendError(
        res,
        "Only one Super Admin exists on the platform. New Super Admin accounts cannot be created.",
        403,
        "SUPER_ADMIN_CREATION_DENIED"
      );
    }

    if (actorRole === "TenantAdmin" && targetRole === "Auditor") {
      if (!req.user?.tenantId && !req.user?.companyId) {
        return sendError(
          res,
          "Your account is not linked to a tenant workspace.",
          400,
          "TENANT_NOT_LINKED"
        );
      }
      if (req.user?.companyId) {
        targetCompanyId = req.user.companyId;
      }
    }

    const cleanEmail = email.toLowerCase().trim();

    try {
      await assertCompanyAllowsUserAssignment(targetCompanyId);
    } catch (policyErr: unknown) {
      const e = policyErr as Error & { statusCode?: number; code?: string };
      return sendError(res, e.message, e.statusCode || 403, e.code || "ORGANIZATION_SUSPENDED");
    }

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return sendError(
        res,
        "An account with this email address already exists",
        409,
        "USER_EXISTS"
      );
    }

    // Generate cryptographic invitation token
    const rawToken = crypto.randomBytes(32).toString("hex");
    const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expires = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48 hours validity

    const storedRole = targetRole === "Auditor" ? "Auditor" : role;

    const user = await User.create({
      email: cleanEmail,
      name,
      role: storedRole,
      companyId: targetCompanyId || undefined,
      tenantId:
        inviteTenantId && Types.ObjectId.isValid(inviteTenantId)
          ? new Types.ObjectId(inviteTenantId)
          : actorRole === "TenantAdmin" && req.user?.tenantId
            ? new Types.ObjectId(req.user.tenantId)
            : undefined,
      status: "Active",
      invitationToken: hashedToken,
      invitationExpires: expires,
      invitedBy: actorId,
    });

    if (
      (targetRole === "TenantAdmin" || targetRole === "Auditor") &&
      (user.tenantId || inviteTenantId)
    ) {
      const tid = user.tenantId || new Types.ObjectId(inviteTenantId);
      await TenantMembership.findOneAndUpdate(
        { tenantId: tid, userId: user._id },
        {
          $set: {
            role: targetRole === "TenantAdmin" ? "TenantAdmin" : "Auditor",
            status: "Invited",
            invitationToken: hashedToken,
            invitationExpires: expires,
          },
        },
        { upsert: true }
      );
    }

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "USER_INVITED",
      entity: "User",
      entityId: user._id.toString(),
      after: { email: user.email, role: user.role, companyId: user.companyId },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    await NotificationService.onUserInvited(
      user,
      { id: actorId || "", email: actorEmail },
      rawToken
    );

    return sendSuccess(
      res,
      {
        message: "User invitation generated successfully",
        user: {
          id: user._id,
          email: user.email,
          name: user.name,
          role: user.role,
          companyId: user.companyId,
          invitationExpires: expires,
        },
        invitationToken: rawToken, // Provided for direct testing & outbound delivery
      },
      201
    );
  } catch (err) {
    next(err);
  }
}

/**
 * Create a user with an initial password (SuperAdmin or Tenant Admin).
 * Roles limited to Tenant Admin and Assessor.
 */
export async function adminCreateUser(req: Request, res: Response, next: NextFunction) {
  try {
    const { email, name, password, role, companyId, tenantId: bodyTenantId } = req.body;
    const actorId = req.user?.userId;
    const actorRole = normalizeUserRole(req.user?.role);
    const actorEmail = req.user?.email || "unknown";
    const targetRole = normalizeUserRole(role);

    if (!isPasswordAcceptable(password)) {
      return sendError(
        res,
        "Password must be at least 8 characters with mixed character types (not weak).",
        400,
        "WEAK_PASSWORD"
      );
    }

    if (targetRole !== "TenantAdmin" && targetRole !== "Auditor") {
      return sendError(
        res,
        "Only Tenant Admin and Assessor accounts can be created here.",
        400,
        "INVALID_ROLE"
      );
    }

    if (actorRole === "TenantAdmin" && targetRole !== "Auditor") {
      return sendError(
        res,
        "Tenant Admins can only create Assessor accounts.",
        403,
        "HIERARCHY_VIOLATION"
      );
    }

    const inviteTenantId =
      bodyTenantId && Types.ObjectId.isValid(bodyTenantId)
        ? bodyTenantId
        : actorRole === "TenantAdmin" && req.user?.tenantId
          ? req.user.tenantId
          : undefined;

    if (actorRole === "SuperAdmin" && targetRole === "TenantAdmin" && !inviteTenantId) {
      return sendError(
        res,
        "Tenant ID (tenantId) is required when creating a Tenant Admin.",
        400,
        "TENANT_ID_REQUIRED"
      );
    }

    let targetCompanyId = companyId;
    if (actorRole === "TenantAdmin" && req.user?.companyId) {
      targetCompanyId = req.user.companyId;
    }

    const cleanEmail = email.toLowerCase().trim();
    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return sendError(
        res,
        "An account with this email address already exists",
        409,
        "USER_EXISTS"
      );
    }

    try {
      await assertCompanyAllowsUserAssignment(targetCompanyId);
    } catch (policyErr: unknown) {
      const e = policyErr as Error & { statusCode?: number; code?: string };
      return sendError(res, e.message, e.statusCode || 403, e.code || "ORGANIZATION_SUSPENDED");
    }

    const saltRounds = parseInt(process.env.BCRYPT_SALT_ROUNDS || "12", 10);
    const passwordHash = await bcrypt.hash(password, saltRounds);
    const storedRole = targetRole === "Auditor" ? "Auditor" : "TenantAdmin";

    const user = await User.create({
      email: cleanEmail,
      name,
      role: storedRole,
      passwordHash,
      companyId: targetCompanyId || undefined,
      tenantId:
        inviteTenantId && Types.ObjectId.isValid(inviteTenantId)
          ? new Types.ObjectId(inviteTenantId)
          : undefined,
      status: "Active",
      invitedBy: actorId,
    });

    if (
      (targetRole === "TenantAdmin" || targetRole === "Auditor") &&
      (user.tenantId || inviteTenantId)
    ) {
      const tid = user.tenantId || new Types.ObjectId(inviteTenantId);
      await TenantMembership.findOneAndUpdate(
        { tenantId: tid, userId: user._id },
        {
          $set: {
            role: targetRole === "TenantAdmin" ? "TenantAdmin" : "Auditor",
            status: "Active",
            acceptedAt: new Date(),
          },
        },
        { upsert: true }
      );
    }

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "USER_CREATED_BY_ADMIN",
      entity: "User",
      entityId: user._id.toString(),
      after: { email: user.email, role: user.role, companyId: user.companyId },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(
      res,
      {
        message: "User created successfully",
        user: {
          id: user._id,
          userId: user._id,
          email: user.email,
          name: user.name,
          role: user.role,
          companyId: user.companyId,
        },
      },
      201
    );
  } catch (err) {
    next(err);
  }
}

/**
 * Accept invitation and configure account password (Public endpoint)
 */
export async function acceptInvite(req: Request, res: Response, next: NextFunction) {
  try {
    const { token, password } = req.body;

    const hashedToken = crypto.createHash("sha256").update(token).digest("hex");

    const membership = await TenantMembership.findOne({
      invitationToken: hashedToken,
      invitationExpires: { $gt: new Date() },
    });

    let user = membership
      ? await User.findById(membership.userId)
      : await User.findOne({
          invitationToken: hashedToken,
          invitationExpires: { $gt: new Date() },
        });

    if (!user) {
      return sendError(
        res,
        "Invitation token is invalid or has expired",
        400,
        "INVALID_OR_EXPIRED_INVITATION"
      );
    }

    const saltRounds = parseInt(process.env.BCRYPT_SALT_ROUNDS || "12", 10);
    user.passwordHash = await bcrypt.hash(password, saltRounds);
    user.role = normalizeUserRole(user.role);
    user.invitationToken = undefined;
    user.invitationExpires = undefined;
    user.status = "Active";
    if (membership && !user.tenantId) {
      user.tenantId = membership.tenantId;
    }
    await user.save();

    const activeTenantId = membership?.tenantId || user.tenantId;

    if (membership) {
      membership.status = "Active";
      membership.acceptedAt = new Date();
      membership.invitationToken = undefined;
      membership.invitationExpires = undefined;
      await membership.save();
    } else if (activeTenantId && user.role !== "SuperAdmin") {
      await TenantMembership.findOneAndUpdate(
        { tenantId: activeTenantId, userId: user._id },
        {
          $set: {
            role: user.role,
            status: "Active",
            acceptedAt: new Date(),
          },
        },
        { upsert: true }
      );
    }

    if (user.role === "TenantAdmin" && activeTenantId) {
      const tenant = await Tenant.findById(activeTenantId);
      if (tenant && tenant.status === "Pending") {
        tenant.status = "Active";
        await tenant.save();
      }
    }

    await AuditLog.create({
      tenantId: activeTenantId,
      actorId: user._id,
      actorEmail: user.email,
      action: "USER_INVITATION_ACCEPTED",
      entity: "User",
      entityId: user._id.toString(),
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    const { tenantId, tenantIds } = await resolveUserTenantClaims(
      user._id.toString(),
      user.tenantId
    );
    const canonicalRole = normalizeUserRole(user.role);

    const secret = process.env.JWT_SECRET || "default_jwt_secret_dev";
    const expiresIn = process.env.JWT_EXPIRES_IN || "7d";

    const authToken = jwt.sign(
      {
        userId: user._id.toString(),
        email: user.email,
        role: canonicalRole,
        tenantId,
        tenantIds,
        companyId: user.companyId?.toString(),
        scope: "authenticated",
      },
      secret,
      { expiresIn: expiresIn as jwt.SignOptions["expiresIn"] }
    );

    return sendSuccess(res, {
      message: "Invitation accepted successfully. Your account is now active.",
      token: authToken,
      user: {
        userId: user._id,
        email: user.email,
        name: user.name,
        role: canonicalRole,
        tenantId: tenantId || null,
        tenantIds,
        companyId: user.companyId || null,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Toggle user active/deactivated status (SuperAdmin or Admin)
 * SuperAdmins can toggle any Admin or user.
 * Org Admins can only toggle Assessors/users within their own organization.
 */
export async function updateUserStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const actorId = req.user?.userId;
    const actorRole = req.user?.role;
    const actorEmail = req.user?.email || "unknown";

    // Safety Guard: Prevent user from deactivating own account
    if (actorId === id && status === "Deactivated") {
      return sendError(
        res,
        "You cannot deactivate your own account.",
        400,
        "SELF_DEACTIVATION_PROHIBITED"
      );
    }

    const user = await User.findById(id);
    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    // Role-based boundary enforcement
    if (actorRole === "Admin") {
      // Organization Admin cannot touch SuperAdmin or other Admins
      if (user.role === "SuperAdmin" || user.role === "Admin") {
        return sendError(
          res,
          "Organization Admins cannot modify Admin or SuperAdmin accounts.",
          403,
          "FORBIDDEN"
        );
      }
      // Must be within own organization
      if (!user.companyId || user.companyId.toString() !== req.user?.companyId) {
        return sendError(
          res,
          "Access denied. You cannot modify users outside your organization.",
          403,
          "CROSS_COMPANY_ACCESS_DENIED"
        );
      }
    } else if (actorRole === "SuperAdmin" && user.role === "SuperAdmin" && status === "Deactivated") {
      // Prevent deactivating sole active SuperAdmin
      const superAdminCount = await User.countDocuments({ role: "SuperAdmin", status: "Active" });
      if (superAdminCount <= 1) {
        return sendError(
          res,
          "Cannot deactivate the sole active Super Administrator of the platform.",
          400,
          "SOLE_SUPER_ADMIN_ACTION_PROHIBITED"
        );
      }
    }

    const previousStatus = user.status;
    user.status = status;
    await user.save();

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "USER_STATUS_UPDATED",
      entity: "User",
      entityId: user._id.toString(),
      before: { status: previousStatus },
      after: { status: user.status },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    await NotificationService.onUserStatusChanged(user, previousStatus, {
      id: actorId || "",
      email: actorEmail,
    });

    return sendSuccess(res, {
      message: `User status updated to '${status}'`,
      user: {
        id: user._id,
        email: user.email,
        status: user.status,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Reassign user role (SuperAdmin only)
 * Only SuperAdmins have authority to elevate or demote roles.
 */
export async function updateUserRole(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const { role } = req.body;
    const actorId = req.user?.userId;
    const actorRole = req.user?.role;
    const actorEmail = req.user?.email || "unknown";

    if (actorRole !== "SuperAdmin") {
      return sendError(
        res,
        "Only Super Administrators can reassign user roles.",
        403,
        "SUPER_ADMIN_REQUIRED"
      );
    }

    const user = await User.findById(id);
    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    // Never promote anyone to SuperAdmin — sole account is seed-only
    if (role === "SuperAdmin") {
      return sendError(
        res,
        "Only one Super Admin exists on the platform. Users cannot be promoted to Super Admin.",
        403,
        "SUPER_ADMIN_PROMOTION_DENIED"
      );
    }

    // Safety Guard: Prevent demoting the SuperAdmin account
    if (user.role === "SuperAdmin") {
      return sendError(
        res,
        "The sole Super Administrator account cannot be demoted.",
        400,
        "SOLE_SUPER_ADMIN_DEMOTION_PROHIBITED"
      );
    }

    const previousRole = user.role;
    const normalizedAssign = normalizeUserRole(role);
    if (normalizedAssign === "Auditor") {
      user.role = "Auditor";
    } else if (normalizedAssign === "TenantAdmin") {
      user.role = "TenantAdmin";
    } else {
      return sendError(
        res,
        "Role must be Tenant Admin or Assessor.",
        400,
        "INVALID_ROLE"
      );
    }

    await user.save();

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "USER_ROLE_UPDATED",
      entity: "User",
      entityId: user._id.toString(),
      before: { role: previousRole },
      after: { role: user.role },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(res, {
      message: `User role updated to '${role}'`,
      user: {
        id: user._id,
        email: user.email,
        role: user.role,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Admin-initiated password reset token generation (SuperAdmin or Admin)
 * SuperAdmin can reset for anyone.
 * Org Admin can only reset for users in their own organization.
 */
export async function adminResetPassword(
  req: Request,
  res: Response,
  next: NextFunction
) {
  try {
    const { id } = req.params;
    const actorId = req.user?.userId;
    const actorRole = req.user?.role;
    const actorEmail = req.user?.email || "admin";

    const user = await User.findById(id);
    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    // Org Admin boundary check
    if (actorRole === "Admin") {
      if (user.role === "SuperAdmin" || user.role === "Admin") {
        return sendError(
          res,
          "Organization Admins cannot reset password for Admin or SuperAdmin accounts.",
          403,
          "FORBIDDEN"
        );
      }
      if (!user.companyId || user.companyId.toString() !== req.user?.companyId) {
        return sendError(
          res,
          "Access denied. You cannot reset password for users outside your organization.",
          403,
          "CROSS_COMPANY_ACCESS_DENIED"
        );
      }
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    user.resetPasswordToken = hashedToken;
    user.resetPasswordExpires = expires;
    await user.save();

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "ADMIN_PASSWORD_RESET_INITIATED",
      entity: "User",
      entityId: user._id.toString(),
      after: {
        targetUserEmail: user.email,
        expiresAt: expires,
      },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    const resetUrl = `${emailService.getAppBaseUrl()}/reset-password?token=${rawToken}`;
    const mailResult = await emailService.sendPasswordReset({
      recipientEmail: user.email,
      resetUrl,
      expiresInMinutes: 24 * 60,
    });

    return sendSuccess(res, {
      message: mailResult.success
        ? `Password reset email sent to '${user.email}'.`
        : `Password reset token generated for '${user.email}', but email delivery failed — share the reset link manually.`,
      emailSent: Boolean(mailResult.success && !mailResult.mocked),
      resetToken: rawToken,
      resetUrl,
      expiresAt: expires,
      user: {
        id: user._id,
        email: user.email,
        name: user.name,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Admin update of user profile details (SuperAdmin or Admin)
 */
export async function adminUpdateUser(
  req: Request,
  res: Response,
  next: NextFunction
) {
  try {
    const { id } = req.params;
    const actorId = req.user?.userId;
    const actorRole = req.user?.role;
    const actorEmail = req.user?.email || "admin";
    const { name, phone, companyId, role, status } = req.body;

    const user = await User.findById(id);
    if (!user) {
      return sendError(res, "User not found", 404, "USER_NOT_FOUND");
    }

    // Role-based isolation
    if (actorRole === "Admin") {
      if (user.role === "SuperAdmin" || user.role === "Admin") {
        return sendError(
          res,
          "Organization Admins cannot modify Admin or SuperAdmin accounts.",
          403,
          "FORBIDDEN"
        );
      }
      if (!user.companyId || user.companyId.toString() !== req.user?.companyId) {
        return sendError(
          res,
          "Access denied. You cannot modify users outside your organization.",
          403,
          "CROSS_COMPANY_ACCESS_DENIED"
        );
      }
      // Org Admins cannot alter roles or company associations
      if (role !== undefined || companyId !== undefined) {
        return sendError(
          res,
          "Organization Admins cannot reassign roles or company associations.",
          403,
          "PRIVILEGE_ESCALATION_DENIED"
        );
      }
    } else if (actorRole === "SuperAdmin") {
      // Never promote anyone to SuperAdmin
      if (role === "SuperAdmin" && user.role !== "SuperAdmin") {
        return sendError(
          res,
          "Only one Super Admin exists on the platform. Users cannot be promoted to Super Admin.",
          403,
          "SUPER_ADMIN_PROMOTION_DENIED"
        );
      }

      // Protection: Prevent demoting or deactivating the sole SuperAdmin
      if (user.role === "SuperAdmin") {
        if (role && role !== "SuperAdmin") {
          return sendError(
            res,
            "The sole Super Administrator account cannot be demoted.",
            400,
            "SOLE_SUPER_ADMIN_DEMOTION_PROHIBITED"
          );
        }
        if (actorId === id && status && status !== "Active") {
          return sendError(
            res,
            "Cannot deactivate the sole active Super Administrator of the platform.",
            400,
            "SOLE_SUPER_ADMIN_ACTION_PROHIBITED"
          );
        }
      }
    }

    const before = {
      name: user.name,
      phone: user.phone,
      companyId: user.companyId,
      role: user.role,
      status: user.status,
    };

    if (name !== undefined) user.name = name;
    if (phone !== undefined) user.phone = phone;
    if (actorRole === "SuperAdmin" && companyId !== undefined) {
      try {
        await assertCompanyAllowsUserAssignment(companyId);
      } catch (policyErr: unknown) {
        const e = policyErr as Error & { statusCode?: number; code?: string };
        return sendError(res, e.message, e.statusCode || 403, e.code || "ORGANIZATION_SUSPENDED");
      }
      user.companyId = companyId;
    }
    if (actorRole === "SuperAdmin" && role !== undefined && role !== "SuperAdmin") {
      const normalized = normalizeUserRole(role);
      if (normalized === "Auditor") {
        user.role = "Auditor";
      } else if (normalized === "TenantAdmin") {
        user.role = "TenantAdmin";
      } else {
        return sendError(
          res,
          "Role must be Tenant Admin or Assessor.",
          400,
          "INVALID_ROLE"
        );
      }
    }
    if (status !== undefined) user.status = status;

    await user.save();

    await AuditLog.create({
      actorId,
      actorEmail,
      action: "USER_UPDATED_BY_ADMIN",
      entity: "User",
      entityId: user._id.toString(),
      before,
      after: {
        name: user.name,
        phone: user.phone,
        companyId: user.companyId,
        role: user.role,
        status: user.status,
      },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(res, {
      message: `User '${user.email}' updated successfully.`,
      user: {
        id: user._id,
        email: user.email,
        name: user.name,
        phone: user.phone,
        role: user.role,
        status: user.status,
        companyId: user.companyId,
      },
    });
  } catch (err) {
    next(err);
  }
}
