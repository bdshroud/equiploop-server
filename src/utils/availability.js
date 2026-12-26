export const BLOCKING_BOOKING_STATUSES = ["Confirmed", "Active"];

const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalizes a date string (YYYY-MM-DD or full ISO string) to YYYY-MM-DD.
 * Returns null if the input is empty or invalid.
 */
export function normalizeDateString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (ISO_DATE_ONLY_REGEX.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString().split("T")[0];
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().split("T")[0];
}

/**
 * Validates that both startDate and endDate are valid dates and start <= end.
 */
export function isValidDateRange(startDate, endDate) {
  const start = normalizeDateString(startDate);
  const end = normalizeDateString(endDate);
  if (!start || !end) return false;
  return start <= end;
}

/**
 * Builds the MongoDB date-range overlap filter used across booking creation
 * and equipment availability checks.
 */
export function buildDateOverlapQuery(startDate, endDate) {
  const start = normalizeDateString(startDate) ?? startDate;
  const end = normalizeDateString(endDate) ?? endDate;

  return {
    status: { $in: BLOCKING_BOOKING_STATUSES },
    $or: [{ startDate: { $lte: end }, endDate: { $gte: start } }],
  };
}

/**
 * Checks whether a single equipment item already has a Confirmed or Active
 * booking overlapping [startDate, endDate].
 */
export async function findConflictingBooking(
  bookingsCollection,
  equipmentId,
  startDate,
  endDate
) {
  return bookingsCollection.findOne({
    equipmentId,
    ...buildDateOverlapQuery(startDate, endDate),
  });
}

/**
 * Returns unique equipmentId strings that have a Confirmed or Active booking
 * overlapping [startDate, endDate].
 */
export async function getUnavailableEquipmentIds(
  bookingsCollection,
  startDate,
  endDate
) {
  const ids = await bookingsCollection.distinct(
    "equipmentId",
    buildDateOverlapQuery(startDate, endDate)
  );
  return ids.filter((id) => typeof id === "string" && id.trim().length > 0);
}
