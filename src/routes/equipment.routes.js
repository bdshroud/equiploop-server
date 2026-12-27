import express from "express";
import {
  getAllEquipment,
  getFeaturedEquipment,
  getUnavailableEquipment,
  getEquipmentById,
  createEquipment,
  updateEquipment,
  deleteEquipment,
  updateEquipmentStatus,
  getEquipmentMaintenanceWindows,
  createEquipmentMaintenanceWindow,
  deleteEquipmentMaintenanceWindow,
  createEquipmentMaintenanceLog,
} from "../controllers/equipment.controller.js";
import {
  verifyToken,
  verifyOwner,
  verifyAdmin,
  optionalAuth,
} from "../middleware/auth.js";

const router = express.Router();

// Public routes
router.get("/", optionalAuth, getAllEquipment);
router.get("/featured", getFeaturedEquipment);
router.get("/availability", getUnavailableEquipment);
router.get("/:id", optionalAuth, getEquipmentById);

// Owner protected routes
router.post("/", verifyToken, verifyOwner, createEquipment);
router.put("/:id", verifyToken, verifyOwner, updateEquipment);
router.delete("/:id", verifyToken, verifyOwner, deleteEquipment);

// Maintenance window routes (Owner only)
router.get("/:id/maintenance-windows", verifyToken, verifyOwner, getEquipmentMaintenanceWindows);
router.post("/:id/maintenance-windows", verifyToken, verifyOwner, createEquipmentMaintenanceWindow);
router.delete("/:id/maintenance-windows/:windowId", verifyToken, verifyOwner, deleteEquipmentMaintenanceWindow);

// Maintenance log routes (Owner only)
router.post("/:id/maintenance-logs", verifyToken, verifyOwner, createEquipmentMaintenanceLog);

// Admin moderation route
router.patch("/:id/status", verifyToken, verifyAdmin, updateEquipmentStatus);

export default router;
