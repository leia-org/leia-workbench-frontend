// What the data usage consent of a session allows the student views to record.

/** Added by the platform below the instructor's consent message whenever the
 *  activity records interaction events. Fixed: instructors cannot edit it. */
export const SESSION_EVENTS_CONSENT_NOTICE =
  "This activity also records, only if you consent, when you copy, cut or paste and where (chat, notes, code editor), with the length and number of lines but never the text itself, and when you leave the page and for how long. Code editor test runs are kept like your messages.";

export type DataUsageConsentStatus = "pending" | "accepted" | "declined" | "not_required";

/** The part of a student session the consent rules read. */
export interface DataUsageSessionLike {
  isTest?: boolean | null;
  finishedAt?: string | null;
  dataUsage?: {
    config?: { dataUsageConsentRequired?: boolean | null } | null;
    consentStatus?: DataUsageConsentStatus | string | null;
  } | null;
}

export interface DataUsageObservation {
  /** The activity asks for consent and the student has not answered yet:
   *  nothing is recorded until they do. */
  pending: boolean;
  /** The clipboard and the page presence may be watched: the activity asks
   *  for consent and the student accepted. Test runs are sent either way. */
  observe: boolean;
}

export function dataUsageObservation(session: DataUsageSessionLike | null | undefined): DataUsageObservation {
  const required = session?.dataUsage?.config?.dataUsageConsentRequired === true;
  const status = session?.dataUsage?.consentStatus;
  const isTest = session?.isTest === true;
  const pending =
    required &&
    status !== "accepted" &&
    status !== "declined" &&
    status !== "not_required" &&
    !session?.finishedAt &&
    !isTest;
  return { pending, observe: required && status === "accepted" && !isTest };
}
