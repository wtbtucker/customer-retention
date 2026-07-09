const DATA_ROOT = "data/latest";

const state = {
  counts: [],
  rates: [],
  countsByStore: [],
  ratesByStore: [],
  meanRates: [],
  metadata: {},
  monthColumns: [],
  maxMonth: 0,
  activeTable: "rates",
  latestCohortDate: null,
  currentTableRows: [],
  currentTableColumns: [],
};

const formatInteger = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const formatPercent = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const formatDecimal = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const elements = {
  status: document.querySelector("#status"),
  storeFilter: document.querySelector("#storeFilter"),
  startCohort: document.querySelector("#startCohort"),
  endCohort: document.querySelector("#endCohort"),
  minCohortSize: document.querySelector("#minCohortSize"),
  monthsToShow: document.querySelector("#monthsToShow"),
  monthsToShowValue: document.querySelector("#monthsToShowValue"),
  recentCohorts: document.querySelector("#recentCohorts"),
  recentCohortsValue: document.querySelector("#recentCohortsValue"),
  metadataSummary: document.querySelector("#metadataSummary"),
  metricFiles: document.querySelector("#metricFiles"),
  metricLineItems: document.querySelector("#metricLineItems"),
  metricExcluded: document.querySelector("#metricExcluded"),
  metricTransactions: document.querySelector("#metricTransactions"),
  metricCustomers: document.querySelector("#metricCustomers"),
  metricSecondPurchase: document.querySelector("#metricSecondPurchase"),
  tableTitle: document.querySelector("#tableTitle"),
  dataTable: document.querySelector("#dataTable"),
  downloadTable: document.querySelector("#downloadTable"),
};

const linePalette = [
  "#000861",
  "#F0136B",
  "#00672F",
  "#00AFF0",
  "#F57E18",
  "#3E3E3E",
  "#6D6E70",
  "#000000",
  "#FFF300",
  "#CCCCCC",
];

async function fetchJson(fileName) {
  const response = await fetch(`${DATA_ROOT}/${fileName}`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Could not load ${fileName}: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

function getMonthColumns(rows) {
  const first = rows[0] || {};
  return Object.keys(first)
    .filter((column) => column.startsWith("month_"))
    .sort((a, b) => Number(a.replace("month_", "")) - Number(b.replace("month_", "")));
}

function normalizeRows(rows) {
  const monthColumns = getMonthColumns(rows);
  return rows.map((row) => {
    const next = { ...row };
    if ("cohort_size" in next) {
      next.cohort_size = Number(next.cohort_size) || 0;
    }
    monthColumns.forEach((column) => {
      next[column] = Number(next[column]) || 0;
    });
    return next;
  });
}

function parseCohortMonth(value) {
  return new Date(`${value}-01T00:00:00`);
}

function addMonths(date, months) {
  const next = new Date(date);
  next.setMonth(next.getMonth() + months);
  return next;
}

function monthNumber(column) {
  return Number(column.replace("month_", ""));
}

function visibleMonthColumns(monthsToShow) {
  return state.monthColumns.filter((column) => monthNumber(column) <= monthsToShow);
}

function monthsBetween(startDate, endDate) {
  return (endDate.getFullYear() - startDate.getFullYear()) * 12
    + (endDate.getMonth() - startDate.getMonth());
}

function observableMonthColumns(row, monthsToShow) {
  const observedMonths = Math.max(0, monthsBetween(parseCohortMonth(row.cohort_month), state.latestCohortDate));
  return visibleMonthColumns(Math.min(monthsToShow, observedMonths));
}

function setStatus(message, type = "info") {
  elements.status.textContent = message;
  elements.status.className = `status visible${type === "error" ? " error" : ""}`;
}

function clearStatus() {
  elements.status.textContent = "";
  elements.status.className = "status";
}

function tableTitleFor(view) {
  return {
    rates: "Cohort Rates",
    counts: "Cohort Counts",
    mean: "Mean Rates",
    files: "Files",
  }[view];
}

function readFilters() {
  const store = elements.storeFilter.value || "";
  const start = elements.startCohort.value || "";
  const end = elements.endCohort.value || "";
  const monthsToShow = Number(elements.monthsToShow.value);
  const recentCohorts = Number(elements.recentCohorts.value);
  const minCohortSize = Number(elements.minCohortSize.value) || 0;
  return { store, start, end, monthsToShow, recentCohorts, minCohortSize };
}

function applyCohortFilters(rows, filters) {
  return rows.filter((row) => {
    if (filters.start && row.cohort_month < filters.start) {
      return false;
    }
    if (filters.end && row.cohort_month > filters.end) {
      return false;
    }
    if (row.cohort_size < filters.minCohortSize) {
      return false;
    }
    return true;
  });
}

function getActiveCohortRows(filters) {
  if (!filters.store) {
    return {
      counts: state.counts,
      rates: state.rates,
      label: "All stores",
      includeStoreColumn: false,
    };
  }

  return {
    counts: state.countsByStore.filter((row) => row.acquisition_store === filters.store),
    rates: state.ratesByStore.filter((row) => row.acquisition_store === filters.store),
    label: `Store ${filters.store}`,
    includeStoreColumn: true,
  };
}

function secondPurchaseCount(rows) {
  return rows.reduce(
    (total, row) => total + state.monthColumns.reduce((rowTotal, column) => rowTotal + (Number(row[column]) || 0), 0),
    0
  );
}

function cumulativeRows(countRows, monthsToShow) {
  return countRows.flatMap((row) => {
    let running = 0;
    const columns = observableMonthColumns(row, monthsToShow);
    return columns.map((column) => {
      running += Number(row[column]) || 0;
      return {
        cohort_month: row.cohort_month,
        cohort_size: row.cohort_size,
        month: column,
        month_number: monthNumber(column),
        cumulative_second_purchase_rate: row.cohort_size ? (running / row.cohort_size) * 100 : 0,
      };
    });
  });
}

function computeMeanRates(rateRows, monthsToShow) {
  return visibleMonthColumns(monthsToShow).map((column) => {
    const currentMonthNumber = monthNumber(column);
    const matureCutoff = addMonths(state.latestCohortDate, -currentMonthNumber);
    const eligible = rateRows.filter((row) => parseCohortMonth(row.cohort_month) <= matureCutoff);
    const total = eligible.reduce((sum, row) => sum + (Number(row[column]) || 0), 0);
    return {
      month: column,
      month_number: currentMonthNumber,
      mean_second_purchase_rate: eligible.length ? total / eligible.length : 0,
      cohorts_included: eligible.length,
    };
  });
}

function updateMetric(idElement, value) {
  idElement.textContent = value;
}

function renderMetrics(filteredCounts, activeLabel, activeCohortCount) {
  const metadata = state.metadata || {};
  const customers = filteredCounts.reduce((total, row) => total + (Number(row.cohort_size) || 0), 0);
  const secondPurchases = secondPurchaseCount(filteredCounts);
  const secondPurchaseRate = customers ? (secondPurchases / customers) * 100 : 0;

  updateMetric(elements.metricFiles, formatInteger.format(metadata.file_count || metadata.files_loaded?.length || 0));
  updateMetric(elements.metricLineItems, formatInteger.format(metadata.raw_line_items || 0));
  updateMetric(elements.metricExcluded, formatInteger.format(metadata.excluded_line_items || 0));
  updateMetric(elements.metricTransactions, formatInteger.format(metadata.transaction_count || 0));
  updateMetric(elements.metricCustomers, formatInteger.format(customers));
  updateMetric(elements.metricSecondPurchase, `${formatPercent.format(secondPurchaseRate)}%`);

  elements.metadataSummary.innerHTML = "";
  [
    ["Refreshed", metadata.refreshed_at || "-"],
    ["Store", activeLabel],
    ["Visible cohorts", formatInteger.format(filteredCounts.length)],
    ["Available cohorts", formatInteger.format(activeCohortCount)],
    ["Max month", `month_${state.maxMonth}`],
  ].forEach(([label, value]) => {
    const row = document.createElement("div");
    row.innerHTML = `<span>${label}</span><span>${value}</span>`;
    elements.metadataSummary.appendChild(row);
  });
}

function getChartWidth(container) {
  return Math.max(560, Math.floor(container.getBoundingClientRect().width || 780));
}

function showEmptyChart(container, message) {
  container.innerHTML = `<div class="empty-chart">${message}</div>`;
}

function hexToRgb(hex) {
  const normalized = hex.replace("#", "");
  return [
    parseInt(normalized.slice(0, 2), 16),
    parseInt(normalized.slice(2, 4), 16),
    parseInt(normalized.slice(4, 6), 16),
  ];
}

function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
}

function interpolateColor(start, end, ratio) {
  const startRgb = hexToRgb(start);
  const endRgb = hexToRgb(end);
  return rgbToHex(startRgb.map((value, index) => value + (endRgb[index] - value) * ratio));
}

function rateColor(value, maxValue) {
  const ratio = maxValue ? Math.max(0, Math.min(1, value / maxValue)) : 0;
  const stops = [
    "#F6F4EA",
    "#FFF300",
    "#F57E18",
    "#F0136B",
    "#000861",
  ];
  const scaled = ratio * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.floor(scaled));
  return interpolateColor(stops[index], stops[index + 1], scaled - index);
}

function attachTooltip(target, html) {
  let tooltip = document.querySelector(".tooltip");
  if (!tooltip) {
    tooltip = document.createElement("div");
    tooltip.className = "tooltip";
    document.body.appendChild(tooltip);
  }

  target.addEventListener("mouseenter", () => {
    tooltip.innerHTML = html;
    tooltip.classList.add("visible");
  });
  target.addEventListener("mousemove", (event) => {
    tooltip.style.left = `${event.clientX}px`;
    tooltip.style.top = `${event.clientY}px`;
  });
  target.addEventListener("mouseleave", () => {
    tooltip.classList.remove("visible");
  });
}

function createSvg(width, height) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "chart-svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  return svg;
}

function svgEl(name, attributes = {}) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, value));
  return element;
}

function renderText(svg, text, x, y, className, anchor = "middle") {
  const node = svgEl("text", { x, y, class: className, "text-anchor": anchor });
  node.textContent = text;
  svg.appendChild(node);
  return node;
}


function renderAxes(svg, plot, width, height, yTicks, yMax, yTitle) {
  const left = plot.left;
  const right = width - plot.right;
  const top = plot.top;
  const bottom = height - plot.bottom;

  for (let index = 0; index <= yTicks; index += 1) {
    const value = (yMax / yTicks) * index;
    const y = bottom - ((bottom - top) * value) / yMax;
    svg.appendChild(svgEl("line", { x1: left, y1: y, x2: right, y2: y, class: "grid-line" }));
    renderText(svg, formatInteger.format(value), left - 8, y + 4, "axis-text", "end");
  }

  svg.appendChild(svgEl("line", { x1: left, y1: bottom, x2: right, y2: bottom, class: "axis-line" }));
  svg.appendChild(svgEl("line", { x1: left, y1: top, x2: left, y2: bottom, class: "axis-line" }));
  renderText(svg, yTitle, left, Math.max(12, top - 6), "axis-title", "start");
}

function renderCumulativeChart(filteredCounts, filters) {
  const container = document.querySelector("#cumulativeChart");
  container.innerHTML = "";

  const recentCounts = filteredCounts.slice(-filters.recentCohorts);
  if (!recentCounts.length) {
    showEmptyChart(container, "No cohorts match the current filters");
    return;
  }

  const rows = cumulativeRows(recentCounts, filters.monthsToShow);
  const width = getChartWidth(container);
  const height = 370;
  const plot = { top: 18, right: 112, bottom: 70, left: 58 };
  const svg = createSvg(width, height);
  const xMax = Math.max(1, filters.monthsToShow);
  const yMax = Math.max(5, Math.ceil(Math.max(...rows.map((row) => row.cumulative_second_purchase_rate)) / 5) * 5);
  const x = (value) => plot.left + ((width - plot.left - plot.right) * value) / xMax;
  const y = (value) => height - plot.bottom - ((height - plot.top - plot.bottom) * value) / yMax;

  renderAxes(svg, plot, width, height, 5, yMax, "Cumulative Rate (%)");

  for (let month = 0; month <= filters.monthsToShow; month += Math.max(1, Math.ceil(filters.monthsToShow / 12))) {
    renderText(svg, String(month), x(month), height - plot.bottom + 18, "axis-text");
  }
  renderText(svg, "Months Since First Purchase", plot.left + (width - plot.left - plot.right) / 2, height - 16, "axis-title");

  recentCounts.forEach((cohort, index) => {
    const cohortRows = rows.filter((row) => row.cohort_month === cohort.cohort_month);
    const points = cohortRows.map((row) => `${x(row.month_number)},${y(row.cumulative_second_purchase_rate)}`);
    const color = linePalette[index % linePalette.length];
    const path = svgEl("polyline", {
      points: points.join(" "),
      fill: "none",
      stroke: color,
      "stroke-width": 2,
    });
    svg.appendChild(path);

    cohortRows.forEach((row) => {
      const point = svgEl("circle", {
        cx: x(row.month_number),
        cy: y(row.cumulative_second_purchase_rate),
        r: 3,
        fill: color,
      });
      attachTooltip(
        point,
        `<strong>${row.cohort_month}</strong><br>Month ${row.month_number}<br>${formatDecimal.format(row.cumulative_second_purchase_rate)}%`
      );
      svg.appendChild(point);
    });

    const last = cohortRows[cohortRows.length - 1];
    if (last) {
      const labelX = Math.min(width - 74, x(last.month_number) + 8);
      renderText(svg, cohort.cohort_month, labelX, y(last.cumulative_second_purchase_rate) + 4, "axis-text", "start");
    }
  });

  container.appendChild(svg);
}

function renderMeanChart(filteredRates, filters) {
  const container = document.querySelector("#meanChart");
  container.innerHTML = "";
  const rows = computeMeanRates(filteredRates, filters.monthsToShow);

  if (!rows.length) {
    showEmptyChart(container, "No cohorts match the current filters");
    return;
  }

  const width = getChartWidth(container);
  const height = 340;
  const plot = { top: 16, right: 20, bottom: 48, left: 56 };
  const svg = createSvg(width, height);
  const yMax = Math.max(1, Math.ceil(Math.max(...rows.map((row) => row.mean_second_purchase_rate)) + 1));
  const barGap = 4;
  const plotWidth = width - plot.left - plot.right;
  const barWidth = Math.max(8, plotWidth / rows.length - barGap);
  const x = (index) => plot.left + index * (plotWidth / rows.length) + barGap / 2;
  const y = (value) => height - plot.bottom - ((height - plot.top - plot.bottom) * value) / yMax;

  renderAxes(svg, plot, width, height, 5, yMax, "Mean Rate (%)");
  renderText(svg, "Months Since First Purchase", plot.left + plotWidth / 2, height - 8, "axis-title");

  rows.forEach((row, index) => {
    const value = row.mean_second_purchase_rate || 0;
    const barHeight = height - plot.bottom - y(value);
    const rect = svgEl("rect", {
      x: x(index),
      y: y(value),
      width: barWidth,
      height: Math.max(0, barHeight),
      fill: rateColor(value, yMax),
      rx: 2,
    });
    attachTooltip(
      rect,
      `<strong>${row.month}</strong><br>${formatDecimal.format(value)}%<br>${formatInteger.format(row.cohorts_included)} cohorts`
    );
    svg.appendChild(rect);

    if (rows.length <= 24 || index % Math.ceil(rows.length / 12) === 0) {
      renderText(svg, String(row.month_number), x(index) + barWidth / 2, height - plot.bottom + 18, "axis-text");
    }
  });

  container.appendChild(svg);
}

function renderCohortSizeChart(filteredCounts) {
  const container = document.querySelector("#cohortSizeChart");
  container.innerHTML = "";

  if (!filteredCounts.length) {
    showEmptyChart(container, "No cohorts match the current filters");
    return;
  }

  const width = getChartWidth(container);
  const height = 300;
  const plot = { top: 16, right: 20, bottom: 70, left: 66 };
  const svg = createSvg(width, height);
  const yMax = Math.max(1, Math.ceil(Math.max(...filteredCounts.map((row) => row.cohort_size)) / 1000) * 1000);
  const plotWidth = width - plot.left - plot.right;
  const barGap = 2;
  const barWidth = Math.max(3, plotWidth / filteredCounts.length - barGap);
  const x = (index) => plot.left + index * (plotWidth / filteredCounts.length) + barGap / 2;
  const y = (value) => height - plot.bottom - ((height - plot.top - plot.bottom) * value) / yMax;

  renderAxes(svg, plot, width, height, 5, yMax, "Cohort Size");
  renderText(svg, "Acquisition Cohort", plot.left + plotWidth / 2, height - 8, "axis-title");

  filteredCounts.forEach((row, index) => {
    const barHeight = height - plot.bottom - y(row.cohort_size);
    const rect = svgEl("rect", {
      x: x(index),
      y: y(row.cohort_size),
      width: barWidth,
      height: Math.max(0, barHeight),
      fill: "#F0136B",
      rx: 2,
    });
    attachTooltip(rect, `<strong>${row.cohort_month}</strong><br>${formatInteger.format(row.cohort_size)} customers`);
    svg.appendChild(rect);

    if (filteredCounts.length <= 24 || index % Math.ceil(filteredCounts.length / 12) === 0) {
      const label = renderText(svg, row.cohort_month, x(index) + barWidth / 2, height - plot.bottom + 18, "axis-text");
      label.setAttribute("transform", `rotate(-45 ${x(index) + barWidth / 2} ${height - plot.bottom + 18})`);
    }
  });

  container.appendChild(svg);
}

async function renderCharts(filteredRates, filteredCounts, filters) {
  if (!filteredCounts.length || !filteredRates.length) {
    ["#cumulativeChart", "#meanChart", "#cohortSizeChart"].forEach((selector) => {
      showEmptyChart(document.querySelector(selector), "No cohorts match the current filters");
    });
    return;
  }

  renderCumulativeChart(filteredCounts, filters);
  renderMeanChart(filteredRates, filters);
  renderCohortSizeChart(filteredCounts);
}

function formatCell(value, column) {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  if (column === "cohort_size" || column === "cohorts_included" || column.endsWith("_count")) {
    return formatInteger.format(Number(value) || 0);
  }
  if (column.startsWith("month_") || column.includes("rate")) {
    return formatDecimal.format(Number(value) || 0);
  }
  return String(value);
}

function renderTable(rows, columns) {
  state.currentTableRows = rows;
  state.currentTableColumns = columns;
  elements.dataTable.innerHTML = "";

  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  columns.forEach((column) => {
    const th = document.createElement("th");
    th.textContent = column;
    headerRow.appendChild(th);
  });
  thead.appendChild(headerRow);

  const tbody = document.createElement("tbody");
  rows.forEach((row) => {
    const tr = document.createElement("tr");
    columns.forEach((column) => {
      const td = document.createElement("td");
      td.textContent = formatCell(row[column], column);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });

  elements.dataTable.appendChild(thead);
  elements.dataTable.appendChild(tbody);
}

function rowsForActiveTable(filteredRates, filteredCounts, filters, includeStoreColumn) {
  const baseColumns = includeStoreColumn ? ["cohort_month", "acquisition_store", "cohort_size"] : ["cohort_month", "cohort_size"];
  const columns = [...baseColumns, ...visibleMonthColumns(filters.monthsToShow)];

  if (state.activeTable === "counts") {
    return { rows: filteredCounts, columns };
  }

  if (state.activeTable === "mean") {
    const rows = computeMeanRates(filteredRates, filters.monthsToShow).map((row) => ({
      ...row,
      mean_second_purchase_rate: Number(row.mean_second_purchase_rate.toFixed(2)),
    }));
    return { rows, columns: ["month", "mean_second_purchase_rate", "cohorts_included"] };
  }

  if (state.activeTable === "files") {
    const files = state.metadata.files_loaded || [];
    const rows = files.map((file, index) => ({ number: index + 1, file }));
    return { rows, columns: ["number", "file"] };
  }

  return { rows: filteredRates, columns };
}

function rowsToCsv(rows, columns) {
  const escape = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(","), ...rows.map((row) => columns.map((column) => escape(row[column])).join(","))].join("\n");
}

function downloadCurrentTable() {
  const csv = rowsToCsv(state.currentTableRows, state.currentTableColumns);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${state.activeTable}_second_purchase_cohorts.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function updateDashboard() {
  const filters = readFilters();
  elements.monthsToShowValue.value = filters.monthsToShow;
  elements.recentCohortsValue.value = filters.recentCohorts;

  const activeRows = getActiveCohortRows(filters);
  const filteredCounts = applyCohortFilters(activeRows.counts, filters);
  const filteredRates = applyCohortFilters(activeRows.rates, filters);

  renderMetrics(filteredCounts, activeRows.label, activeRows.counts.length);
  await renderCharts(filteredRates, filteredCounts, filters);

  const table = rowsForActiveTable(filteredRates, filteredCounts, filters, activeRows.includeStoreColumn);
  elements.tableTitle.textContent = tableTitleFor(state.activeTable);
  renderTable(table.rows, table.columns);
}

function populateStoreFilter() {
  const stores = (state.metadata.acquisition_stores || [
    ...new Set(state.countsByStore.map((row) => row.acquisition_store)),
  ]).sort((a, b) => Number(a) - Number(b));

  stores.forEach((store) => {
    const option = document.createElement("option");
    option.value = store;
    option.textContent = `Store ${store}`;
    elements.storeFilter.appendChild(option);
  });
}

function initControls() {
  const cohortMonths = state.counts.map((row) => row.cohort_month);
  const minCohort = cohortMonths[0] || "";
  const maxCohort = cohortMonths[cohortMonths.length - 1] || "";

  elements.startCohort.min = minCohort;
  elements.startCohort.max = maxCohort;
  elements.startCohort.value = minCohort;
  elements.endCohort.min = minCohort;
  elements.endCohort.max = maxCohort;
  elements.endCohort.value = maxCohort;

  elements.monthsToShow.max = state.maxMonth;
  elements.monthsToShow.value = Math.min(12, state.maxMonth);
  elements.monthsToShowValue.value = elements.monthsToShow.value;

  const recentMax = Math.max(1, Math.min(24, state.counts.length));
  elements.recentCohorts.max = recentMax;
  elements.recentCohorts.value = Math.min(12, recentMax);
  elements.recentCohortsValue.value = elements.recentCohorts.value;

  populateStoreFilter();

  [
    elements.storeFilter,
    elements.startCohort,
    elements.endCohort,
    elements.minCohortSize,
    elements.monthsToShow,
    elements.recentCohorts,
  ].forEach((control) => {
    const eventName = control === elements.storeFilter ? "change" : "input";
    control.addEventListener(eventName, () => {
      updateDashboard().catch((error) => setStatus(error.message, "error"));
    });
  });

  document.querySelectorAll(".tab-button").forEach((button) => {
    button.addEventListener("click", () => {
      state.activeTable = button.dataset.table;
      document.querySelectorAll(".tab-button").forEach((tab) => tab.classList.toggle("active", tab === button));
      updateDashboard().catch((error) => setStatus(error.message, "error"));
    });
  });

  elements.downloadTable.addEventListener("click", downloadCurrentTable);

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      updateDashboard().catch((error) => setStatus(error.message, "error"));
    }, 160);
  });
}

async function init() {
  try {
    setStatus("Loading cohort data...");
    const [counts, rates, countsByStore, ratesByStore, meanRates, metadata] = await Promise.all([
      fetchJson("cohort_counts.json"),
      fetchJson("cohort_percentages.json"),
      fetchJson("cohort_counts_by_store.json"),
      fetchJson("cohort_percentages_by_store.json"),
      fetchJson("mean_second_purchase_rates.json"),
      fetchJson("metadata.json"),
    ]);

    state.counts = normalizeRows(counts);
    state.rates = normalizeRows(rates);
    state.countsByStore = normalizeRows(countsByStore);
    state.ratesByStore = normalizeRows(ratesByStore);
    state.meanRates = meanRates;
    state.metadata = metadata || {};
    state.monthColumns = getMonthColumns(state.counts);
    state.maxMonth = Math.max(...state.monthColumns.map(monthNumber));
    state.latestCohortDate = parseCohortMonth(state.counts[state.counts.length - 1].cohort_month);

    initControls();
    await updateDashboard();
    clearStatus();
  } catch (error) {
    setStatus(error.message, "error");
  }
}

init();
