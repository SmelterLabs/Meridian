// @ts-check
/** A project is left out of the lists, and sends no notification, only when the registry says so.
 *  @param {{ hidden?: unknown, retired?: unknown }} project */
export function isListedProject(project) {
  return project.hidden !== true && project.retired !== true;
}
