/** Clears the storage once the last test's drafts are saved: a save that still waits would put
 *  that test's text into the next one. */
export function clearStorage() {
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
}
