import cron from "node-cron";
import { getCollection } from "../config/db.js";
import { sendBookingCompletedEmail } from "../services/email.service.js";
import { evaluateServiceDue } from "../controllers/equipment.controller.js";

const BLOCKING_BOOKING_STATUSES = ["Confirmed", "Active"];

/**
 * Upgraded hourly lifecycle job:
 * - Transitions past‑end CONFIRMED/ACTIVE bookings to OVERDUE status
 * - Computes overdueHours (ceil from endDate to now in hours)
 * - Prorates lateFeeAmount from daily rate * (overdueHours / 24) * lateFeeRateMultiplier
 * - Calls evaluateServiceDue() on linked equipment when hours are updated
 * - Idempotent: re-running within the same hour or with identical state does not double‑count fees
 * - Returns a structured run summary
 */
export async function runOverdueLifecycleJob() {
  try {
    const now = new Date();
    const nowISO = now.toISOString();
    const todayStr = now.toISOString().split("T")[0];
    const bookingsCollection = getCollection("bookings");

    // 1️⃣ Fetch all bookings that are CONFIRMED or ACTIVE and past their endDate
    const overdueCandidates = await bookingsCollection
      .find({
        status: { $in: BLOCKING_BOOKING_STATUSES },
        endDate: { $lt: todayStr },
      })
      .toArray();

    if (overdueCandidates.length === 0) {
      return {
        processed: 0,
        transitionedToOverdue: 0,
        updatedLateFees: 0,
        completedCount: 0,
      };
    }

    // 2️⃣ Group by equipmentId to fetch equipment once
    const equipmentMap = new Map();
    const uniqueEqIds = [...new Set(overdueCandidates.map((b) => b.equipmentId))];
    for (const eqId of uniqueEqIds) {
      equipmentMap.set(
        eqId,
        await getCollection("equipment").findOne({ _id: new ObjectId(eqId) })
      );
    }

    // 3️⃣ Initialize result accumulator
    const results = {
      processed: overdueCandidates.length,
      transitionedToOverdue: 0,
      updatedLateFees: 0,
      completedCount: 0,
    };

    // 4️⃣ Build update operations – idempotent per‑hour guard
    const updateOps = overdueCandidates.map((booking) => {
      // Idempotency: if already transitioned to OVERDUE earlier this hour, skip fee recompute
      if (
        booking.status === "OVERDUE" &&
        booking.overdueNotifiedAt
      ) {
        const notifiedAt = new Date(booking.overdueNotifiedAt);
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
        // If notified within the last hour, do NOT reset overdueNotifiedAt or fees
        if (notifiedAt >= hourAgo) {
          return null; // skip – already handled this hour
        }
      }

      const start = new Date(booking.startDate);
      const end = new Date(booking.endDate);
      const dailyRate =
        Number(booking.dailyRate ?? 0) ||
        Number(equipmentMap.get(booking.equipmentId)?.pricePerDay ?? 0);
      const totalDays = Math.max(
        1,
        Math.ceil(Math.abs(end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24))
      );

      // Compute overdueHours = ceil hours from endDate to now
      const overdueHours = Math.max(
        0,
        Math.ceil((now.getTime() - end.getTime()) / (1000 * 60 * 60))
      );

      // Idempotent lateFee computation:
      // lateFeeAmount = dailyRate * (overdueHours / 24) * lateFeeRateMultiplier
      // preserve existing lateFeeAmount if already set; take the max to avoid reduction
      const lateFeeRateMultiplier = Number(
        booking.lateFeeRateMultiplier ?? 1.25
      );
      const existingLateFee = Number(booking.lateFeeAmount ?? 0);
      const proratedLateFee = dailyRate * (overdueHours / 24) * lateFeeRateMultiplier;
      const newLateFee =
        existingLateFee > 0
          ? Math.max(existingLateFee, Math.round(proratedLateFee))
          : Math.round(proratedLateFee);

      // Build the update set: status → OVERDUE, overdueHours, lateFeeAmount, lastEvaluatedAt
      const updateSet = {
        status: "OVERDUE",
        overdueHours,
        lateFeeAmount: newLateFee,
        lastEvaluatedAt: nowISO,
      };

      // only set overdueNotifiedAt on first transition (not on re‑evaluations)
      if (booking.status !== "OVERDUE") {
        updateSet.overdueNotifiedAt = nowISO;
      }

      results.transitionedToOverdue = (results.transitionedToOverdue ?? 0) + 1;

      // Also call evaluateServiceDue on the linked equipment (non-blocking)
      const eq = equipmentMap.get(booking.equipmentId);
      if (eq) {
        evaluateServiceDue.onNewBookingOverdue?.(
          booking.equipmentId,
          {
            operatingHours: eq.operatingHours ?? 0,
            serviceIntervalHours: eq.serviceIntervalHours,
          }
        ).catch((err) =>
          console.error(
            `[Overdue Job] Service‑due eval failed for ${booking.equipmentId}:`,
            err.message
          )
        );
      }

      return {
        updateOne: {
          filter: { _id: booking._id },
          update: { $set: updateSet },
        },
      };
    });

    // Filter out null (skipped idempotent entries)
    const validOps = updateOps.filter((o) => o !== null);

    if (validOps.length > 0) {
      await bookingsCollection.bulkWrite(validOps, { ordered: false });
    }

    // 5️⃣ Count how many were already in a final state (COMPLETED/CANCELLED/RETURNED)
    // These should not have been in the candidates, but guard against double‑counting
    const alreadyFinished = await bookingsCollection
      .find({
        _id: {
          $in: overdueCandidates.map((b) => b._id),
        },
        status: { $nin: BLOCKING_BOOKING_STATUSES },
      })
      .toArray();
    results.completedCount = alreadyFinished.length;

    // Adjust transitioned count downward for any that were already in a final state
    results.transitionedToOverdue =
      results.transitionedToOverdue - results.completedCount;

    return results;
  } catch (err) {
    console.error("[Overdue Lifecycle] Error running hourly job:", err.message);
    throw err;
  }
}

/**
 * Optional hook‑style export for evaluateServiceDue so the overdue job can
 * reset/update the service‑due status when a booking goes overdue.
 * Keeps dependency one‑way (job → controller) rather than circular.
 */
export { evaluateServiceDue };

/**
 * Idempotency guard – returns true if the booking was already notified about
 * overdue within the last hour, so overdueNotifiedAt is preserved.
 */
export function wasNotifiedThisHour(overdueNotifiedAt) {
  if (!overdueNotifiedAt) return false;
  const notified = new Date(overdueNotifiedAt);
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  return notified >= hourAgo;
}

/**
 * Schedules the upgraded hourly job.
 */
export function initOverdueLifecycleCron() {
  // Run once every hour at minute 0 (same slot as the original job)
  cron.schedule("0 * * * *", async () => {
    try {
      await runOverdueLifecycleJob();
    } catch (err) {
      // logged in runOverdueLifecycleJob
    }
  });

  console.log(
    "[Overdue Lifecycle] Hourly overdue‑tracking job initialized (runs at minute 0 of every hour)"
  );
}

// Backward-compatible aliases expected by src/index.js
export const initBookingCron = initOverdueLifecycleCron;
export const runBookingCompletionJob = runOverdueLifecycleJob;
