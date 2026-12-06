import { storage } from "@/lib/storage";
import { beginApiRequest, endApiRequest } from "@/lib/apiLoadingStore";
import { ApiResponse } from "@/types/api.types";

/**
 * NEXT_PUBLIC_API_URL may be the origin (https://api.graiceaudit.ai) or already include /api/v1.
 * Paths passed to apiRequest stay relative (/auth/login). /api/v1 is added once.
 */
export function resolveApiBase(): string {
  const raw = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:5090").trim().replace(/\/$/, "");
  return raw.endsWith("/api/v1") ? raw : `${raw}/api/v1`;
}

export function apiUrl(endpoint: string): string {
  let path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  if (path === "/api/v1") path = "/";
  if (path.startsWith("/api/v1/")) path = path.slice("/api/v1".length);
  return `${resolveApiBase()}${path}`;
}

/** Default client timeout — login / cold API hosts may exceed 30s. */
const REQUEST_TIMEOUT_MS =
  Number(process.env.NEXT_PUBLIC_API_TIMEOUT_MS) > 0
    ? Number(process.env.NEXT_PUBLIC_API_TIMEOUT_MS)
    : 60_000;

interface RequestOptions extends RequestInit {
  params?: Record<string, string | number | boolean | undefined>;
  /** Override default timeout for slow endpoints (e.g. auth). */
  timeoutMs?: number;
}

export async function apiRequest<T = any>(
  endpoint: string,
  options: RequestOptions = {}
): Promise<ApiResponse<T>> {
  beginApiRequest();
  const { params, headers, body: rawBody, timeoutMs, ...customConfig } = options;
  const effectiveTimeoutMs = timeoutMs ?? REQUEST_TIMEOUT_MS;

  let url = apiUrl(endpoint);
  if (params) {
    const searchParams = new URLSearchParams();
    Object.entries(params).forEach(([key, val]) => {
      if (val !== undefined && val !== null && val !== "") {
        searchParams.append(key, String(val));
      }
    });
    const queryString = searchParams.toString();
    if (queryString) {
      url += `?${queryString}`;
    }
  }

  const token = storage.getToken();
  const isFormData =
    typeof FormData !== "undefined" && rawBody instanceof FormData;

  const defaultHeaders: Record<string, string> = {
    Accept: "application/json",
  };
  if (!isFormData) {
    defaultHeaders["Content-Type"] = "application/json";
  }

  if (token) {
    defaultHeaders["Authorization"] = `Bearer ${token}`;
  }

  if (typeof window !== "undefined") {
    const activeTenant = localStorage.getItem("graice_active_tenant_id");
    if (activeTenant) {
      defaultHeaders["x-tenant-id"] = activeTenant;
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

  try {
    const response = await fetch(url, {
      ...customConfig,
      signal: controller.signal,
      body: isFormData
        ? rawBody
        : rawBody !== undefined && rawBody !== null
          ? typeof rawBody === "string"
            ? rawBody
            : JSON.stringify(rawBody)
          : undefined,
      headers: {
        ...defaultHeaders,
        ...headers,
      },
    });

    if (response.status === 401 && typeof window !== "undefined") {
      const currentPath = window.location.pathname;
      if (
        !currentPath.startsWith("/login") &&
        !currentPath.startsWith("/accept-invite") &&
        !currentPath.startsWith("/mfa-enroll") &&
        !currentPath.startsWith("/forgot-password") &&
        !currentPath.startsWith("/reset-password")
      ) {
        storage.clear();
      }
    }

    let data: any;
    const contentType = response.headers.get("content-type");
    if (contentType && contentType.includes("application/json")) {
      data = await response.json();
    } else {
      data = await response.text();
    }

    if (!response.ok) {
      let errorMessage =
        data?.error?.message ||
        data?.message ||
        (typeof data?.error === "string" ? data.error : null) ||
        `HTTP error ${response.status}`;

      if (data?.error?.details) {
        if (Array.isArray(data.error.details)) {
          const issues = data.error.details
            .map((d: any) => d.message || (d.path ? `${d.path.join(".")}: invalid` : null))
            .filter(Boolean)
            .join(". ");
          if (issues) {
            errorMessage = `${errorMessage}: ${issues}`;
          }
        } else if (typeof data.error.details === "string") {
          errorMessage = `${errorMessage}: ${data.error.details}`;
        }
      }

      const error = new Error(errorMessage) as any;
      error.status = response.status;
      error.data = data;
      throw error;
    }

    return data as ApiResponse<T>;
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(
        `Request timed out after ${Math.round(effectiveTimeoutMs / 1000)}s. Check your connection or try again.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    endApiRequest();
  }
}

export const apiClient = {
  get: <T = any>(endpoint: string, options?: RequestOptions) =>
    apiRequest<T>(endpoint, { ...options, method: "GET" }),
  post: <T = any>(endpoint: string, body?: any, options?: RequestOptions) =>
    apiRequest<T>(endpoint, {
      ...options,
      method: "POST",
      body,
    }),
  put: <T = any>(endpoint: string, body?: any, options?: RequestOptions) =>
    apiRequest<T>(endpoint, {
      ...options,
      method: "PUT",
      body,
    }),
  patch: <T = any>(endpoint: string, body?: any, options?: RequestOptions) =>
    apiRequest<T>(endpoint, {
      ...options,
      method: "PATCH",
      body,
    }),
  delete: <T = any>(endpoint: string, options?: RequestOptions) =>
    apiRequest<T>(endpoint, { ...options, method: "DELETE" }),
};
