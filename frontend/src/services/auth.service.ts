import { apiClient } from "./apiClient";

/** Auth endpoints may wait on cold backends, MFA, and audit writes. */
const AUTH_REQUEST_TIMEOUT_MS = 60_000;
import {
  LoginResponse,
  MfaVerifyResponse,
  SetupMfaResponse,
  User,
} from "@/types/auth.types";

export const authService = {
  login: (credentials: { email: string; password: string; mfaToken?: string }) =>
    apiClient.post<LoginResponse>("/auth/login", credentials, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  verifyMfa: (payload: { token: string }) =>
    apiClient.post<MfaVerifyResponse>("/auth/mfa/verify", payload, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  setupMfa: () =>
    apiClient.post<SetupMfaResponse>("/auth/mfa/generate", undefined, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  disableMfa: (payload: { password: string; token: string }) =>
    apiClient.post<{ message: string }>("/auth/mfa/disable", payload, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  forgotPassword: (email: string) =>
    apiClient.post<{ message: string }>("/auth/forgot-password", { email }, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  resetPassword: (payload: { token: string; newPassword: string }) =>
    apiClient.post<{ message: string }>("/auth/reset-password", payload, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  changePassword: (payload: { currentPassword: string; newPassword: string }) =>
    apiClient.post<{ message: string }>("/auth/change-password", payload, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  oauthGoogle: (payload: { idToken: string; mock?: boolean; email?: string; name?: string }) =>
    apiClient.post<{ token: string; user: User }>("/auth/oauth/google", payload, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),

  oauthMicrosoft: (payload: { idToken: string; mock?: boolean; email?: string; name?: string }) =>
    apiClient.post<{ token: string; user: User }>("/auth/oauth/microsoft", payload, {
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
    }),
};
