"use client";

import React from "react";
import Link from "next/link";
import { ShieldAlert } from "lucide-react";
import { useAuth } from "@/context/AuthContext";

/** Super Admin stays out of assessment content. Tenant admins can start and run Light and Full sessions in their tenant. */
export function useCanViewConfidentialAssessment(): boolean {
  const { isSuperAdmin, loading } = useAuth();
  if (loading) return false;
  return !isSuperAdmin;
}

export function AssessmentConfidentialGate({ children }: { children: React.ReactNode }) {
  const { isSuperAdmin, loading } = useAuth();

  if (loading) {
    return (
      <div className="max-w-lg mx-auto p-8 text-center text-sm text-slate-500">Loading…</div>
    );
  }

  if (isSuperAdmin) {
    return (
      <div className="max-w-xl mx-auto p-8 bg-white rounded-2xl border border-amber-200 text-center space-y-4">
        <ShieldAlert className="h-10 w-10 text-amber-600 mx-auto" />
        <h1 className="text-lg font-bold text-slate-900">Access restricted</h1>
        <p className="text-sm text-slate-600 leading-relaxed">
          Super Admin sees tenant metadata only and cannot open assessment answers, scores,
          findings, or audit reports.
        </p>
        <Link href="/admin/tenants" className="inline-block text-sm font-semibold text-blue-700 hover:underline">
          Back to tenants
        </Link>
      </div>
    );
  }

  return <div className="h-full min-h-0 flex flex-col">{children}</div>;
}
