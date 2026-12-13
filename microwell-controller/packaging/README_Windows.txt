Microwell Controller v0.2.1 — Windows portable package

1. Extract the complete ZIP. Do not run directly from the ZIP preview.
2. Double-click Start_Microwell.cmd. The bilingual interface opens in your browser. Use the language switch at the top right.
3. Keep the console open while using the application. Ctrl+C closes the service.
4. If the browser does not open, copy the localhost URL from the console.

Experiment overview and flow setup

- Home shows the draft's dose, displacement, direct waste, estimated duration and amounts by port. Separate priming and chip effluent are excluded. Select a row to review it. Matching calibration records indicate availability, not an assessment of measurement quality.
- Protocol remains the default startup page. To change this, select Open this page on startup on Home. Active runs and interrupted runs take priority. Review & run clears previous confirmations and opens preflight without starting a device.
- The timeline scales steps by estimated duration. Drag a step or use Alt + Left / Right to reorder it without changing the parameters. Use the buttons below for short steps or manual checkpoints. Time estimates exclude communication, valve movement, position checks and manual confirmation.
- Device tests records manual observations of communication, position readback and stopping. Measure physical stop separately from software response (ms). Leave untested items pending. The page issues no device commands and cannot unlock hardware. Home uses the latest assessment per check for the current experiment, chip and device settings. Export these local browser records separately as CSV or JSON.
- Tubing lets you choose PTFE diameters, edit all eight ports and the common line, and compare saved profiles. Check calibration after changing a length or effective diameter. Prime P1 manually.

Export the protocol JSON before upgrading. v0.2.1 reads v0.1.9 and v0.2.0 files. The draft and exported file use schema 1 when all segments inherit the default. Any explicit segment diameter requires schema 2 and a reader compatible with v0.2.0 or later. To roll back, open the original backup with the previous package.

The default address is http://127.0.0.1:8765. Reusing the same browser and
address preserves the existing local draft. Export JSON for portable backups.
Existing custom names and port assignments are not translated or reset.

Protocol: arrange steps, edit source / target volume / average flow, simulate,
or choose Review & run for hardware preflight and explicit start.
Use Templates to preview and reuse steps. Your hardware settings stay in place.

Tubing in v0.2.1

- Route. Select the source and outlet, then enter lengths in cm. Leave unknown
  lengths blank. Use 0 for a direct connection. Choose 0.3, 0.5 or 0.8 mm,
  enter a custom bore, or leave it blank to inherit the default (0.8 mm initially).
- All lines. Check P1–P8 and the common line. Confirming a bulk change clears
  individual diameters and applies the default to all lines, retaining lengths.
- Profiles. Save a named configuration in this browser. Compare it on the
  selected route. Applying a profile replaces all nine lines, including blanks.
  You can undo an application. Deleting a saved profile is permanent and leaves
  the active settings intact. Protocol JSON carries only the active dimensions.

Example with source, common and outlet lengths of 10, 5 and 15 cm and bores of
0.8, 0.5 and 0.3 mm. Aspiration covers 60.08 µL and dispensing covers 20.42 µL.
The physical total counts the common tube once, giving 70.69 µL. These geometric
estimates exclude fittings and valve cavities. Calibrate displacement separately.
Editing dimensions does not change the programmed displacement or issue commands.

For separate priming, open Tubing → Segmented priming. Choose a reagent or
wash source on P2–P7 and verify P8 is connected to waste. Enter a total or
choose the rounded-up source and common tube estimate. Set a stroke limit
within usable capacity (up to 250 µL). Use positive whole µL, up to 100 strokes,
and 60 or 120 µL/min. Simulate the plan first. A hardware start requires its
own routing, zero and waste checks. Every stroke discharges to P8. Inspect
the lines for residual air. Manually prime and verify the P1 chip line before
starting a protocol. There is no bubble sensor or automatic protocol start.

Setup: name the ports and configure USB–RS485 connections.
For two adapters, verify addresses and baud rates, then choose Pair two USB
adapters. Leave both COM fields empty only when exactly two USB serial ports
are present. Otherwise specify both ports. Pair again after changing cables.
After interruption, verify stop, routing and pump zero before selecting
Verify and unlock. Check the manufacturer's reset procedure after power loss.
Event files are stored in %LOCALAPPDATA%\MicrowellFlow\runs.
Run shows an animated route and position-derived volume estimates. Stop
controls and unresolved status remain visible across workspaces.
History stores up to 30 runs in the same browser and site, with up to 1,000
events per run. Export summaries or a single run's events to CSV. If storage
is full, export unsaved records before closing the page.

This package includes the matching Python runtime and pyserial. You do not
need to install Python or pip. Your USB–RS485 adapter needs its own appropriate
Windows driver, which is not included. Choose ARM64, x64 or x86 to match your
system. The x86 package is tested under WOW64, not on a physical 32-bit OS.

Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a
time average. Volume is estimated from pump position; it is not a flow
measurement. Hardware calibration and physical stop verification are pending.
Refilling within an infusion step is not supported.

Defaults: P1 chip; P2–P6 Reagent 1–5; P7 Wash buffer; P8 Waste.
Target volume means new reagent at the chip inlet. Line displacement is extra.
Wash to waste cleans the pump/common path; it does not replace chip inlet liquid.

Microwell_Controller_v0.2.1.html is the offline editor/simulator.
Use Start_Microwell.cmd for hardware access. Opening the interface never homes
the pump, primes lines, changes addresses or resumes interrupted operations.

BUILD_INFO.json identifies the version, CPU, source commit and runtime hashes.
SHA256SUMS.txt covers package contents. Licences are retained in runtime/vendor.
The separate .smoke.json report describes the Windows launch tests for this ZIP.

Full instructions: app/README.md
繁體中文說明：README_Windows_zh-TW.txt、app/README_zh-TW.md

Flow checks
Expand Experiment to review the experiment and chip IDs. Try Templates > Switch reagents
with a manual check in simulation. Checkpoints require explicit confirmation between steps.
Review reminders refer to this timeline only. Waste flushing does not clear P1.
Manually prime and verify P1. Search History by ID and export device archives from the
original computer. Verify flow and stopping on the actual hardware.

Flow tools
Confirm the preview to apply displacement to the selected step. No flow speed is adjusted.
Re-enter supply and waste volumes after each run or refill. Nothing is deducted automatically.
Line contents show the planned source. Verify actual contents separately.

Stopping and recovery
Stop is available during startup. A disconnected USB hub may block STOP delivery.
Verify both devices physically. Check historical readings and connection changes in Device setup.
Unlocking does not home or resume. Recovery checks are separate from the incomplete run.
