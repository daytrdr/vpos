import { createObservabilityContext } from "@gadgets/observability/observability-context";

/** Observability fields emitted by the Clerk gatekeeper. */
export type ClerkObservabilityFields = {
  vendorId: string;
  /** How a sign-in ended, once Clerk had said who the user is. */
  outcome?: "ok" | "no_verified_email";
};

/** Ambient observability fields for one Clerk gatekeeper operation. */
export const obsContext = createObservabilityContext<ClerkObservabilityFields>();
