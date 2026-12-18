/**
 * Hooks between the lithophane editor and the rest of the app (frame, light
 * panel). The editor calls these; the app shell fills them in.
 */
export const lithoBridge: {
  /** Frame / stack / light panel settings to store in the project file. */
  getLightbox: (() => unknown) | null
  /** Restore those settings when a project is opened (undefined = old project). */
  setLightbox: ((value: unknown) => void) | null
  /** Frame, backer and laser files to add to the download zip. */
  extraExportFiles: (() => Promise<Record<string, Blob>>) | null
  /** The lithophane's size, shape or picture may have changed. */
  onChange: (() => void) | null
} = {
  getLightbox: null,
  setLightbox: null,
  extraExportFiles: null,
  onChange: null,
}
