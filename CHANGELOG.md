# Changelog

All notable changes to this project are documented in this file.

The version numbers follow [Semantic Versioning](https://semver.org/).

## [1.0.1] - Unreleased (testing)

This version is a **testing candidate**. It has not yet been fully validated
against a physical go-e charger. Do not treat it as a production release until
the HTTP and Modbus operating modes have been tested successfully.

### Added

- Optional Modbus TCP communication with supported go-e chargers.
- Configurable Modbus TCP port (`CHARGER_PORT`; default: `502`).
- Configurable Modbus unit ID (`CHARGER_UNIT_ID`; default: `1`).
- Charger transport selection through configuration file, environment
  variables, or command-line options.

### Changed

- HTTP remains the default charger transport, preserving the existing HTTP
  communication path for installations that do not enable Modbus on the
  charger.
- Modbus-specific port and unit ID settings are only relevant when
  `CHARGER_TRANSPORT=modbus` is selected.
- Configuration precedence is: built-in defaults, configuration file,
  environment variables, then explicit command-line options.

### Testing status

- [ ] Verify normal operation with `CHARGER_TRANSPORT=http` and Modbus disabled
      on the charger.
- [ ] Verify Modbus operation with `CHARGER_TRANSPORT=modbus` and Modbus enabled
      on the charger.
- [ ] Verify custom Modbus port and unit ID against the target charger/network.
- [ ] Verify reconnection and expected error handling when the Modbus endpoint
      is unavailable.

### Notes

- No production-ready claim is made for this version until the checklist above
  has been completed.
- The Modbus implementation and register behaviour should be confirmed with
  the actual charger model and firmware in use.

## [1.0.0] - Previous release

See the repository history for changes included in the initial 1.0.0 release.
