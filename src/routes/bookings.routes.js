import express from "express";
import {
  createBooking,
  getMyBookings,
  getOwnerBookings,
  getAdminBookings,
  getBookingById,
  updateBookingStatus,
  releaseDeposit,
  captureDeposit,
} from "../controllers/bookings.controller.js";
import {
  verifyToken,
  verifyRenter,
  verifyOwner,
  verifyAdmin,
} from "../middleware/auth.js";

const router = express.Router();

// All booking routes require authenticated token
router.use(verifyToken);

// Renter creates a booking
router.post("/", verifyRenter, createBooking);

// Renter/viewer reads their own bookings
router.get("/my-bookings", verifyRenter, getMyBookings);

// Owner reads their bookings
router.get("/owner-bookings", verifyOwner, getOwnerBookings);

// Admin reads all bookings
router.get("/admin/all", verifyAdmin, getAdminBookings);

// Booking detail (customer, owner, or admin)
router.get("/:id", getBookingById);

// Status update (customer/owner/admin rules)
router.patch("/:id/status", updateBookingStatus);

// Release a refundable security deposit hold (Owner of booking or Admin)
router.post("/:id/deposit/release", verifyOwner, releaseDeposit);

// Capture full or partial security deposit hold (Owner of booking or Admin)
router.post("/:id/deposit/capture", verifyOwner, captureDeposit);

export default router;
