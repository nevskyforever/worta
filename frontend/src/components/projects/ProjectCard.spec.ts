import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it, vi } from 'vitest'

import { bundledLocale } from '@/content/bundledContent'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import { useMotionStore } from '@/stores/motion'
import { projectFixture } from '@/test/fixtures'

import ProjectCard from './ProjectCard.vue'
import ProjectCardContent from './ProjectCardContent.vue'

describe('ProjectCard', () => {
  it.each([
    ['symbols', 130_669, true], ['symbols', 0, true], ['symbols', 138_987, false],
    ['A4', 1, false], ['author_list', 2.25, true], ['ficbook_pages', 34.5, false],
  ] as const)('separates the current %s count %s from its unit (cover %s)', async (unit, total, cover) => {
    const pinia = createPinia()
    useMotionStore(pinia).preference = 'reduced'
    const locale = useLocaleStore(pinia)
    const goal = 144_168
    const wrapper = mount(ProjectCard, {
      props: { project: projectFixture({ unit, total, goal, cover_image: cover ? 'data:image/jpeg;base64,/9j/2Q==' : null }) },
      global: { plugins: [pinia], stubs: { IonIcon: true, RouterLink: { template: '<a><slot /></a>' } } },
    })
    for (const { code } of SUPPORTED_LANGUAGES) {
      locale.language = code
      locale.messages = await bundledLocale(code)
      await nextTick()
      // Check the actual separator without normalizing Unicode digit grouping.
      const progress = wrapper.get('.project-card__progress-copy')
      expect(progress.get('strong').element.textContent).toBe(`${locale.formatNumber(total, 2)} ${locale.formatUnit(unit, total)}`)
      expect(progress.get('strong + span').text()).toBe(`/ ${locale.formatNumber(goal, 2)} ${locale.formatUnit(unit, goal)}`)
    }
    wrapper.unmount()
  })

  it('keeps one unit on compact Web cards and hides unavailable totals', async () => {
    const pinia = createPinia()
    useLocaleStore(pinia).language = 'ru'
    useMotionStore(pinia).preference = 'reduced'
    const project = projectFixture({ total: 0 })
    const wrapper = mount(ProjectCardContent, {
      props: { compact: true, project, progress: 0, statusLabel: '', isOverdue: false, stageCount: 0 },
      global: { plugins: [pinia], stubs: { IonIcon: true } },
    })
    await nextTick()
    expect(wrapper.get('.project-card__progress-copy strong').text()).toBe('0')
    await wrapper.setProps({ project: { ...project, infinite: true, goal: null } })
    expect(wrapper.get('.project-card__progress-copy strong').text()).toBe('0 символов')
    await wrapper.setProps({ project: { ...project, total: null } })
    expect(wrapper.find('.project-card__progress-copy').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([['Роман', 'Этапов'], ['Общий проект', 'Источников']])('names nested items for %s', (name, label) => {
    const wrapper = mount(ProjectCard, {
      props: { project: projectFixture({ name, stages_enabled: true, stages: [projectFixture({ id: 'stage' })] }) },
      global: { plugins: [createPinia()], stubs: { IonIcon: true, RouterLink: { template: '<a><slot /></a>' } } },
    })
    expect(wrapper.text()).toContain(`${label}: 1`)
  })

  it('renders API project progress as an accessible project link', () => {
    const wrapper = mount(ProjectCard, {
      props: { project: projectFixture() },
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          RouterLink: {
            props: ['to'],
            template: '<a href="/projects/project-id"><slot /></a>',
          },
        },
      },
    })

    expect(wrapper.get('h2').text()).toBe('Дом у моря')
    expect(wrapper.get('[role="img"]').attributes('aria-label')).toContain('Дом у моря')
    expect(wrapper.get('[role="img"]').attributes('aria-label')).toContain('25%')
    expect(wrapper.get('a').attributes('aria-label')).toContain('Открыть проект')
  })

  it('keeps the shared project ring filled as in the legacy desktop UI', () => {
    const wrapper = mount(ProjectCard, {
      props: { project: projectFixture({ name: 'Общий проект', infinite: true, goal: null }) },
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })

    expect(wrapper.get('[role="img"]').attributes('aria-label')).toContain('100%')
    expect(wrapper.get('.progress-ring').classes()).not.toContain('progress-ring--infinite')
  })

  it('places a saved portrait cover above the project information', () => {
    const cover = 'data:image/jpeg;base64,/9j/2Q=='
    const wrapper = mount(ProjectCard, {
      props: { project: projectFixture({ cover_image: cover }) },
      global: {
        plugins: [createPinia()],
        stubs: { IonIcon: true, RouterLink: { template: '<a><slot /></a>' } },
      },
    })

    expect(wrapper.get('.project-card__cover').attributes('src')).toBe(cover)
    expect(wrapper.get('.project-card__cover').element.nextElementSibling?.className)
      .toContain('project-card__content')
    expect(wrapper.get('.project-card__cover-progress').attributes('aria-label')).toContain('Дом у моря')
    expect(wrapper.find('.progress-ring').exists()).toBe(false)
    expect(wrapper.get('.project-card').classes()).toContain('project-card--with-cover')
  })

  it('shows the active project streak without a plan only in activity mode', async () => {
    const wrapper = mount(ProjectCard, {
      props: {
        project: projectFixture({ streak_length: 6, streak_status: 'Go' }),
        streaksEnabled: true,
      },
      global: {
        plugins: [createPinia()],
        stubs: { IonIcon: true, RouterLink: { template: '<a><slot /></a>' } },
      },
    })

    expect(wrapper.get('.project-card__streak').attributes('aria-label')).toContain('6 дн.')
    expect(wrapper.get('.project-card__streak').attributes('aria-label')).toContain('продлён сегодня')
    await wrapper.setProps({ project: projectFixture({ infinite: true, deadline: null, personal_goal: 0, streak_status: 'Go' }) })
    expect(wrapper.find('.project-card__streak').exists()).toBe(false)
    await wrapper.setProps({ activityThreshold: 1 })
    expect(wrapper.find('.project-card__streak').exists()).toBe(true)
    await wrapper.setProps({ streaksEnabled: false })
    expect(wrapper.find('.project-card__streak').exists()).toBe(false)
  })

  it('enables native dragging while the project order is being edited', () => {
    const wrapper = mount(ProjectCard, {
      props: { project: projectFixture(), draggable: true },
      global: {
        plugins: [createPinia()],
        stubs: { IonIcon: true, RouterLink: { template: '<a><slot /></a>' } },
      },
    })

    expect(wrapper.get('.project-card').attributes('draggable')).toBe('true')
  })

  it('uses the server writing day when marking a deadline overdue', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-26T01:30:00'))
    const wrapper = mount(ProjectCard, {
      props: {
        project: projectFixture({ deadline: '2026-08-26', planning_date: '2026-08-25' }),
      },
      global: {
        plugins: [createPinia()],
        stubs: { IonIcon: true, RouterLink: { template: '<a><slot /></a>' } },
      },
    })

    expect(wrapper.find('.project-card__deadline--overdue').exists()).toBe(false)
    vi.useRealTimers()
  })
})
