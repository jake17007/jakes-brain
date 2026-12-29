// Read-only cupboard camera. Use the signed-in app gateway or the local desktop.
// GET /api/cupboard -> { seen, source: 'Camera'|'Upload'|'', battery, vision, buy: string[] }
//   Times are Unix seconds, with seen=0 before the first photo. Battery and vision can be null.
//   battery: { percent, present, charging, usb, millivolts, seen, light? } (unknown numbers are null)
//   vision: { enabled, status, reason, seen, items: [{ name, state, source, seen }] }
// GET /api/cupboard/photo?v=<seen> -> current JPEG, 409 if it changed. Refresh /api/cupboard and retry.
import { shelfCamera } from './_shelf_camera.js';

export default shelfCamera('cupboard', 8776);
