export const RISK_LEVELS = ['Very High', 'High', 'Moderate', 'Low'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** null means not known. doNotContact is read by parseDoNotContact. */
export interface ContactPrefs {
  phone: boolean | null;
  sms: boolean | null;
  doNotContact: boolean | null;
}

/** One member row from one export, after validation and field mapping. */
export interface MemberVersion {
  schemaVersion: '1' | '2';
  sourceUpdatedAt: Date | null; // v2 only
  exportedAt: Date | null; // v2 only
  mbrId: string;
  snapshotDate: string; // YYYY-MM-DD
  contentHash: string; // lowercase hex
  firstName: string | null;
  lastName: string | null;
  sex: string | null;
  birthYear: number | null;
  preferredLanguage: string | null;
  phone: string | null;
  careManager: string | null;
  riskLevel: RiskLevel;
  openGaps: string[];
  lastContactAt: Date | null;
  lastContactOutcome: string | null;
  contactPrefs: ContactPrefs;
}

export interface Claim {
  code: string;
  serviceDate: string; // YYYY-MM-DD
  note: string;
}

/** What one version of a member says about never contacting them. */
export interface Suppression {
  doNotContact: boolean;
  deceased: boolean;
}
