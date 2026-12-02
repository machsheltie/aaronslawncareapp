// Customers are archived, never deleted: their invoices, jobs and photos are financial
// history. Archiving hides them from the customer list, pauses their recurring schedules and
// cancels visits that have not happened yet (the server does that part in one step when
// archived_at is set). These strings and values are kept here so the dialog text and what
// really happens are defined, and tested, in one place.

/** The text of the confirm dialog shown before archiving. It states exactly what the server does. */
export function archiveConfirmText(name: string): string {
  return (
    `Archive "${name}"?\n\n` +
    `They will be hidden from your customer list, their recurring schedules will be paused, and their upcoming scheduled visits will be cancelled.\n\n` +
    `Their invoices, past jobs and photos are kept. You can unarchive them any time from "Show archived", ` +
    `but paused schedules and cancelled visits are not restored automatically.`
  )
}

/** The text of the confirm dialog shown before unarchiving. */
export function unarchiveConfirmText(name: string): string {
  return (
    `Unarchive "${name}"?\n\n` +
    `They will appear in your customer list again. Their schedules stay paused and their cancelled visits stay cancelled; ` +
    `turn schedules back on from the Schedules page if you want them to start again.`
  )
}

/** Column values that archive a customer. */
export function archiveValues(now: Date = new Date()) {
  return { archived_at: now.toISOString(), is_active: false }
}

/** Column values that bring an archived customer back (deleted_at covers customers the old Delete button hid). */
export function unarchiveValues() {
  return { archived_at: null, deleted_at: null, is_active: true }
}
