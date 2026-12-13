import { expect, it } from 'vitest'
import { cardPercentage, compareProjects } from './catalog'
import type { ProjectSort } from '@/types/api'

const projects = [
  {name:'C', progress:110, deadline:null, updated_at:null},
  {name:'B', progress:120, deadline:'2026-12-15', updated_at:'2026-12-08'},
  {name:'A', progress:110, deadline:'2026-12-13', updated_at:'2026-12-09'},
  {name:'D', progress:0, deadline:'2026-12-13', updated_at:null},
]

it.each<[ProjectSort,string]>([
  ['manual','CBAD'], ['name','ABCD'], ['updated','ABCD'], ['progress','BCAD'], ['deadline','ADBC'],
])('preserves manual order for tied %s values', (sort, order) => {
  expect([...projects].sort((a,b) => compareProjects(sort,a,b)).map(p => p.name).join('')).toBe(order)
})

it('limits presentation without losing over-target sort precision', () => {
  expect(projects.map(p => cardPercentage(p.progress))).toEqual([100,100,100,0])
})
