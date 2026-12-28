/**
 * @file sessionCompare.ts
 * @description URL contract of the Compare page, shared by the page itself and by
 * the Sessions table that links to it: `/compare?ids=a,b` with two to four ids.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

/** Most sessions compared at once; keeps the columns readable and the request fan-out small. */
export const MAX_COMPARED_SESSIONS = 4;

/** Decode one id; text that is not valid percent-encoding is already a plain id. */
function decodeId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/**
 * Read the compared ids from the `ids` query parameter.
 *
 * @param value - Raw parameter value, or null when absent.
 * @returns Distinct, non-empty ids in URL order, capped at {@link MAX_COMPARED_SESSIONS}.
 */
export function parseCompareIds(value: string | null): string[] {
  const ids = (value ?? "").split(",").map((id) => decodeId(id.trim()));
  return [...new Set(ids.filter(Boolean))].slice(0, MAX_COMPARED_SESSIONS);
}

/**
 * Build the `ids` query value. Session ids are arbitrary strings, so each one is encoded before
 * joining: a comma inside an id must not read as a separator.
 *
 * @param ids - Session ids in column order.
 * @returns Value that {@link parseCompareIds} reads back to the same ids.
 */
export function formatCompareIds(ids: string[]): string {
  return ids.map(encodeURIComponent).join(",");
}

/**
 * Build the in-app link that compares the given sessions.
 *
 * @param ids - Session ids, first one being the baseline.
 * @returns Router path including the `ids` query.
 */
export function comparePath(ids: string[]): string {
  return `/compare?${new URLSearchParams({ ids: formatCompareIds(ids) }).toString()}`;
}
