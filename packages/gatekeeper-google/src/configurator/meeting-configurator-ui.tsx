import { Autocomplete, Field, h, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CalendarConfiguratorRpc } from "./calendar-configurator-types";

type Values = { calendarId?: string | null; materials?: string };

export default {
  initial: { materials: "off" },
  isReady({ values }) {
    return !!values.calendarId && values.calendarId.toLowerCase() !== "primary";
  },
  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    const url = new URL(resourceUrl);
    const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    const access = id && id.toLowerCase() !== "primary"
      ? await ui.getCalendarAccess(id).catch(() => "none") : "none";
    // A suggested URL cannot opt anyone into sharing attachment links.
    return { calendarId: access === "none" ? undefined : id, materials: "off" };
  },
  resourceUrl({ values }) {
    return `https://calendar.google.com/agenda/${encodeURIComponent(values.calendarId ?? "")}/` +
      (values.materials === "links" ? "?materials=links" : "");
  },
  render({ values, setValues, ui }) {
    return <Section>
      <Field label="Google Calendar" description="Only the next confirmed meeting in the next 24 hours. Private events are excluded.">
        <Autocomplete name="calendarId" value={values.calendarId} placeholder="Choose a calendar"
          loadOptions={query => ui.listCalendars(query)} onChange={calendarId => setValues({calendarId})} />
      </Field>
      <Field label="Meeting materials" description="No document contents will be read.">
        <RadioCards value={values.materials ?? "off"} options={[
          {value: "off", title: "Agenda only", description: "Leave out file attachments."},
          {value: "links", title: "Include attached Google file links", description: "Show file titles and links from the event."},
        ]} onChange={materials => setValues({materials})} />
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<CalendarConfiguratorRpc, Values>;
