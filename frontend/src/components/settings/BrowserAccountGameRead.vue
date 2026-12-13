<script setup lang="ts">
import { questView, type QuestAction } from '@/cloud/gameQuests'
import AwardsBankPanel from '@/components/game/AwardsBankPanel.vue'
import { awardView, nextAwardId, type AwardAction } from '@/cloud/gameAwards'
import { timedEffect } from '@/cloud/gameItemEffects'
import { inventoryEffects } from '@/platform/web/inventoryEffects'
import { itemPresentation } from '@/platform/web/itemPresentation'
import { streakView } from '@/platform/web/streakView'
import {computed,ref,watch} from 'vue'
import {bankView, previewBank, type BankOperation, type BankRequest} from '@/cloud/gameBank'
import {useNotificationsStore} from '@/stores/notifications'
import WritingSessionPanel from '@/components/game/WritingSessionPanel.vue'
import definitions from '@/cloud/specializations.json'
import type {SpecializationsState} from '@/types/game'
import sessionCatalog from '@/cloud/sessionCatalog.json'
import type { WritingSessionState, WritingSessionMode } from '@/types/game'
import ChallengesPanel from '@/components/game/ChallengesPanel.vue'
import catalog from '@/cloud/weeklyChallenges.json'
import GrowthPanel from '@/components/game/GrowthPanel.vue'
import CabinetPanel from '@/components/game/CabinetPanel.vue'
import { cabinetProjection } from '@/platform/web/cabinetProjection'
import GameOverview from '@/components/game/GameOverview.vue'
import CharacterQuickStats from '@/components/game/CharacterQuickStats.vue'
import InventoryShopPanel from '@/components/game/InventoryShopPanel.vue'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { progressMicros } from '@/cloud/progressCodec'
import type { GameInventory, GameSkills } from '@/types/game'
import { useLocaleStore } from '@/stores/locale'
const props=defineProps<{ creativeWritable?:boolean; dailyWritable?:boolean; specialtyWritable?:boolean; sessionsWritable?:boolean; weeklyWritable?: boolean; bankWritable?: boolean; questsWritable?: boolean; awardsWritable?: boolean; surgeWritable?: boolean; skillsWritable?: boolean; hideStreak?: boolean; day?: string; value:AccountGameBase; view?: string; interactiveInventory?: boolean; inventoryCategory?: string}>()
const inspiration = computed(() => ({
  creative_event:props.value.creative_event_pending==='unexpected_idea' ? 'unexpected_idea' as const : null,
  abilities: [{
    key: 'creative_surge', name: 'Творческий импульс', description: '+25% к следующей записи.',
    cost: 30, bonus: 0.25, active: Number(props.value.writing_bonus) > 0,
  }, {
    key:'session_spark', name:'Искра сессии', description:'+25% к следующей сессии.',
    cost:25, bonus:0.25, active:!!props.value.sessions?.spark, unavailable:!props.sessionsWritable,
  }, {
    key:'challenge_focus',name:'Фокус испытания',description:'+25% к следующему испытанию.',
    cost:40,bonus:0.25,active:!!props.value.daily?.focus,unavailable:!props.dailyWritable,
  }],
}))
const weekly = computed(() => {
  const selected = props.value.weekly
  const definition = catalog.find(item => item.key === selected?.key)
  return {catalog, current: selected && definition
    ? {...definition, ...selected, progress:Number(selected.progress)} : null}
})
const emit = defineEmits<{ creative:[choice:'safe'|'risk']; focusChallenge:[]; daily:[id:string]; specialize:[request:import('@/cloud/gameCodec').SpecialtyRequest]; session:[request:import('@/cloud/gameCodec').SessionRequest]; weekly:[key:string]; bank:[action: BankRequest]; quest:[action: QuestAction]; award: [action: AwardAction]; activateSurge: []; increaseSkill: [id: string]; inventoryCategory: [category: string] }>()
const session = computed<WritingSessionState>(() => {
  const values = props.value.sessions
  const active = values?.active
  const now = Date.now()
  const end = active ? Date.parse(active.started_at)+active.duration_minutes*60000 : now
  return {
    active: active ? {...active, progress:Number(active.progress), ends_at:new Date(end).toISOString(),
      remaining_seconds:Math.max(0, Math.ceil((end-now)/1000))} : null,
    history: (values?.history ?? []).map(row=>({...row,progress:Number(row.progress),coins:Number(row.coins),experience:Number(row.exp)})),
    server_time:new Date(now).toISOString(), streak:values?.streak ?? 0,
    modes:sessionCatalog.modes as WritingSessionMode[], intentions:sessionCatalog.intentions,
    allowed_durations_minutes:[15,25,45,60],
    grades:[
      { key:'gold',name:'Золото',target_ratio:1.5,reward_multiplier:1.3 },
      { key:'silver',name:'Серебро',target_ratio:1.25,reward_multiplier:1.15 },
      { key:'bronze',name:'Бронза',target_ratio:1,reward_multiplier:1 },
    ],
  }
})
// The parent keeps the timer running across game tabs, like GamePage.
watch(() => [props.sessionsWritable, session.value.active?.ends_at] as const, ([ready,end],_,cleanup)=>{
  if (!ready || !end) return
  const delay=Date.parse(end)-Date.now()
  if(delay>2147483500) return
  const timer=setTimeout(()=>emit('session',{kind:'session_finish'}), Math.max(0,delay)+50)
  cleanup(()=>clearTimeout(timer))
},{immediate:true})
const quests = computed(() => questView(props.value.active_quests))
const awards = computed(() => awardView(props.value))
function saveAward(id: string | null, name: string, price: number, inflation: boolean) {
  emit('award', { kind:'award', operation:id ? 'update' : 'create', item:{
    id:id ?? nextAwardId(props.value), name, tenths:Math.round(price*10), inflation,
  } })
}
const locale=useLocaleStore(),t=locale.translate
const number=(amount:string)=>locale.formatNumber(Number(progressMicros(amount))/1e6,2)
const bank = computed(() => bankView(props.value))
const bankPreview = ref<ReturnType<typeof previewBank> | null>(null)
const notifications = useNotificationsStore()
watch(() => props.value, () => { bankPreview.value = null })
function bankAction(operation: BankOperation, amount = 0, days = 0, flag = false) {
  if (!props.bankWritable) return
  const cost = operation === 'repay' ? bank.value.credit?.remaining ?? 0
    : ['deposit','top_up','pay'].includes(operation) ? amount : 0
  if (cost > Number(props.value.coins)) {
    notifications.error(t('Недостаточно монет. Нужно: {0}',{0:locale.formatNumber(cost,1)}))
    return
  }
  const deposit = props.value.bank?.deposit
  if (operation === 'withdraw' && !flag && deposit && Date.now() < Date.parse(deposit.opened)+deposit.days*86400000) {
    notifications.error(t('Срок вклада еще не наступил'))
    return
  }
  emit('bank',{kind:'bank',operation,tenths:Math.round(amount*10),days,flag})
}
const inventory=computed<GameInventory>(()=>{
 const categories=new Map<string,GameInventory['categories'][number]>()
 if (props.view === 'inventory') {
   for (const key of ['Зелья', 'Предметы', 'Парфюм']) categories.set(key, {key, name: key, items: []})
 }
 for(const item of props.value.inventory){
  let category=categories.get(item.category)
  if(!category){category={key:item.category,name:item.category,items:[]};categories.set(item.category,category)}
  category.items.push({id:JSON.stringify([item.category,item.item_id]),key:item.item_id,category:item.category,...itemPresentation(item.item_id),count:item.count,
    buy:false,sellable:false,usable:false})
 }
 return {categories:[...categories.values()]}
})
const manuscripts = computed(() => cabinetProjection(props.value.cabinet))
const skills=[['productivity','Продуктивность'],['profitability','Доходность'],['endurance','Выносливость']] as const
const coefficients=computed(()=>[['Монеты',props.value.coin_coefficient],['Опыт',props.value.experience_coefficient],['Восстановление',props.value.health_recovery_coefficient]] as const)
// Same projection as game.rs::skills_projection.
const dailyTypes:Record<string,[string,string]> = {
  symbols:['Объём дня','Написать выбранный объём текста за день.'],
  sessions:['Сессионный ритм','Завершить несколько успешных писательских сессий.'],
  editing:['День редактора','Завершить успешные сессии с намерением отредактировать текст.'],
}
const difficulties:Record<string,string> = {easy:'Легко',normal:'Обычно',hard:'Сложно'}
function dailyOption(row:import('@/cloud/gameCodec').DailyOption) {
  const [name,description] = dailyTypes[row.type]!
  return {...row,name,description,difficulty_name:difficulties[row.difficulty]!,
    progress:Math.round(Number(row.progress)),
    reward:{coins:Number(row.reward_coins),experience:Number(row.reward_exp),inspiration:10}}
}
const daily = computed(() => {
  const d=props.value.daily
  return {current:d?.current ? dailyOption(d.current) : null, options:d?.options.map(dailyOption) ?? [],
    history:d?.history ?? [], change_cost:15}
})
const specializations = computed<SpecializationsState>(() => {
  const s = props.value.specialty
  const now = Date.now()
  const thresholds = [0,3,8,15,25]
  const remaining = (at:string | null | undefined,days:number) =>
    at ? Math.max(0, Math.ceil((Date.parse(at)+days*86400000-now)/1000)) : 0
  return {
    selected:s?.selected ?? null, unlocks_at_level:3, change_cooldown_days:14,
    change_days_remaining:Math.ceil(remaining(s?.changed,14)/86400), mastery_thresholds:thresholds,
    items:definitions.map(d => {
      const xp = s?.mastery[d.key] ?? 0
      const rank = thresholds.filter(n => n<=xp).length-1
      return {
        key:d.key,name:d.name,description:d.description,selected:s?.selected===d.key,
        mastery_experience:xp, mastery_rank:rank, passive_bonus:d.base_bonus+rank*d.mastery_step,
        ability:{name:d.ability_name,description:d.ability_description,cooldown_hours:24,
          remaining_seconds:remaining(s?.activated[d.key],1),pending:!!s?.effects[d.key]},
      }
    }),
  }
})
const growthSkills = computed<GameSkills>(() => {
  const targets = { productivity: 'exp', profitability: 'coins', endurance: 'health_recovery' }
  const account = props.value
  return {
    available_points: account.available_skill_points,
    points_per_level: 2,
    items: skills.map(([key, name]) => ({
      key, name, target: targets[key], points: account.skills[key], bonus: account.skills[key] * 0.25,
    })),
    coefficients: ([
      ['coins', account.coin_coefficient],
      ['exp', account.experience_coefficient],
      ['health_recovery', account.health_recovery_coefficient],
    ] as const).map(([key, amount]) => ({
      name: key, key, description: '', value: Number(amount), base_value: Number(amount),
    })),
  }
})
const status = computed(() => streakView(props.value.global_streak, props.day).status)
const buffs = computed(() => {
  const view = inventoryEffects(props.value.inventory)
  const timed = props.value.item_effects?.potions.map(([name, at]) => timedEffect(name, at)!) ?? []
  view.positive = [...timed, ...view.positive]
  return view
})
const profile = computed(() => {
  const account = props.value
  return {
    level: account.level, coins: Number(account.coins), experience: Number(account.experience),
    next_level_experience: account.level < 99 ? 8000 * account.level ** 2 : null,
    health: Number(account.health), max_health: Number(account.max_health),
    inspiration: Number(account.inspiration), max_inspiration: 100,
    writing_session_streak: account.sessions?.streak ?? 0, session_streak_shields:account.equipment?.shields ?? 0, session_grade_boosts:account.equipment?.medal ?? 0,
    pending_bonuses: { challenge:account.daily?.focus ? 0.25 : 0, writing: Number(account.writing_bonus), session: account.sessions?.spark ? 0.25*(1+(account.equipment?.ink ?? 0)) : 0, manuscript: (account.equipment?.compass ?? 0)*0.25 },
  }
})
const freezes = computed(() => ({
  inventory_count: props.value.inventory.find(item =>
    item.category === 'Предметы' && item.item_id === 'Заморозка')?.count ?? 0,
  global_available: false, projects: [],
}))
</script>
<template>
  <section data-testid="cloud-account-game">
    <CharacterQuickStats v-if="view && view !== 'all' && view !== 'overview'" cloud
      :profile="profile" />
    <GameOverview v-if="view === 'overview'" cloud :profile="profile" :buffs="buffs" :bank="bank" :streak-freezes="freezes" :busy="false" />
    <template v-if="!view || view === 'all'">
    <h4>{{ t('Параметры персонажа') }}</h4>
    <div class="resource-grid">
      <article class="resource-card">
        <p>{{ t('Уровень') }}</p><strong data-testid="cloud-game-level">{{ value.level }}</strong>
        <small>{{ t('Опыт') }} · <span data-testid="cloud-game-experience">{{ number(value.experience) }}</span></small>
      </article>
      <article class="resource-card">
        <p>{{ t('Монеты') }}</p><strong data-testid="cloud-game-coins">{{ number(value.coins) }}</strong>
      </article>
      <article class="resource-card">
        <p>{{ t('Здоровье') }}</p><strong>{{ number(value.health) }}/{{ number(value.max_health) }}</strong>
        <progress :value="Number(value.health)" :max="Number(value.max_health) || 1" :aria-label="t('Здоровье')" />
      </article>
      <article class="resource-card">
        <p>{{ t('Вдохновение') }}</p><strong>{{ number(value.inspiration) }}</strong>
      </article>
      <article class="resource-card">
        <p>{{ t('Доступно очков навыков') }}</p><strong>{{ value.available_skill_points }}</strong>
      </article>
    </div>
    </template>
    <AwardsBankPanel v-if="view === 'bank'" view="bank" :awards="awards" :bank="bank"
      :busy="!bankWritable" :preview="bankPreview"
      @preview-bank="bankPreview=previewBank($event,Number(value.coins))"
      @open-credit="(amount,days) => bankAction('credit',amount,days)"
      @open-deposit="(amount,days,interest) => bankAction('deposit',amount,days,interest)"
      @pay-credit="bankAction('repay')" @repay-credit="bankAction('repay')"
      @partial-repay="bankAction('pay',$event)" @top-up-deposit="bankAction('top_up',$event)"
      @withdraw-deposit="bankAction('withdraw',0,0,$event)" @process-bank="bankAction('process')" />
    <AwardsBankPanel v-if="view === 'awards'" view="awards" :awards="awards" :preview="null" :busy="!awardsWritable"
      @create-award="(name, price, inflation) => saveAward(null, name, price, inflation)"
      @update-award="saveAward"
      @delete-award="id => emit('award', {kind:'award',operation:'delete',id})"
      @buy-award="(id,count) => emit('award', {kind:'award',operation:'buy',id,count})"
      @sell-award="(id,count) => emit('award', {kind:'award',operation:'sell',id,count})"
      @use-award="(id,count) => emit('award', {kind:'award',operation:'use',id,count})" />
    <CabinetPanel v-if="view === 'cabinet'" :manuscripts="manuscripts" />
    <WritingSessionPanel v-if="view === 'sessions'" :session="session" :busy="!sessionsWritable"
      @start="config=>emit('session',{kind:'session_start',config})"
      @cancel="emit('session',{kind:'session_cancel'})"
      @finish="emit('session',{kind:'session_finish'})" />
    <ChallengesPanel v-if="view === 'challenges'" :weekly="weekly" :busy="!weeklyWritable"
      :daily="daily" :daily-busy="!dailyWritable" @select-daily="$emit('daily',$event)" :inspiration="Number(value.inspiration)"
      @start-weekly="$emit('weekly',$event)" />
    <GrowthPanel v-if="view === 'growth'" :skills="growthSkills" :level="value.level"
      :specializations="specializations" :specialization-busy="!specialtyWritable"
      @select-specialization="id=>emit('specialize',{kind:'specialization',id,activate:false})"
      @activate-specialization="specializations.selected && emit('specialize',{kind:'specialization',id:specializations.selected,activate:true})"
      :quests="quests" :quests-busy="!questsWritable"
      @start-quest="id => emit('quest', {kind:'quest', id, start:true})"
      @abandon-quest="id => emit('quest', {kind:'quest', id, start:false})"
      :creative-busy="!creativeWritable" @resolve-creative-event="$emit('creative',$event)"
      :inspiration="inspiration" :inspiration-busy="!surgeWritable"
      @activate-inspiration="$event === 'creative_surge' ? $emit('activateSurge') : $event === 'challenge_focus' ? $emit('focusChallenge') : $emit('session',{kind:'session_spark'})"
      :inspiration-points="profile.inspiration" :busy="!skillsWritable" @increase-skill="$emit('increaseSkill', $event)" />
    <template v-if="!view || view === 'all'">
    <h5>{{ t('Навыки') }}</h5>
    <dl><template v-for="[key,label] in skills" :key="key"><dt>{{ t(label) }}</dt><dd>{{ value.skills[key] }}</dd></template></dl>
    <details><summary>{{ t('Подробные коэффициенты') }}</summary><dl><template v-for="[label,amount] in coefficients" :key="label"><dt>{{ t(label) }}</dt><dd>{{ number(amount) }}</dd></template></dl></details>
    </template>
    <template v-if="!view || view === 'all' || view === 'overview'">
    <dl><dt>{{ t('Использовано заморозок') }}</dt><dd data-testid="cloud-account-freezes">{{ value.global_streak.freezes }}</dd></dl>
    <StreakBadge v-if="!hideStreak" data-testid="cloud-account-streak" :length="value.global_streak.history.length" :max-length="value.global_streak.maximum" :status="status" scope="global" show-max />
    </template>
    <div v-if="!view || view === 'all' || (view === 'inventory' && !interactiveInventory)" data-testid="cloud-game-inventory"><InventoryShopPanel :inventory="inventory" :shop="{categories:[],custom_awards:{items:[]}}" :busy="false" view="inventory"
      :initial-inventory-category="inventoryCategory" @inventory-category="$emit('inventoryCategory', $event)"
      :can-open-credit="false" read-only /></div>
  </section>
</template>

<style scoped src="../game/resource-cards.css"></style>
<style scoped>
.resource-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); }
progress { width: 100%; height: .55rem; }

section { display: grid; gap: var(--nf-space-3); }
h4, h5, dl { margin: 0; }
dl { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--nf-space-2) var(--nf-space-4); font-variant-numeric: tabular-nums; }
dd { margin: 0; font-weight: 650; }
dt { color: var(--nf-color-text-muted); }
summary { cursor: pointer; }
</style>
