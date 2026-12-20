/*
   go-e-sma-homewizard-controller
   Copyright (C) 2026  Dietmar Schnabel

   This program is free software: you can redistribute it and/or modify
   it under the terms of the GNU General Public License as published by
   the Free Software Foundation, either version 3 of the License, or
   (at your option) any later version.

   This program is distributed in the hope that it will be useful,
   but WITHOUT ANY WARRANTY; without even the implied warranty of
   MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
   GNU General Public License for more details.

   You should have received a copy of the GNU General Public License
   along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

package main

import (
	"bufio"
	"encoding/csv"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Constants derived from the original configuration
const (
	Voltage             = 230
	Phases              = 3
	LoopIntervalS       = 5
	PVUpdateIntervalS   = 180
	MeterCheckIntervalS = 6
	MinAmperage         = 6
	MaxAmperage         = 16
	PVMode              = 4
	LoadDiffThreshold   = 500
	CurlTimeout         = 3 * time.Second
	P1CSVLogInterval    = 5 * time.Minute
)

// Config holds the execution parameters
type Config struct {
	ChargerIP          string
	ChargerTransport   string // "http" (default) or "modbus"
	ChargerPort        int
	ChargerUnit        int
	P1IP               string
	P1CSVPath          string
	PVDataDir          string
	SMALogPath         string
	MaxPowerLimitWatts int
	SafetyMarginWatts  int
	PVPhaseMode        int // Configurable phase mode: -1=do not touch (default), 0=auto/3-phase, 1=1-phase
	Latitude           float64
	Longitude          float64
	DebugMode          bool
}

// Global state variables
var (
	loopCounter int
	pvPowerW    int
	httpClient  = &http.Client{Timeout: CurlTimeout}
)

// ChargerStatus is the charger snapshot used by load management and CSV logging.
// Amp, Psm, PowerW, and EnergyWh come from Modbus. Lmo still comes from HTTP,
// because the published Modbus map has no logic-mode register.
type ChargerStatus struct {
	Lmo      *int
	Amp      *int
	Psm      *int // Phase switch mode: 0=auto/3-phase, 1=1-phase, 2=3-phase
	PowerW   int
	EnergyWh float64
}

// HomeWizardData maps the complete P1 meter API response
type HomeWizardData struct {
	ActivePowerW        float64 `json:"active_power_w"`
	TotalPowerImportKWh float64 `json:"total_power_import_kwh"`
	TotalPowerExportKWh float64 `json:"total_power_export_kwh"`
}

// loadLinuxConfig reads the system configuration file without changing the
// process environment. Explicit environment variables and CLI flags therefore
// retain a well-defined precedence over file values.
func loadLinuxConfig() map[string]string {
	values := make(map[string]string)
	if runtime.GOOS != "linux" {
		return values
	}

	configPath := "/etc/go-e-sma-homewizard-controller/go-e-sma-homewizard-controller.conf"
	file, err := os.Open(configPath)
	if err != nil {
		return values
	}
	defer file.Close()

	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		key := strings.TrimSpace(parts[0])
		value := strings.Trim(strings.TrimSpace(parts[1]), `"'`)
		if key != "" {
			values[key] = value
		}
	}
	if err := scanner.Err(); err != nil {
		log.Printf("[WARN] Failed reading config file: %v", err)
	}
	return values
}

// initConfig applies defaults, config-file values, environment variables, and
// finally CLI flags (highest priority).
func initConfig() Config {
	fileValues := loadLinuxConfig()
	value := func(key string) string {
		if env, ok := os.LookupEnv(key); ok {
			return env
		}
		return fileValues[key]
	}
	intValue := func(key string, fallback int) int {
		if raw := value(key); raw != "" {
			parsed, err := strconv.Atoi(raw)
			if err != nil {
				log.Fatalf("Invalid %s value %q: %v", key, raw, err)
			}
			return parsed
		}
		return fallback
	}
	floatValue := func(key string, fallback float64) float64 {
		if raw := value(key); raw != "" {
			parsed, err := strconv.ParseFloat(raw, 64)
			if err != nil {
				log.Fatalf("Invalid %s value %q: %v", key, raw, err)
			}
			return parsed
		}
		return fallback
	}
	stringValue := func(key, fallback string) string {
		if raw, ok := os.LookupEnv(key); ok {
			return raw
		}
		if raw, ok := fileValues[key]; ok {
			return raw
		}
		return fallback
	}

	c := Config{
		ChargerIP:          stringValue("CHARGER_IP", "192.168.1.50"),
		ChargerTransport:   strings.ToLower(stringValue("CHARGER_TRANSPORT", "http")),
		ChargerPort:        intValue("CHARGER_PORT", defaultChargerPort),
		ChargerUnit:        intValue("CHARGER_UNIT_ID", defaultChargerUnit),
		P1IP:               stringValue("P1_IP", "192.168.1.60"),
		P1CSVPath:          stringValue("P1_CSV_FILE", "p1_data.csv"),
		PVDataDir:          stringValue("PV_DATA_DIR", "pv"),
		SMALogPath:         stringValue("SMA_LOG_FILE", `C:\temp\sma-update.log`),
		MaxPowerLimitWatts: intValue("MAX_POWER_LIMIT_WATTS", 10000),
		SafetyMarginWatts:  intValue("SAFETY_MARGIN_WATTS", 300),
		PVPhaseMode:        intValue("PV_PHASE_MODE", -1),
		Latitude:           floatValue("LATITUDE", 999.0),
		Longitude:          floatValue("LONGITUDE", 999.0),
	}

	flag.StringVar(&c.ChargerIP, "charger", c.ChargerIP, "IP address of the go-e charger (Gemini, CORE, or PRO)")
	flag.StringVar(&c.ChargerTransport, "charger-transport", c.ChargerTransport, "Charger transport: http (default) or modbus")
	flag.IntVar(&c.ChargerPort, "charger-port", c.ChargerPort, "Modbus TCP port of the go-e charger (default 502)")
	flag.IntVar(&c.ChargerUnit, "charger-unit", c.ChargerUnit, "Modbus unit ID of the go-e charger (default 1)")
	flag.StringVar(&c.P1IP, "p1", c.P1IP, "IP address of the HomeWizard P1 Meter")
	flag.StringVar(&c.P1CSVPath, "p1-csv", c.P1CSVPath, "Base path to the output P1 CSV log file (leave empty to disable)")
	flag.StringVar(&c.PVDataDir, "pv-dir", c.PVDataDir, "Directory containing PV CSV files and distribution output files (leave empty to disable)")
	flag.StringVar(&c.SMALogPath, "sma-log", c.SMALogPath, "Path to the SMA log file (leave empty to disable)")
	flag.IntVar(&c.MaxPowerLimitWatts, "max-power", c.MaxPowerLimitWatts, "Maximum power limit in watts")
	flag.IntVar(&c.SafetyMarginWatts, "margin", c.SafetyMarginWatts, "Safety margin in watts")
	flag.IntVar(&c.PVPhaseMode, "pv-phase-mode", c.PVPhaseMode, "Phase mode for PV charging: -1=do not touch (default), 0=auto/3-phase, 1=1-phase only")
	flag.Float64Var(&c.Latitude, "lat", c.Latitude, "Latitude (set to enable precise sunrise calculation)")
	flag.Float64Var(&c.Longitude, "lng", c.Longitude, "Longitude (set to enable precise sunrise calculation)")
	flag.BoolVar(&c.DebugMode, "debug", false, "Enable debug output")
	flag.Parse()

	if c.ChargerTransport != "http" && c.ChargerTransport != "modbus" {
		log.Fatalf("Invalid charger transport %q: use http or modbus", c.ChargerTransport)
	}
	if c.ChargerTransport == "modbus" {
		if c.ChargerPort < 1 || c.ChargerPort > 65535 {
			log.Fatalf("Invalid CHARGER_PORT %d: must be between 1 and 65535", c.ChargerPort)
		}
		if c.ChargerUnit < 1 || c.ChargerUnit > 247 {
			log.Fatalf("Invalid CHARGER_UNIT_ID %d: must be between 1 and 247", c.ChargerUnit)
		}
	}
	return c
}

func debugLog(cfg Config, format string, v ...interface{}) {
	if cfg.DebugMode {
		log.Printf("[DEBUG] "+format, v...)
	}
}

// readPVPower extracts the most recent Total Power from the SMA log
func readPVPower(cfg Config) int {
	if cfg.SMALogPath == "" {
		return 0
	}

	file, err := os.Open(cfg.SMALogPath)
	if err != nil {
		debugLog(cfg, "SMA log file unreadable (%v), retaining last valid power: %dW", err, pvPowerW)
		return pvPowerW
	}
	defer file.Close()

	var lastValidPower string
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, "Total Power") {
			parts := strings.Split(line, "=")
			if len(parts) >= 2 {
				valFields := strings.Fields(parts[1])
				if len(valFields) >= 1 {
					lastValidPower = valFields[0]
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		debugLog(cfg, "Failed to read SMA log file (%v), retaining last valid power: %dW", err, pvPowerW)
		return pvPowerW
	}

	if lastValidPower != "" {
		if power, err := strconv.Atoi(lastValidPower); err == nil {
			return power
		}
	}

	debugLog(cfg, "Failed to parse PV power, retaining last valid value: %dW", pvPowerW)
	return pvPowerW
}

func fetchP1Data(cfg Config) (HomeWizardData, error) {
	var data HomeWizardData
	resp, err := httpClient.Get(fmt.Sprintf("http://%s/api/v1/data", cfg.P1IP))
	if err != nil {
		return data, err
	}
	defer resp.Body.Close()

	err = json.NewDecoder(resp.Body).Decode(&data)
	return data, err
}

func readHousePower(cfg Config) (int, error) {
	data, err := fetchP1Data(cfg)
	if err != nil {
		return 0, err
	}
	return int(data.ActivePowerW), nil
}

// getDailyCSVPath inserts "-YYYYMMDD" right before the file extension
func getDailyCSVPath(basePath string, t time.Time) string {
	dateStr := t.Format("-20060102")
	extIdx := strings.LastIndex(basePath, ".")
	if extIdx != -1 {
		return basePath[:extIdx] + dateStr + basePath[extIdx:]
	}
	return basePath + dateStr + ".csv"
}

// getMonthlyCSVPath inserts "-YYYYMM" right before the file extension
func getMonthlyCSVPath(basePath string, t time.Time) string {
	dateStr := t.Format("-200601")
	extIdx := strings.LastIndex(basePath, ".")
	if extIdx != -1 {
		return basePath[:extIdx] + dateStr + basePath[extIdx:]
	}
	return basePath + dateStr + ".csv"
}

// writeDailyCSVRow appends raw 5-minute interval data to the daily CSV file
func writeDailyCSVRow(targetPath string, now time.Time, data HomeWizardData, chargerTotalKWh float64, chargerPowerW int, cfg Config) {
	fileExists := true
	if _, err := os.Stat(targetPath); os.IsNotExist(err) {
		fileExists = false
	}

	file, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		debugLog(cfg, "[P1 CSV] Failed to open daily CSV file %s: %v", targetPath, err)
		return
	}
	defer file.Close()

	writer := csv.NewWriter(file)
	defer writer.Flush()

	if !fileExists {
		writer.Write([]string{"timestamp", "import_kwh", "export_kwh", "active_power_w", "charger_total_kwh", "charger_power_w"})
	}

	timestamp := now.Truncate(time.Minute).Format("2006-01-02 15:04:05")
	record := []string{
		timestamp,
		strconv.FormatFloat(data.TotalPowerImportKWh, 'f', 3, 64),
		strconv.FormatFloat(data.TotalPowerExportKWh, 'f', 3, 64),
		strconv.FormatFloat(data.ActivePowerW, 'f', 0, 64),
		strconv.FormatFloat(chargerTotalKWh, 'f', 3, 64),
		strconv.Itoa(chargerPowerW),
	}

	if err := writer.Write(record); err != nil {
		debugLog(cfg, "[P1 CSV] Failed to write daily CSV row to %s: %v", targetPath, err)
	} else {
		debugLog(cfg, "[P1 CSV] Recorded reading in %s at %s (%dW charger power)", targetPath, timestamp, chargerPowerW)
	}
}

// getStartOfDayReadings fetches the first reading from today's daily CSV file
func getStartOfDayReadings(dailyPath string) (float64, float64, float64, error) {
	file, err := os.Open(dailyPath)
	if err != nil {
		return 0, 0, 0, err
	}
	defer file.Close()

	reader := csv.NewReader(file)
	records, err := reader.ReadAll()
	if err != nil || len(records) < 2 {
		return 0, 0, 0, fmt.Errorf("insufficient records in daily CSV %s", dailyPath)
	}

	header := records[0]
	firstRow := records[1]
	if len(firstRow) < 3 {
		return 0, 0, 0, fmt.Errorf("malformed row in daily CSV %s", dailyPath)
	}

	imp, err1 := strconv.ParseFloat(firstRow[1], 64)
	exp, err2 := strconv.ParseFloat(firstRow[2], 64)

	var chg float64
	chargerColIdx := -1
	for idx, colName := range header {
		if colName == "charger_total_kwh" {
			chargerColIdx = idx
			break
		}
	}

	if chargerColIdx != -1 && len(firstRow) > chargerColIdx {
		chg, _ = strconv.ParseFloat(firstRow[chargerColIdx], 64)
	} else if len(firstRow) >= 5 {
		chg, _ = strconv.ParseFloat(firstRow[4], 64)
	}

	if err1 != nil || err2 != nil {
		return 0, 0, 0, fmt.Errorf("failed to parse start values in daily CSV %s", dailyPath)
	}

	return imp, exp, chg, nil
}

// updateMonthlyCSV upserts a single daily delta row for today in the monthly CSV
func updateMonthlyCSV(monthlyPath string, dateStr string, importKWh, exportKWh, chargerKWh float64, cfg Config) {
	var records [][]string

	if file, err := os.Open(monthlyPath); err == nil {
		reader := csv.NewReader(file)
		if existingRecords, err := reader.ReadAll(); err == nil {
			records = existingRecords
		}
		file.Close()
	}

	if len(records) == 0 || len(records[0]) == 0 || records[0][0] != "date" {
		records = append([][]string{{"date", "import_kwh", "export_kwh", "charger_kwh"}}, records...)
	}

	impStr := strconv.FormatFloat(importKWh, 'f', 3, 64)
	expStr := strconv.FormatFloat(exportKWh, 'f', 3, 64)
	chgStr := strconv.FormatFloat(chargerKWh, 'f', 3, 64)
	newRow := []string{dateStr, impStr, expStr, chgStr}

	updated := false
	for i := 1; i < len(records); i++ {
		if len(records[i]) > 0 && records[i][0] == dateStr {
			records[i] = newRow
			updated = true
			break
		}
	}

	if !updated {
		records = append(records, newRow)
	}

	file, err := os.OpenFile(monthlyPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0644)
	if err != nil {
		debugLog(cfg, "[P1 CSV] Failed to open monthly CSV file %s: %v", monthlyPath, err)
		return
	}
	defer file.Close()

	writer := csv.NewWriter(file)
	if err := writer.WriteAll(records); err != nil {
		debugLog(cfg, "[P1 CSV] Failed to write monthly CSV %s: %v", monthlyPath, err)
	} else {
		debugLog(cfg, "[P1 CSV] Updated monthly row in %s for %s: import=%s, export=%s, charger=%s", monthlyPath, dateStr, impStr, expStr, chgStr)
	}
}

func logP1ToCSV(cfg Config) {
	if cfg.P1CSVPath == "" {
		return
	}

	data, err := fetchP1Data(cfg)
	if err != nil {
		debugLog(cfg, "[P1 CSV] Failed to query meter: %v", err)
		return
	}

	var chargerPowerW int
	var chargerTotalKWh float64

	if status, err := readChargerStatus(cfg); err == nil {
		chargerPowerW = status.PowerW
		chargerTotalKWh = status.EnergyWh / 1000.0
	} else {
		debugLog(cfg, "[P1 CSV] Failed to query charger status: %v", err)
	}

	now := time.Now()
	dailyPath := getDailyCSVPath(cfg.P1CSVPath, now)

	writeDailyCSVRow(dailyPath, now, data, chargerTotalKWh, chargerPowerW, cfg)

	startImport, startExport, startCharger, err := getStartOfDayReadings(dailyPath)
	if err != nil {
		startImport = data.TotalPowerImportKWh
		startExport = data.TotalPowerExportKWh
		startCharger = chargerTotalKWh
	}

	dailyImport := data.TotalPowerImportKWh - startImport
	if dailyImport < 0 {
		dailyImport = 0
	}
	dailyExport := data.TotalPowerExportKWh - startExport
	if dailyExport < 0 {
		dailyExport = 0
	}
	dailyCharger := chargerTotalKWh - startCharger
	if dailyCharger < 0 {
		dailyCharger = 0
	}

	monthlyPath := getMonthlyCSVPath(cfg.P1CSVPath, now)
	dateStr := now.Format("2006-01-02")
	updateMonthlyCSV(monthlyPath, dateStr, dailyImport, dailyExport, dailyCharger, cfg)
}

func startP1CSVLogger(cfg Config, stopChan <-chan struct{}) {
	if cfg.P1CSVPath == "" {
		return
	}

	log.Printf("[INFO] P1 CSV Logging active -> %s (Daily interval & Monthly daily totals)", cfg.P1CSVPath)

	for {
		now := time.Now()
		nextInterval := now.Truncate(P1CSVLogInterval).Add(P1CSVLogInterval)
		sleepDuration := time.Until(nextInterval)

		select {
		case <-stopChan:
			return
		case <-time.After(sleepDuration):
			logP1ToCSV(cfg)
		}
	}
}

func readChargerStatus(cfg Config) (ChargerStatus, error) {
	if cfg.ChargerTransport == "modbus" {
		status, err := readChargerModbus(cfg)
		if err != nil {
			return status, err
		}
		lmo, err := readLogicMode(cfg)
		if err != nil {
			debugLog(cfg, "Logic mode unavailable over HTTP, load management assumes non-PV mode: %v", err)
			return status, nil
		}
		status.Lmo = &lmo
		return status, nil
	}
	return readHTTPChargerStatus(cfg)
}

// readHTTPChargerStatus preserves the original HTTP-based charger status path.
func readHTTPChargerStatus(cfg Config) (ChargerStatus, error) {
	var status ChargerStatus
	resp, err := httpClient.Get(fmt.Sprintf("http://%s/api/status?filter=lmo,amp,psm,nrg,eto", cfg.ChargerIP))
	if err != nil {
		return status, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return status, fmt.Errorf("charger HTTP status: %s", resp.Status)
	}
	var body struct {
		Lmo *int      `json:"lmo"`
		Amp *int      `json:"amp"`
		Psm *int      `json:"psm"`
		Nrg []float64 `json:"nrg"`
		Eto *float64  `json:"eto"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return status, err
	}
	status.Lmo, status.Amp, status.Psm = body.Lmo, body.Amp, body.Psm
	if len(body.Nrg) > 11 {
		status.PowerW = int(body.Nrg[11])
	}
	if body.Eto != nil {
		status.EnergyWh = *body.Eto
	}
	return status, nil
}

// readLogicMode reads HTTP key lmo. The published Modbus map has no register for it.
func readLogicMode(cfg Config) (int, error) {
	resp, err := httpClient.Get(fmt.Sprintf("http://%s/api/status?filter=lmo", cfg.ChargerIP))
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("charger HTTP status: %s", resp.Status)
	}

	var body struct {
		Lmo *int `json:"lmo"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return 0, err
	}
	if body.Lmo == nil {
		return 0, fmt.Errorf("logic mode missing")
	}
	return *body.Lmo, nil
}

// sendPVData writes grid and PV power. go-e publishes no Modbus registers for
// pGrid, pPv, or pAkku, so this stays on the local HTTP API.
func sendPVData(cfg Config, housePower, pvPower int) error {
	v := url.Values{}
	v.Add("ids", fmt.Sprintf(`{"pGrid":%d,"pPv":%d,"pAkku":0}`, housePower, pvPower))

	reqUrl := fmt.Sprintf("http://%s/api/set?%s", cfg.ChargerIP, v.Encode())
	resp, err := httpClient.Get(reqUrl)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	debugLog(cfg, "Sent grid/PV data to charger: pGrid=%d, pPv=%d", housePower, pvPower)
	return nil
}

func runLoadManagement(cfg Config, targetLimitWatts, wattPerAmp int) {
	status, err := readChargerStatus(cfg)
	if err != nil {
		debugLog(cfg, "Failed to read charger status: %v", err)
		return
	}

	chargerMode := 1
	if status.Lmo != nil {
		chargerMode = *status.Lmo
	}
	chargerAmp := 6
	if status.Amp != nil {
		chargerAmp = *status.Amp
	}
	chargerPsm := 0
	if status.Psm != nil {
		chargerPsm = *status.Psm
	}
	chargerPower := status.PowerW

	if chargerMode != PVMode || chargerPower > 4400 {
		// Restore automatic phase switching (allow 3-phase) only if phase mode control is explicitly enabled (!= -1)
		if cfg.PVPhaseMode != -1 && chargerPsm != 0 {
			log.Println("[INFO] Restoring automatic phase switching (3-phase allowed)")
			setChargerPhaseMode(cfg, 0)
		}

		housePower, err := readHousePower(cfg)
		if err != nil {
			debugLog(cfg, "Failed to read house power: %v", err)
			return
		}

		otherPower := housePower - chargerPower
		//	if otherPower < 0 {
		//		otherPower = 0
		//	}

		availablePower := targetLimitWatts - otherPower
		newAmp := availablePower / wattPerAmp

		if chargerPower > 0 {
			loadDiff := (chargerAmp * wattPerAmp) - chargerPower
			if loadDiff >= LoadDiffThreshold {
				newAmp++
			}
		}

		if newAmp > MaxAmperage {
			newAmp = MaxAmperage
		}
		if newAmp < MinAmperage {
			newAmp = MinAmperage
		}

		if newAmp != chargerAmp {
			log.Printf("[INFO] Adjusting charger: %dA -> %dA (~%dW)", chargerAmp, newAmp, newAmp*wattPerAmp)
			setChargerAmperage(cfg, newAmp)
		}
	} else {
		// In PV Mode (under 4.4kW threshold): Set 16A and apply configured phase mode if specified (!= -1)
		if chargerAmp != MaxAmperage {
			setChargerAmperage(cfg, MaxAmperage)
		}
		if cfg.PVPhaseMode != -1 && chargerPsm != cfg.PVPhaseMode {
			log.Printf("[INFO] PV Mode detected: Setting charger phase mode to psm=%d", cfg.PVPhaseMode)
			setChargerPhaseMode(cfg, cfg.PVPhaseMode)
		}
	}
}

func runPVCharging(cfg Config) {
	if cfg.SMALogPath != "" && pvPowerW <= 0 {
		debugLog(cfg, "No PV power available, skipping update")
		return
	}

	housePower, err := readHousePower(cfg)
	if err != nil {
		debugLog(cfg, "Skipping charger update: invalid house power (%v)", err)
		return
	}

	sendPVData(cfg, housePower, pvPowerW)
}

func parsePVCSVNumber(value string) (float64, bool) {
	value = strings.TrimSpace(strings.TrimPrefix(value, "\ufeff"))
	if strings.Contains(value, ",") && strings.Contains(value, ".") {
		lastComma := strings.LastIndex(value, ",")
		lastDot := strings.LastIndex(value, ".")
		if lastComma > lastDot {
			value = strings.ReplaceAll(strings.ReplaceAll(value, ".", ""), ",", ".")
		} else {
			value = strings.ReplaceAll(value, ",", "")
		}
	} else {
		value = strings.Replace(value, ",", ".", 1)
	}
	parsed, err := strconv.ParseFloat(value, 64)
	return parsed, err == nil
}

func readPVCSVRows(path string, valueIndex int, callback func([]string, float64)) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	reader := csv.NewReader(file)
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	reader.ReuseRecord = false
	reader.Comma = ';'

	firstLine, err := bufio.NewReader(file).ReadString('\n')
	if err != nil && err != io.EOF {
		return err
	}
	if !strings.Contains(firstLine, ";") && strings.Contains(firstLine, ",") {
		reader.Comma = ','
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	reader = csv.NewReader(file)
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	reader.ReuseRecord = false
	if strings.Contains(firstLine, ";") || strings.HasPrefix(strings.TrimSpace(firstLine), "sep=;") {
		reader.Comma = ';'
	} else {
		reader.Comma = ','
	}
	for {
		row, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil || len(row) <= valueIndex {
			continue
		}
		value, valid := parsePVCSVNumber(row[valueIndex])
		if valid {
			callback(row, value)
		}
	}
	return nil
}

func writePVDistribution(path string, rows [][]string) error {
	temporaryPath := path + ".tmp"
	file, err := os.OpenFile(temporaryPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}

	writer := csv.NewWriter(file)
	writer.Comma = ';'
	err = writer.WriteAll(rows)
	file.Close()
	if err != nil {
		os.Remove(temporaryPath)
		return err
	}
	return os.Rename(temporaryPath, path)
}

func createYearlyPVDistribution(dir string, now time.Time) error {
	monthlyProduction := make(map[int]float64)
	monthCounts := make(map[int]int)
	for year := now.Year() - 5; year < now.Year(); year++ {
		for month := 1; month <= 12; month++ {
			path := filepath.Join(dir, fmt.Sprintf("pv_data-%04d%02d.csv", year, month))
			var monthTotal float64
			if err := readPVCSVRows(path, 2, func(row []string, value float64) {
				if _, err := time.Parse("02.01.2006", strings.TrimSpace(row[0])); err == nil {
					monthTotal += value
				}
			}); err != nil {
				continue
			}
			if monthTotal > 0 {
				monthlyProduction[month] += monthTotal
				monthCounts[month]++
			}
		}
	}

	rows := [][]string{{"month", "production"}}
	for month := 1; month <= 12; month++ {
		if monthCounts[month] > 0 {
			rows = append(rows, []string{strconv.Itoa(month), strconv.FormatFloat(monthlyProduction[month]/float64(monthCounts[month]), 'f', 3, 64)})
		}
	}
	if len(rows) == 1 {
		return fmt.Errorf("no PV yearly data found")
	}
	return writePVDistribution(filepath.Join(dir, "yearly-distribution.csv"), rows)
}

func ensurePVDistributions(cfg Config) {
	if cfg.PVDataDir == "" {
		return
	}
	if _, err := os.Stat(cfg.PVDataDir); err != nil {
		debugLog(cfg, "PV data directory unavailable (%v)", err)
		return
	}
	now := time.Now()
	for name, create := range map[string]func(string, time.Time) error{
		"yearly-distribution.csv": createYearlyPVDistribution,
	} {
		path := filepath.Join(cfg.PVDataDir, name)
		if _, err := os.Stat(path); err == nil {
			continue
		}
		if err := create(cfg.PVDataDir, now); err != nil {
			debugLog(cfg, "Could not create %s: %v", path, err)
		} else {
			log.Printf("[INFO] Created PV distribution file: %s", path)
		}
	}
}

func main() {
	cfg := initConfig()
	ensurePVDistributions(cfg)
	targetLimitWatts := cfg.MaxPowerLimitWatts - cfg.SafetyMarginWatts
	wattPerAmp := Phases * Voltage

	log.Println("[INFO] Starting Cross-Platform Controller...")
	logChargerTransport(cfg)
	log.Printf("[INFO] Meter IP: %s", cfg.P1IP)
	log.Printf("[INFO] Power limit: %dW | Watt/Amp: %dW | PV Phase Mode: %d", targetLimitWatts, wattPerAmp, cfg.PVPhaseMode)
	if cfg.SMALogPath == "" {
		log.Println("[INFO] SMA Log parsing is DISABLED")
	}
	if cfg.Latitude != 999.0 && cfg.Longitude != 999.0 {
		log.Printf("[INFO] Coordinates supplied: %.4f, %.4f", cfg.Latitude, cfg.Longitude)
	}

	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)

	stopCSVChan := make(chan struct{})
	go startP1CSVLogger(cfg, stopCSVChan)

	ticker := time.NewTicker(LoopIntervalS * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-sigChan:
			log.Println("[INFO] Shutting down gracefully")
			close(stopCSVChan)
			closeChargerModbus()
			return
		case <-ticker.C:
			if loopCounter%PVUpdateIntervalS == 0 {
				pvPowerW = readPVPower(cfg)
				if cfg.SMALogPath != "" {
					debugLog(cfg, "Updated PV power: %dW", pvPowerW)
				}
			}

			if loopCounter%MeterCheckIntervalS == 0 {
				runLoadManagement(cfg, targetLimitWatts, wattPerAmp)
			}

			runPVCharging(cfg)

			loopCounter++
		}
	}
}
