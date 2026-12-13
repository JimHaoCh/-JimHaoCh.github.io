# Microwell Flow v0.2.0

A Traditional Chinese / English timeline interface for a 250 µL plunger pump and an eight-port selector valve over USB–RS485. Build a sequential protocol, name each port, simulate delivery, and explicitly start a hardware run through the local service.

**Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.** Pump position is used to estimate delivered volume; the application does not measure flow or reagent concentration. Hardware calibration and physical stop verification remain outstanding.

## Experiment overview and flow setup in v0.2.0

- **Home** shows the draft's dose, displacement, direct waste, estimated duration and amounts by port. Separate priming and chip effluent are excluded. Select a row to review it. Matching calibration records indicate availability, not an assessment of measurement quality.
- **Protocol** remains the default startup page. To change this, select **Open this page on startup** on Home. Active runs and interrupted runs take priority. **Review & run** clears previous confirmations and opens preflight without starting a device.
- The timeline scales steps by estimated duration. Drag a step or use Alt + Left / Right to reorder it without changing the parameters. Use the buttons below for short steps or manual checkpoints. Time estimates exclude communication, valve movement, position checks and manual confirmation.
- **Device tests** records manual observations of communication, position readback and stopping. Measure physical stop separately from software response (ms). Leave untested items pending. The page issues no device commands and cannot unlock hardware. Home uses the latest assessment per check for the current experiment, chip and device settings. Export these local browser records separately as CSV or JSON.
- Each segment A, B and C can use its own bore. Blanks inherit the default (initially 0.8 mm). Review calibration after changing effective diameters. Tube geometry does not change programmed volumes or initiate priming. Prime P1 manually.

**Back up the protocol JSON before upgrading.** v0.2.0 reads v0.1.9 protocols. Files retain schema 1 when all overrides are blank. Any explicit segment diameter changes the file and browser draft to schema 2, which requires v0.2.0 or a compatible later reader. For rollback, use the original backup with the v0.1.9 package.

## Stopping and recovery

- Stop remains available while the start reply is pending. The matching launcher consumes the start ID once. A cancellation received first prevents a delayed start. A later cancellation stops scheduling new actions. In-flight commands may still execute.
- For separate USB adapters, use **Pair two USB adapters**. Paired endpoints are compared before each valve, speed and target write, and on a subsequent read when at least 0.5 s has elapsed since the previous comparison. Manual unpaired and shared-bus configurations lack this check. Adapters with identical visible descriptors and matching device identities may be indistinguishable.
- After an attempted pump motion, cancellation or a fault triggers at most one pump STOP attempt. STOP checks the pump independently so a disconnected valve alone does not prevent this attempt. A missing or mismatched pump may prevent a write. Verify both devices physically, even after a reply. Timestamps describe software handling only.
- Unexpected target changes, reversed motion or out-of-stroke readings suspend volume updates. Final position estimates require two matching endpoint readings and a valve check. This cannot detect every reset or measure actual delivery.
- **Device setup** shows the interrupted action, historical readings, run ID and STOP outcome when available. An intent alone does not establish execution. Check the wiring manually when original settings are unavailable. Restore pairing if previously paired, and confirm changes separately. Two successful read-only checks unlock the controller. There is no automatic homing, resumption or top-up.
- Download the interrupted archive there, or export the same device archive again from history after recovery. For valid IDs, `<runId>.recovery.jsonl` holds separate checks. JSON exports include `recoveryEvents` when available. Check the original files if `recoveryEventsDamaged` is present. The original run stays incomplete. Files may contain device identifiers. An abrupt shutdown can lose recent events.

## Flow tools

Export your previous JSON before upgrading. Both versions share the browser draft. Resolve interrupted runs in the new launcher before rolling back. Keep the old package and JSON for rollback.

- **Displacement check.** Select an infusion step. Enter the cumulative volume at first arrival and at your stable reading at the chip inlet, both measured from the start of dispensing. Save the observations and note your method. Confirm the preview to update only this step's displacement, rounded up to a whole µL. The dose is unchanged. The dose plus displacement must fit one usable stroke. The geometric estimates A+B and B+C share the common tube. They are not calibration measurements. Each segment uses its effective inner diameter.
- **Flow calibration.** Enter collection time in seconds and either volume in µL or net mass in mg with density in g/mL. Include pulse intervals and exclude aspiration and valve travel. Rate is 60 × volume / seconds. The mean, relative error and sample CV (two readings or more) use the same step and matching settings, potentially across experiments. No rate adjustment is automatic. Each page stores up to 100 entries. CSV includes all entries of that type, including original experiment and chip IDs. Save the protocol JSON for complete settings.
- **Applicability.** Review previous measurements when geometry, port selection, prior liquid source, hardware settings, conditioning or rate changes. Incompatible records cannot be directly applied. Existing displacement settings remain in place. Check physical changes that the software cannot detect, including fittings, replacements and initial fluid.
- **Supply & waste.** Enter current volumes, optional reserves and free waste space in µL. The planned draw includes displacement, conditioning and wash. Hardware start is blocked for known shortages in the submitted job. The combined forecast for independent priming followed by the protocol is advisory. Blank amounts and changed port identities require manual verification. Blank reserve means zero. Only direct discharge is counted. Account for chip effluent and shared containers separately. Re-enter amounts after every operation or refill. There is no automatic deduction.
- **Line contents.** Inspect the last planned sources by step. All lines start unknown. Flushing to P8 never clears the chip inlet line. The monitor shows completed routes from simulation or device position reports. Neither view measures liquid identity or cleanliness.

## Flow checks

1. Expand **Experiment** in Protocol. Edit the generated ID or enter your own. Priming, simulation and delivery share it, with separate run IDs. **New experiment** retains the protocol, tubing, ports, device settings and operator. It keeps calibration records and clears the chip ID, notes and supply entries. Check any ID imported from a previous protocol.
2. Choose **Templates → Switch reagents with a manual check → Replace timeline → Simulate**. With default roles the first infusion goes from P2 to P1. The operator confirms the check before wash to P8 and delivery from P3 to P1. Review every example setting before hardware use.
3. Insert **Add step → Checkpoint** between whole steps. The time estimate excludes this hold. Both simulation and hardware wait for an explicit confirmation. The service continues polling both devices. Unexpected position changes, lost communication and STOP cancel further actions. A lost reply triggers a read-only refresh without retrying the command.
4. Review shows source changes for each chip inlet in this timeline, planned displacement and the outlet tube estimate when available. Waste-only washes do not clear the chip line. No dose is changed. The operator must still check and manually prime P1.
5. Search History by experiment or chip. Export full simulation JSON before closing the tab. Browser summaries have separate limits. After hardware stops, use the originating computer and service to export the device archive. Each run saves a snapshot, event log and, on completion, a SHA-256 manifest under `%LOCALAPPDATA%\MicrowellFlow\runs`. Incomplete archives require review. File integrity says nothing about actual flow. Review operator names and device IDs before sharing files. Previous software cannot execute checkpoints. Keep the earlier protocol JSON for rollback.

## Start on Windows

Download the matching `Windows_arm64.zip`, `Windows_x64.zip`, or `Windows_x86.zip` from the v0.2.0 test build. Extract the entire ZIP and double-click **Start_Microwell.cmd**. Keep its console open while using the interface. Python and pyserial are included; the USB–RS485 adapter still requires the manufacturer's appropriate Windows driver.

The service opens `http://127.0.0.1:8765` in the default browser. Using the same browser and address preserves the existing local draft. Export the protocol as JSON for a portable backup. The x86 package is tested under WOW64 on x64 Windows; it has not been verified on a physical 32-bit Windows installation. The packages are portable ZIPs, not signed installers or single-file executables.

`Microwell_Controller_v0.2.0.html` supports offline editing and simulation. Hardware operations require the local service started by the launcher.

The first launch uses Traditional Chinese. Use **繁中 / English** in the header to switch in place. Port and protocol names are operator data and keep their original spelling. Live language changes do not send device commands.

## Workspaces

### Protocol

Add **Infuse**, **Wash to waste**, or **Wait** steps. Select a step to edit it; reorder by dragging or by **Move earlier / Move later**. Copy, delete, undo, redo, import and export remain available.

Open **Templates** to preview a single infusion, two reagents with a wait, or a wash to waste. You can also save your own steps as a local template. **Replace timeline** applies the selected steps and leaves hardware settings intact. Use **Undo** to restore the previous timeline. Check the assigned ports, volumes and flow rates before starting a new run.

For an infusion, the primary fields are **Source**, **Target volume (µL)**, and **Average flow rate (µL/min)**. Target volume means new reagent at the chip inlet; it excludes line displacement. The visible volume summary includes both quantities and checks their sum against the usable pump capacity. **Delivery details** contains line displacement, pulse volume, aspiration rate and reagent conditioning. No refill or automatic split is allowed within an infusion step.

Step cards show the draw and discharge ports. On narrow displays the selected card contains its own settings. Hardware-only rate and volume restrictions appear alongside the field while typing. The review shows planned draw and direct discharge by port, including conditioning and repeated washes. Account separately for priming and reservoir residual volume.

The thin timeline uses estimated duration. Step cards remain large enough to select even when a wash is much shorter than an infusion. Timing includes modeled filling, delivery, pulse intervals and waits; it excludes valve and communication overhead.

**Simulate** runs the model. Simulation speed does not change the protocol's flow rate. **Pause after step** is a simulation control; it is not a hardware pause command. **Review & run** opens the hardware review, where routing, preparation and pulse/displacement conditions must be acknowledged before an explicit start.

### Setup

The default mapping is:

| Port | Name | Role |
| --- | --- | --- |
| P1 | Microwell chip | Chip inlet |
| P2–P6 | Reagent 1–5 | Reagent/sample |
| P7 | Wash buffer | Wash source |
| P8 | Waste | Direct waste outlet |

Names may use any language. Renaming a port updates displays without changing its physical ID. Existing JSON files and drafts retain their names, roles and assignments; new example names use the language active when created. Run logs retain the name snapshot captured at start.

Configure each serial port, address and baud rate, then explicitly read device status. Both default addresses are 128 and must be checked individually. Devices sharing one RS485 adapter require different addresses and the same baud rate. Different adapters may use the same address on different COM ports. Opening the application does not probe devices, home the pump, prime tubing, change addresses or start motion.

For two adapters on a USB hub, choose separate adapters and select **Pair two USB adapters**. Leave both ports blank if exactly two USB serial adapters are present. Otherwise enter the two COM ports. Pairing reads the configured addresses and baud rates and matches one pump and one valve. A saved pairing is checked again on start. If the USB layout changes, pair again. Check cable labels for physically indistinguishable replacements.

### Tubing

Choose a source and its corresponding outlet. Enter the source, common and outlet tube lengths in cm. Enter the default PTFE inside diameter in mm (initially 0.8) and override individual segments as needed. Leave an unknown length blank. Enter 0 only if the segment is absent. Branch lengths stay with the physical port numbers when you rename them. The common tube has a single override shared across routes.

Each tube holds `π × (inside diameter in mm / 2)² × length in cm × 10` µL. The example below uses a 0.8 mm bore and source, common and outlet lengths of 10, 5 and 15 cm, respectively.

| Path | Flow direction or segments counted | Calculated tube volume |
| --- | --- | ---: |
| Aspiration | Source → common tube → pump | 75.40 µL |
| Dispense | Pump → common tube → outlet | 100.53 µL |
| Physical tubing | Source, common and outlet tubes counted once each | 150.80 µL |

Flow reverses in the common tube. Both paths include it, but the physical total counts it once. The calculation excludes valve cavities, connectors, pump residual volume and the chip. Calibrate line displacement separately. Editing lengths does not change the protocol’s displacement settings or issue device commands.

#### Segmented priming to waste

Use this separate operation to draw from one reagent or wash port and discharge to P8. **P1 is outside this path. Manually prime and check the chip inlet line before starting the protocol.**

1. Select a reagent or wash source on P2–P7. Verify P8 is assigned to waste and physically connected to a suitable waste container.
2. In **Segmented priming**, enter a total or explicitly use the source and common tube volume (A + B), rounded up to a whole µL. The estimate excludes the chip line and is only a starting point. The total and stroke limit must be positive whole µL. The stroke limit must fit the usable pump capacity (at most 250 µL). Select 60 or 120 µL/min for both directions. The planner permits up to 100 strokes.
3. Check the planned strokes and simulate first. For example, a total of 540 µL at a limit of 250 µL gives 250 + 250 + 40 µL. Each stroke draws from the selected source, switches to P8 and returns the plunger to zero. The last stroke uses only the remainder.
4. For hardware, confirm routing, pump zero and the waste outlet, then start priming explicitly. The sequence ends at the last discharge. Inspect the lines for residual air before a separate protocol review and start.

These figures describe nominal plunger travel. The system cannot detect bubbles or establish the amount of liquid expelled when air is present. Flow reverses in the common tube. If no stroke exceeds its internal volume, repeated short strokes can leave air in that tube. Check the common tube and pump as well as the selected source. Priming adds no target dose or displacement and never splits an infusion.

### Run

The monitor distinguishes **Simulation** from **Hardware run**. Its flow diagram illustrates the current operation. Check the valve readback and pump position separately on hardware. The display shows the current step and phase, the new reagent volume estimate, the configured average flow and elapsed time. **Between pulses** is a normal pulse interval. **Events** and diagnostic details can be expanded when needed.

Stop controls and unresolved hardware status remain visible when changing workspaces. **Stop requested**, **STOP acknowledged**, and **Physical stop unconfirmed** describe different levels of evidence. An acknowledgement is not proof of mechanical stopping. A lost command acknowledgement is not retried automatically, and a disconnected or interrupted run is not automatically resumed.

The worker checks the valve before every stroke and at completion. It schedules additional checks during motion and waits at roughly half-second intervals, subject to serial latency. Brief interruptions may fall between checks. During hardware execution Windows idle sleep is inhibited. Manual sleep and lid actions may still suspend the computer.

After an interruption, verify physical stop, safe routing, fluid already delivered and pump zero. If the pump lost power during motion, follow the manufacturer's recovery procedure with a safe outlet because homing empties the pump. Recheck connections and choose **Verify and unlock**. This reads identities, errors and two sets of position feedback. Both pump positions must be zero and the valve must report the same valid selected and target port. Recovery returns to idle. It sends no motion command.

An interruption marker persists across service restarts in the same Windows profile under `%LOCALAPPDATA%\MicrowellFlow`. Its `runs` subfolder stores event logs as JSONL. The live view retains up to 1,000 events.

### History and CSV export

The same browser and site address can retain up to 30 completed, interrupted or failed runs, with up to the last 1,000 available events per run. Filter by simulation or hardware and by priming or protocol. Search by name, run ID or local date (`YYYY-MM-DD`). If storage is full, export unsaved records before closing the page. Existing records are retained.

The summary CSV includes all available runs, regardless of filters. The event CSV contains the selected run’s retained events. CSV files use UTF-8 with a byte order mark, English column names and UTC timestamps. Use JSON for reusable protocols. CSV is for review only. For hardware traces beyond the displayed events, check the Windows JSONL files.

## Liquid-handling terms

- **Line priming:** initial filling and removal of air. Segmented priming is a separate, operator-started routine. Check the lines manually, including P1.
- **Line displacement:** the extra delivery before counting the requested new reagent at the chip inlet. Its value requires calibration for the actual tubing and reagent exchange.
- **Wash to waste:** wash buffer passes through the pump/common path to the waste port. This does not replace the liquid in the chip inlet line or all unselected branches.
- **Reagent conditioning:** the selected reagent rinses the common path to waste before the infusion fill.

The default example delivers two 100 µL targets, each with 20 µL displacement, at 10 µL/min average with 1 µL pulses, separated by one 100 µL wash. With 120 µL/min aspiration/wash, the modeled duration is 27 min 40 s. These are example settings, not measured performance.

## Hardware limits retained from v0.1.1

Below 60 µL/min, finite-volume movements are executed at 60 µL/min with intervals between them. Default pulse volume is 1 µL. Each pulse moves to an absolute position; the final interval is included in average-rate timing. Communication delays can reduce the achieved average rate. There is no catch-up pulse after a delayed movement.

The current hardware driver permits continuous rates of 60 or 120 µL/min and whole-microlitre volumes. Other settings that are valid for simulation may be rejected by hardware preflight; the application does not silently round values. Each infusion fill, including displacement, must fit the usable capacity, which cannot exceed 250 µL.

Before starting an infusion protocol, confirm the tubing, primed and air-free lines and initial positions. The executor checks device identity, configuration, error state, pump zero position, stable valve selection, integer quantities and supported rates. The pump and valve have not been physically validated by this software release.

## Development and evidence

The v0.2.0 test branch is `microwell-workspace-v0.2.0`. The preceding version is available on `microwell-recovery-v0.1.9`.

```sh
python -m pip install -r requirements-hardware.txt
python app.py
python -m unittest discover -s tests -p "test_*.py"
node --test tests/test_*.cjs
python build_portable.py
```

The JSON format remains `microwell-workflow`, schema version 1. No migration rewrites imported names or port mappings. Runtime source is in `app.py`, `executor.py`, `hardware.py`, `modbus.py` and `web/`.

See [validation](docs/VALIDATION.md), [Windows packaging](docs/WINDOWS_PACKAGING.md), [hardware references](docs/HARDWARE.md), and [Traditional Chinese instructions](README_zh-TW.md). CI reports identify the exact source commit and package hashes. Automated software and browser checks do not substitute for flow, dose, valve or physical stop measurements.
