import { init, use } from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';

use([BarChart, LineChart, GridComponent, SVGRenderer]);

// Only aggregate counts and ISO calendar keys enter the SVG or its data table.
function plot(title, rows, names, line = false) {
  if (rows.length < 2 || rows.some(([day, ...values]) =>
    !/^\d{4}-\d\d(-\d\d)?$/.test(day) || values.some(n => n !== null && !Number.isSafeInteger(n)))) return '';
  const chart = init(null, null, { renderer: 'svg', ssr: true, width: 440, height: 170 });
  const labels = rows.map(([day]) => new Date(day).toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'short', ...(day.length === 7 ? { year: '2-digit' } : { day: 'numeric' })
  }));
  let svg;
  try {
    chart.setOption({
      animation: false, color: ['#007a70', '#e78c39', '#6a4ce2'],
      grid: { left: 54, right: 24, top: 14, bottom: 32, outerBoundsMode: 'none' },
      textStyle: { fontFamily: 'Plex', fontSize: 15, color: '#50616b' },
      xAxis: { type: 'category', data: labels, axisTick: { show: false }, axisLine: { show: false },
        axisLabel: { color: '#50616b', fontSize: 15, interval: Math.ceil(rows.length / 5)-1 } },
      yAxis: { type: 'value', minInterval: 1, splitNumber: 3, splitLine: { lineStyle: { color: '#c9d6d7', type: 'dashed' } },
        axisLabel: { color: '#50616b', fontSize: 15, formatter: n => n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 }) } },
      series: names.map((name, i) => ({ name, data: rows.map(r => r[i+1]), ...(line
        ? { type: 'line', symbol: 'circle', symbolSize: 5, lineStyle: { width: 3 }, areaStyle: { opacity: .12 } }
        : { type: 'bar', stack: 'total', barMaxWidth: 42, barCategoryGap: '26%' }) }))
    });
    svg = chart.renderToSVGString({ useViewBox: true, cssAnimation: false })
      .replace('<svg ', '<svg aria-hidden="true" ')
      .replaceAll('#50616b', 'var(--muted)').replaceAll('#c9d6d7', 'var(--line)').replaceAll('#007a70', 'var(--plot)').replaceAll('#6a4ce2', 'var(--plot-3)');
  } finally { chart.dispose(); }
  return `<figure class="wall-plot"><figcaption>${title}</figcaption>
    <div class="plot-key">${names.map(n => `<span>${n}</span>`).join('')}</div>${svg}
    <details><summary>View data</summary><table><thead><tr><th>UTC</th>${names.map(n => `<th>${n}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([day,...values]) => `<tr><th scope="row">${day}</th>${values.map(v => `<td>${v?.toLocaleString('en-US') ?? '—'}</td>`).join('')}</tr>`).join('')}</tbody></table></details></figure>`;
}

export function activityPlot(days = []) {
  return days.some(d => d.starts || d.replies)
    ? plot('Daily activity · 28 days through today', days.map(d => [d.day, d.starts, d.replies]), ['New threads', 'Replies']) : '';
}

export function trafficPlots(history) {
  if (history.length < 2) return '';
  const byDate = new Map(history.map(h => [h.day, h.data]));
  const end = Date.parse(history[0].day);
  const days = [];
  for (let t = Math.max(Date.parse(history.at(-1).day), end - 29 * 86400000); t <= end; t += 86400000)
    days.push(new Date(t).toISOString().slice(0, 10));
  return ['requests', 'client_fingerprints'].map((key, i) =>
    plot(i ? 'Client fingerprints' : 'Public requests', days.map(day => [day, byDate.get(day)?.[key] ?? null]),
      ['24 hours before each snapshot'], true)).join('');
}

// People get their own chart: next to automated traffic their bars would be too small to read.
export function visitorPlots(days) {
  const people = days.filter(d => d.people !== null);
  return plot('People per day', people.map(d => [d.day, d.people]), ['People'])
    + plot('Automated visitors per day', days.map(d => [d.day, d.agents, d.programs, d.crawlers]), ['AI agents', 'Other programs', 'Crawlers']);
}

export function archivePlot(months) {
  return plot('Messages by thread start month', months.slice(0, 12).reverse()
    .map(m => [m.month, m.messages - m.replies, m.replies]), ['New threads', 'Replies']);
}

export function weeklyComparison() {
  return plot('Messages by week starting in December 2026',
    [['2026-12-07', 178 - 69, 69], ['2026-12-14', 405 - 59, 59]], ['New threads', 'Replies']);
}

export function digestPlot(weeks) {
  return plot('Visible messages by week starting Monday', weeks.slice().reverse()
    .map(w => [w.start.slice(0, 10), w.messages - w.replies, w.replies]), ['New threads', 'Replies']);
}
