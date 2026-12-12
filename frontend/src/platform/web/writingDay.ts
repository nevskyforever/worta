import { todayIsoDate } from '@/core/projects/calculations'

export function writingDate(now: Date, start = '00:00:00') {
  const date = new Date(now)
  const [hours = 0, minutes = 0] = start.split(':').map(Number)
  if (date.getHours() * 60 + date.getMinutes() < hours * 60 + minutes) {
    date.setDate(date.getDate() - 1)
  }
  return todayIsoDate(date)
}
