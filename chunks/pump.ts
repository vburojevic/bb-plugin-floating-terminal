// On-demand chunk entry for the terminal pump (xterm + addons).
// Loaded lazily when the floating terminal is opened so bb pages that never
// open a terminal never download or parse xterm.
export { TerminalPump } from "../lib/pump";
