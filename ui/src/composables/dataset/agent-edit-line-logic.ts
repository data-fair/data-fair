/**
 * Pure logic for the line-editing tools, kept apart so the node unit runner
 * can test them without a component.
 */

/** Columns a person can type into: not the calculated system ones. */
export function fillableColumns (schema: Array<Record<string, any>> | undefined): Array<Record<string, any>> {
  return (schema ?? []).filter(f => f && !f['x-calculated'] && typeof f.key === 'string' && !f.key.startsWith('_'))
}

/**
 * The line schema the UI's forms render: the API declares read-only, as x-calculated, the platform fields
 * a read line holds beside its columns (_id, _updatedAt, extension objects), so that the agents' line forms
 * keep them unchanged. The UI's forms neither show them nor keep them in the line they submit.
 */
export function withoutPlatformFields<T extends { properties?: Record<string, any> }> (jsonSchema: T): T {
  if (!jsonSchema.properties) return jsonSchema
  return { ...jsonSchema, properties: Object.fromEntries(Object.entries(jsonSchema.properties).filter(([, prop]) => !prop?.['x-calculated'])) }
}

/**
 * Why the add-line dialog should stay closed, or undefined when it may open.
 *
 * The dialog cannot create columns. Opening it on a dataset that has none and
 * answering "you can now fill in the form fields" sent a judged run's assistant
 * into two delegated round trips on an empty form and then a manual six-column
 * procedure the person had never asked for. Refusing here, with the real
 * prerequisite named, is what keeps that path closed.
 */
export function addLineDialogPrecondition (schema: Array<Record<string, any>> | undefined): string | undefined {
  if (fillableColumns(schema).length) return undefined
  return 'Nothing to fill yet: this dataset has no columns, so the add-line dialog stays closed. ' +
    'Declare its columns first with add_columns, on the dataset page under Structure > Schéma.'
}

/**
 * A tool the line dialogs' form registers (json-layout WebMCP, prefix `editLine_`), with the rest of its
 * tools and its `edit-line-form` skill.
 */
export const LINE_FORM_TOOL = 'editLine_describeState'

/** Whether a tool list, as navigator.modelContext.listTools() returns it, holds the line form's tools. */
export function hasLineFormTools (tools: unknown): boolean {
  return Array.isArray(tools) && tools.some(t => t?.name === LINE_FORM_TOOL)
}

/**
 * What the line dialog openers report, once they have waited for the form's
 * tools to register.
 *
 * The chat makes a tool registered while a host tool runs usable on its very next
 * step, so a ready form needs no wait. Asking for one anyway stalled a real
 * session: the dialog's opening event reached the chat before the opener's
 * result, was delivered inside it, and left the declared wait nothing to resolve
 * on. Not ready is the bounded wait running out (a slow schema fetch); calling
 * the opener again re-checks without reopening anything.
 */
export function lineDialogOpenedResult (mode: 'add' | 'edit', formReady: boolean, line?: string): string {
  const dialog = (mode === 'add' ? 'Add line dialog' : 'Edit line dialog') + (line ? ` (on the line ${line})` : '')
  if (!formReady) {
    const retry = mode === 'add' ? 'open_add_line_dialog' : 'open_edit_line_dialog with the same lineId'
    return `${dialog} opened, but its form is still loading, so its editLine_ tools are not available yet. Call ${retry} again to check.`
  }
  return `${dialog} opened and its form is ready: ${mode === 'add' ? 'fill' : 'modify'} it now with the editLine_ form tools, following the edit-line-form skill. ` +
    'When the form is ready, declare wait_for_user_action, its message telling the user to press Enregistrer: the save reports itself, so you learn of it without asking them to say so.'
}

/**
 * The line an edit dialog opened, by its fillable values, for the opener's result.
 *
 * A judged run opened the edit dialog on the line it had just created — the one
 * _id in its context — rather than the one it meant to correct, and the result
 * said nothing about which line was open. Naming it makes a wrong _id visible
 * before anything is written into the form.
 */
export function describeLine (schema: Array<Record<string, any>> | undefined, line: Record<string, any>): string {
  return fillableColumns(schema)
    .filter(f => line[f.key] !== null && line[f.key] !== undefined && line[f.key] !== '')
    .map(f => {
      const value = String(line[f.key])
      return `${f.key}: ${value.length > 60 ? value.slice(0, 60) + '…' : value}`
    })
    .join(', ')
}
