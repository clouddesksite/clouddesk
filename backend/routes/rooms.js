const express = require("express");
const router = express.Router();
const Room = require("../models/room");
const { userIdFromRequest } = require("../lib/auth");
const { validateMeetingClient } = require("../lib/extension");

router.post("/", async (req, res) => {
  try {
    const userId = userIdFromRequest(req);
    if (!userId) {
      return res.status(401).json({ message: "Login required to create a meeting" });
    }
    if (require("../lib/platform").isRestricted(userId)) {   // 2.3.0 account role set by the Super Admin
      return res.status(403).json({ message: "Your account can join meetings but not create them. Ask the administrator.", code: "ACCOUNT_RESTRICTED" });
    }

    // 2.6.0: CloudDesk Basic - at most 3 different meetings per account
    const quota = await require("../lib/subscription").meetingAccessCheck(userId, "");
    if (quota) return res.status(quota.status).json({ message: quota.message, code: quota.code, limit: quota.limit });

    const { code, options, extensionProof } = req.body || {};
    // The meeting name is chosen by the host: one line, no control characters, at most 60 characters.
    const name = typeof req.body?.name === "string"
      ? req.body.name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)
      : "";

    if (!name || typeof code !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(code)) {
      return res.status(400).json({
        message: "Name and code are required"
      });
    }

    const existingRoom = await Room.findOne({ code });

    if (existingRoom) {
      return res.status(409).json({
        message: "Room code already exists"
      });
    }

    // Only known options are stored. Browser control needs the extension on the creator's browser.
    const browserControl = options?.browserControl !== false;     // on unless the creator switched it off
    if (browserControl) {
      const check = validateMeetingClient(extensionProof);
      if (!check.ok) {
        return res.status(412).json({ message: check.message, code: "EXTENSION_REQUIRED" });
      }
    }

    const room = await Room.create({
      name,
      code,
      options: { browserControl },
      ownerId: userId
    });
    // 2.3.0 system log: meeting created (who, which code) - never any secret
    require("../lib/audit").log({ action: "meeting.create", req, actor: { type: "user", id: String(userId) }, target: { type: "meeting", id: code }, details: { meeting: name } });

    res.status(201).json({
      message: "Room created successfully",
      room
    });
  } catch {
    res.status(500).json({
      message: "Could not create room"
    });
  }
});

router.get("/:code", async (req, res) => {
  try {
    const joiner = userIdFromRequest(req);
    if (!joiner) {
      return res.status(401).json({ message: "Login required to join a meeting" });
    }
    const room = await Room.findOne({
      code: String(req.params.code)
    });

    if (!room) {
      return res.status(404).json({
        message: "Room not found"
      });
    }
    // 2.3.0: ended / locked by the Super Admin, or this person was removed from it
    const refusal = require("../lib/platform").joinRefusal(room, joiner);
    if (refusal && refusal.code !== "MEETING_LOCKED") return res.status(refusal.status).json({ message: refusal.message, code: refusal.code });
    // 2.6.0: CloudDesk Basic - at most 3 different meetings per account (a meeting already entered stays open)
    const quota = await require("../lib/subscription").meetingAccessCheck(joiner, room.code);
    if (quota) return res.status(quota.status).json({ message: quota.message, code: quota.code, limit: quota.limit });

    res.json({ room });
  } catch {
    res.status(500).json({
      message: "Could not find room"
    });
  }
});

module.exports = router;
