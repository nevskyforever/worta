export interface DailyValue {
  date: string
  value: number
}

const dayMs = 86_400_000

// Writing dates have already been assigned. A daylight saving transition
// must not change the distance between two consecutive dates on the axis.
export function dayNumber(date: string) {
  return Date.parse(date) / dayMs
}

export function dateOfDay(day: number) {
  return new Date(day * dayMs).toISOString().slice(0, 10)
}

function scale(min: number, max: number) {
  if (min === max) return { min: 0, max: 1, ticks: [1, 0] }
  const interval = (max - min) / 4
  const factor = 10 ** Math.floor(Math.log10(interval))
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(n => n * factor >= interval)! * factor
  const low = Math.floor(min / step)
  const high = Math.ceil(max / step)
  const ticks = Array.from({ length: high - low + 1 }, (_, i) => (high - i) * step)
  return { min: low * step, max: high * step, ticks }
}

/** Input is sorted with one value per recorded day. Draw missing days
 * at zero for daily changes, and at the last balance for running totals.
 * Only the edges of a gap need to be added to the SVG, even for long gaps. */
export function lineChart(rows: readonly DailyValue[], cumulative: boolean) {
  if (!rows.length) return
  const first = dayNumber(rows[0]!.date)
  const last = dayNumber(rows[rows.length - 1]!.date)
  const points: { day: number; value: number }[] = []
  let min = 0, max = 0
  for (const { date, value } of rows) {
    const day = dayNumber(date)
    const previous = points.at(-1)
    if (previous && day - previous.day > 1) {
      const gapValue = cumulative ? previous.value : 0
      if (!cumulative) points.push({ day: previous.day + 1, value: gapValue })
      if (cumulative || day - previous.day > 2) points.push({ day: day - 1, value: gapValue })
    }
    points.push({ day, value })
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  const range = scale(min, max)
  const x = (day: number) => first === last ? 50 : 100 * (day - first) / (last - first)
  const y = (value: number) => 100 * (range.max - value) / (range.max - range.min)
  const path = points.map(p => x(p.day) + ',' + y(p.value)).join(' ')

  function pointAt(day: number) {
    // All values inside a compressed gap are identical.
    let low = 0, high = points.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (points[middle]!.day <= day) low = middle
      else high = middle - 1
    }
    const value = points[low]!.value
    return { day, date: dateOfDay(day), value, x: x(day), y: y(value) }
  }
  return { first, last, path, ticks: range.ticks, zero: y(0), x, y, pointAt }
}
