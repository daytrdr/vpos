import { Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { GmailConfiguratorRpc } from "./gmail-configurator-types";

export default {
  initial: {},
  isReady: () => true,
  resourceUrl: () => "https://gmail.googleapis.com/gmail/v1/users/me/drafts",
  render() {
    return <Section>
      <Field label="Drafts only" description="Google’s compose permission includes sending. This connection can only create plain-text drafts and check their status. You decide what to send in Gmail.">
        <span>Each draft needs your approval before it is saved.</span>
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<GmailConfiguratorRpc, Record<string, never>>;
