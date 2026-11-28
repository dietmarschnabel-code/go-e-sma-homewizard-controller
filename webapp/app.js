/* ==========================================================================
   Solar Energy Dashboard - Main Application Logic (app.js)
   ========================================================================== */

// Timezone Configuration: Defaults to 'Europe/Vienna' in localStorage if not previously set
if (!localStorage.getItem('app_timezone')) {
    localStorage.setItem('app_timezone', 'Europe/Vienna');
}

const CONFIG_TIMEZONE = localStorage.getItem('app_timezone') || 'Europe/Vienna';

function getAppTimeZone() {
    if (CONFIG_TIMEZONE && CONFIG_TIMEZONE !== 'auto') {
        return CONFIG_TIMEZONE;
    }
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Vienna';
}

function getTimeZoneParts(date = getServerNow(), timeZone = getAppTimeZone()) {
    const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });

    const parts = Object.fromEntries(
        formatter.formatToParts(date).map(p => [p.type, p.value])
    );

    return {
        year: parseInt(parts.year, 10),
        month: parseInt(parts.month, 10),
        day: parseInt(parts.day, 10),
        hour: parseInt(parts.hour, 10),
        minute: parseInt(parts.minute, 10),
        second: parseInt(parts.second, 10)
    };
}

let currentView = 'daily';
let chartInstance = null;
let statusClockInterval = null;
let canViewYield = false;

// Server Time Offset Tracking (in milliseconds)
let serverTimeOffsetMs = 0;

const SYSTEM_START_DATE = new Date(2011, 8, 27); 

// Status LED Timeout Thresholds (in minutes)
const PV_LED_RED_MINS = 46;
const PV_LED_YELLOW_MINS = 31;
const DEFAULT_LED_RED_MINS = 11;
const DEFAULT_LED_YELLOW_MINS = 6;

function translate(key) {
    return (typeof t === 'function') ? t(key) : key;
}

function getServerNow() {
    return new Date(Date.now() + serverTimeOffsetMs);
}

async function initializeYieldAccess() {
    try {
        const response = await fetch('index.html', {
            method: 'HEAD',
            credentials: 'same-origin',
            cache: 'no-store'
        });
        canViewYield = response.headers.get('X-Yield-Access') === 'true';
    } catch (error) {
        canViewYield = false;
    }

    const yieldCard = document.getElementById('yield-card');
    if (yieldCard) yieldCard.classList.toggle('hidden', !canViewYield);
}

function parseLocalDate(dateString) {
    if (!dateString) return getServerNow();
    const [year, month, day] = dateString.split('-').map(Number);
    return new Date(year, month - 1, day);
}

function setMetric(metricId, value, unit, forecastValue = null, decimals = 1) {
    const metricEl = document.getElementById(metricId);
    if (metricEl) metricEl.textContent = `${value.toFixed(decimals)} ${unit}`;

    const forecastEl = document.getElementById(metricId.replace('-metric', '-forecast'));
    if (!forecastEl) return;

    if (forecastValue !== null && Number.isFinite(forecastValue)) {
        forecastEl.textContent = `${translate('forecast')} ${forecastValue.toFixed(decimals)} ${unit}`;
        forecastEl.classList.remove('hidden');
    } else {
        forecastEl.textContent = '';
        forecastEl.classList.add('hidden');
    }
}

function formatYieldMetric(totalYield, totalPvGenerationKwh, compactMode = false) {
    if (!Number.isFinite(totalYield)) return '0.00 €';
    const avgPricePerKwh = totalPvGenerationKwh > 0 ? totalYield / totalPvGenerationKwh : 0;
    const priceText = `${avgPricePerKwh.toFixed(2)} €/kWh`;
    if (compactMode) {
        return `${totalYield.toFixed(2)} €`;
    }
    return `${totalYield.toFixed(2)} € • ${priceText}`;
}

function getElapsedDayFraction(now = getServerNow()) {
    const tzParts = getTimeZoneParts(now);
    const seconds = tzParts.hour * 3600 + tzParts.minute * 60 + tzParts.second;
    return Math.max(1 / 24, Math.min(1, seconds / 86400));
}

function getPeriodProgress(period, date = getServerNow()) {
    if (period === 'day') return getElapsedDayFraction(date);

    const tzParts = getTimeZoneParts(date);
    const start = new Date(tzParts.year, period === 'month' ? tzParts.month - 1 : 0, 1);
    const end = period === 'month'
        ? new Date(tzParts.year, tzParts.month, 1)
        : new Date(tzParts.year + 1, 0, 1);
    const elapsed = Math.max(0, date - start);
    const duration = end - start;
    return Math.max(1 / (duration / 86400000), Math.min(1, elapsed / duration));
}

function forecastValue(value, period, date = getServerNow()) {
    const progress = getPeriodProgress(period, date);
    return value > 0 ? value / progress : null;
}

function typicalPVForecast(period, date, distributions) {
    const tzParts = getTimeZoneParts(date);
    const monthlyKWh = distributions.yearly[tzParts.month];
    if (!Number.isFinite(monthlyKWh)) return null;
    if (period === 'month') return monthlyKWh;
    if (period === 'year') {
        return Object.values(distributions.yearly).reduce((sum, value) => sum + value, 0);
    }
    if (period === 'day') {
        return monthlyKWh / new Date(tzParts.year, tzParts.month, 0).getDate();
    }
    return null;
}

function typicalPVHourlyPower(date, hour, distributions) {
    const dailyKWh = typicalPVForecast('day', date, distributions);
    const hourlyShare = distributions.daily[hour];
    if (!Number.isFinite(dailyKWh) || !Number.isFinite(hourlyShare)) return null;
    return dailyKWh * hourlyShare * 1000;
}

function interpolatedPVPower(date, time, distributions) {
    const [hourString, minuteString] = time.split(':');
    const hour = parseInt(hourString, 10);
    const minute = parseInt(minuteString, 10);
    const currentPower = typicalPVHourlyPower(date, hour, distributions);
    const nextPower = typicalPVHourlyPower(date, (hour + 1) % 24, distributions);
    if (!Number.isFinite(currentPower) || !Number.isFinite(nextPower) || !Number.isFinite(minute)) {
        return null;
    }
    return currentPower + (nextPower - currentPower) * (minute / 60);
}

function getRemainingDailyPVShare(date, distributions) {
    const tzParts = getTimeZoneParts(date);
    const currentHour = tzParts.hour;
    const hourFractionRemaining = 1 - (tzParts.minute * 60 + tzParts.second) / 3600;
    return Object.entries(distributions.daily).reduce((sum, [hour, share]) => {
        const hourNumber = parseInt(hour, 10);
        if (hourNumber > currentHour) return sum + share;
        if (hourNumber === currentHour) return sum + share * hourFractionRemaining;
        return sum;
    }, 0);
}

function correctedPVForecast(actualValue, period, date, distributions) {
    if (!Number.isFinite(actualValue)) return null;

    const tzParts = getTimeZoneParts(date);
    const typicalDaily = typicalPVForecast('day', date, distributions);
    if (!Number.isFinite(typicalDaily)) return null;

    if (period === 'day') {
        const remainingShare = getRemainingDailyPVShare(date, distributions);
        return actualValue + typicalDaily * remainingShare;
    }

    if (period === 'month') {
        const daysInMonth = new Date(tzParts.year, tzParts.month, 0).getDate();
        const remainingDays = daysInMonth - tzParts.day;
        const remainingToday = typicalDaily * getRemainingDailyPVShare(date, distributions);
        return actualValue + remainingToday + typicalDaily * remainingDays;
    }

    if (period === 'year') {
        const currentMonth = tzParts.month;
        const currentMonthTypical = distributions.yearly[currentMonth];
        if (!Number.isFinite(currentMonthTypical)) return null;

        const daysInMonth = new Date(tzParts.year, currentMonth, 0).getDate();
        const elapsedDays = tzParts.day - 1;
        const remainingCurrentMonth = currentMonthTypical * (
            (daysInMonth - elapsedDays - 1) / daysInMonth
        ) + typicalDaily * getRemainingDailyPVShare(date, distributions);
        const remainingMonths = Object.entries(distributions.yearly)
            .filter(([month]) => parseInt(month, 10) > currentMonth)
            .reduce((sum, [, value]) => sum + value, 0);
        return actualValue + remainingCurrentMonth + remainingMonths;
    }

    return null;
}

function initYearSelector() {
    const yearSelect = document.getElementById('year-select');
    if (!yearSelect) return;
    
    const tzParts = getTimeZoneParts(getServerNow());
    const currentYear = tzParts.year;
    yearSelect.innerHTML = '';
    
    for (let y = currentYear; y >= 2011; y--) {
        const opt = document.createElement('option');
        opt.value = y;
        opt.textContent = y;
        yearSelect.appendChild(opt);
    }
}

function initTheme() {
    const savedTheme = localStorage.getItem('theme') || 'dark';
    setTheme(savedTheme, false);
}

function setTheme(theme, redraw = true) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);

    const darkBtn = document.getElementById('theme-btn-dark');
    const lightBtn = document.getElementById('theme-btn-light');

    if (darkBtn && lightBtn) {
        darkBtn.classList.toggle('active', theme === 'dark');
        lightBtn.classList.toggle('active', theme === 'light');
    }

    if (redraw) {
        updateDashboard();
    }
}

function switchView(viewMode) {
    currentView = viewMode;

    document.querySelectorAll('.view-toggle .toggle-btn').forEach(btn => btn.classList.remove('active'));
    const activeBtn = document.getElementById(`btn-${viewMode}`);
    if (activeBtn) activeBtn.classList.add('active');

    const dateSelect = document.getElementById('date-select');
    const monthSelect = document.getElementById('month-select');
    const yearSelect = document.getElementById('year-select');
    const dateNavContainer = document.querySelector('.date-picker-container');

    if (dateSelect) dateSelect.classList.add('hidden');
    if (monthSelect) monthSelect.classList.add('hidden');
    if (yearSelect) yearSelect.classList.add('hidden');

    if (dateNavContainer) {
        if (viewMode === 'total') {
            dateNavContainer.classList.add('hidden');
        } else {
            dateNavContainer.classList.remove('hidden');
        }
    }

    if (viewMode === 'daily' && dateSelect) dateSelect.classList.remove('hidden');
    if (viewMode === 'monthly' && monthSelect) monthSelect.classList.remove('hidden');
    if (viewMode === 'yearly' && yearSelect) yearSelect.classList.remove('hidden');

    updateDashboard();
}

function navigateDate(direction) {
    if (currentView === 'daily') {
        const datePicker = document.getElementById('date-select');
        if (!datePicker) return;
        const currentDate = parseLocalDate(datePicker.value);
        currentDate.setDate(currentDate.getDate() + direction);
        
        const yyyy = currentDate.getFullYear();
        const mm = String(currentDate.getMonth() + 1).padStart(2, '0');
        const dd = String(currentDate.getDate()).padStart(2, '0');
        datePicker.value = `${yyyy}-${mm}-${dd}`;
    } else if (currentView === 'monthly') {
        const monthPicker = document.getElementById('month-select');
        if (!monthPicker) return;
        const [yearStr, monthStr] = monthPicker.value.split('-');
        let year = parseInt(yearStr, 10);
        let month = parseInt(monthStr, 10) - 1 + direction;

        const targetDate = new Date(year, month, 1);
        const yyyy = targetDate.getFullYear();
        const mm = String(targetDate.getMonth() + 1).padStart(2, '0');
        monthPicker.value = `${yyyy}-${mm}`;
    } else if (currentView === 'yearly') {
        const yearPicker = document.getElementById('year-select');
        if (!yearPicker) return;
        const currentYear = parseInt(yearPicker.value, 10);
        const targetYear = currentYear + direction;
        
        const optionExists = Array.from(yearPicker.options).some(opt => parseInt(opt.value, 10) === targetYear);
        if (optionExists) {
            yearPicker.value = targetYear;
        }
    }

    updateDashboard();
}

async function updateDashboard() {
    if (currentView === 'daily') {
        await renderDailyView();
    } else if (currentView === 'monthly') {
        await renderMonthlyView();
    } else if (currentView === 'yearly') {
        await renderYearlyView();
    } else if (currentView === 'total') {
        await renderTotalView();
    }
}

// --- DAILY DATA INTERPOLATION HELPERS ---
const SHORT_GAP_MAX_SLOTS = 3; // <= 15 minutes (3 x 5-min slots) uses linear interpolation
const REFERENCE_HISTORY_DAYS = 7;
const MAX_REASONABLE_POWER_W = 50000;
const p1DailyCache = new Map();

function timeToMinutes(timeStr) {
    if (!timeStr || !timeStr.includes(':')) return null;
    const [h, m] = timeStr.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
}

function minutesToTime(totalMinutes) {
    const wrapped = ((totalMinutes % (24 * 60)) + (24 * 60)) % (24 * 60);
    const h = Math.floor(wrapped / 60);
    const m = wrapped % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

function buildDailyTimeLabels(timeMap) {
    let minMinutes = Infinity;
    let maxMinutes = -Infinity;

    for (const key of timeMap.keys()) {
        const mins = timeToMinutes(key);
        if (mins !== null) {
            if (mins < minMinutes) minMinutes = mins;
            if (mins > maxMinutes) maxMinutes = mins;
        }
    }

    if (!isFinite(minMinutes) || !isFinite(maxMinutes)) return [];

    const labels = [];
    for (let m = minMinutes; m <= maxMinutes; m += 5) {
        labels.push(minutesToTime(m));
    }
    return labels;
}

function findP1Gaps(labels, timeMap) {
    const gaps = [];
    let prevIdx = null;

    for (let i = 0; i < labels.length; i++) {
        const slot = timeMap.get(labels[i]);
        const hasP1 = slot && slot.grid !== null;
        if (hasP1) {
            if (prevIdx !== null && i - prevIdx > 1) {
                gaps.push({ prevIdx, nextIdx: i, count: i - prevIdx - 1 });
            }
            prevIdx = i;
        }
    }
    return gaps;
}

async function fetchCachedP1Daily(date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const key = `${yyyy}${mm}${dd}`;

    if (p1DailyCache.has(key)) return p1DailyCache.get(key);
    const data = await fetchP1DailyData(date);

    const now = typeof getServerNow === 'function' ? getServerNow() : new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (date < todayStart) {
        p1DailyCache.set(key, data);
    }
    return data;
}

async function buildP1ReferenceProfile(selectedDate, numDays = REFERENCE_HISTORY_DAYS) {
    const dayPromises = [];
    for (let offset = 1; offset <= numDays; offset++) {
        const d = new Date(selectedDate);
        d.setDate(d.getDate() - offset);
        dayPromises.push(fetchCachedP1Daily(d));
    }

    const daysData = await Promise.all(dayPromises);
    const agg = new Map();

    daysData.forEach(records => {
        // Aggregate per day first so high-frequency days don't outweigh sparse days
        const dayBuckets = new Map();
        records.forEach(r => {
            const timeKey = typeof roundTo5Minutes === 'function' ? roundTo5Minutes(r.timeOnly) : r.timeOnly;
            if (!timeKey) return;
            const b = dayBuckets.get(timeKey) || { gridSum: 0, chargerSum: 0, count: 0 };
            b.gridSum += r.active_power_w;
            b.chargerSum += (r.charger_power_w || 0);
            b.count += 1;
            dayBuckets.set(timeKey, b);
        });

        dayBuckets.forEach((b, timeKey) => {
            const entry = agg.get(timeKey) || { gridSum: 0, chargerSum: 0, days: 0 };
            entry.gridSum += b.gridSum / b.count;
            entry.chargerSum += b.chargerSum / b.count;
            entry.days += 1;
            agg.set(timeKey, entry);
        });
    });

    const refMap = new Map();
    agg.forEach((entry, timeKey) => {
        refMap.set(timeKey, {
            grid: entry.gridSum / entry.days,
            charger: entry.chargerSum / entry.days
        });
    });
    return refMap;
}

function buildReferenceSeriesForGap(labels, prevIdx, nextIdx, refMap, field) {
    if (!refMap || refMap.size === 0) return null;

    const totalPoints = nextIdx - prevIdx + 1;
    const raw = new Array(totalPoints).fill(null);
    let validInterior = 0;

    for (let k = 0; k < totalPoints; k++) {
        const refSlot = refMap.get(labels[prevIdx + k]);
        if (refSlot && refSlot[field] !== null && refSlot[field] !== undefined) {
            raw[k] = refSlot[field];
            if (k > 0 && k < totalPoints - 1) validInterior++;
        }
    }

    const gapCount = totalPoints - 2;
    if (validInterior === 0 || validInterior < Math.ceil(gapCount * 0.5)) return null;

    // Fill any missing edge/interior points in the reference series linearly
    const firstValid = raw.findIndex(v => v !== null);
    for (let k = 0; k < firstValid; k++) raw[k] = raw[firstValid];
    let lastValid = raw.length - 1;
    while (lastValid >= 0 && raw[lastValid] === null) lastValid--;
    for (let k = lastValid + 1; k < raw.length; k++) raw[k] = raw[lastValid];

    let prev = 0;
    for (let k = 1; k < raw.length; k++) {
        if (raw[k] !== null) {
            if (k - prev > 1) {
                for (let j = prev + 1; j < k; j++) {
                    const u = (j - prev) / (k - prev);
                    raw[j] = raw[prev] + (raw[k] - raw[prev]) * u;
                }
            }
            prev = k;
        }
    }

    return raw;
}

function interpolateLongSeries(prevVal, nextVal, gapCount, refSeries, targetAvgW, minVal = -Infinity) {
    const denom = gapCount + 1;
    const base = new Array(gapCount);
    const sinWeights = new Array(gapCount);
    let baseSum = 0;
    let sinSum = 0;

    for (let k = 1; k <= gapCount; k++) {
        const u = k / denom;
        const linear = prevVal + (nextVal - prevVal) * u;
        let shape = 0;
        if (refSeries) {
            const refLinear = refSeries[0] + (refSeries[gapCount + 1] - refSeries[0]) * u;
            shape = refSeries[k] - refLinear;
        }
        const val = linear + shape;
        const w = Math.sin(Math.PI * u);
        base[k - 1] = val;
        sinWeights[k - 1] = w;
        baseSum += val;
        sinSum += w;
    }

    let deltaOffset = 0;
    if (targetAvgW !== null && sinSum > 0) {
        const baseMean = baseSum / gapCount;
        const sinMean = sinSum / gapCount;
        deltaOffset = (targetAvgW - baseMean) / sinMean;
    }

    return base.map((val, idx) => {
        const adjusted = val + deltaOffset * sinWeights[idx];
        return Math.round(Math.max(minVal, adjusted));
    });
}

function interpolateDailyData(labels, timeMap, gaps, refMap) {
    labels.forEach(t => {
        if (!timeMap.has(t)) {
            timeMap.set(t, { pv: null, grid: null, charger: null });
        }
    });

    gaps.forEach(({ prevIdx, nextIdx, count }) => {
        const prevSlot = timeMap.get(labels[prevIdx]);
        const nextSlot = timeMap.get(labels[nextIdx]);
        const prevGrid = prevSlot.grid;
        const nextGrid = nextSlot.grid;
        const prevCharger = prevSlot.charger !== null ? prevSlot.charger : 0;
        const nextCharger = nextSlot.charger !== null ? nextSlot.charger : 0;

        if (count <= SHORT_GAP_MAX_SLOTS) {
            for (let k = 1; k <= count; k++) {
                const u = k / (count + 1);
                const slot = timeMap.get(labels[prevIdx + k]);
                slot.grid = Math.round(prevGrid + (nextGrid - prevGrid) * u);
                slot.charger = Math.round(Math.max(0, prevCharger + (nextCharger - prevCharger) * u));
                slot.gridInterpolated = true;
                slot.chargerInterpolated = true;
            }
            return;
        }

        const durationHours = (nextIdx - prevIdx) * (5 / 60);
        let targetGridAvgW = null;
        if (
            prevSlot.import_kwh != null && nextSlot.import_kwh != null &&
            prevSlot.export_kwh != null && nextSlot.export_kwh != null &&
            nextSlot.import_kwh >= prevSlot.import_kwh &&
            nextSlot.export_kwh >= prevSlot.export_kwh &&
            durationHours > 0
        ) {
            const netKWh = (nextSlot.import_kwh - prevSlot.import_kwh) - (nextSlot.export_kwh - prevSlot.export_kwh);
            const avgW = (netKWh * 1000) / durationHours;
            if (Math.abs(avgW) <= MAX_REASONABLE_POWER_W) {
                targetGridAvgW = avgW;
            }
        }

        let targetChargerAvgW = null;
        let chargerZeroEnergy = false;
        if (
            prevSlot.charger_total_kwh != null && nextSlot.charger_total_kwh != null &&
            nextSlot.charger_total_kwh >= prevSlot.charger_total_kwh &&
            durationHours > 0
        ) {
            const chgKWh = nextSlot.charger_total_kwh - prevSlot.charger_total_kwh;
            if (chgKWh <= 0.001) {
                chargerZeroEnergy = true;
                targetChargerAvgW = 0;
            } else {
                const avgW = (chgKWh * 1000) / durationHours;
                if (avgW <= MAX_REASONABLE_POWER_W) {
                    targetChargerAvgW = avgW;
                }
            }
        }

        const refGrid = buildReferenceSeriesForGap(labels, prevIdx, nextIdx, refMap, 'grid');
        const gridValues = interpolateLongSeries(prevGrid, nextGrid, count, refGrid, targetGridAvgW);

        let chargerValues;
        if (chargerZeroEnergy) {
            chargerValues = new Array(count).fill(0);
        } else {
            const refCharger = buildReferenceSeriesForGap(labels, prevIdx, nextIdx, refMap, 'charger');
            chargerValues = interpolateLongSeries(prevCharger, nextCharger, count, refCharger, targetChargerAvgW, 0);
        }

        for (let k = 1; k <= count; k++) {
            const slot = timeMap.get(labels[prevIdx + k]);
            slot.grid = gridValues[k - 1];
            slot.charger = chargerValues[k - 1];
            slot.gridInterpolated = true;
            slot.chargerInterpolated = true;
        }
    });

    // Interpolate short PV gaps (<= 15 min) when both neighbors have positive generation
    let prevPvIdx = null;
    for (let i = 0; i < labels.length; i++) {
        const slot = timeMap.get(labels[i]);
        if (slot.pv !== null) {
            if (prevPvIdx !== null && i - prevPvIdx > 1 && (i - prevPvIdx - 1) <= SHORT_GAP_MAX_SLOTS) {
                const prevPv = timeMap.get(labels[prevPvIdx]).pv;
                const nextPv = slot.pv;
                if (prevPv > 0 && nextPv > 0) {
                    const gapLen = i - prevPvIdx - 1;
                    for (let k = 1; k <= gapLen; k++) {
                        const u = k / (gapLen + 1);
                        timeMap.get(labels[prevPvIdx + k]).pv = Math.round(prevPv + (nextPv - prevPv) * u);
                    }
                }
            }
            prevPvIdx = i;
        }
    }
}

// --- DAILY VIEW ---
async function renderDailyView() {
    const datePicker = document.getElementById('date-select');
    const selectedDate = parseLocalDate(datePicker ? datePicker.value : '');
    const year = selectedDate.getFullYear();
    const month = selectedDate.getMonth() + 1;
    const day = selectedDate.getDate();

    const [p1Data, pvData, pvMonthly, distributions, prices] = await Promise.all([
        fetchP1DailyData(selectedDate),
        fetchPVDailyData(selectedDate),
        fetchPVMonthlyData(year, month),
        fetchPVDistributions(),
        getPricesForDate(selectedDate)
    ]);

    const pvTitleEl = document.getElementById('kpi-pv-title');
    if (pvTitleEl) pvTitleEl.textContent = translate('pvGenToday');
    const gridTitleEl = document.getElementById('kpi-grid-title');
    if (gridTitleEl) gridTitleEl.textContent = translate('gridActivePower');
    const yieldTitleEl = document.getElementById('kpi-yield-title');
    if (yieldTitleEl) yieldTitleEl.textContent = translate('yieldToday');
    const importTitleEl = document.getElementById('kpi-import-title');
    if (importTitleEl) importTitleEl.textContent = translate('importToday');
    const exportTitleEl = document.getElementById('kpi-export-title');
    if (exportTitleEl) exportTitleEl.textContent = translate('exportToday');
    const chargerTitleEl = document.getElementById('kpi-charger-title');
    if (chargerTitleEl) chargerTitleEl.textContent = translate('chargerToday');

    const dailyPVTotal = pvMonthly[day] || 0;
    const now = getServerNow();
    const nowParts = getTimeZoneParts(now);
    const isToday = selectedDate.getFullYear() === nowParts.year
        && (selectedDate.getMonth() + 1) === nowParts.month
        && selectedDate.getDate() === nowParts.day;

    const latestP1 = p1Data.length > 0 ? p1Data[p1Data.length - 1] : null;
    const firstP1 = p1Data.length > 0 ? p1Data[0] : null;

    const gridPower = latestP1 ? latestP1.active_power_w : 0;
    const gridEl = document.getElementById('grid-metric');
    const statusEl = document.getElementById('grid-status');
    
    if (gridEl) {
        gridEl.textContent = `${Math.abs(gridPower)} W`;
        gridEl.style.color = gridPower > 0 ? 'var(--import-red)' : (gridPower < 0 ? 'var(--export-green)' : 'var(--text-main)');
    }
    if (statusEl) {
        statusEl.textContent = gridPower > 0 ? translate('importingFromGrid') : (gridPower < 0 ? translate('exportingToGrid') : translate('balanced'));
    }

    const importToday = (latestP1 && firstP1) ? Math.max(0, latestP1.import_kwh - firstP1.import_kwh) : 0;
    const exportToday = (latestP1 && firstP1) ? Math.max(0, latestP1.export_kwh - firstP1.export_kwh) : 0;
    const chargerToday = (latestP1 && firstP1) ? Math.max(0, (latestP1.charger_total_kwh || 0) - (firstP1.charger_total_kwh || 0)) : 0;

    const selfConsumedToday = Math.max(0, dailyPVTotal - exportToday);
    const feedInCompensation = exportToday * prices.exportPrice;
    const totalYield = feedInCompensation + (selfConsumedToday * prices.importPrice);

    if (canViewYield) {
        const yieldMetricEl = document.getElementById('yield-metric');
        const yieldSubtextEl = document.getElementById('yield-subtext');
        const compactMode = window.matchMedia('(max-width: 768px) and (orientation: landscape)').matches;
        if (yieldMetricEl) yieldMetricEl.textContent = formatYieldMetric(totalYield, dailyPVTotal, compactMode);
        if (yieldSubtextEl) yieldSubtextEl.textContent = `${translate('exportSubtext')} ${feedInCompensation.toFixed(2)} €`;
    }

    setMetric('pv-metric', dailyPVTotal, 'kWh', isToday ? correctedPVForecast(dailyPVTotal, 'day', now, distributions) : null);
    setMetric('import-metric', importToday, 'kWh', isToday ? forecastValue(importToday, 'day', now) : null);
    setMetric('export-metric', exportToday, 'kWh', isToday ? forecastValue(exportToday, 'day', now) : null);
    setMetric('charger-metric', chargerToday, 'kWh', isToday ? forecastValue(chargerToday, 'day', now) : null);

    const timeMap = new Map();
    
    pvData.forEach(d => {
        const timeKey = d.timeOnly;
        if (!timeKey) return;
        const existing = timeMap.get(timeKey) || { pv: null, grid: null, charger: null, gridSum: 0, chargerSum: 0, count: 0 };
        existing.pv = d.pv_power_w;
        timeMap.set(timeKey, existing);
    });

    p1Data.forEach(d => {
        const timeKey = typeof roundTo5Minutes === 'function' ? roundTo5Minutes(d.timeOnly) : d.timeOnly;
        if (!timeKey) return;
        const existing = timeMap.get(timeKey) || { pv: null, grid: null, charger: null, gridSum: 0, chargerSum: 0, count: 0 };
        
        existing.gridSum = (existing.gridSum || 0) + d.active_power_w;
        existing.chargerSum = (existing.chargerSum || 0) + (d.charger_power_w || 0);
        existing.count = (existing.count || 0) + 1;
        existing.grid = Math.round(existing.gridSum / existing.count);
        existing.charger = Math.round(existing.chargerSum / existing.count);
        existing.import_kwh = d.import_kwh;
        existing.export_kwh = d.export_kwh;
        existing.charger_total_kwh = d.charger_total_kwh;

        timeMap.set(timeKey, existing);
    });

    const labels = buildDailyTimeLabels(timeMap);
    const p1Gaps = findP1Gaps(labels, timeMap);
    const hasLongGap = p1Gaps.some(g => g.count > SHORT_GAP_MAX_SLOTS);
    const refMap = hasLongGap ? await buildP1ReferenceProfile(selectedDate) : null;

    interpolateDailyData(labels, timeMap, p1Gaps, refMap);

    const gridInterpolatedFlags = labels.map(t => Boolean(timeMap.get(t).gridInterpolated));
    const chargerInterpolatedFlags = labels.map(t => Boolean(timeMap.get(t).chargerInterpolated));
    const interpolatedSegmentDash = flags => ({
        borderDash: ctx => (flags[ctx.p0DataIndex] || flags[ctx.p1DataIndex]) ? [4, 4] : undefined
    });
    
    const dailyForecast = isToday && Object.keys(distributions.daily).length > 0 ? {
        label: translate('forecast'),
        data: labels.map(time => interpolatedPVPower(selectedDate, time, distributions)),
        borderColor: '#fbbf24',
        borderWidth: 1.5,
        borderDash: [6, 4],
        pointRadius: 0,
        type: 'line',
        tension: 0.2,
        fill: false
    } : null;

    drawChart(labels, [
        { 
            label: translate('pvGenLabelW'), 
            data: labels.map(t => {
                const val = timeMap.get(t).pv;
                return (val && val > 0) ? val : null;
            }), 
            backgroundColor: 'rgba(245, 158, 11, 0.45)', 
            hoverBackgroundColor: '#f59e0b',
            type: 'bar',
            barPercentage: 1.0,
            categoryPercentage: 1.0
        },
        { 
            label: translate('gridPowerLabelW'), 
            data: labels.map(t => timeMap.get(t).grid), 
            interpolatedFlags: gridInterpolatedFlags,
            segment: interpolatedSegmentDash(gridInterpolatedFlags),
            borderColor: '#ef4444', 
            borderWidth: 1.5,
            pointRadius: 0,
            pointHoverRadius: 4,
            type: 'line', 
            fill: false, 
            tension: 0.15 
        },
        { 
            label: translate('chargerPowerLabelW'), 
            data: labels.map(t => timeMap.get(t).charger), 
            interpolatedFlags: chargerInterpolatedFlags,
            segment: interpolatedSegmentDash(chargerInterpolatedFlags),
            borderColor: '#3b82f6', 
            borderWidth: 1.5,
            pointRadius: 0,
            pointHoverRadius: 4,
            type: 'line', 
            fill: false, 
            tension: 0.15 
        },
        ...(dailyForecast ? [dailyForecast] : [])
    ], translate('unitWatts'));
}

// --- MONTHLY VIEW ---
async function renderMonthlyView() {
    const monthPicker = document.getElementById('month-select');
    if (!monthPicker) return;
    const [yearStr, monthStr] = monthPicker.value.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);
    const daysInMonth = new Date(year, month, 0).getDate();

    const [pvMonthly, p1Monthly, distributions] = await Promise.all([
        fetchPVMonthlyData(year, month),
        fetchP1MonthlyData(year, month),
        fetchPVDistributions()
    ]);

    const labels = [];
    const pvSeries = [];
    const importSeries = [];
    const exportSeries = [];
    const chargerSeries = [];

    let totalPV = 0, totalImport = 0, totalExport = 0, totalCharger = 0;
    let totalYield = 0, totalFeedInCompensation = 0;

    for (let day = 1; day <= daysInMonth; day++) {
        labels.push(`${day}`);
        const pv = pvMonthly[day] || 0;
        const p1 = p1Monthly[day] || { import_kwh: 0, export_kwh: 0, charger_kwh: 0 };

        pvSeries.push(pv);
        importSeries.push(p1.import_kwh);
        exportSeries.push(p1.export_kwh);
        chargerSeries.push(p1.charger_kwh);

        totalPV += pv;
        totalImport += p1.import_kwh;
        totalExport += p1.export_kwh;
        totalCharger += p1.charger_kwh;

        const dateObj = new Date(year, month - 1, day);
        const prices = await getPricesForDate(dateObj);
        const selfConsumed = Math.max(0, pv - p1.export_kwh);
        const feedIn = p1.export_kwh * prices.exportPrice;
        
        totalFeedInCompensation += feedIn;
        totalYield += feedIn + (selfConsumed * prices.importPrice);
    }

    document.getElementById('kpi-pv-title').textContent = translate('pvGenMonth');
    document.getElementById('kpi-grid-title').textContent = translate('selfConsumptionRate');
    document.getElementById('kpi-yield-title').textContent = translate('yieldMonth');
    document.getElementById('kpi-import-title').textContent = translate('importMonth');
    document.getElementById('kpi-export-title').textContent = translate('exportMonth');
    document.getElementById('kpi-charger-title').textContent = translate('chargerMonth');

    if (canViewYield) {
        const yieldMetricEl = document.getElementById('yield-metric');
        const yieldSubtextEl = document.getElementById('yield-subtext');
        const compactMode = window.matchMedia('(max-width: 768px) and (orientation: landscape)').matches;
        if (yieldMetricEl) yieldMetricEl.textContent = formatYieldMetric(totalYield, totalPV, compactMode);
        if (yieldSubtextEl) yieldSubtextEl.textContent = `${translate('exportSubtext')} ${totalFeedInCompensation.toFixed(2)} €`;
    }

    const now = getServerNow();
    const nowParts = getTimeZoneParts(now);
    const isCurrentMonth = year === nowParts.year && month === nowParts.month;

    setMetric('pv-metric', totalPV, 'kWh', isCurrentMonth ? correctedPVForecast(totalPV, 'month', now, distributions) : null);
    setMetric('import-metric', totalImport, 'kWh', isCurrentMonth ? forecastValue(totalImport, 'month', now) : null);
    setMetric('export-metric', totalExport, 'kWh', isCurrentMonth ? forecastValue(totalExport, 'month', now) : null);
    setMetric('charger-metric', totalCharger, 'kWh', isCurrentMonth ? forecastValue(totalCharger, 'month', now) : null);

    const selfConsumed = Math.max(0, totalPV - totalExport);
    const selfConsumedPct = totalPV > 0 ? ((selfConsumed / totalPV) * 100).toFixed(1) : '0.0';
    const gridEl = document.getElementById('grid-metric');
    if (gridEl) {
        gridEl.textContent = `${selfConsumedPct} %`;
        gridEl.style.color = 'var(--text-main)';
    }
    const statusEl = document.getElementById('grid-status');
    if (statusEl) statusEl.textContent = `${selfConsumed.toFixed(1)} ${translate('usedLocally')}`;

    drawChart(labels, [
        { label: translate('pvGenLabelKwh'), data: pvSeries, backgroundColor: '#f59e0b', type: 'bar' },
        { label: translate('importLabelKwh'), data: importSeries, backgroundColor: '#ef4444', type: 'bar' },
        { label: translate('exportLabelKwh'), data: exportSeries, backgroundColor: '#10b981', type: 'bar' },
        { label: translate('chargerLabelKwh'), data: chargerSeries, backgroundColor: '#3b82f6', type: 'bar' }
    ], translate('unitKwhPerDay'));
}

// --- YEARLY VIEW ---
async function renderYearlyView() {
    const yearPicker = document.getElementById('year-select');
    if (!yearPicker) return;
    const year = parseInt(yearPicker.value, 10);
    const langLocale = (typeof currentLang !== 'undefined' && currentLang === 'de') ? 'de-DE' : 'en-US';
    const monthNames = Array.from({ length: 12 }, (_, i) => 
        new Date(year, i, 1).toLocaleDateString(langLocale, { month: 'short' })
    );

    const [distributions] = await Promise.all([fetchPVDistributions()]);
    const monthlyPromises = [];
    for (let m = 1; m <= 12; m++) {
        monthlyPromises.push(Promise.all([fetchPVMonthlyData(year, m), fetchP1MonthlyData(year, m)]));
    }

    const monthlyResults = await Promise.all(monthlyPromises);

    const pvSeries = [];
    const importSeries = [];
    const exportSeries = [];
    const chargerSeries = [];

    let totalPV = 0, totalImport = 0, totalExport = 0, totalCharger = 0;
    let totalYield = 0, totalFeedInCompensation = 0;

    for (let m = 0; m < 12; m++) {
        const [pvMonth, p1Month] = monthlyResults[m];
        let mPV = 0, mImport = 0, mExport = 0, mCharger = 0;

        Object.values(pvMonth).forEach(val => mPV += val);
        Object.values(p1Month).forEach(val => {
            mImport += val.import_kwh;
            mExport += val.export_kwh;
            mCharger += (val.charger_kwh || 0);
        });

        pvSeries.push(mPV);
        importSeries.push(mImport);
        exportSeries.push(mExport);
        chargerSeries.push(mCharger);

        totalPV += mPV;
        totalImport += mImport;
        totalExport += mExport;
        totalCharger += mCharger;

        const daysInMonth = new Date(year, m + 1, 0).getDate();
        for (let day = 1; day <= daysInMonth; day++) {
            const pv = pvMonth[day] || 0;
            const p1 = p1Month[day] || { export_kwh: 0 };
            const dateObj = new Date(year, m, day);
            const prices = await getPricesForDate(dateObj);
            
            const selfConsumed = Math.max(0, pv - p1.export_kwh);
            const feedIn = p1.export_kwh * prices.exportPrice;
            totalFeedInCompensation += feedIn;
            totalYield += feedIn + (selfConsumed * prices.importPrice);
        }
    }

    document.getElementById('kpi-pv-title').textContent = translate('pvGenYear');
    document.getElementById('kpi-grid-title').textContent = translate('selfConsumptionRate');
    document.getElementById('kpi-yield-title').textContent = translate('yieldYear');
    document.getElementById('kpi-import-title').textContent = translate('importYear');
    document.getElementById('kpi-export-title').textContent = translate('exportYear');
    document.getElementById('kpi-charger-title').textContent = translate('chargerYear');

    if (canViewYield) {
        const yieldMetricEl = document.getElementById('yield-metric');
        const yieldSubtextEl = document.getElementById('yield-subtext');
        const compactMode = window.matchMedia('(max-width: 768px) and (orientation: landscape)').matches;
        if (yieldMetricEl) yieldMetricEl.textContent = formatYieldMetric(totalYield, totalPV, compactMode);
        if (yieldSubtextEl) yieldSubtextEl.textContent = `${translate('exportSubtext')} ${totalFeedInCompensation.toFixed(2)} €`;
    }

    const now = getServerNow();
    const nowParts = getTimeZoneParts(now);
    const isCurrentYear = year === nowParts.year;

    setMetric('pv-metric', totalPV, 'kWh', isCurrentYear ? correctedPVForecast(totalPV, 'year', now, distributions) : null, 0);
    setMetric('import-metric', totalImport, 'kWh', isCurrentYear ? forecastValue(totalImport, 'year', now) : null, 0);
    setMetric('export-metric', totalExport, 'kWh', isCurrentYear ? forecastValue(totalExport, 'year', now) : null, 0);
    setMetric('charger-metric', totalCharger, 'kWh', isCurrentYear ? forecastValue(totalCharger, 'year', now) : null, 0);

    const selfConsumed = Math.max(0, totalPV - totalExport);
    const selfConsumedPct = totalPV > 0 ? ((selfConsumed / totalPV) * 100).toFixed(1) : '0.0';
    const gridEl = document.getElementById('grid-metric');
    if (gridEl) {
        gridEl.textContent = `${selfConsumedPct} %`;
        gridEl.style.color = 'var(--text-main)';
    }
    const statusEl = document.getElementById('grid-status');
    if (statusEl) statusEl.textContent = `${selfConsumed.toFixed(0)} ${translate('usedLocally')}`;

    drawChart(monthNames, [
        { label: translate('pvGenLabelKwh'), data: pvSeries, backgroundColor: '#f59e0b', type: 'bar' },
        { label: translate('importLabelKwh'), data: importSeries, backgroundColor: '#ef4444', type: 'bar' },
        { label: translate('exportLabelKwh'), data: exportSeries, backgroundColor: '#10b981', type: 'bar' },
        { label: translate('chargerLabelKwh'), data: chargerSeries, backgroundColor: '#3b82f6', type: 'bar' }
    ], translate('unitKwhPerMonth'));
}

// --- TOTAL VIEW ---
async function renderTotalView() {
    const currentYear = getTimeZoneParts(getServerNow()).year;
    const startYear = SYSTEM_START_DATE.getFullYear();
    const years = [];
    
    for (let y = startYear; y <= currentYear; y++) {
        years.push(y);
    }

    const cachedTotals = JSON.parse(localStorage.getItem('solar_annual_totals') || '{}');

    const pvSeries = [];
    const importSeries = [];
    const exportSeries = [];
    const chargerSeries = [];

    let totalPV = 0, totalImport = 0, totalExport = 0, totalCharger = 0;
    let totalYield = 0, totalFeedInCompensation = 0;

    for (const year of years) {
        let yPV = 0, yImport = 0, yExport = 0, yCharger = 0;

        const monthlyPromises = [];
        for (let m = 1; m <= 12; m++) {
            monthlyPromises.push(Promise.all([
                fetchPVMonthlyData(year, m), 
                fetchP1MonthlyData(year, m)
            ]));
        }

        const monthlyResults = await Promise.all(monthlyPromises);

        for (let m = 0; m < 12; m++) {
            const [pvMonth, p1Month] = monthlyResults[m];
            Object.values(pvMonth).forEach(val => yPV += val);
            Object.values(p1Month).forEach(val => {
                yImport += val.import_kwh;
                yExport += val.export_kwh;
                yCharger += (val.charger_kwh || 0);
            });

            const daysInMonth = new Date(year, m + 1, 0).getDate();
            for (let day = 1; day <= daysInMonth; day++) {
                const pv = pvMonth[day] || 0;
                const p1 = p1Month[day] || { export_kwh: 0 };
                const dateObj = new Date(year, m, day);
                const prices = await getPricesForDate(dateObj);

                const selfConsumed = Math.max(0, pv - p1.export_kwh);
                const feedIn = p1.export_kwh * prices.exportPrice;
                totalFeedInCompensation += feedIn;
                totalYield += feedIn + (selfConsumed * prices.importPrice);
            }
        }

        if (year < currentYear) {
            cachedTotals[year] = { pv: yPV, import: yImport, export: yExport, charger: yCharger };
            localStorage.setItem('solar_annual_totals', JSON.stringify(cachedTotals));
        }

        pvSeries.push(yPV);
        importSeries.push(yImport);
        exportSeries.push(yExport);
        chargerSeries.push(yCharger);

        totalPV += yPV;
        totalImport += yImport;
        totalExport += yExport;
        totalCharger += yCharger;
    }

    document.getElementById('kpi-pv-title').textContent = translate('pvGenTotal');
    document.getElementById('kpi-grid-title').textContent = translate('selfConsumptionRate');
    document.getElementById('kpi-yield-title').textContent = translate('yieldTotal');
    document.getElementById('kpi-import-title').textContent = translate('importTotal');
    document.getElementById('kpi-export-title').textContent = translate('exportTotal');
    document.getElementById('kpi-charger-title').textContent = translate('chargerTotal');

    if (canViewYield) {
        const yieldMetricEl = document.getElementById('yield-metric');
        const yieldSubtextEl = document.getElementById('yield-subtext');
        const compactMode = window.matchMedia('(max-width: 768px) and (orientation: landscape)').matches;
        if (yieldMetricEl) yieldMetricEl.textContent = formatYieldMetric(totalYield, totalPV, compactMode);
        if (yieldSubtextEl) yieldSubtextEl.textContent = `${translate('exportSubtext')} ${totalFeedInCompensation.toFixed(2)} €`;
    }

    setMetric('pv-metric', totalPV / 1000, 'MWh');
    setMetric('import-metric', totalImport / 1000, 'MWh');
    setMetric('export-metric', totalExport / 1000, 'MWh');
    setMetric('charger-metric', totalCharger / 1000, 'MWh');

    const selfConsumed = Math.max(0, totalPV - totalExport);
    const selfConsumedPct = totalPV > 0 ? ((selfConsumed / totalPV) * 100).toFixed(1) : '0.0';
    const gridEl = document.getElementById('grid-metric');
    if (gridEl) {
        gridEl.textContent = `${selfConsumedPct} %`;
        gridEl.style.color = 'var(--text-main)';
    }
    const statusEl = document.getElementById('grid-status');
    if (statusEl) statusEl.textContent = `${(selfConsumed / 1000).toFixed(1)} MWh ${translate('usedLocally')}`;

    drawChart(years.map(String), [
        { label: translate('pvGenLabelKwh'), data: pvSeries, backgroundColor: '#f59e0b', type: 'bar' },
        { label: translate('importLabelKwh'), data: importSeries, backgroundColor: '#ef4444', type: 'bar' },
        { label: translate('exportLabelKwh'), data: exportSeries, backgroundColor: '#10b981', type: 'bar' },
        { label: translate('chargerLabelKwh'), data: chargerSeries, backgroundColor: '#3b82f6', type: 'bar' }
    ], translate('unitKwhPerYear'));
}

function drawChart(labels, datasets, yAxisTitle) {
    const canvas = document.getElementById('energyChart');
    if (!canvas || typeof Chart === 'undefined') return;
    const ctx = canvas.getContext('2d');

    if (chartInstance) chartInstance.destroy();

    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const style = getComputedStyle(document.documentElement);

    const textColor = style.getPropertyValue('--chart-text').trim() || (isLight ? '#475569' : '#8e9bb0');
    const mainTextColor = style.getPropertyValue('--text-main').trim() || (isLight ? '#0f172a' : '#f8fafc');
    const gridColor = style.getPropertyValue('--chart-grid').trim() || (isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.05)');
    const tooltipBg = style.getPropertyValue('--chart-tooltip-bg').trim() || (isLight ? '#ffffff' : '#0f172a');
    const tooltipBorder = style.getPropertyValue('--border-color').trim() || (isLight ? '#cbd5e1' : '#26334d');

    chartInstance = new Chart(ctx, {
        type: 'bar',
        data: { labels: labels, datasets: datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            scales: {
                x: { 
                    grid: { color: gridColor, drawBorder: false }, 
                    ticks: { color: textColor, font: { family: 'Century Gothic', size: 12 }, maxRotation: 0 } 
                },
                y: { 
                    grid: { color: gridColor, drawBorder: false }, 
                    ticks: { color: textColor, font: { family: 'Century Gothic', size: 12 } },
                    title: { display: true, text: yAxisTitle, color: textColor, font: { size: 12, weight: 'bold' } } 
                }
            },
            plugins: { 
                legend: { 
                    labels: { color: mainTextColor, font: { family: 'Century Gothic', size: 13 }, usePointStyle: true, padding: 20 } 
                },
                tooltip: {
                    backgroundColor: tooltipBg,
                    titleColor: mainTextColor,
                    bodyColor: textColor,
                    borderColor: tooltipBorder,
                    borderWidth: 1,
                    padding: 12,
                    boxPadding: 6,
                    usePointStyle: true,
                    cornerRadius: 8,
                    callbacks: {
                        label: (context) => {
                            let label = context.dataset.label || '';
                            if (label) label += ': ';
                            if (context.parsed.y !== null && context.parsed.y !== undefined) {
                                label += context.parsed.y;
                            }
                            if (context.dataset.interpolatedFlags && context.dataset.interpolatedFlags[context.dataIndex]) {
                                label += ` (${translate('interpolated')})`;
                            }
                            return label;
                        }
                    }
                }
            }
        }
    });
}

function toggleChartFullscreen() {
    const chartSec = document.getElementById('chart-section');
    if (!chartSec) return;

    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        if (chartSec.requestFullscreen) {
            chartSec.requestFullscreen();
        } else if (chartSec.webkitRequestFullscreen) {
            chartSec.webkitRequestFullscreen();
        } else {
            chartSec.classList.add('is-fullscreen');
        }
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        }
        chartSec.classList.remove('is-fullscreen');
    }
}

// --- STATUS MODAL & SERVER-SYNCED INDEPENDENT LED STATUS ---
async function toggleStatusModal() {
    const modal = document.getElementById('status-modal');
    if (!modal) return;
    
    modal.classList.toggle('hidden');
    
    if (!modal.classList.contains('hidden')) {
        await updateSystemStatusData();
    }
}

function startStatusClock() {
    const clockEl = document.getElementById('status-clock');
    if (!clockEl) return;
    
    const updateTime = () => {
        const now = getServerNow();
        const appTimeZone = getAppTimeZone();
        
        clockEl.textContent = now.toLocaleTimeString('de-AT', {
            timeZone: appTimeZone,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    };
    updateTime();
    
    if (statusClockInterval) clearInterval(statusClockInterval);
    statusClockInterval = setInterval(updateTime, 1000);
}

function getMinutesSinceLastRecord(records, serverTime) {
    if (!records || records.length === 0) return Infinity;

    const lastRecord = records[records.length - 1];
    const timeStr = lastRecord.timeOnly;
    if (!timeStr || !timeStr.includes(':')) return Infinity;

    const [hours, minutes] = timeStr.split(':').map(Number);
    const now = serverTime ? new Date(serverTime) : getServerNow();

    const tzParts = getTimeZoneParts(now, getAppTimeZone());

    const recordTime = new Date(Date.UTC(tzParts.year, tzParts.month - 1, tzParts.day, hours, minutes, 0));
    const nowTime = new Date(Date.UTC(tzParts.year, tzParts.month - 1, tzParts.day, tzParts.hour, tzParts.minute, tzParts.second));

    const diffMs = nowTime.getTime() - recordTime.getTime();
    const diffMins = diffMs / (1000 * 60);

    return diffMins < 0 ? 0 : diffMins;
}

function getSingleLedStatus(ageMins, redThreshold = DEFAULT_LED_RED_MINS, yellowThreshold = DEFAULT_LED_YELLOW_MINS) {
    if (ageMins > redThreshold) return 'led-red';
    if (ageMins > yellowThreshold) return 'led-yellow';
    return 'led-green';
}

async function updateSystemStatusData() {
    let serverTime = null;

    // Retrieve system server time via HEAD request with a strict 2-second timeout guard
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2000);
        
        const response = await fetch(window.location.href, { 
            method: 'HEAD',
            cache: 'no-store',
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        const serverDateHeader = response.headers.get('date');
        if (serverDateHeader) {
            serverTime = new Date(serverDateHeader);
            serverTimeOffsetMs = serverTime.getTime() - Date.now();
        }
    } catch (e) {
        console.warn('Server time fetch bypassed or timed out, using local clock', e);
        serverTime = getServerNow();
    }

    const now = serverTime || getServerNow();

    const [p1Data, pvData] = await Promise.all([
        fetchP1DailyData(now),
        fetchPVDailyData(now)
    ]);

    // 1. Photovoltaic Line
    const latestPV = pvData.length > 0 ? pvData[pvData.length - 1] : null;
    const pvTimeEl = document.getElementById('pv-status-time');
    const pvLedEl = document.getElementById('pv-status-led');

    if (latestPV && latestPV.timeOnly) {
        if (pvTimeEl) pvTimeEl.textContent = latestPV.timeOnly;
        const pvAge = getMinutesSinceLastRecord(pvData, now);
        if (pvLedEl) pvLedEl.className = `status-led ${getSingleLedStatus(pvAge, PV_LED_RED_MINS, PV_LED_YELLOW_MINS)}`;
    } else {
        if (pvTimeEl) pvTimeEl.textContent = '--:--';
        if (pvLedEl) pvLedEl.className = 'status-led led-red';
    }

    // 2. Smart Meter (P1) Line
    const latestP1 = p1Data.length > 0 ? p1Data[p1Data.length - 1] : null;
    const p1TimeEl = document.getElementById('p1-status-time');
    const p1LedEl = document.getElementById('p1-status-led');

    if (latestP1 && latestP1.timeOnly) {
        if (p1TimeEl) p1TimeEl.textContent = latestP1.timeOnly;
        const p1Age = getMinutesSinceLastRecord(p1Data, now);
        if (p1LedEl) p1LedEl.className = `status-led ${getSingleLedStatus(p1Age)}`;
    } else {
        if (p1TimeEl) p1TimeEl.textContent = '--:--';
        if (p1LedEl) p1LedEl.className = 'status-led led-red';
    }

    // 3. Totals & System Days Counter
    const diffTime = Math.abs(now - SYSTEM_START_DATE);
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
    
    const daysEl = document.getElementById('status-days');
    if (daysEl) {
        daysEl.textContent = `${diffDays.toLocaleString()} ${translate('daysUnit')}`;
    }

    const grandTotalImport = latestP1 ? latestP1.import_kwh : 0;
    const grandTotalExport = latestP1 ? latestP1.export_kwh : 0;
    const grandTotalPV = latestPV ? (latestPV.pv_total_kwh || latestPV.total_kwh || 0) : 0;
    const grandTotalCharger = latestP1 ? (latestP1.charger_total_kwh || 0) : 0;

    const statusPvEl = document.getElementById('status-pv-total');
    const statusImpEl = document.getElementById('status-import-total');
    const statusExpEl = document.getElementById('status-export-total');
    const statusChargerEl = document.getElementById('status-charger-total');

    if (statusPvEl) statusPvEl.textContent = `${Math.round(grandTotalPV).toLocaleString()} kWh`;
    if (statusImpEl) statusImpEl.textContent = `${Math.round(grandTotalImport).toLocaleString()} kWh`;
    if (statusExpEl) statusExpEl.textContent = `${Math.round(grandTotalExport).toLocaleString()} kWh`;
    if (statusChargerEl) statusChargerEl.textContent = `${Math.round(grandTotalCharger).toLocaleString()} kWh`;
}

// Initialization & Event Binding
document.addEventListener('DOMContentLoaded', async () => {
    initTheme();
    
    // Sync initial server time before setting datepickers & clock
    await updateSystemStatusData();
    initYearSelector();
    startStatusClock();

    const datePicker = document.getElementById('date-select');
    const monthPicker = document.getElementById('month-select');
    const yearPicker = document.getElementById('year-select');

    const now = getServerNow();
    const tzParts = getTimeZoneParts(now);

    const yyyy = tzParts.year;
    const mm = String(tzParts.month).padStart(2, '0');
    const dd = String(tzParts.day).padStart(2, '0');

    if (datePicker) datePicker.value = `${yyyy}-${mm}-${dd}`;
    if (monthPicker) monthPicker.value = `${yyyy}-${mm}`;
    if (yearPicker) yearPicker.value = yyyy;

    if (datePicker) datePicker.addEventListener('change', updateDashboard);
    if (monthPicker) monthPicker.addEventListener('change', updateDashboard);
    if (yearPicker) yearPicker.addEventListener('change', updateDashboard);

    await initializeYieldAccess();
    updateDashboard();

    setInterval(() => { 
        if (currentView === 'daily') updateDashboard(); 
    }, 5 * 60 * 1000);
});

// Keyboard Navigation
document.addEventListener('keydown', (e) => {
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;

    if (e.key === 'ArrowLeft') {
        navigateDate(-1);
    } else if (e.key === 'ArrowRight') {
        navigateDate(1);
    }
});