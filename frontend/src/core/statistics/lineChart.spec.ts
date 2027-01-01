// @vitest-environment node
import { expect, it } from 'vitest'
import { lineChart } from './lineChart'

it('keeps the calendar spacing across leap day and uses zero on days without progress', () => {
  const plot = lineChart([
    { date: '2028-02-28', value: 100 },
    { date: '2028-03-01', value: -50 },
    { date: '2028-03-03', value: 0 },
  ], false)!
  expect(plot.pointAt(plot.first + 1)).toMatchObject({ date: '2028-02-29', x: 25, value: 0, y: plot.zero })
  expect(plot.pointAt(plot.first + 2).x).toBe(50)
  expect(plot.pointAt(plot.first + 2).y).toBeGreaterThan(plot.zero)
  expect(plot.ticks).toContain(0)
  expect(plot.path.split(' ')).toHaveLength(5)
})

it.each([true, false])('keeps long gaps compact and selectable (cumulative=%s)', cumulative => {
  const plot = lineChart([{ date: '2000-01-01', value: 10 }, { date: '2027-01-01', value: 20 }], cumulative)!
  expect(plot.path.split(' ')).toHaveLength(cumulative ? 3 : 4)
  for (const day of [plot.first + 1, plot.first + 365, plot.last - 1]) {
    expect(plot.pointAt(day).value).toBe(cumulative ? 10 : 0)
  }
  expect(plot.pointAt(plot.last)).toMatchObject({ x: 100, value: 20 })
})

it.each([0, -0.5, 0.1, 200_000])('centres one day and keeps the baseline visible for %s', value => {
  const plot = lineChart([{ date: '2027-01-01', value }], false)!
  expect(plot.pointAt(plot.first)).toMatchObject({ x: 50, value })
  expect(plot.y(value)).toBeGreaterThanOrEqual(0)
  expect(plot.y(value)).toBeLessThanOrEqual(100)
  expect(plot.ticks).toContain(0)
  expect(plot.path).not.toMatch(/NaN|Infinity/)
})
