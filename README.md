# go-e-sma-homewizard-controller
Platform independent solution to provide data for a go-e charger with support for load management to avoid higher Austrian net charges for above 10 kW house power, and with a sample connection to a Bluetooth-connected SMA inverter.

The controller supports the original HTTP charger API and optional Modbus TCP. HTTP is the default and does not require Modbus to be enabled on the charger. To use Modbus, explicitly select `CHARGER_TRANSPORT=modbus` (or `-charger-transport modbus`) and enable Modbus on the charger (`men=true` in the app, or `http://<charger>/api/set?men=true`). Modbus uses the API v2 register map shared by the Gemini family, Charger CORE, and Charger PRO. The default Modbus port is 502 and unit ID is 1; both can be configured independently.

The script initially was quite simple and easy to understand - it has been modified with google ai search (which helped me to find the right statments easier.
I used this script for a 1/2 Year already but as i was also now embedding new code to support load management and limmit power consumption of our house to 10 KW i thought it is time to release this code.

As i found that it was maybe nicer for a solution to be platform independent i decided to switch from the script to a more platform independent solution using go language.

It might be useful for anyone owning a Go-charger with or without PV as the Homewizard P1 Meter is very useful for not only for PV charging but it can also be used for go-chargers to limit costs on the electricity bill as in Austria net
charges will be extended if 10KW are exceeded - though the exact regulation is not 100% clear yet.

Usage: - you have to adapt the script with the correct IP address for your go-e charger, and homewizard P1 meter (or replace the code with some other controller's code) Also you have to adapt the code for reading the data from an sma or or other inverter.
This can be easily done with google ai search help.

Then you just need to start the script. (you might test with bash -x) I am also planning to release a debian package which includes startup file and more configuration files. This should be also able to run on a rasperry pi environment. (but i run it on a laptop with ubuntu 26.04)

## Charger transport configuration

- `CHARGER_TRANSPORT=http` (default): use the original HTTP status and control API.
- `CHARGER_TRANSPORT=modbus`: use Modbus TCP for current, phase mode, power, and energy; logic mode and PV surplus values continue to use HTTP.
- `CHARGER_PORT=502`: optional Modbus TCP port (valid range 1–65535).
- `CHARGER_UNIT_ID=1`: optional Modbus unit ID (valid range 1–247).

The equivalent CLI options are `-charger-transport`, `-charger-port`, and `-charger-unit`. Configuration precedence is built-in defaults, config file, environment variables, then explicit CLI flags. Port and unit ID are ignored in HTTP mode.

## Webapp

The repository includes a static energy dashboard for viewing PV generation,
grid power, household import/export, and EV charging data. See the
[webapp setup guide](WEBAPP.md) for the required CSV files and a local server
example.

![Solar Energy Dashboard](webapp/dashboard-screenshot.png)

## Windows + Linux alternate solution

A dedicated Windows guide is available in [WINDOWS.md](WINDOWS.md).

It includes:

- build instructions for the `.exe`
- command-line parameters
- environment variable overrides
- example startup commands
- NSSM service installation guidance

Example build command:

```bat
go build -o go-e-sma-homewizard-controller.exe .
```

On a Windows ARM virtual machine (Parallels, VMware, or UTM on Apple Silicon) build inside that VM with the same command. A Windows amd64 executable does not match that guest. To cross-compile the ARM build from macOS or Linux:

```bash
GOOS=windows GOARCH=arm64 go build -o go-e-sma-homewizard-controller.exe .
```

Example startup command:

```bat
go-e-sma-homewizard-controller.exe -charger 192.168.1.50 -p1 192.168.1.60 -sma-log "C:\temp\sma-update.log" -max-power 10000 -margin 300 -debug
```

## Windows build and configuration

This project also contains a Windows-friendly Go implementation. The executable accepts command-line parameters and supports the same values via environment variables.

### Available command-line options

- `-charger`: IP address of the go-e charger (Gemini, CORE, or PRO), default `192.168.1.50`
- `-charger-transport`: charger transport, `http` (default) or `modbus`
- `-charger-port`: Modbus TCP port, default `502` (used only with Modbus)
- `-charger-unit`: Modbus unit ID, default `1` (used only with Modbus)
- `-p1`: IP address of the HomeWizard P1 meter, default `192.168.1.60`
- `-sma-log`: path to the SMA log file, default `C:\temp\sma-update.log`
- `-pv-dir`: directory containing PV CSV files and generated distribution files, default `pv`
- `-max-power`: maximum power limit in watts, default `10000`
- `-margin`: safety margin in watts, default `300`
- `-debug`: enables debug logging

Example:

```bat
go-e-sma-homewizard-controller.exe -charger 192.168.1.50 -p1 192.168.1.60 -sma-log "C:\temp\sma-update.log" -max-power 10000 -margin 300 -debug
```

### Environment variable overrides

The application also reads these environment variables if they are set:

- `CHARGER_IP`
- `CHARGER_TRANSPORT` (`http` by default, or `modbus`)
- `CHARGER_PORT` (Modbus only; default `502`)
- `CHARGER_UNIT_ID` (Modbus only; default `1`)
- `P1_IP`
- `SMA_LOG_FILE`
- `PV_DATA_DIR`
- `MAX_POWER_LIMIT_WATTS`
- `SAFETY_MARGIN_WATTS`

Example in Windows Command Prompt:

```bat
set CHARGER_IP=192.168.1.50
set P1_IP=192.168.1.60
set SMA_LOG_FILE=C:\temp\sma-update.log
set MAX_POWER_LIMIT_WATTS=10000
set SAFETY_MARGIN_WATTS=300
go-e-sma-homewizard-controller.exe -debug
```

### Compile the Windows executable

From the project directory:

```bat
go build -o go-e-sma-homewizard-controller.exe .
```

If you are building on Linux or macOS and want a Windows `.exe` file, use:

```bash
GOOS=windows GOARCH=amd64 go build -o go-e-sma-homewizard-controller.exe .
```

For a Windows ARM virtual machine on Apple Silicon, use `GOARCH=arm64` instead of `amd64`:

```bash
GOOS=windows GOARCH=arm64 go build -o go-e-sma-homewizard-controller.exe .
```

Building inside that Windows ARM guest does not need the `GOOS` and `GOARCH` variables. `go build -o go-e-sma-homewizard-controller.exe .` produces the matching arm64 executable.

### Install and run as a Windows service

A practical way to run it continuously on Windows is to install it as a service with NSSM (Non-Sucking Service Manager).

1. Download and install NSSM.
2. Open an elevated Command Prompt.
3. Install the service:

```bat
nssm install go-e-sma-homewizard-controller "C:\path\to\go-e-sma-homewizard-controller.exe"
nssm set go-e-sma-homewizard-controller AppParameters "-charger 192.168.1.50 -p1 192.168.1.60 -sma-log \"C:\temp\sma-update.log\" -max-power 10000 -margin 300"
nssm start go-e-sma-homewizard-controller
```

Optional checks:

```bat
nssm status go-e-sma-homewizard-controller
sc query go-e-sma-homewizard-controller
```

If you prefer to use the built-in Windows Service Control Manager instead of NSSM, you can also create a service wrapper manually, but NSSM is usually the easiest option for a simple Go executable.

### Practical tips

- Use a fixed local path for the SMA log file, e.g. `C:\temp\sma-update.log`.
- Make sure the HomeWizard P1 meter and go-e charger are reachable on your local network.
- Test the executable once from the command line before installing it as a service.
- If the app does not start as a service, check the Windows Event Viewer and service log output.
- Running with `-debug` is useful for verifying the parameters and the initial network connectivity.

