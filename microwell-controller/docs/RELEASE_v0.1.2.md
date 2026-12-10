# Microwell Controller v0.1.2 — English interface

This update organizes the English interface into **Protocol**, **Run**, and **Setup**. The editor focuses on the selected step's source, target volume and average flow. Line displacement and total fill remain visible; secondary delivery settings and diagnostics can be expanded when needed.

The sequential timeline, editable port names, JSON import/export, undo/redo, simulation and hardware execution are retained. A compact duration overview and selectable step cards keep short wash steps accessible. Hardware review is reached from the protocol, and stop controls plus unresolved hardware states remain visible across workspaces.

New protocols use P1 Microwell chip, P2–P6 Reagent 1–5, P7 Wash buffer and P8 Waste. Existing draft/JSON names, roles, fixed port IDs, quantities and step order are preserved. The workflow JSON schema remains version 1.

**Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.** The 250 µL capacity check, separate displacement volume, no refill within an infusion, finite pulse movements and stop/unknown-state rules remain in place. The English messages include validation, diagnostics and executor events.

## Download and start

| Package | Target | Windows execution check |
| --- | --- | --- |
| `Windows_arm64.zip` | Windows ARM64 | Native Windows 11 ARM64 runner |
| `Windows_x64.zip` | Intel/AMD 64-bit Windows | Windows Server 2022 x64 runner |
| `Windows_x86.zip` | 32-bit x86 application environment | WOW64 on x64 Windows |

Extract the complete ZIP and run **Start_Microwell.cmd**. Python and pyserial are included. Keep the launcher console open. The USB–RS485 adapter still requires its manufacturer's appropriate driver. These are portable ZIP packages; they are not signed installers or single-file executables. Physical 32-bit Windows installations have not been tested.

`Microwell_Controller_v0.1.2.html` is the self-contained offline editor and simulator. Use the portable package's local service for hardware operations.

## Verification and limits

Publication is gated by Python/JavaScript regression checks, Chromium UI checks and all three Windows runtime/launcher checks. Each `.smoke.json` identifies the tested ZIP hash, source commit and actual execution environment; `.zip.sha256` supports download verification. Browser screenshots and the browser report are available with the GitHub Actions run.

No physical pump or valve was connected for these software checks. Pump position is used to estimate new reagent volume; flow, dose, tubing displacement, valve motion and physical stopping still require hardware validation. Opening the application does not automatically home, prime, change device addresses or start a run.

v0.1.1 remains available as the previous release. This release does not replace its tag or assets.
