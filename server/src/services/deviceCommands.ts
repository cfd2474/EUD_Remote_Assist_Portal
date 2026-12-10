import type { DeviceCommand, DeviceRow } from "../types.js";
import { dispatchCommand } from "./commandDispatch.js";
import type { CommandDeliveryOptions } from "./commands.js";
import { encryptPinForDevice } from "./pinEncryption.js";
import { getIceServers } from "./portalSettings.js";

/** A command the caller asked for that can't be sent as given (maps to HTTP 400). */
export class CommandRejectedError extends Error {}

/**
 * Sends a command with the options it needs: the portal's ICE list for START_REMOTE_ADMIN
 * (PLATFORM_REFERENCE §6) and the PIN, encrypted to the device, for REMOTE_UNLOCK.
 * Shared by the admin API and the ATLAS viewer API.
 */
export async function sendDeviceCommand(
  device: Pick<DeviceRow, "uid" | "public_key">,
  command: DeviceCommand,
  pin?: string
): ReturnType<typeof dispatchCommand> {
  let options: CommandDeliveryOptions | undefined;

  if (command === "REMOTE_UNLOCK") {
    if (!pin) throw new CommandRejectedError("pin is required for REMOTE_UNLOCK");
    if (!device.public_key) throw new CommandRejectedError("Device has no registered public key for E2EE");
    options = { pin: encryptPinForDevice(pin, device.public_key) };
  } else if (pin) {
    throw new CommandRejectedError("pin is only valid for REMOTE_UNLOCK");
  }

  if (command === "START_REMOTE_ADMIN") {
    const iceServers = getIceServers();
    if (iceServers.length > 0) options = { ...options, iceServers };
  }

  return dispatchCommand(device.uid, command, options);
}
